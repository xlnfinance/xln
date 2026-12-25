import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Level } from 'level';
import {
  DEFAULT_MAX_REVERTS_PER_APPOINTMENT,
  WATCHTOWER_SPEND_BUDGET_CODES,
  assertUtcDay,
  budgetStorageKey,
  computeActualEvmFeeWei,
  computeRevertBackoffMs,
  computeWorstCaseEvmFeeWei,
  computeWorstCaseTronFeeSun,
  createWatchtowerSpendBudgetLedger,
  decodeBudgetDayRecord,
  emptyBudgetDayRecord,
  encodeBudgetDayRecord,
  evaluateRevertCeiling,
  formatUtcDay,
  parseChainWeiMap,
  parseMaxRevertsPerAppointment,
  parseWatchtowerSpendBudgetConfig,
  prepareBudgetCommit,
  prepareBudgetRefund,
  prepareBudgetReserve,
  toBudgetHealthJson,
  type WatchtowerBudgetDb,
  type WatchtowerSpendBudgetConfig,
} from '../../../node/watchtower/spend-budget';
import { deserializeTaggedJson, safeStringify } from '../../../protocol/serialization';
import { TRON_MAX_FEE_LIMIT_SUN } from '../../../protocol/wire/tron-transaction';
import { createSerialLock } from '../../../support/locks/serial-lock';

const tempDirs: string[] = [];
const TX_HASH_1 = `0x${'ab'.repeat(32)}`;
const TX_HASH_2 = `0x${'cd'.repeat(32)}`;
const LOOKUP_KEY_1 = `0x${'11'.repeat(32)}`;

const DAY_1_BEFORE_MIDNIGHT = Date.parse('2026-12-25T23:59:50.000Z');
const DAY_2_AFTER_MIDNIGHT = Date.parse('2026-12-26T00:00:05.000Z');

const openLevelDb = async (): Promise<{ db: Level<string, string>; dbPath: string; syncCalls: Array<boolean | undefined> }> => {
  const dbPath = mkdtempSync(join(tmpdir(), 'xln-wt-budget-'));
  tempDirs.push(dbPath);
  const db = new Level<string, string>(dbPath, { valueEncoding: 'utf8' });
  await db.open();
  const syncCalls: Array<boolean | undefined> = [];
  const origPut = db.put.bind(db);
  db.put = (async (key: string, value: string, options?: { sync?: boolean }) => {
    syncCalls.push(options?.sync);
    await (options === undefined ? origPut(key, value) : origPut(key, value, options));
  }) as typeof db.put;
  return { db, dbPath, syncCalls };
};

const closeIfOpen = async (db: Level<string, string>): Promise<void> => {
  if (db.status === 'open') await db.close();
};

const makeConfig = (overrides?: Partial<WatchtowerSpendBudgetConfig>): WatchtowerSpendBudgetConfig => ({
  dailyBudgetByChain: new Map([
    [1, 50_000_000_000_000_000n],
    [728126428, 5_000_000_000n],
  ]),
  maxTxFeeByChain: new Map([
    [1, 20_000_000_000_000_000n],
    [728126428, 2_000_000_000n],
  ]),
  maxRevertsPerAppointment: 3,
  unconfiguredChainPolicy: 'deny',
  ...overrides,
});

const patchEncoded = (encoded: string, patch: Record<string, unknown>): string => {
  const base = deserializeTaggedJson(encoded) as Record<string, unknown>;
  return safeStringify({ ...base, ...patch });
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Watchtower spend budget config and date helpers', () => {
  test('parses exact BigInt wei/sun maps and max reverts from env', () => {
    const config = parseWatchtowerSpendBudgetConfig({
      XLN_WATCHTOWER_DAILY_GAS_BUDGET_BY_CHAIN: '1=999999999999999999999999999999,728126428=5000000000',
      XLN_WATCHTOWER_MAX_TX_FEE_BY_CHAIN: '1=100000000000000000000000000000,728126428=0',
      XLN_WATCHTOWER_MAX_REVERTS_PER_APPOINTMENT: '5',
    });
    expect(config.dailyBudgetByChain.get(1)).toBe(999999999999999999999999999999n);
    expect(config.dailyBudgetByChain.get(728126428)).toBe(5_000_000_000n);
    expect(config.maxTxFeeByChain.get(1)).toBe(100000000000000000000000000000n);
    expect(config.maxTxFeeByChain.get(728126428)).toBe(0n);
    expect(config.maxRevertsPerAppointment).toBe(5);
    expect(config.unconfiguredChainPolicy).toBe('deny');
  });

  test('uses default max reverts when env is omitted or blank', () => {
    expect(parseMaxRevertsPerAppointment(undefined)).toBe(DEFAULT_MAX_REVERTS_PER_APPOINTMENT);
    expect(parseMaxRevertsPerAppointment('   ')).toBe(DEFAULT_MAX_REVERTS_PER_APPOINTMENT);
    expect(parseChainWeiMap('', 'TEST')).toEqual(new Map());
  });

  test.each([
    '1=-100',
    '1=1.5',
    '1=010',
    '1=0x10',
    '1=1e18',
    '0=100',
    '1=100,1=200',
    '1=100,',
    '1=100=200',
    '9007199254740992=100',
  ])('rejects malformed budget map entry %s', (bad) => {
    expect(() => parseChainWeiMap(bad, 'TEST_ENV')).toThrow(WATCHTOWER_SPEND_BUDGET_CODES.configInvalid);
  });

  test.each(['0', '-1', '1.5', '03', 'abc', '9007199254740992'])('rejects invalid max reverts %s', (bad) => {
    expect(() => parseMaxRevertsPerAppointment(bad)).toThrow(WATCHTOWER_SPEND_BUDGET_CODES.maxRevertsInvalid);
  });

  test('formats and validates real UTC calendar days only', () => {
    expect(formatUtcDay(DAY_1_BEFORE_MIDNIGHT)).toBe('2026-12-25');
    expect(formatUtcDay(DAY_2_AFTER_MIDNIGHT)).toBe('2026-12-26');
    expect(assertUtcDay('2024-02-29')).toBe('2024-02-29');
    expect(budgetStorageKey(1, '2026-12-25')).toBe('budget:1:2026-12-25');
    expect(() => assertUtcDay('2026-02-29')).toThrow(WATCHTOWER_SPEND_BUDGET_CODES.utcDayInvalid);
    expect(() => assertUtcDay('2026-13-01')).toThrow(WATCHTOWER_SPEND_BUDGET_CODES.utcDayInvalid);
    expect(() => assertUtcDay('2026-4-01')).toThrow(WATCHTOWER_SPEND_BUDGET_CODES.utcDayInvalid);
  });
});

describe('Fee estimation and revert ceiling helpers', () => {
  test('computes exact EVM worst-case and actual fees respecting EIP-1559 0n cap', () => {
    const hugeGas = 16_777_216n;
    const hugePrice = 123_456_789_012_345_678n;
    expect(computeWorstCaseEvmFeeWei({ gasLimit: hugeGas, maxFeePerGas: hugePrice, gasPrice: 1n }))
      .toBe(hugeGas * hugePrice);
    expect(computeWorstCaseEvmFeeWei({ gasLimit: hugeGas, maxFeePerGas: null, gasPrice: hugePrice }))
      .toBe(hugeGas * hugePrice);
    expect(computeWorstCaseEvmFeeWei({ gasLimit: hugeGas, maxFeePerGas: 0n, gasPrice: hugePrice }))
      .toBe(0n);
    expect(computeActualEvmFeeWei({ gasUsed: 210_000n, effectiveGasPriceWei: hugePrice }))
      .toBe(210_000n * hugePrice);
    expect(computeActualEvmFeeWei({ gasUsed: 0n, effectiveGasPriceWei: hugePrice })).toBe(0n);
  });

  test('fails loudly on missing EVM fee price or invalid gas bounds', () => {
    expect(() => computeWorstCaseEvmFeeWei({ gasLimit: 0n, maxFeePerGas: 1n }))
      .toThrow(WATCHTOWER_SPEND_BUDGET_CODES.gasLimitInvalid);
    expect(() => computeWorstCaseEvmFeeWei({ gasLimit: 100n, maxFeePerGas: null, gasPrice: null }))
      .toThrow(WATCHTOWER_SPEND_BUDGET_CODES.feePriceMissing);
    expect(() => computeWorstCaseEvmFeeWei({ gasLimit: 100n, maxFeePerGas: -1n }))
      .toThrow(WATCHTOWER_SPEND_BUDGET_CODES.amountInvalid);
    expect(() => computeActualEvmFeeWei({ gasUsed: -1n, effectiveGasPriceWei: 1n }))
      .toThrow(WATCHTOWER_SPEND_BUDGET_CODES.gasUsedInvalid);
  });

  test('computes worst-case TRON fee using canonical tronCallCostSun and enforces TRON fee limit', () => {
    const fee = computeWorstCaseTronFeeSun({
      energyLimit: 150_000,
      calldataBytes: 500,
      prices: { energy: 420, bandwidth: 1_000 },
      feeLimitSun: BigInt(TRON_MAX_FEE_LIMIT_SUN),
    });
    // 150_000 * 420 + (500 + 350) * 1_000 = 63_000_000 + 850_000 = 63_850_000 sun
    expect(fee).toBe(63_850_000n);
    expect(() => computeWorstCaseTronFeeSun({
      energyLimit: 100_000,
      calldataBytes: 100,
      prices: { energy: 420, bandwidth: 1_000 },
      feeLimitSun: 41_999_999n,
    })).toThrow(WATCHTOWER_SPEND_BUDGET_CODES.tronFeeLimitExceeded);
    expect(() => computeWorstCaseTronFeeSun({
      energyLimit: 100_000,
      calldataBytes: 100,
      prices: { energy: 420, bandwidth: 1_000 },
      feeLimitSun: BigInt(TRON_MAX_FEE_LIMIT_SUN) + 1n,
    })).toThrow(WATCHTOWER_SPEND_BUDGET_CODES.tronFeeInputInvalid);
  });

  test('enforces exponential revert backoff and max-revert ceiling', () => {
    expect(computeRevertBackoffMs(0)).toBe(0);
    expect(computeRevertBackoffMs(1)).toBe(30_000);
    expect(computeRevertBackoffMs(2)).toBe(60_000);
    expect(computeRevertBackoffMs(3)).toBe(120_000);
    expect(computeRevertBackoffMs(4)).toBe(240_000);
    expect(computeRevertBackoffMs(5)).toBe(300_000);
    expect(computeRevertBackoffMs(9)).toBe(300_000);

    expect(evaluateRevertCeiling({ revertCount: 0, maxReverts: 3, lastRevertAtMs: 0, nowMs: 100 }))
      .toEqual({ allowed: true });
    expect(evaluateRevertCeiling({ revertCount: 1, maxReverts: 3, lastRevertAtMs: 100_000, nowMs: 129_999 }))
      .toEqual({
        allowed: false,
        code: WATCHTOWER_SPEND_BUDGET_CODES.revertBackoffActive,
        revertCount: 1,
        maxReverts: 3,
        retryAfterMs: 1,
        nextAllowedAtMs: 130_000,
      });
    expect(evaluateRevertCeiling({ revertCount: 1, maxReverts: 3, lastRevertAtMs: 100_000, nowMs: 130_000 }))
      .toEqual({ allowed: true });
    expect(evaluateRevertCeiling({ revertCount: 1, maxReverts: 3, lastRevertAtMs: 100_000, nowMs: 90_000 }))
      .toEqual({
        allowed: false,
        code: WATCHTOWER_SPEND_BUDGET_CODES.revertBackoffActive,
        revertCount: 1,
        maxReverts: 3,
        retryAfterMs: 40_000,
        nextAllowedAtMs: 130_000,
      });
    expect(evaluateRevertCeiling({ revertCount: 3, maxReverts: 3, lastRevertAtMs: 100_000, nowMs: 999_999_999 }))
      .toEqual({
        allowed: false,
        code: WATCHTOWER_SPEND_BUDGET_CODES.revertCeilingReached,
        revertCount: 3,
        maxReverts: 3,
      });
  });
});

describe('Watchtower spend budget ledger lifecycle on real LevelDB', () => {
  test('reserve -> attachTxHash -> commit refunds unused wei and persists with sync=true', async () => {
    const { db, dbPath, syncCalls } = await openLevelDb();
    try {
      const ledger = createWatchtowerSpendBudgetLedger({
        db,
        runSerialized: createSerialLock(),
        config: makeConfig(),
        now: () => DAY_1_BEFORE_MIDNIGHT,
      });

      const reserved = await ledger.reserve({
        reservationId: 'res-1',
        chainId: 1,
        actionKind: 'counter_dispute_only',
        estimatedFeeWei: 15_000_000_000_000_000n,
        lookupKey: LOOKUP_KEY_1,
      });
      expect(reserved.ok).toBe(true);
      if (!reserved.ok) throw new Error('expected ok');
      expect(reserved.utcDay).toBe('2026-12-25');
      expect(reserved.snapshot.reservedWei).toBe(15_000_000_000_000_000n);
      expect(reserved.snapshot.spentWei).toBe(0n);
      expect(reserved.snapshot.remainingWei).toBe(35_000_000_000_000_000n);

      const attached = await ledger.attachTxHash({
        reservationId: 'res-1',
        chainId: 1,
        utcDay: reserved.utcDay,
        txHash: TX_HASH_1,
      });
      expect(attached.changed).toBe(true);
      expect(attached.reservation.txHash).toBe(TX_HASH_1);

      const idempotentAttach = await ledger.attachTxHash({
        reservationId: 'res-1',
        chainId: 1,
        utcDay: reserved.utcDay,
        txHash: TX_HASH_1,
      });
      expect(idempotentAttach.changed).toBe(false);

      await expect(ledger.attachTxHash({
        reservationId: 'res-1',
        chainId: 1,
        utcDay: reserved.utcDay,
        txHash: TX_HASH_2,
      })).rejects.toThrow(WATCHTOWER_SPEND_BUDGET_CODES.txHashInvalid);

      const committed = await ledger.commit({
        reservationId: 'res-1',
        chainId: 1,
        utcDay: reserved.utcDay,
        actualFeeWei: 6_250_000_000_000_001n,
        reverted: false,
        txHash: TX_HASH_1,
      });
      expect(committed.refundedWei).toBe(8_749_999_999_999_999n);
      expect(committed.overrunWei).toBe(0n);
      expect(committed.snapshot.spentWei).toBe(6_250_000_000_000_001n);
      expect(committed.snapshot.reservedWei).toBe(0n);
      expect(committed.snapshot.remainingWei).toBe(43_749_999_999_999_999n);
      expect(committed.snapshot.succeededCount).toBe(1);
      expect(committed.snapshot.revertedCount).toBe(0);
      expect(committed.snapshot.activeReservations).toBe(0);
      expect(syncCalls).toEqual([true, true, true]);

      await db.close();

      // Reopen from disk and confirm exact BigInt persistence.
      const reopened = new Level<string, string>(dbPath, { valueEncoding: 'utf8' });
      await reopened.open();
      try {
        const reopenedLedger = createWatchtowerSpendBudgetLedger({
          db: reopened,
          runSerialized: createSerialLock(),
          config: makeConfig(),
          now: () => DAY_1_BEFORE_MIDNIGHT,
        });
        const snap = await reopenedLedger.getDaySnapshot(1);
        expect(snap.spentWei).toBe(6_250_000_000_000_001n);
        expect(snap.reservedWei).toBe(0n);
        expect(snap.remainingWei).toBe(43_749_999_999_999_999n);
        expect(toBudgetHealthJson(snap)).toEqual({
          chainId: 1,
          utcDay: '2026-12-25',
          configured: true,
          dailyBudgetWei: '50000000000000000',
          maxTxFeeWei: '20000000000000000',
          spentWei: '6250000000000001',
          reservedWei: '0',
          overrunWei: '0',
          remainingWei: '43749999999999999',
          exhausted: false,
          succeededCount: 1,
          revertedCount: 0,
          refundedCount: 0,
          activeReservations: 0,
          indeterminateReservations: 0,
        });
      } finally {
        await closeIfOpen(reopened);
      }
    } finally {
      await closeIfOpen(db);
    }
  });

  test('failed pre-send refund leaks zero budget and frees capacity immediately', async () => {
    const { db } = await openLevelDb();
    try {
      const ledger = createWatchtowerSpendBudgetLedger({
        db,
        runSerialized: createSerialLock(),
        config: makeConfig({
          dailyBudgetByChain: new Map([[1, 100n]]),
          maxTxFeeByChain: new Map([[1, 100n]]),
        }),
        now: () => DAY_1_BEFORE_MIDNIGHT,
      });

      const first = await ledger.reserve({
        reservationId: 'pre-send-fail',
        chainId: 1,
        actionKind: 'payment_reveal',
        estimatedFeeWei: 100n,
      });
      expect(first.ok).toBe(true);
      if (!first.ok) throw new Error('expected ok');
      expect(first.snapshot.exhausted).toBe(true);

      const denied = await ledger.reserve({
        reservationId: 'while-full',
        chainId: 1,
        actionKind: 'payment_reveal',
        estimatedFeeWei: 1n,
      });
      expect(denied).toEqual({
        ok: false,
        code: WATCHTOWER_SPEND_BUDGET_CODES.dailyBudgetExceeded,
        chainId: 1,
        utcDay: '2026-12-25',
        estimatedFeeWei: 1n,
        dailyBudgetWei: 100n,
        spentWei: 0n,
        reservedWei: 100n,
        remainingWei: 0n,
      });

      const refunded = await ledger.refund({
        reservationId: 'pre-send-fail',
        chainId: 1,
        utcDay: first.utcDay,
        reason: 'static_call_reverted',
      });
      expect(refunded.refundedWei).toBe(100n);
      expect(refunded.snapshot.spentWei).toBe(0n);
      expect(refunded.snapshot.reservedWei).toBe(0n);
      expect(refunded.snapshot.remainingWei).toBe(100n);
      expect(refunded.snapshot.refundedCount).toBe(1);
      expect(refunded.snapshot.exhausted).toBe(false);

      const retried = await ledger.reserve({
        reservationId: 'retry-after-refund',
        chainId: 1,
        actionKind: 'payment_reveal',
        estimatedFeeWei: 100n,
      });
      expect(retried.ok).toBe(true);
    } finally {
      await closeIfOpen(db);
    }
  });

  test('fails closed on unconfigured chain, maxTxFee exceedance, and zero daily budget', async () => {
    const { db } = await openLevelDb();
    try {
      const ledger = createWatchtowerSpendBudgetLedger({
        db,
        runSerialized: createSerialLock(),
        config: makeConfig({
          dailyBudgetByChain: new Map([[1, 100n], [10, 0n]]),
          maxTxFeeByChain: new Map([[1, 40n]]),
        }),
        now: () => DAY_1_BEFORE_MIDNIGHT,
      });

      const unconfigured = await ledger.reserve({
        reservationId: 'unknown-chain',
        chainId: 999,
        actionKind: 'counter_dispute_only',
        estimatedFeeWei: 1n,
      });
      expect(unconfigured).toEqual({
        ok: false,
        code: WATCHTOWER_SPEND_BUDGET_CODES.dailyBudgetNotConfigured,
        chainId: 999,
        utcDay: '2026-12-25',
        estimatedFeeWei: 1n,
      });

      const tooLarge = await ledger.reserve({
        reservationId: 'too-large',
        chainId: 1,
        actionKind: 'counter_dispute_only',
        estimatedFeeWei: 41n,
      });
      expect(tooLarge).toEqual({
        ok: false,
        code: WATCHTOWER_SPEND_BUDGET_CODES.maxTxFeeExceeded,
        chainId: 1,
        utcDay: '2026-12-25',
        estimatedFeeWei: 41n,
        maxTxFeeWei: 40n,
      });

      const frozen = await ledger.reserve({
        reservationId: 'frozen-chain',
        chainId: 10,
        actionKind: 'counter_dispute_only',
        estimatedFeeWei: 1n,
      });
      expect(frozen).toEqual({
        ok: false,
        code: WATCHTOWER_SPEND_BUDGET_CODES.dailyBudgetExceeded,
        chainId: 10,
        utcDay: '2026-12-25',
        estimatedFeeWei: 1n,
        dailyBudgetWei: 0n,
        spentWei: 0n,
        reservedWei: 0n,
        remainingWei: 0n,
      });
      const zeroFeeAllowed = await ledger.reserve({
        reservationId: 'frozen-chain-zero-fee',
        chainId: 10,
        actionKind: 'counter_dispute_only',
        estimatedFeeWei: 0n,
      });
      expect(zeroFeeAllowed.ok).toBe(true);
      expect((await ledger.getDaySnapshot(999)).exhausted).toBe(true);
      expect((await ledger.getDaySnapshot(10)).exhausted).toBe(true);
    } finally {
      await closeIfOpen(db);
    }
  });

  test('indeterminate timeout keeps full reserve; cross-midnight commit settles original UTC day', async () => {
    const { db } = await openLevelDb();
    try {
      let currentMs = DAY_1_BEFORE_MIDNIGHT;
      const ledger = createWatchtowerSpendBudgetLedger({
        db,
        runSerialized: createSerialLock(),
        config: makeConfig({
          dailyBudgetByChain: new Map([[1, 100n], [728126428, 5_000_000_000n]]),
          maxTxFeeByChain: new Map([[1, 100n], [728126428, 2_000_000_000n]]),
        }),
        now: () => currentMs,
      });

      const reserved = await ledger.reserve({
        reservationId: 'cross-midnight',
        chainId: 1,
        actionKind: 'counter_dispute_only',
        estimatedFeeWei: 70n,
      });
      expect(reserved.ok).toBe(true);
      if (!reserved.ok) throw new Error('expected ok');
      expect(reserved.utcDay).toBe('2026-12-25');

      currentMs = DAY_2_AFTER_MIDNIGHT;
      const indeterminate = await ledger.markIndeterminate({
        reservationId: 'cross-midnight',
        chainId: 1,
        utcDay: reserved.utcDay,
        txHash: TX_HASH_1,
        reason: 'tx_wait_timeout',
      });
      expect(indeterminate.reservation.state).toBe('indeterminate');
      expect(indeterminate.snapshot.reservedWei).toBe(70n);
      expect(indeterminate.snapshot.spentWei).toBe(0n);
      expect(indeterminate.snapshot.indeterminateReservations).toBe(1);

      // Re-marking indeterminate updates reason without double-counting the reserve.
      const reMarked = await ledger.markIndeterminate({
        reservationId: 'cross-midnight',
        chainId: 1,
        utcDay: reserved.utcDay,
        reason: 'still_pending_after_probe',
      });
      expect(reMarked.snapshot.reservedWei).toBe(70n);
      expect(reMarked.reservation.txHash).toBe(TX_HASH_1);

      // Day 2 rolls over with a clean 100n budget while Day 1 still holds its 70n reserve.
      const day2Fresh = await ledger.reserve({
        reservationId: 'day-2-tx',
        chainId: 1,
        actionKind: 'payment_reveal',
        estimatedFeeWei: 60n,
      });
      expect(day2Fresh.ok).toBe(true);
      if (!day2Fresh.ok) throw new Error('expected ok');
      expect(day2Fresh.utcDay).toBe('2026-12-26');
      expect(day2Fresh.snapshot.reservedWei).toBe(60n);

      // Day 1 tx eventually reverts on chain with actual gas overrun (85n > 70n reserved).
      const committed = await ledger.commit({
        reservationId: 'cross-midnight',
        chainId: 1,
        utcDay: '2026-12-25',
        actualFeeWei: 85n,
        reverted: true,
        txHash: TX_HASH_1,
      });
      expect(committed.overrunWei).toBe(15n);
      expect(committed.refundedWei).toBe(0n);
      expect(committed.snapshot.spentWei).toBe(85n);
      expect(committed.snapshot.overrunWei).toBe(15n);
      expect(committed.snapshot.reservedWei).toBe(0n);
      expect(committed.snapshot.revertedCount).toBe(1);
      expect(committed.snapshot.remainingWei).toBe(15n);

      // Day 2 balance is untouched by Day 1 settlement.
      const day2Snapshot = await ledger.getDaySnapshot(1);
      expect(day2Snapshot.spentWei).toBe(0n);
      expect(day2Snapshot.reservedWei).toBe(60n);

      const health = await ledger.getHealthSnapshots([1, 728126428]);
      expect(health.map(entry => entry.chainId)).toEqual([1, 728126428]);
      expect(health[0]?.reservedWei).toBe('60');
      expect(health[1]?.remainingWei).toBe('5000000000');

      const days = await ledger.listChainBudgetDays(1);
      expect(days.map(day => day.utcDay)).toEqual(['2026-12-25', '2026-12-26']);
    } finally {
      await closeIfOpen(db);
    }
  });

  test('serializes concurrent reservations so combined spend can never exceed dailyBudget', async () => {
    const { db } = await openLevelDb();
    try {
      const ledger = createWatchtowerSpendBudgetLedger({
        db,
        runSerialized: createSerialLock(),
        config: makeConfig({
          dailyBudgetByChain: new Map([[1, 100n]]),
          maxTxFeeByChain: new Map([[1, 40n]]),
        }),
        now: () => DAY_1_BEFORE_MIDNIGHT,
      });

      const results = await Promise.all(
        Array.from({ length: 10 }, (_, index) => ledger.reserve({
          reservationId: `concurrent-${index}`,
          chainId: 1,
          actionKind: index % 2 === 0 ? 'counter_dispute_only' : 'payment_reveal',
          estimatedFeeWei: 40n,
        })),
      );
      const allowed = results.filter(result => result.ok);
      const denied = results.filter(result => !result.ok);
      expect(allowed).toHaveLength(2);
      expect(denied).toHaveLength(8);
      for (const entry of denied) {
        expect(entry.code).toBe(WATCHTOWER_SPEND_BUDGET_CODES.dailyBudgetExceeded);
      }
      const snap = await ledger.getDaySnapshot(1);
      expect(snap.reservedWei).toBe(80n);
      expect(snap.remainingWei).toBe(20n);
      expect(snap.activeReservations).toBe(2);
    } finally {
      await closeIfOpen(db);
    }
  });

  test('rejects duplicate reservationId and missing commit/refund loudly', async () => {
    const { db } = await openLevelDb();
    try {
      const ledger = createWatchtowerSpendBudgetLedger({
        db,
        runSerialized: createSerialLock(),
        config: makeConfig(),
        now: () => DAY_1_BEFORE_MIDNIGHT,
      });
      await ledger.reserve({
        reservationId: 'dup-id',
        chainId: 1,
        actionKind: 'counter_dispute_only',
        estimatedFeeWei: 10n,
      });
      await expect(ledger.reserve({
        reservationId: 'dup-id',
        chainId: 1,
        actionKind: 'counter_dispute_only',
        estimatedFeeWei: 10n,
      })).rejects.toThrow(WATCHTOWER_SPEND_BUDGET_CODES.reservationExists);

      await expect(ledger.commit({
        reservationId: 'missing-id',
        chainId: 1,
        utcDay: '2026-12-25',
        actualFeeWei: 1n,
        reverted: false,
      })).rejects.toThrow(WATCHTOWER_SPEND_BUDGET_CODES.reservationNotFound);

      await expect(ledger.refund({
        reservationId: 'missing-id',
        chainId: 1,
        utcDay: '2026-12-25',
        reason: 'not_sent',
      })).rejects.toThrow(WATCHTOWER_SPEND_BUDGET_CODES.reservationNotFound);
    } finally {
      await closeIfOpen(db);
    }
  });

  test('fails closed on corrupt LevelDB records, unknown fields, and broken sum invariants', async () => {
    const empty = emptyBudgetDayRecord(1, '2026-12-25');
    const encoded = encodeBudgetDayRecord(empty);
    expect(decodeBudgetDayRecord(encoded, 1, '2026-12-25')).toEqual(empty);

    expect(() => decodeBudgetDayRecord('{}', 1, '2026-12-25'))
      .toThrow(WATCHTOWER_SPEND_BUDGET_CODES.ledgerCorrupt);
    expect(() => decodeBudgetDayRecord(encoded, 2, '2026-12-25'))
      .toThrow(WATCHTOWER_SPEND_BUDGET_CODES.ledgerCorrupt);
    expect(() => decodeBudgetDayRecord(patchEncoded(encoded, { unexpected: true }), 1, '2026-12-25'))
      .toThrow(WATCHTOWER_SPEND_BUDGET_CODES.ledgerCorrupt);
    expect(() => decodeBudgetDayRecord(patchEncoded(encoded, { reservedWei: '10' }), 1, '2026-12-25'))
      .toThrow(WATCHTOWER_SPEND_BUDGET_CODES.ledgerCorrupt);
    expect(() => decodeBudgetDayRecord(patchEncoded(encoded, { spentWei: '5', overrunWei: '6' }), 1, '2026-12-25'))
      .toThrow(WATCHTOWER_SPEND_BUDGET_CODES.ledgerCorrupt);
    expect(() => decodeBudgetDayRecord(patchEncoded(encoded, {
      reservedWei: '10',
      reservations: [{
        id: 'bad-kind',
        actionKind: 'start_dispute',
        state: 'reserved',
        reservedFeeWei: '10',
        createdAtMs: DAY_1_BEFORE_MIDNIGHT,
        updatedAtMs: DAY_1_BEFORE_MIDNIGHT,
      }],
    }), 1, '2026-12-25')).toThrow(WATCHTOWER_SPEND_BUDGET_CODES.ledgerCorrupt);
    expect(() => decodeBudgetDayRecord(patchEncoded(encoded, {
      reservedWei: '10',
      reservations: [{
        id: 'wrong-day',
        actionKind: 'counter_dispute_only',
        state: 'reserved',
        reservedFeeWei: '10',
        createdAtMs: DAY_2_AFTER_MIDNIGHT,
        updatedAtMs: DAY_2_AFTER_MIDNIGHT,
      }],
    }), 1, '2026-12-25')).toThrow(WATCHTOWER_SPEND_BUDGET_CODES.ledgerCorrupt);

    // Pure prepare helpers support atomic LevelDB batching and enforce invariants.
    const config = makeConfig({ dailyBudgetByChain: new Map([[1, 100n]]), maxTxFeeByChain: new Map([[1, 100n]]) });
    const res = prepareBudgetReserve(undefined, config, {
      reservationId: 'batch-1',
      chainId: 1,
      actionKind: 'counter_dispute_only',
      estimatedFeeWei: 50n,
    }, DAY_1_BEFORE_MIDNIGHT);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected ok');
    const commit = prepareBudgetCommit(res.putOp.value, config, {
      reservationId: 'batch-1',
      chainId: 1,
      utcDay: res.utcDay,
      actualFeeWei: 20n,
      reverted: false,
    }, DAY_1_BEFORE_MIDNIGHT + 1000);
    expect(commit.refundedWei).toBe(30n);
    const refund = prepareBudgetRefund(res.putOp.value, config, {
      reservationId: 'batch-1',
      chainId: 1,
      utcDay: res.utcDay,
      reason: 'preflight_failed',
    }, DAY_1_BEFORE_MIDNIGHT + 1000);
    expect(refund.refundedWei).toBe(50n);

    // Minimal WatchtowerBudgetDb without iterator fails loudly on listChainBudgetDays.
    const minimalDb: WatchtowerBudgetDb = {
      get: async () => undefined,
      put: async () => undefined,
    };
    const minimalLedger = createWatchtowerSpendBudgetLedger({
      db: minimalDb,
      runSerialized: createSerialLock(),
      config,
    });
    await expect(minimalLedger.listChainBudgetDays(1))
      .rejects.toThrow(WATCHTOWER_SPEND_BUDGET_CODES.iteratorUnavailable);
  });

  test('rejects invalid input identifiers and non-canonical txHash/lookupKey casing', async () => {
    const { db } = await openLevelDb();
    try {
      const ledger = createWatchtowerSpendBudgetLedger({
        db,
        runSerialized: createSerialLock(),
        config: makeConfig(),
        now: () => DAY_1_BEFORE_MIDNIGHT,
      });
      await expect(ledger.reserve({
        reservationId: ' padded ',
        chainId: 1,
        actionKind: 'counter_dispute_only',
        estimatedFeeWei: 1n,
      })).rejects.toThrow(WATCHTOWER_SPEND_BUDGET_CODES.reservationIdInvalid);
      await expect(ledger.reserve({
        reservationId: 'upper-hash',
        chainId: 1,
        actionKind: 'counter_dispute_only',
        estimatedFeeWei: 1n,
        txHash: TX_HASH_1.toUpperCase(),
      })).rejects.toThrow(WATCHTOWER_SPEND_BUDGET_CODES.txHashInvalid);
      await expect(ledger.reserve({
        reservationId: 'bad-lookup',
        chainId: 1,
        actionKind: 'counter_dispute_only',
        estimatedFeeWei: 1n,
        lookupKey: '0x1234',
      })).rejects.toThrow(WATCHTOWER_SPEND_BUDGET_CODES.lookupKeyInvalid);
      await expect(Reflect.apply(ledger.reserve, ledger, [{
        reservationId: 'bad-action',
        chainId: 1,
        actionKind: 'start_dispute',
        estimatedFeeWei: 1n,
      }])).rejects.toThrow(WATCHTOWER_SPEND_BUDGET_CODES.actionKindInvalid);
    } finally {
      await closeIfOpen(db);
    }
  });
});
