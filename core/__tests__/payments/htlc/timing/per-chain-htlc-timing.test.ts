import { describe, expect, test } from 'bun:test';
import {
  assertSafeMainnetHtlcTiming,
  HTLC,
  HTLC_ENFORCEMENT_RESERVE_MS,
  MAINNET_HTLC_ENFORCEMENT_RESERVE_MS,
  resolveHtlcTimingProfile,
} from '../../../../config/constants';
import { getIncomingAccountDeadlineViolation } from '../../../../account/consensus/dispute/deadline-policy';
import { maxHtlcHorizonMs } from '../../../../account/htlc-deadline';
import { applyAccountTx } from '../../../../account/tx/apply';
import { resolveRpcFinalityDepth } from '../../../../jurisdiction/adapter/rpc/rpc-finality';
import { entity, makeAccount, makeJurisdiction } from '../../../helpers/cross-j';
import { beginAccountStateDraft } from '../../../../account/state/account-state-draft';
import { createDefaultDelta } from '../../../../account/state/delta';
import type { AccountFrame, AccountTx, HtlcLock } from '../../../../types/account';

describe('per-chain HTLC timing and finality bounds (S2-5)', () => {
  test('retains fast 10s/30s timings on dev chains and undefined unit fixtures', () => {
    expect(resolveHtlcTimingProfile(undefined)).toEqual({
      minTimelockDeltaMs: HTLC.MIN_TIMELOCK_DELTA_MS,
      enforcementReserveMs: HTLC_ENFORCEMENT_RESERVE_MS,
    });
    for (const devChainId of [31_337, 31_338]) {
      expect(resolveHtlcTimingProfile(devChainId)).toEqual({
        minTimelockDeltaMs: 10_000,
        enforcementReserveMs: 30_000,
      });
    }
  });

  test.each([
    { chainId: 1, mode: 'rpc' as const, blockTimeMs: 12_000 },
    { chainId: 42_161, mode: 'rpc' as const, blockTimeMs: 250 },
    { chainId: 10, mode: 'rpc' as const, blockTimeMs: 2_000 },
    { chainId: 137, mode: 'rpc' as const, blockTimeMs: 2_000 },
    { chainId: 56, mode: 'rpc' as const, blockTimeMs: 3_000 },
    { chainId: 728_126_428, mode: 'tron' as const, blockTimeMs: 3_000 },
  ])('mainnet chain $chainId resolves 300s hop / 600s reserve exceeding finality lag', ({ chainId, mode, blockTimeMs }) => {
    const profile = resolveHtlcTimingProfile(chainId);
    expect(profile).toEqual({
      minTimelockDeltaMs: HTLC.MAINNET_MIN_TIMELOCK_DELTA_MS,
      enforcementReserveMs: MAINNET_HTLC_ENFORCEMENT_RESERVE_MS,
    });
    const finalityDelayMs = resolveRpcFinalityDepth({ mode, chainId }, false) * blockTimeMs;
    expect(profile.minTimelockDeltaMs).toBeGreaterThan(finalityDelayMs);
    expect(profile.enforcementReserveMs).toBeGreaterThan(profile.minTimelockDeltaMs);
    expect(() => assertSafeMainnetHtlcTiming(chainId, 10_000, 30_000)).toThrow('HTLC_MAINNET_TIMING_UNSAFE');
    expect(() => assertSafeMainnetHtlcTiming(chainId, profile.minTimelockDeltaMs, profile.enforcementReserveMs)).not.toThrow();
  });

  test('no chain reserve refuses a signed HTLC lock; only its own frame clock does', () => {
    const left = entity('11');
    const right = entity('22');
    const j = makeJurisdiction('anvil', 31_337, '33', '44');
    const account = makeAccount(left, right, j).state;
    const lockId = `0x${'ab'.repeat(32)}`;
    const lock: HtlcLock = {
      lockId,
      hashlock: lockId,
      tokenId: 1,
      amount: 100n,
      timelock: 1_045_000n, // only 45s after entityTimestamp=1_000_000
      revealBeforeHeight: 100,
      senderIsLeft: false,
      createdHeight: 1,
      createdTimestamp: 1_000_000,
    };
    const accountTxs: AccountFrame['accountTxs'] = [{
      type: 'htlc_lock',
      data: {
        lockId: lock.lockId,
        hashlock: lock.hashlock,
        tokenId: lock.tokenId,
        amount: lock.amount,
        timelock: lock.timelock,
        revealBeforeHeight: lock.revealBeforeHeight,
        envelope: '0x1234',
      },
    }];
    const frame: AccountFrame = {
      height: 1,
      timestamp: 1_000_000,
      jHeight: 10,
      accountTxs,
      previousStateHash: account.stateHash,
      stateHash: entity('cc'),
    };

    const baseContext = {
      entityTimestamp: 1_000_000,
      finalizedJHeight: 10,
      owningEntityIsHub: false,
      verifyHanko: async () => ({ valid: true, entityId: account.leftEntity }),
    };

    // 45s is inside the mainnet reserve (600s). The receiver still ACKs it and
    // cancels without a reveal; refusing the frame would freeze the Account.
    for (const chainId of [31_337, 1]) {
      for (const entityTimestamp of [1_000_000, 1_045_000, 9_000_000]) {
        expect(getIncomingAccountDeadlineViolation(account, frame, true, {
          ...baseContext, chainId, entityTimestamp, finalizedJHeight: 500,
        })).toBeUndefined();
      }
      const expired = { ...frame, timestamp: 1_045_000 };
      expect(getIncomingAccountDeadlineViolation(account, expired, true, { ...baseContext, chainId })).toMatchObject({
        disposition: 'reject', reason: expect.stringContaining('HTLC_LOCK_FRAME_CLOCK_EXPIRED'),
      });
    }
  });

  test('htlc_lock enforces chain-specific maxHtlcHorizonMs (mainnet allows mainnet hop ladder, simnet rejects it)', async () => {
    const left = entity('11');
    const right = entity('22');
    const makeFundedAccount = (chainId: number) => {
      const account = makeAccount(left, right, makeJurisdiction(`chain-${chainId}`, chainId, '33', '44'));
      account.state.deltas = account.state.deltas.updated(1, {
        ...createDefaultDelta(1),
        collateral: 1_000n,
        leftCreditLimit: 1_000n,
        rightCreditLimit: 1_000n,
      });
      return beginAccountStateDraft(account).draft;
    };
    const nowMs = 1_000_000;
    const lockId = `0x${'cd'.repeat(32)}`;
    const makeLockTx = (timelock: bigint): AccountTx => ({
      type: 'htlc_lock',
      data: {
        lockId,
        hashlock: lockId,
        tokenId: 1,
        amount: 50n,
        timelock,
        revealBeforeHeight: 100,
      },
    });
    const simnetMax = BigInt(nowMs + maxHtlcHorizonMs(31_337));
    const mainnetMax = BigInt(nowMs + maxHtlcHorizonMs(1));
    expect(mainnetMax).toBeGreaterThan(simnetMax);

    // Midpoint timelock between simnet max and mainnet max succeeds on mainnet, rejects on simnet.
    const midpointTimelock = simnetMax + 1_000n;
    expect(midpointTimelock).toBeLessThanOrEqual(mainnetMax);

    const mainnetAccepted = await applyAccountTx(
      makeFundedAccount(1),
      makeLockTx(midpointTimelock),
      true,
      nowMs,
      10,
    );
    expect(mainnetAccepted.ok).toBe(true);

    const simnetRejected = await applyAccountTx(
      makeFundedAccount(31_337),
      makeLockTx(midpointTimelock),
      true,
      nowMs,
      10,
    );
    expect(simnetRejected.ok).toBe(false);
    if (!simnetRejected.ok) {
      expect(simnetRejected.rejection.message).toContain(`exceeds maximum ${simnetMax}`);
    }

    // Beyond mainnet max also rejects on mainnet.
    const mainnetOverflow = await applyAccountTx(
      makeFundedAccount(1),
      makeLockTx(mainnetMax + 1n),
      true,
      nowMs,
      10,
    );
    expect(mainnetOverflow.ok).toBe(false);
    if (!mainnetOverflow.ok) {
      expect(mainnetOverflow.rejection.message).toContain(`exceeds maximum ${mainnetMax}`);
    }
  });
});
