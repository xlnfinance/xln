import { describe, expect, test } from 'bun:test';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import type { AccountState } from '@xln/core/node/api/public/runtime-module';
import type { RuntimeAdapter } from '@xln/core/node/api/runtime-adapter/types';
import type { LendingBankTerms } from '@xln/core/types/finance/lending';
import { requestCreditFacility } from '../credit-officer/request';
import {
  hasBorrowingFacility,
  submitLendingOrder,
  type LendingAppSnapshot,
  type LendingSubmitDeps,
  type LendingSubmitParams,
} from './lending-submit';
import { borrowRateCeiling, bpsFromPercent, loanInterestCover, ownMoney, previewSavingsRisk, type LendingLoan } from './lending';

const SHARED_DEPOSITORY = '0x9fe46736679d2d9a65f0992f2272de9f3c7fa6e0';
const ENTITY_ID = '0x0000000000000000000000000000000000000000000000000000000000000001';
const SIGNER_ID = '0x1111111111111111111111111111111111111111';
const HUB_ID = '0x0000000000000000000000000000000000000000000000000000000000000002';

function makeFixture(chainId = 31337) {
  const adapterA = { runtimeId: 'runtime-a' } as unknown as RuntimeAdapter;
  const adapterB = { runtimeId: 'runtime-b' } as unknown as RuntimeAdapter;
  let activeAdapter: RuntimeAdapter | null = adapterA;
  let apiBase = 'http://127.0.0.1:8080';
  let appState: LendingAppSnapshot = {
    activeEntityId: ENTITY_ID,
    externalWallet: { depository: SHARED_DEPOSITORY, chainId },
    tokenCatalog: [{ tokenId: 1 as never, symbol: 'USDC', name: 'USD Coin', decimals: asTokenDecimals(6) }],
  };
  let liveAccount: AccountState = {
    domain: { chainId, depositoryAddress: SHARED_DEPOSITORY },
    jNonce: 0,
  } as unknown as AccountState;
  const bankTerms: LendingBankTerms = {
    chainId,
    depositoryAddress: SHARED_DEPOSITORY,
    tokenId: 1,
    termId: '1d',
    savingsInterestBps: 100,
    loanInterestBps: 200,
    loanLateMs: 3_600_000,
    expiresAt: 2_000_000,
  };
  const sendCalls: Array<{ entityId: string; signerId: string; expectedAdapter?: RuntimeAdapter | undefined }> = [];
  let fetchCount = 0;
  let readAccountCount = 0;

  const deps: LendingSubmitDeps = {
    getAdapter: () => activeAdapter,
    getAppState: () => appState,
    resolveApiBase: () => apiBase,
    readAccountState: async () => {
      readAccountCount += 1;
      return liveAccount;
    },
    requestCreditFacility: async () => false,
    fetchLendingState: async () => {
      fetchCount += 1;
      return {
        hubEntityId: HUB_ID,
        savings: [],
        requestId: null,
        loans: [],
        terms: [bankTerms],
        facilities: [],
        bankAheadMs: 0,
        requestStatus: null,
        totalsByToken: [{ tokenId: 1, savingsPrincipalAmount: 0n, loanPrincipalAmount: 0n, activePrincipalAmount: 0n }],
      };
    },
    waitFor: async predicate => {
      await predicate();
    },
    sendEntityTxs: async (entityId, signerId, _txs, options) => {
      sendCalls.push({ entityId, signerId, expectedAdapter: options?.expectedAdapter });
      return { height: 1, commandId: 'cmd-1', accepted: true } as never;
    },
    getJson: async () => ({ success: true }),
    postJson: async () => ({ success: true }),
    now: () => 1_000_000,
  };

  const params: LendingSubmitParams = {
    side: 'borrow',
    entityId: ENTITY_ID,
    signerId: SIGNER_ID,
    hubId: HUB_ID,
    hubDomain: { chainId, depositoryAddress: SHARED_DEPOSITORY },
    hubJNonce: 0,
    tokenId: 1,
    termId: '1d',
    amountText: '5',
    quotedRate: '200',
    meta: { symbol: 'USDC', name: 'USD Coin', decimals: asTokenDecimals(6), color: '#2775ca', verified: true },
    bankTerms,
    state: {
      hubEntityId: HUB_ID,
      savings: [],
      requestId: null,
      loans: [],
      terms: [bankTerms],
      facilities: [],
      bankAheadMs: 0,
      requestStatus: null,
      totalsByToken: [{ tokenId: 1, savingsPrincipalAmount: 0n, loanPrincipalAmount: 0n, activePrincipalAmount: 0n }],
    },
    coSigned: false,
    onCreditDecision: () => {},
  };

  return {
    adapterA,
    adapterB,
    deps,
    params,
    sendCalls,
    counts: () => ({ fetchCount, readAccountCount }),
    setAdapter: (next: RuntimeAdapter | null) => {
      activeAdapter = next;
    },
    setApiBase: (next: string) => {
      apiBase = next;
    },
    setAppState: (next: LendingAppSnapshot) => {
      appState = next;
    },
    setLiveAccount: (next: AccountState) => {
      liveAccount = next;
    },
  };
}

test('the borrowing preview and submit use the same current limit, term and account revision', () => {
  const { params } = makeFixture(31337);
  if (!params.state) throw new Error('Missing lending fixture');
  const facility = {
    ...params.hubDomain,
    borrowerEntityId: params.entityId,
    tokenId: params.tokenId,
    termId: params.termId,
    jNonce: params.hubJNonce,
    expiresAt: 10_000,
    maxPrincipal: 5_000_000n,
  };
  const state = { ...params.state, facilities: [facility] };
  expect(hasBorrowingFacility(state, params, 5_000_000n, 9_999)).toBe(true);
  expect(hasBorrowingFacility(state, params, 5_000_001n, 9_999)).toBe(false);
  expect(hasBorrowingFacility(state, params, 1n, 10_000)).toBe(false);
  // A withdrawal by agreement keeps the approval; only a dispute ends it.
  expect(hasBorrowingFacility(state, { ...params, hubJNonce: 1 }, 1n, 9_999)).toBe(true);
  expect(hasBorrowingFacility(state, { ...params, hubJNonce: 2 ** 40 }, 1n, 9_999)).toBe(false);
  expect(hasBorrowingFacility(state, { ...params, termId: '1m' }, 1n, 9_999)).toBe(false);
  expect(hasBorrowingFacility(params.state, params, 1n, 9_999)).toBe(false);
  // An open loan is drawn from the same approval, so only the rest is left for a new one, as the bank counts it.
  const loan = {
    borrowerEntityId: params.entityId, tokenId: params.tokenId, termId: params.termId, principalAmount: 2_000_000n, status: 'active',
  } as LendingLoan;
  const beside = (change: Partial<LendingLoan>, amount: bigint) =>
    hasBorrowingFacility({ ...state, loans: [{ ...loan, ...change }] }, params, amount, 9_999);
  expect(beside({}, 3_000_000n)).toBe(true);
  expect(beside({}, 3_000_001n)).toBe(false);
  const notDrawn: Array<Partial<LendingLoan>> = [{ status: 'repaid' }, { status: 'disputed' }, { termId: '1m' }, { tokenId: 2 }];
  for (const change of notDrawn) expect(beside(change, 5_000_000n)).toBe(true);
});

test('only own money can be saved: the credit of the bank is not offered and is refused', () => {
  expect(ownMoney({ outCapacity: 150_000_000n, outOwnCredit: 50_000_000n })).toBe(100_000_000n);
  expect(ownMoney({ outCapacity: 20_000_000n, outOwnCredit: 50_000_000n })).toBe(0n);
  const risk = { left: 0n, right: 0n, leftLimit: 0n, rightLimit: 0n, leftCouponCapacity: 0n, rightCouponCapacity: 0n };
  const hub = { doc: { lendingRisk: new Map([[1, risk]]) }, isLeft: true };
  const preview = (amount: string) => previewSavingsRisk(hub, 1, amount, '0', asTokenDecimals(6), 100_000_000n);
  expect(preview('100')).toMatchObject({ ok: true });
  expect(preview('100.01')).toMatchObject({ ok: false, error: expect.stringContaining('only your own money: 100.00') });
  // Half a cent is not rounded up into money that is not there.
  expect(previewSavingsRisk(hub, 1, '100.01', '0', asTokenDecimals(6), 100_005_000n)).toMatchObject({
    ok: false, error: expect.stringContaining('only your own money: 100.00'),
  });
});

test('the bank types percent as the borrower does, and an empty or doubtful rate signs nothing', () => {
  expect(['1', '2.5', '2,5', '0', '0.01', '100'].map(bpsFromPercent)).toEqual([100, 250, 250, 0, 1, 10_000]);
  for (const text of ['', ' ', '.', 'invalid', '-1', '0.001', '100.01', '1e1']) {
    expect(() => bpsFromPercent(text)).toThrow('Enter the rate in percent');
  }
});

test('a borrower ceiling distinguishes an untouched field, unfinished edits and an explicit zero', () => {
  expect(borrowRateCeiling(undefined)).toBeNull();
  for (const text of ['', ' ', '.', ',', '2.', '2,', '100.01', '101', '1e1', '-1', '0.001']) {
    expect(borrowRateCeiling(text)).toMatchObject({ ok: false, error: expect.stringContaining('Enter the rate in percent') });
  }
  for (const [text, bps] of [['0', 0], ['0,00', 0], ['2.25', 225], ['100', 10_000], ['100.00', 10_000]] as const) {
    expect(borrowRateCeiling(text)).toEqual({ ok: true, bps });
  }
});

test('a loan names the own money that its largest interest still needs', () => {
  const risk = { left: 0n, right: 0n, leftLimit: 0n, rightLimit: 0n, leftCouponCapacity: 100_000_000n, rightCouponCapacity: 7n };
  const doc = { lendingRisk: new Map([[1, risk]]) };
  // 2% for one day, then half a day of late interest: 3% of 4,000 USDC.
  const bank = { tokenId: 1, termId: '1d' as const, loanInterestBps: 200, loanLateMs: 43_200_000 };
  expect(loanInterestCover({ doc, isLeft: true }, bank, 4_000_000_000n)).toEqual({ interest: 120_000_000n, missing: 20_000_000n });
  expect(loanInterestCover({ doc, isLeft: true }, bank, 3_000_000_000n)).toEqual({ interest: 90_000_000n, missing: 0n });
  expect(loanInterestCover({ doc, isLeft: false }, bank, 3_000_000_000n).missing).toBe(89_999_993n);
  expect(loanInterestCover({ doc: { lendingRisk: new Map() }, isLeft: true }, bank, 1_000_000n).missing).toBe(30_000n);
  expect(loanInterestCover({ doc: { lendingRisk: new Map() }, isLeft: true }, { ...bank, loanInterestBps: 0 }, 1_000_000n).missing).toBe(0n);
});

test('a deposit is saved only when the bank lists it, and a refused one names the reason', async () => {
  const deposit = async (looks: Array<{ pending?: boolean; listed?: boolean; rate?: number; down?: boolean }>, coSigned = false) => {
    const fx = makeFixture();
    let look = 0;
    const seen = () => looks[Math.min(look, looks.length - 1)] ?? {};
    let positionId = '';
    Object.assign(fx.adapterA, {
      currentHeight: 2,
      read: async () => ({ pendingFrame: seen().pending ? {} : undefined, mempoolCount: 0 }),
    });
    fx.deps.sendEntityTxs = async (_entityId, _signerId, [tx]) => {
      if (tx?.type !== 'lendingOffer') throw new Error('Expected a deposit');
      positionId = tx.data.positionId;
      return { height: 1 };
    };
    const bank = fx.params.state;
    if (!bank) throw new Error('Missing lending fixture');
    fx.deps.fetchLendingState = async () => {
      if (seen().down) throw new Error('HTTP 503');
      return {
        ...bank,
        terms: [{ ...fx.params.bankTerms, savingsInterestBps: seen().rate ?? 100 }],
        savings: seen().listed ? [{ positionId } as unknown as (typeof bank.savings)[number]] : [],
      };
    };
    fx.deps.now = () => 1_000_000 + look * 3_000;
    fx.deps.waitFor = async predicate => {
      for (; look < 20; look++) if (await predicate()) return;
      throw new Error('TIMEOUT');
    };
    return (await submitLendingOrder({ ...fx.params, side: 'lend', quotedRate: '100', coSigned }, fx.deps)).deposit;
  };
  expect(await deposit([{ pending: true }, { listed: true }])).toEqual({ status: 'saved' });
  expect(await deposit([{ pending: true }, { rate: 50 }])).toEqual({
    status: 'refused',
    reason: 'The hub changed its rate from 1.00% to 0.50%.',
  });
  // A frame that already ran holds nothing yet, an offline bank says nothing, a second director may still sign.
  expect(await deposit([{}, {}, { pending: true }, { listed: true }])).toEqual({ status: 'saved' });
  expect(await deposit([{ down: true }, { listed: true }])).toEqual({ status: 'saved' });
  expect(await deposit([{ down: true }])).toEqual({ status: 'waiting' });
  expect(await deposit([{}], true)).toEqual({ status: 'waiting' });
});

describe('submitLendingOrder cross-runtime and domain guards', () => {
  test('aborts borrow dispatch if Runtime switches across await even when Depository, tokenId and decimals match', async () => {
    const fx = makeFixture(31337);
    const gate = Promise.withResolvers<boolean>();
    fx.deps.requestCreditFacility = () => gate.promise;

    const submission = submitLendingOrder(fx.params, fx.deps);
    await Promise.resolve();

    // User disconnects Runtime A (31337) and connects Runtime B (31338) sharing the exact Depository address.
    fx.setAdapter(fx.adapterB);
    fx.setApiBase('http://127.0.0.1:8080');
    fx.setAppState({
      activeEntityId: ENTITY_ID,
      externalWallet: { depository: SHARED_DEPOSITORY, chainId: 31338 },
      tokenCatalog: fx.deps.getAppState().tokenCatalog,
    });
    gate.resolve(false);

    await expect(submission).rejects.toThrow('Runtime session changed before submission');
    expect(fx.counts()).toEqual({ fetchCount: 0, readAccountCount: 0 });
    expect(fx.sendCalls).toHaveLength(0);
  });

  test('fails closed when externalWallet chainId disagrees with hub domain on shared Depository', async () => {
    const fx = makeFixture(31337);
    fx.setAppState({
      activeEntityId: ENTITY_ID,
      externalWallet: { depository: SHARED_DEPOSITORY, chainId: 31338 },
      tokenCatalog: fx.deps.getAppState().tokenCatalog,
    });

    await expect(submitLendingOrder(fx.params, fx.deps)).rejects.toThrow('Token metadata unavailable from Depository');
    expect(fx.sendCalls).toHaveLength(0);
  });

  test('a dispute before dispatch stops the loan, a withdrawal by agreement does not', async () => {
    const fx = makeFixture(31337);
    const live = (jNonce: number): void => fx.setLiveAccount({
      domain: { chainId: 31337, depositoryAddress: SHARED_DEPOSITORY },
      jNonce,
    } as unknown as AccountState);
    live(2 ** 40);
    await expect(submitLendingOrder(fx.params, fx.deps)).rejects.toThrow('Account domain changed before submission');
    expect(fx.sendCalls).toHaveLength(0);
    live(1);
    await submitLendingOrder(fx.params, fx.deps);
    expect(fx.sendCalls).toHaveLength(1);
  });

  test('fails closed when activeEntityId changes mid-flight', async () => {
    const fx = makeFixture(31337);
    const gate = Promise.withResolvers<boolean>();
    fx.deps.requestCreditFacility = () => gate.promise;

    const submission = submitLendingOrder(fx.params, fx.deps);
    await Promise.resolve();
    fx.setAppState({
      activeEntityId: '0x0000000000000000000000000000000000000009',
      externalWallet: fx.deps.getAppState().externalWallet,
      tokenCatalog: fx.deps.getAppState().tokenCatalog,
    });
    gate.resolve(false);

    await expect(submission).rejects.toThrow('Runtime session changed before submission');
    expect(fx.sendCalls).toHaveLength(0);
  });

  test('captures adapter synchronously before any await so an immediate switch aborts dispatch', async () => {
    const fx = makeFixture(31337);
    const submission = submitLendingOrder(fx.params, fx.deps);
    // Flip adapter synchronously on the next statement before any microtask runs.
    fx.setAdapter(fx.adapterB);

    await expect(submission).rejects.toThrow('Runtime session changed before submission');
    expect(fx.sendCalls).toHaveLength(0);
  });

  test('aborts before POST /api/credit-officer/approve when Runtime switches during proof-of-work', async () => {
    const fx = makeFixture(31337);
    const enteredSolve = Promise.withResolvers<void>();
    const proofGate = Promise.withResolvers<Parameters<NonNullable<LendingSubmitDeps['solveProof']>>[0]>();
    let postCalls = 0;

    fx.deps.requestCreditFacility = requestCreditFacility;
    fx.deps.getJson = async (path: string) => {
      if (path === '/api/credit-officer/status') return { success: true, enabled: true };
      if (path === '/api/credit-officer/challenge') return { success: true, day: '2026-12-07', bits: 4 };
      throw new Error(`UNEXPECTED_GET:${path}`);
    };
    fx.deps.solveProof = async () => {
      enteredSolve.resolve();
      return proofGate.promise;
    };
    fx.deps.postJson = async () => {
      postCalls += 1;
      return { success: true, approved: true };
    };

    const submission = submitLendingOrder(fx.params, fx.deps);
    await enteredSolve.promise;
    fx.setAdapter(fx.adapterB);
    proofGate.resolve({
      hubEntityId: HUB_ID,
      borrowerEntityId: ENTITY_ID,
      tokenId: 1,
      amount: '5000000',
      termId: '1d',
      day: '2026-12-07',
      nonce: '1',
    });

    await expect(submission).rejects.toThrow('Runtime session changed before submission');
    expect(postCalls).toBe(0);
    expect(fx.counts()).toEqual({ fetchCount: 0, readAccountCount: 0 });
    expect(fx.sendCalls).toHaveLength(0);
  });

  test('aborts before borrow dispatch if Runtime switches during waitFor facility commitment after approval', async () => {
    const fx = makeFixture(31337);
    const enteredWait = Promise.withResolvers<void>();
    const waitGate = Promise.withResolvers<void>();
    let postCalls = 0;

    fx.deps.requestCreditFacility = requestCreditFacility;
    fx.deps.getJson = async (path: string) => {
      if (path === '/api/credit-officer/status') return { success: true, enabled: true };
      if (path === '/api/credit-officer/challenge') return { success: true, day: '2026-12-07', bits: 4 };
      throw new Error(`UNEXPECTED_GET:${path}`);
    };
    fx.deps.solveProof = async request => request;
    fx.deps.postJson = async path => {
      postCalls += 1;
      expect(path).toBe('/api/credit-officer/approve');
      return { success: true, approved: true };
    };
    fx.deps.fetchLendingState = async () => {
      enteredWait.resolve();
      await waitGate.promise;
      return {
        hubEntityId: HUB_ID,
        savings: [],
        requestId: null,
        loans: [],
        terms: [fx.params.bankTerms],
        facilities: [],
        bankAheadMs: 0,
        requestStatus: null,
        totalsByToken: [{ tokenId: 1, savingsPrincipalAmount: 0n, loanPrincipalAmount: 0n, activePrincipalAmount: 0n }],
      };
    };

    const submission = submitLendingOrder(fx.params, fx.deps);
    await enteredWait.promise;
    fx.setAdapter(fx.adapterB);
    waitGate.resolve();

    await expect(submission).rejects.toThrow('Runtime session changed before submission');
    expect(postCalls).toBe(1);
    expect(fx.sendCalls).toHaveLength(0);
  });

  test('dispatches borrow with captured expectedAdapter when session, domain, catalog and offer remain current', async () => {
    const fx = makeFixture(31337);
    const result = await submitLendingOrder(fx.params, fx.deps);

    expect(result.tx.type).toBe('lendingBorrow');
    expect(fx.sendCalls).toHaveLength(1);
    expect(fx.sendCalls[0]?.expectedAdapter).toBe(fx.adapterA);
  });

  test('a device whose clock is too far behind the bank is told so before a loan request leaves', async () => {
    const fx = makeFixture(31337);
    const bank = await fx.deps.fetchLendingState({ hubEntityId: HUB_ID, userEntityId: ENTITY_ID, tokenId: 1 });
    fx.deps.fetchLendingState = async () => ({ ...bank, bankAheadMs: 7 * 60_000 });
    await expect(submitLendingOrder(fx.params, fx.deps)).rejects.toThrow('7 minutes behind the hub');
    expect(fx.sendCalls).toHaveLength(0);
    fx.deps.fetchLendingState = async () => ({ ...bank, bankAheadMs: 3 * 60_000 });
    await submitLendingOrder(fx.params, fx.deps);
    expect(fx.sendCalls).toHaveLength(1);
  });
});
