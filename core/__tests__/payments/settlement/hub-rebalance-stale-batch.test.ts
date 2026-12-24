import { catalogUsdReferenceTokens } from '../../helpers/j-replica';
import { expect, test } from 'bun:test';

import { computeAccountStateRoot } from '../../../account/commitment/state-root';
import { requirePersistentAccountStateMap } from '../../../account/state/persistent-state-map';
import { LIMITS } from '../../../config/constants';
import { computeEntityAccountValueHash } from '../../../entity/consensus/state-root';
import { executeCrontab, initCrontab, SENT_BATCH_STALE_MS } from '../../../entity/scheduler';
import { handleJAbortSentBatch } from '../../../entity/tx/handlers/j-batch/j-abort-sent-batch';
import { handleJBroadcast, nextBroadcast } from '../../../entity/tx/handlers/j-batch/j-broadcast';
import { isExplicitBroadcast } from '../../../entity/tx/handlers/j-batch/automatic-broadcast';
import { UINT256_MAX } from '../../../protocol/boundary/integer-ranges';
import { batchAddExternalTokenToReserve, batchAddReserveToCollateral, batchAddReserveToReserve, createEmptyBatch, initJBatch, type JBatch } from '../../../jurisdiction/machine/batch';
import { collectDueScheduledWakeJobs } from '../../../runtime/mempool/scheduled-wake';
import { getRebalanceAccountIds } from '../../../entity/consensus/account/work-index';
import { PersistentEntityAccountMap } from '../../../entity/state/persistent-account-map';
import { createEmptyEnv } from '../../../runtime';
import type { AccountTxTarget } from '../../../entity/tx/handlers/account/orderbook/queue';
import type { EntityReplica, EntityState, JurisdictionConfig } from '../../../entity/types';
import { installJurisdictions, makeAccount, openWritableEntityAccounts } from '../../helpers/cross-j';

const entityId = `0x${'c5'.repeat(32)}`;
const signerId = `0x${'da'.repeat(20)}`;

const jurisdiction: JurisdictionConfig = {
  name: 'Testnet',
  address: 'http://localhost:8545',
  chainId: 31337,
  depositoryAddress: `0x${'11'.repeat(20)}`,
  entityRegistryAddress: `0x${'22'.repeat(20)}`,
  usdReferenceTokens: catalogUsdReferenceTokens,
};

const makeHubState = (frozenTimestamp: number, lastSubmittedAt: number): EntityState => ({
  entityId,
  height: 0,
  timestamp: frozenTimestamp,
  nonces: new Map(),
  proposals: new Map(),
  config: {
    mode: 'proposer-based',
    validators: [signerId],
    shares: { [signerId]: 1n },
    threshold: 1n,
    jurisdiction,
  },
  reserves: new Map(),
  accounts: PersistentEntityAccountMap.empty(entityId, computeEntityAccountValueHash),
  deferredAccountProposals: new Map(),
  lastFinalizedJHeight: 0,
  profile: { name: 'H1', isHub: true, avatar: '', bio: '', website: '' },
  paybook: { entries: new Map(), feesEarned: 0n },
  swapTradingPairs: [],
  hubRebalanceConfig: {
    matchingStrategy: 'amount',
    policyVersion: 1,
    routingFeePPM: 1,
    baseFee: 0n,
    swapTakerFeeBps: 0,
    disputeAutoFinalizeMode: 'auto',
    minCollateralThreshold: 0n,
    rebalanceLiquidityFeeBps: 1n,
    rebalanceTimeoutMs: 600_000,
  },
  jBatchState: {
    batch: null,
    lastBroadcast: lastSubmittedAt,
    sentBatch: {
      entityNonce: 7,
      lastSubmittedAt,
      submitAttempts: 1,
    },
  },
} as unknown as EntityState);

/**
 * A hub that sent a J-batch which never confirms must eventually abort and
 * requeue it. The crontab runs inside a scheduledWake frame, and every frame
 * sets state.timestamp to its certified frame timestamp before any tx
 * (applyEntityFrame), so the Entity clock advances with each wake. It is also
 * the only clock every validator shares: the Runtime clock differs per
 * replica, so an abort decided on it could diverge (Rust resolve_sent_batch
 * reads the Entity clock too).
 */
// A wallet's batch reverts too: the peer closed the dispute first, or an answer came late. While it counted as in
// flight, nothing else of that wallet could reach the chain, not even the exit that brings the money back.
test.each(['hub', 'wallet'])('a %s aborts an unconfirmed sent batch once its wake frame is past the stale threshold', async role => {
  const submittedAt = 1_000_000;
  const wakeFrameTimestamp = submittedAt + SENT_BATCH_STALE_MS + 5_000;

  const env = createEmptyEnv('hub-rebalance-stale-batch');
  env.scenarioMode = true;
  env.quietRuntimeLogs = true;
  // A local Runtime clock that lags the certified frame must not matter.
  env.state.timestamp = submittedAt;

  const state = makeHubState(wakeFrameTimestamp, submittedAt);
  if (role === 'wallet') delete state.hubRebalanceConfig;
  state.crontabState = initCrontab();
  for (const task of state.crontabState.tasks.values()) task.lastRun = 0;

  const replica = { entityId, signerId, mempool: [], isProposer: true, state } as unknown as EntityReplica;
  env.state.eReplicas.set(`${entityId}:${signerId}`, replica);

  const outputs = await executeCrontab(env, replica, state.crontabState, {
    manualBroadcastInInput: false,
    accountChanges: new Set(),
  });

  const abortTxs = outputs
    .flatMap((output) => output.entityTxs ?? [])
    .filter((tx) => tx.type === 'j_abort_sent_batch');

  expect(abortTxs.length, 'stale sent batch must be aborted so the hub can rebalance again')
    .toBeGreaterThan(0);
  expect((abortTxs[0]!.data as { requeueToCurrent?: boolean }).requeueToCurrent).toBe(true);
});

test('a hub still waits while the sent batch is younger than the stale threshold', async () => {
  const submittedAt = 1_000_000;

  const env = createEmptyEnv('hub-rebalance-fresh-batch');
  env.scenarioMode = true;
  env.quietRuntimeLogs = true;
  // This replica's Runtime clock is far ahead; another validator's is not.
  // Only the certified frame timestamp may decide the abort.
  env.state.timestamp = submittedAt + SENT_BATCH_STALE_MS + 5_000;

  const state = makeHubState(submittedAt + 500, submittedAt);
  state.crontabState = initCrontab();
  for (const task of state.crontabState.tasks.values()) task.lastRun = 0;

  const replica = { entityId, signerId, mempool: [], isProposer: true, state } as unknown as EntityReplica;
  env.state.eReplicas.set(`${entityId}:${signerId}`, replica);

  const outputs = await executeCrontab(env, replica, state.crontabState, {
    manualBroadcastInInput: false,
    accountChanges: new Set(),
  });

  const abortTxs = outputs
    .flatMap((output) => output.entityTxs ?? [])
    .filter((tx) => tx.type === 'j_abort_sent_batch');

  expect(abortTxs, 'a fresh in-flight batch must not be aborted').toEqual([]);
});

test('hub crontab cannot unilaterally clear a bilateral rebalance request', async () => {
  const userId = `0x${'f5'.repeat(32)}`;
  const tokenId = 1;
  const requestedAmount = 500n;
  const hubAccount = makeAccount(entityId, userId, jurisdiction);
  hubAccount.state.requestedRebalance = requirePersistentAccountStateMap(
    hubAccount.state.requestedRebalance,
    'requestedRebalance',
  ).updated(tokenId, requestedAmount);
  hubAccount.state.requestedRebalanceFeeState = requirePersistentAccountStateMap(
    hubAccount.state.requestedRebalanceFeeState,
    'requestedRebalanceFeeState',
  ).updated(tokenId, {
    requestId: 'bilateral-request',
    feeTokenId: tokenId,
    feePaidUpfront: 10n ** 30n,
    requestedAmount,
    policyVersion: 1,
    requestedAt: 1,
    requestedByLeft: false,
  });
  const bilateralRoot = computeAccountStateRoot(hubAccount.state);

  const env = createEmptyEnv('hub-rebalance-bilateral-clear');
  env.scenarioMode = true;
  env.quietRuntimeLogs = true;
  env.state.timestamp = 1_000_000;
  const state = makeHubState(env.state.timestamp, 0);
  state.jBatchState = undefined;
  state.accounts = state.accounts.updated(userId, hubAccount);
  state.crontabState = initCrontab();
  for (const task of state.crontabState.tasks.values()) task.lastRun = 0;
  const replica = { entityId, signerId, mempool: [], isProposer: true, state } as EntityReplica;
  env.state.eReplicas.set(`${entityId}:${signerId}`, replica);

  await executeCrontab(env, replica, state.crontabState, {
    manualBroadcastInInput: false,
    accountChanges: new Set(),
  });

  expect(computeAccountStateRoot(hubAccount.state)).toBe(bilateralRoot);
  expect(hubAccount.state.requestedRebalance.get(tokenId)).toBe(requestedAmount);
  expect(hubAccount.state.requestedRebalanceFeeState.has(tokenId)).toBe(true);
});

test('an old submitted request remains latched until bilateral finality or explicit drop', async () => {
  const userId = `0x${'f5'.repeat(32)}`;
  const tokenId = 1;
  const requestedAmount = 500n;
  const hubAccount = makeAccount(entityId, userId, jurisdiction);
  hubAccount.state.requestedRebalance = requirePersistentAccountStateMap(
    hubAccount.state.requestedRebalance,
    'requestedRebalance',
  ).updated(tokenId, requestedAmount);
  hubAccount.state.requestedRebalanceFeeState = requirePersistentAccountStateMap(
    hubAccount.state.requestedRebalanceFeeState,
    'requestedRebalanceFeeState',
  ).updated(tokenId, {
    requestId: 'already-submitted-request',
    feeTokenId: tokenId,
    feePaidUpfront: 10n ** 30n,
    requestedAmount,
    policyVersion: 1,
    requestedAt: 1,
    requestedByLeft: false,
  });
  hubAccount.shadow.rebalance.submittedAtByToken = requirePersistentAccountStateMap(
    hubAccount.shadow.rebalance.submittedAtByToken,
    'rebalanceShadowSubmitted',
  ).updated(tokenId, 1);
  const delta = hubAccount.state.deltas.get(tokenId)!;
  hubAccount.state.deltas = requirePersistentAccountStateMap(
    hubAccount.state.deltas,
    'deltas',
  ).updated(tokenId, { ...delta, offdelta: -requestedAmount });

  const env = createEmptyEnv('hub-rebalance-exact-once-latch');
  env.scenarioMode = true;
  env.quietRuntimeLogs = true;
  env.state.timestamp = 1_000_000;
  const state = makeHubState(env.state.timestamp, 0);
  state.reserves.set(tokenId, requestedAmount);
  state.jBatchState = undefined;
  state.accounts = state.accounts.updated(userId, hubAccount);
  state.crontabState = initCrontab();
  for (const task of state.crontabState.tasks.values()) task.lastRun = 0;
  const replica = { entityId, signerId, mempool: [], isProposer: true, state } as EntityReplica;
  env.state.eReplicas.set(`${entityId}:${signerId}`, replica);

  const outputs = await executeCrontab(env, replica, state.crontabState, {
    manualBroadcastInInput: false,
    accountChanges: new Set(),
  });

  expect(outputs.flatMap(output => output.entityTxs ?? []).some(tx => tx.type === 'j_broadcast')).toBe(false);
  expect(state.jBatchState?.batch.reserveToCollateral ?? []).toEqual([]);
  expect(state.accounts.get(userId)?.shadow.rebalance.submittedAtByToken.get(tokenId)).toBe(1);
});

test('amount priority funds a later larger request first when one token reserve is scarce', async () => {
  const tokenId = 1;
  const smallUserId = `0x${'f5'.repeat(32)}`;
  const largeUserId = `0x${'f6'.repeat(32)}`;
  const makeRequest = (userId: string, amount: bigint, requestedAt: number) => {
    const account = makeAccount(entityId, userId, jurisdiction);
    account.state.requestedRebalance = requirePersistentAccountStateMap(
      account.state.requestedRebalance,
      'requestedRebalance',
    ).updated(tokenId, amount);
    account.state.requestedRebalanceFeeState = requirePersistentAccountStateMap(
      account.state.requestedRebalanceFeeState,
      'requestedRebalanceFeeState',
    ).updated(tokenId, {
      requestId: `request-${userId.slice(-2)}`,
      feeTokenId: tokenId,
      feePaidUpfront: 10n ** 30n,
      requestedAmount: amount,
      policyVersion: 1,
      requestedAt,
      requestedByLeft: false,
    });
    const delta = account.state.deltas.get(tokenId)!;
    account.state.deltas = requirePersistentAccountStateMap(
      account.state.deltas,
      'deltas',
    ).updated(tokenId, { ...delta, offdelta: -amount });
    return account;
  };

  const env = createEmptyEnv('hub-rebalance-amount-priority');
  env.scenarioMode = true;
  env.quietRuntimeLogs = true;
  env.state.timestamp = 1_000_000;
  const state = makeHubState(env.state.timestamp, 0);
  state.reserves.set(tokenId, 600n);
  state.jBatchState = undefined;
  state.accounts = state.accounts
    .updated(smallUserId, makeRequest(smallUserId, 400n, 1))
    .updated(largeUserId, makeRequest(largeUserId, 900n, 2));
  expect([...getRebalanceAccountIds(state)]).toEqual([smallUserId, largeUserId]);
  openWritableEntityAccounts(state);
  state.crontabState = initCrontab();
  for (const task of state.crontabState.tasks.values()) task.lastRun = 0;
  const replica = { entityId, signerId, mempool: [], isProposer: true, state } as EntityReplica;
  env.state.eReplicas.set(`${entityId}:${signerId}`, replica);

  await executeCrontab(env, replica, state.crontabState, {
    manualBroadcastInInput: false,
    accountChanges: new Set(),
  });

  const pairs = (state.jBatchState?.batch.reserveToCollateral ?? [])
    .flatMap(operation => operation.pairs);
  expect(pairs).toEqual([{ entity: largeUserId, amount: 600n }]);
  expect(state.accounts.get(largeUserId)?.shadow.rebalance.submittedAtByToken.get(tokenId)).toBeGreaterThan(0);
  expect(state.accounts.get(smallUserId)?.shadow.rebalance.submittedAtByToken.has(tokenId)).toBe(false);
});

const requesterId = `0x${'f5'.repeat(32)}`;
const readyId = `0x${'f6'.repeat(32)}`;

// Parity: a_hub_without_reserve_gives_the_prepaid_fee_back_once (hub_rebalance.rs).
test('a hub without reserve gives the prepaid fee back once', async () => {
  const tick = async (
    now: number, reserve: bigint, options: { queued?: boolean; full?: boolean; left?: bigint; own?: boolean } = {},
  ) => {
    const requester = makeAccount(entityId, requesterId, jurisdiction);
    requester.state.requestedRebalance = requester.state.requestedRebalance.updated(1, options.left ?? 400n);
    requester.state.requestedRebalanceFeeState = requester.state.requestedRebalanceFeeState.updated(1, {
      requestId: 'request', feeTokenId: 1, feePaidUpfront: 5n, requestedAmount: 400n,
      policyVersion: 1, requestedAt: 1_000, requestedByLeft: options.own ?? false,
    });
    requester.state.deltas = requester.state.deltas.updated(1, {
      ...requester.state.deltas.get(1)!, collateral: 0n, ondelta: 0n, offdelta: -400n, leftCreditLimit: 1_000n,
    });
    const refund: AccountTxTarget = {
      accountId: requesterId,
      tx: { type: 'rebalance_refund', data: { requestId: 'request', requestTokenId: 1, amount: 5n, reason: 'timeout' } },
    };
    if (options.queued) requester.mempool.push(refund.tx);
    if (options.full) requester.mempool = Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE }, (_, index) => ({
      type: 'swap_cancel_request', data: { offerId: `offer-${index}` },
    }));
    const env = createEmptyEnv('hub-rebalance-refund');
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    const state = makeHubState(now, 0);
    state.jBatchState = initJBatch();
    state.reserves.set(1, reserve);
    state.accounts = state.accounts.updated(requesterId, requester);
    openWritableEntityAccounts(state);
    state.crontabState = initCrontab();
    const replica = { entityId, signerId, mempool: [], isProposer: true, state } as EntityReplica;
    env.state.eReplicas.set(`${entityId}:${signerId}`, replica);
    const accountTxs: AccountTxTarget[] = [];
    await executeCrontab(env, replica, state.crontabState, {
      manualBroadcastInInput: false,
      accountChanges: new Set(),
      accountTxs,
    });
    return { refund, accountTxs, deposits: state.jBatchState.batch.reserveToCollateral.length };
  };

  expect((await tick(600_999, 0n)).accountTxs).toEqual([]);
  const due = await tick(601_000, 0n);
  expect(due.accountTxs).toEqual([due.refund]);
  // The refund waits for the peer: no second refund, and no deposit when the reserve is back.
  expect(await tick(700_000, 1_000n, { queued: true })).toMatchObject({ accountTxs: [], deposits: 0 });
  // A full mempool has no place for it.
  expect((await tick(700_000, 0n, { full: true })).accountTxs).toEqual([]);
  // The hub has the money, a part of the deposit was made, or the request is its own.
  expect(await tick(700_000, 1_000n)).toMatchObject({ accountTxs: [], deposits: 1 });
  expect((await tick(700_000, 0n, { left: 100n })).accountTxs).toEqual([]);
  expect((await tick(700_000, 0n, { own: true })).accountTxs).toEqual([]);
});

const readyC2RAccount = () => {
  const ready = makeAccount(entityId, readyId, jurisdiction);
  ready.state.settlementWorkspace = {
    workspaceHash: `0x${'ab'.repeat(32)}`, ops: [{ type: 'c2r', tokenId: 1, amount: 1n }], rightHanko: '0x12',
    lastModifiedByLeft: true, executorIsLeft: true, status: 'ready_to_submit', revision: 1, createdAt: 1, lastUpdatedAt: 1,
  } as typeof ready.state.settlementWorkspace;
  return ready;
};

// [transfers in the draft, amount of each, recovered batch, request, deposit, executes, broadcast]
test.each([
  [48, 1n, false, true, 400n, 1, true],
  [49, 1n, false, true, 400n, 0, true],
  [50, 1n, false, true, 0n, 0, true],
  [50, 1n, false, false, 0n, 0, false],
  [1, 900n, false, true, 100n, 1, true],
  [1, 1_000n, false, true, 0n, 1, true],
  [0, 0n, true, true, 0n, 1, true],
])('beside %s transfers of %s in the draft (recovered %s, request %s) the hub deposits %s', async (
  queued, spent, recovered, request, deposit, executed, broadcast,
) => {
  const requester = makeAccount(entityId, requesterId, jurisdiction);
  requester.state.requestedRebalance = requester.state.requestedRebalance.updated(1, 400n);
  requester.state.requestedRebalanceFeeState = requester.state.requestedRebalanceFeeState.updated(1, {
    requestId: 'request', feeTokenId: 1, feePaidUpfront: 10n ** 30n, requestedAmount: 400n,
    policyVersion: 1, requestedAt: 1, requestedByLeft: false,
  });
  requester.state.deltas = requester.state.deltas.updated(1, { ...requester.state.deltas.get(1)!, offdelta: -400n });
  const ready = readyC2RAccount();
  const env = createEmptyEnv('hub-rebalance-full-draft');
  env.scenarioMode = true;
  env.quietRuntimeLogs = true;
  const state = makeHubState(1_000_000, 0);
  state.reserves.set(1, 1_000n);
  state.jBatchState = initJBatch();
  for (let index = 0; index < queued; index += 1) {
    batchAddReserveToReserve(state.jBatchState, `0x${'77'.repeat(32)}`, 1, spent);
  }
  // It leaves first and may spend the same reserve, so nothing is drafted beside it.
  if (recovered) state.jBatchState.recoveryBatches = [{ ...createEmptyBatch(), reserveToReserve: [{ receivingEntity: `0x${'77'.repeat(32)}`, tokenId: 1, amount: 900n }] }];
  state.accounts = request ? state.accounts.updated(requesterId, requester).updated(readyId, ready) : state.accounts;
  openWritableEntityAccounts(state);
  state.crontabState = initCrontab();
  for (const task of state.crontabState.tasks.values()) task.lastRun = 0;
  const replica = { entityId, signerId, mempool: [], isProposer: true, state } as EntityReplica;
  env.state.eReplicas.set(`${entityId}:${signerId}`, replica);

  const outputs = await executeCrontab(env, replica, state.crontabState, {
    manualBroadcastInInput: false, accountChanges: new Set(),
  });

  const count = (type: string): number => outputs.flatMap(output => output.entityTxs ?? []).filter(tx => tx.type === type).length;
  const pairs = state.jBatchState?.batch.reserveToCollateral.flatMap(operation => operation.pairs) ?? [];
  expect(pairs).toEqual(deposit > 0n ? [{ entity: requesterId, amount: deposit }] : []);
  if (request) expect(state.accounts.get(requesterId)?.shadow.rebalance.submittedAtByToken.has(1)).toBe(deposit > 0n);
  expect(count('settle_execute')).toBe(executed);
  expect(count('j_broadcast'), 'work that found no room needs the draft to leave').toBe(broadcast ? 1 : 0);
  // The Hub signs its own rebalancing: a send that takes no unsigned operation would leave the deposit behind.
  const send = outputs.flatMap(output => output.entityTxs ?? []).find(tx => tx.type === 'j_broadcast');
  if (!send) return;
  expect(isExplicitBroadcast(send)).toBe(true);
  const next = nextBroadcast(state.jBatchState!, 1_000, false);
  const signed = next ? [next.selected, ...next.recoveryBatches] : [];
  expect(signed.flatMap(batch => batch.reserveToCollateral).flatMap(operation => operation.pairs)).toEqual(pairs);
});

// Parity: a_deposit_past_one_uint256_waits_and_an_intended_settlement_is_left_alone (hub_rebalance.rs).
test('a deposit past one uint256 waits and an intended settlement is left alone', async () => {
  const run = async (drafted: bigint, intended: boolean) => {
    const requester = makeAccount(entityId, requesterId, jurisdiction);
    requester.state.requestedRebalance = requester.state.requestedRebalance.updated(1, 1n);
    requester.state.requestedRebalanceFeeState = requester.state.requestedRebalanceFeeState.updated(1, {
      requestId: 'request', feeTokenId: 1, feePaidUpfront: 10n ** 30n, requestedAmount: 1n,
      policyVersion: 1, requestedAt: 1, requestedByLeft: false,
    });
    requester.state.deltas = requester.state.deltas.updated(1, { ...requester.state.deltas.get(1)!, offdelta: -1n });
    const env = createEmptyEnv('hub-rebalance-overflow');
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    const state = makeHubState(1_000_000, 0);
    state.reserves.set(1, 1n);
    state.jBatchState = initJBatch();
    if (drafted > 0n) {
      batchAddExternalTokenToReserve(state.jBatchState, entityId, `0x${'22'.repeat(20)}`, drafted, 0, 0n, 1);
      batchAddReserveToCollateral(state.jBatchState, entityId, requesterId, 1, drafted);
    }
    state.accounts = state.accounts.updated(requesterId, requester).updated(readyId, readyC2RAccount());
    if (intended) state.settlementContinuations = new Map([[readyId, { workspaceHash: `0x${'ab'.repeat(32)}`, actions: [], broadcast: true }]]);
    openWritableEntityAccounts(state);
    state.crontabState = initCrontab();
    for (const task of state.crontabState.tasks.values()) task.lastRun = 0;
    const replica = { entityId, signerId, mempool: [], isProposer: true, state } as EntityReplica;
    env.state.eReplicas.set(`${entityId}:${signerId}`, replica);
    const outputs = await executeCrontab(env, replica, state.crontabState, {
      manualBroadcastInInput: false, accountChanges: new Set(),
    });
    return {
      pairs: state.jBatchState.batch.reserveToCollateral.flatMap(operation => operation.pairs.map(pair => pair.amount)),
      submitted: state.accounts.get(requesterId)?.shadow.rebalance.submittedAtByToken.has(1),
      executed: outputs.flatMap(output => output.entityTxs ?? []).filter(tx => tx.type === 'settle_execute').length,
    };
  };
  expect(await run(UINT256_MAX, false)).toEqual({ pairs: [UINT256_MAX], submitted: false, executed: 1 });
  expect(await run(UINT256_MAX - 1n, false)).toEqual({ pairs: [UINT256_MAX], submitted: true, executed: 1 });
  expect(await run(0n, true)).toEqual({ pairs: [1n], submitted: true, executed: 0 });
});

test('a paid old-terms request is fulfilled after the hub increases its current fees', async () => {
  const { applyAccountTxToMutableReplica } = await import('../../../account/tx/apply');
  const userId = `0x${'f5'.repeat(32)}`;
  const account = makeAccount(entityId, userId, jurisdiction);
  const delta = account.state.deltas.get(1)!;
  account.state.deltas = account.state.deltas.updated(1, { ...delta, offdelta: -500_000_000n });
  const publish = (version: number, bps: bigint, timestamp: number) => applyAccountTxToMutableReplica(account, {
    type: 'rebalance_policy', data: { tokenId: 1, policyVersion: version,
      baseFee: 100_000n, liquidityFeeBps: bps, gasFee: 0n, noticePeriodSeconds: 2 },
  }, true, timestamp);
  expect((await publish(1, 1n, 1000)).ok).toBe(true);
  expect((await applyAccountTxToMutableReplica(account, { type: 'request_collateral',
    data: { tokenId: 1, amount: 500_000_000n, feeAmount: 150_000n, policyVersion: 1 },
  }, false, 1500)).ok).toBe(true);
  expect((await publish(2, 9000n, 2000)).ok).toBe(true);
  const env = createEmptyEnv('hub-honors-paid-notice-terms');
  env.scenarioMode = true;
  env.quietRuntimeLogs = true;
  const state = makeHubState(1_000_000, 0);
  state.hubRebalanceConfig = { ...state.hubRebalanceConfig!, policyVersion: 2, rebalanceLiquidityFeeBps: 9000n };
  state.reserves.set(1, 1_000_000_000n);
  state.jBatchState = undefined;
  state.accounts = state.accounts.updated(userId, account);
  openWritableEntityAccounts(state);
  state.crontabState = initCrontab();
  for (const task of state.crontabState.tasks.values()) task.lastRun = 0;
  const replica = { entityId, signerId, mempool: [], isProposer: true, state } as EntityReplica;
  env.state.eReplicas.set(`${entityId}:${signerId}`, replica);
  await executeCrontab(env, replica, state.crontabState, { manualBroadcastInInput: false, accountChanges: new Set() });
  expect(state.jBatchState?.batch.reserveToCollateral.flatMap(operation => operation.pairs))
    .toEqual([{ entity: userId, amount: 499_850_000n }]);
  expect(state.accounts.get(userId)?.state.requestedRebalanceFeeState.get(1)?.feePaidUpfront).toBe(150_000n);
});

/** Runs the hub's own wakes against a chain that never answers and records what each one signs. */
const runWithDeadChain = async (batch: Partial<JBatch>, request: boolean, seconds: number, quarantined = false) => {
  const tokenId = 1;
  const userId = `0x${'f5'.repeat(32)}`;
  const account = makeAccount(entityId, userId, jurisdiction);
  if (request) {
    account.state.requestedRebalance = requirePersistentAccountStateMap(
      account.state.requestedRebalance, 'requestedRebalance',
    ).updated(tokenId, 500n);
    account.state.requestedRebalanceFeeState = requirePersistentAccountStateMap(
      account.state.requestedRebalanceFeeState, 'requestedRebalanceFeeState',
    ).updated(tokenId, {
      requestId: 'submitted-request', feeTokenId: tokenId, feePaidUpfront: 1n, requestedAmount: 500n,
      policyVersion: 1, requestedAt: 1, requestedByLeft: false,
    });
    account.shadow.rebalance.submittedAtByToken = requirePersistentAccountStateMap(
      account.shadow.rebalance.submittedAtByToken, 'rebalanceShadowSubmitted',
    ).updated(tokenId, 1);
  }
  const env = createEmptyEnv('hub-rebalance-dead-chain');
  installJurisdictions(env, jurisdiction);
  env.scenarioMode = true;
  env.quietRuntimeLogs = true;
  const start = 1_000_000;
  let state = makeHubState(start, start);
  const sent = { ...createEmptyBatch(), ...batch };
  state.jBatchState = {
    batch: createEmptyBatch(), jurisdiction: null, lastBroadcast: start, broadcastCount: 1, failedAttempts: 0,
    status: 'sent', entityNonce: 0,
    sentBatch: { batch: sent, batchHash: `0x${'44'.repeat(32)}`, encodedBatch: '0x', entityNonce: 1,
      firstSubmittedAt: start, lastSubmittedAt: 0, submitAttempts: 0,
      ...(quarantined ? { terminalFailure: { message: 'J_BATCH_NONCE_CONSUMED_BY_DIFFERENT_HASH', failedAt: start } } : {}) },
  };
  state.accounts = state.accounts.updated(userId, account);
  openWritableEntityAccounts(state);
  state.crontabState = initCrontab();
  for (const task of state.crontabState.tasks.values()) task.lastRun = start;
  let wakes = 0;
  const aborts: number[] = [];
  const broadcasts: { second: number; batch: JBatch }[] = [];
  for (let second = 1; second <= seconds; second += 1) {
    const now = start + second * 1_000;
    if (collectDueScheduledWakeJobs(state, now, true).length === 0) continue;
    wakes += 1;
    state.timestamp = now;
    const replica = { entityId, signerId, mempool: [], isProposer: true, state } as unknown as EntityReplica;
    env.state.eReplicas.set(`${entityId}:${signerId}`, replica);
    const outputs = await executeCrontab(env, replica, state.crontabState!, {
      manualBroadcastInInput: false, accountChanges: new Set(),
    });
    for (const tx of outputs.flatMap(output => output.entityTxs ?? [])) {
      if (tx.type === 'j_abort_sent_batch') {
        state = (await handleJAbortSentBatch(state, tx, env, true)).newState;
        aborts.push(second);
      } else if (tx.type === 'j_broadcast') {
        state = (await handleJBroadcast(state, tx, env, true)).newState;
        if (state.jBatchState?.sentBatch) broadcasts.push({ second, batch: state.jBatchState.sentBatch.batch });
      } else throw new Error(`UNEXPECTED_HUB_TX:${tx.type}`);
    }
  }
  return { wakes, aborts, broadcasts, superseded: state.jBatchState?.supersededBatches?.length ?? 0 };
};

const userId = `0x${'f5'.repeat(32)}`;
const strandedBatches: [string, Partial<JBatch>, boolean][] = [
  ['reserve to collateral', { reserveToCollateral: [{ tokenId: 1, receivingEntity: entityId, pairs: [{ entity: userId, amount: 500n }] }] }, true],
  ['a transfer no Account asks for', { reserveToReserve: [{ receivingEntity: userId, tokenId: 1, amount: 5n }] }, false],
];
for (const [name, batch, request] of strandedBatches) {
  test(`an aborted batch goes out again without new work, once per stale window: ${name}`, async () => {
    const window = SENT_BATCH_STALE_MS / 1_000;
    const { wakes, aborts, broadcasts, superseded } = await runWithDeadChain(batch, request, 5 * window + 5);
    expect(broadcasts.length, 'the aborted batch must be sent again').toBeGreaterThan(0);
    for (const sent of broadcasts) expect(sent.batch).toEqual({ ...createEmptyBatch(), ...batch });
    const times = broadcasts.map(sent => sent.second);
    for (let i = 1; i < times.length; i += 1) expect(times[i]! - times[i - 1]!).toBeGreaterThan(window);
    expect(broadcasts.length).toBe(aborts.length);
    expect(superseded, 'the fixture batch and its one re-signed form, whatever the number of windows').toBe(2);
    expect(wakes, 'a silent chain needs one abort and one broadcast per window').toBe(aborts.length + broadcasts.length);
  });
}

test('a batch whose nonce the chain spent on other content is never sent again without an operator', async () => {
  for (const [, batch, request] of strandedBatches) {
    const { wakes, aborts, broadcasts } = await runWithDeadChain(batch, request, 605, true);
    expect({ wakes, aborts, broadcasts }).toEqual({ wakes: 0, aborts: [], broadcasts: [] });
  }
});

test('a leftover request wakes the hub only while a tick can still move it', () => {
  const tokenId = 1;
  const wakes = (status: 'active' | 'disputed', submittedAt: number): boolean => {
    const account = makeAccount(entityId, userId, jurisdiction);
    account.status = status;
    account.state.requestedRebalance = requirePersistentAccountStateMap(
      account.state.requestedRebalance, 'requestedRebalance',
    ).updated(tokenId, 500n);
    account.state.requestedRebalanceFeeState = account.state.requestedRebalanceFeeState.updated(tokenId, {
      requestId: 'leftover', feeTokenId: tokenId, feePaidUpfront: 1n, requestedAmount: 500n,
      policyVersion: 1, requestedAt: 1, requestedByLeft: false,
    });
    account.state.deltas = account.state.deltas.updated(tokenId, { ...account.state.deltas.get(tokenId)!, offdelta: -500n });
    if (submittedAt > 0) account.shadow.rebalance.submittedAtByToken = requirePersistentAccountStateMap(
      account.shadow.rebalance.submittedAtByToken, 'rebalanceShadowSubmitted',
    ).updated(tokenId, submittedAt);
    const state = makeHubState(1_000_000, 0);
    state.jBatchState = undefined;
    state.reserves.set(tokenId, 500n);
    state.accounts = state.accounts.updated(userId, account);
    state.crontabState = initCrontab();
    return collectDueScheduledWakeJobs(state, 1_000_000, true).length > 0;
  };
  expect(wakes('active', 0), 'an open request is work').toBe(true);
  expect(wakes('active', 5), 'a submitted request waits for the chain').toBe(false);
  expect(wakes('disputed', 5), 'an exited customer leaves the hub quiet').toBe(false);
});
