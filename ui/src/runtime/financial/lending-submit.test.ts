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
        requestStatus: null,
        totals: { savingsPrincipal: 0n, loanPrincipal: 0n, activePrincipal: 0n },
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
      requestStatus: null,
      totals: { savingsPrincipal: 0n, loanPrincipal: 0n, activePrincipal: 0n },
    },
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
  expect(hasBorrowingFacility(state, { ...params, hubJNonce: 1 }, 1n, 9_999)).toBe(false);
  expect(hasBorrowingFacility(state, { ...params, termId: '1m' }, 1n, 9_999)).toBe(false);
  expect(hasBorrowingFacility(params.state, params, 1n, 9_999)).toBe(false);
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

  test('fails closed if live account domain or jNonce changes before dispatch', async () => {
    const fx = makeFixture(31337);
    fx.setLiveAccount({
      domain: { chainId: 31337, depositoryAddress: SHARED_DEPOSITORY },
      jNonce: 1,
    } as unknown as AccountState);

    await expect(submitLendingOrder(fx.params, fx.deps)).rejects.toThrow('Account domain changed before submission');
    expect(fx.sendCalls).toHaveLength(0);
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
        requestStatus: null,
        totals: { savingsPrincipal: 0n, loanPrincipal: 0n, activePrincipal: 0n },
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
});
