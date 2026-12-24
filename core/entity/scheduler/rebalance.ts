import { LIMITS } from '../../config/constants';
import { asTokenId } from '../../protocol/units';
import type { AccountReplica, SettlementOp } from '../../types/account';
import type { EntityInput, EntityState } from '../types';
import type { EntityRuntimeContext } from '../runtime-context';
import type { EntityTx } from '../../types/entity-tx';
import { isLeftEntity } from '../id';
import { getEntityLeaderState } from '../consensus/leader';
import { accountMempoolHeadroom } from '../../account/input/mempool';
import { deriveDelta } from '../../account/utils';
import { normalizeRebalanceMatchingStrategy } from '../../extensions/rebalance/policy';
import { entityTokenUsdAnchors, type EntityTokenUsdAnchors } from '../../jurisdiction/machine/jurisdiction-runtime';
import {
  assertNoTokenlessHubRawOverrides,
  getDefaultRebalancePolicy,
} from '../../account/config/defaults';
import { createStructuredLogger, shortId } from '../../support/logger';
import {
  batchAddReserveToCollateral,
  cloneJBatch,
  draftFreeReserves,
  hasReserveToCollateralRoom,
  initJBatch,
  scheduledBatchRoom,
} from '../../jurisdiction/machine/batch';
import { depositFitsPair, getReserveCandidateIssue } from '../tx/handlers/j-batch/j-batch-reserve-admission';
import { hasPendingSettlementTransition } from '../../account/tx/handlers/settlement/transition';
import type {
  CrontabExecutionContext,
  EntityTransitionContext,
  CrontabTaskState,
} from './types';
import { getRebalanceAccountIds } from '../consensus/account/work-index';
import { getEntityAccountForWrite } from '../state/persistent-account-map';
import { applyEntityAccountEnvelopeUpdate } from '../account-envelope-update';

const crontabLog = createStructuredLogger('entity.crontab');

/** Above the normal 12-block finality of Ethereum, so a batch that is only waiting for its blocks is left alone. */
export const SENT_BATCH_STALE_MS = 300_000;
const HUB_MAX_R2C_PER_TICK = 10;
const HUB_MAX_C2R_PER_TICK = 10;

type RebalanceDebug = (payload: Record<string, unknown>) => void;

type RebalanceRun = {
  env: EntityRuntimeContext;
  anchorOf: EntityTokenUsdAnchors;
  replica: EntityTransitionContext;
  execution: CrontabExecutionContext;
  outputs: EntityInput[];
  localEntityTxs: EntityTx[];
  signerId: string;
  now: number;
  strategy: ReturnType<typeof normalizeRebalanceMatchingStrategy>;
  hubId: string;
  debug: RebalanceDebug;
};

type R2CTarget = {
  counterpartyId: string;
  tokenId: number;
  amount: bigint;
  requestedAt: number;
  feePaidUpfront: bigint;
};

type C2RPlan = {
  counterpartyId: string;
  ops: SettlementOp[];
  totalAmount: bigint;
};

const compareBigDesc = (left: bigint, right: bigint): number =>
  left === right ? 0 : left > right ? -1 : 1;
const compareBigAsc = (left: bigint, right: bigint): number =>
  left === right ? 0 : left < right ? -1 : 1;

const createRebalanceRun = (
  env: EntityRuntimeContext,
  replica: EntityTransitionContext,
  execution: CrontabExecutionContext,
): RebalanceRun => {
  const config = replica.state.hubRebalanceConfig;
  if (!config) throw new Error('HUB_REBALANCE_CONFIG_MISSING');
  const hubId = replica.entityId;
  const debug: RebalanceDebug = payload => {
    (execution.candidateEffects ??= []).push({
      kind: 'debug',
      payload: { level: 'info', code: 'REB_STEP', hubId, ...payload },
    });
  };
  return {
    env,
    anchorOf: entityTokenUsdAnchors(replica.state.config.jurisdiction),
    replica,
    execution,
    outputs: [],
    localEntityTxs: [],
    // A deterministic self-output targets the committed Entity leader. Looking
    // at Runtime replicas or private keys here would make validator replay
    // depend on local topology instead of the signed Entity authority.
    signerId: getEntityLeaderState(replica.state).activeValidatorId,
    now: replica.state.timestamp,
    strategy: normalizeRebalanceMatchingStrategy(config.matchingStrategy),
    hubId,
    debug,
  };
};

/** A disputed Account keeps its request for ever, and the chain refuses a deposit into it. */
const rebalanceAccounts = (state: EntityState): Array<[string, AccountReplica]> =>
  [...getRebalanceAccountIds(state)].flatMap(accountId => {
    const account = state.accounts.get(accountId);
    if (!account) throw new Error(`REBALANCE_ACCOUNT_INDEX_STALE:${accountId}`);
    return (account.status ?? 'active') === 'active' ? [[accountId, account] as [string, AccountReplica]] : [];
  });

const hasQueuedRefund = (account: AccountReplica, tokenId: number): boolean =>
  [...account.mempool, ...(account.pendingFrame?.accountTxs ?? [])]
    .some(tx => tx.type === 'rebalance_refund' && tx.data.requestTokenId === tokenId);

/**
 * docs/rebalance.md 3.2: a hub that cannot lock the money in time gives the whole prepaid fee back.
 * The full refund also ends the request, so the next debt can ask again.
 */
const refundOverdueRequest = (run: RebalanceRun, counterpartyId: string, tokenId: number): void => {
  const account = run.replica.state.accounts.get(counterpartyId);
  const feeState = account?.state.requestedRebalanceFeeState.get(tokenId);
  const delta = account?.state.deltas.get(tokenId);
  if (!account || !feeState || !delta) throw new Error(`REBALANCE_TARGET_STATE_CHANGED:${counterpartyId}:${tokenId}`);
  const hubIsLeft = isLeftEntity(run.hubId, counterpartyId);
  const timeoutMs = run.replica.state.hubRebalanceConfig?.rebalanceTimeoutMs;
  if (timeoutMs === undefined || run.now < feeState.requestedAt + timeoutMs) return;
  // A hub is also a customer of another hub, and nobody refunds its own request.
  if (feeState.requestedByLeft === hubIsLeft) return;
  // A request that got a part of its deposit used the fee, and its rest goes on waiting.
  if (account.state.requestedRebalance.get(tokenId) !== feeState.requestedAmount) return;
  const amount = feeState.feePaidUpfront;
  // The fee is paid in the token of the request. Without capacity the refund waits for a later tick.
  if (amount <= 0n || deriveDelta(delta, hubIsLeft).outCapacity < amount) return;
  // A silent peer can fill the mempool, and one transaction too many fails the whole wake of the hub.
  if (accountMempoolHeadroom(account) < LIMITS.ACCOUNT_MEMPOOL_SIZE / 2) return;
  if (!run.execution.accountTxs) throw new Error('SCHEDULED_WAKE_ACCOUNT_TX_SINK_REQUIRED');
  run.execution.accountTxs.push({
    accountId: counterpartyId,
    tx: {
      type: 'rebalance_refund',
      data: { requestId: feeState.requestId, requestTokenId: asTokenId(tokenId), amount, reason: 'timeout' },
    },
  });
  run.debug({
    step: 2,
    status: 'ok',
    event: 'request_refund_queued',
    counterpartyId,
    tokenId,
    requestId: feeState.requestId,
    amount: String(amount),
  });
};

const validateR2CRequestPolicy = (
  run: RebalanceRun,
  account: AccountReplica,
  counterpartyId: string,
  tokenId: number,
): { requestedAt: number; feePaidUpfront: bigint } | null => {
  const feeState = account.state.requestedRebalanceFeeState?.get(tokenId);
  if (!feeState) {
    throw new Error(`REBALANCE_REQUEST_FEE_STATE_MISSING:${counterpartyId}:${tokenId}`);
  }
  if (feeState.refund) {
    run.debug({
      step: 2,
      status: 'blocked',
      event: 'request_refund_in_progress',
      counterpartyId,
      tokenId,
      requestId: feeState.requestId,
      refundedAmount: String(feeState.refund.refundedAmount),
    });
    return null;
  }
  const submittedAt = account.shadow.rebalance.submittedAtByToken.get(tokenId) ?? 0;
  // This is an exact-once latch, not a lease. Timeout-based redrafting can
  // spend the same request twice after the J transaction succeeds but before
  // the bilateral AccountSettled claim arrives. An aborted batch moves to
  // recoveryBatches, and queueRebalanceBroadcast sends the same operations
  // again; only finalized Account state or an explicit drop clears this
  // marker and permits a new economic operation.
  if (submittedAt > 0) return null;
  // A refund on its way ends this request, so a deposit now would be a gift.
  if (hasQueuedRefund(account, tokenId)) return null;
  // INVARIANT: the hub deposits collateral on its own only for an anchored
  // token; a request in an unanchored token waits for a manual deposit.
  if (run.anchorOf(asTokenId(tokenId)).kind !== 'anchored') {
    console.warn(
      `⏸️ R→C request pending (token has no reference rate, manual action required): ` +
      `token=${tokenId} cp=${counterpartyId.slice(-4)}`,
    );
    run.debug({
      step: 2,
      status: 'blocked',
      event: 'token_metadata_unavailable_manual',
      counterpartyId,
      tokenId,
    });
    return null;
  }
  // Account admission already certified the price and transferred this fee.
  // Repricing a paid request after a hub announcement strands the customer's
  // old-terms request, including one submitted before the notice expired.
  return { requestedAt: feeState.requestedAt, feePaidUpfront: feeState.feePaidUpfront };
};

const evaluateR2CRequest = (
  run: RebalanceRun,
  account: AccountReplica,
  counterpartyId: string,
  tokenId: number,
  requestedAmountRaw: bigint,
): R2CTarget | null => {
  if (requestedAmountRaw <= 0n) return null;
  const request = validateR2CRequestPolicy(
    run,
    account,
    counterpartyId,
    tokenId,
  );
  if (!request) return null;
  const delta = account.state.deltas.get(tokenId);
  if (!delta) {
    console.warn(
      `⚠️ R→C request ignored (missing delta): token=${tokenId} cp=${counterpartyId.slice(-4)}`,
    );
    run.debug({
      step: 2,
      status: 'error',
      event: 'request_missing_delta',
      counterpartyId,
      tokenId,
    });
    return null;
  }
  const uncollateralized =
    deriveDelta(delta, !isLeftEntity(run.hubId, counterpartyId)).outPeerCredit;
  if (uncollateralized <= 0n) {
    // A local crontab tick cannot clear bilateral request state. Only an
    // explicit Account transition may change both peers' committed root.
    run.debug({
      step: 2,
      status: 'blocked',
      event: 'request_waiting_bilateral_resolution',
      counterpartyId,
      tokenId,
    });
    return null;
  }
  const requestedAmount =
    requestedAmountRaw > uncollateralized ? uncollateralized : requestedAmountRaw;
  return {
    counterpartyId,
    tokenId,
    amount: requestedAmount,
    requestedAt: request.requestedAt,
    feePaidUpfront: request.feePaidUpfront,
  };
};

const fundR2CTarget = (
  run: RebalanceRun,
  target: R2CTarget,
  effectiveReserves: Map<number, bigint>,
): R2CTarget | null => {
  const reserve = effectiveReserves.get(target.tokenId) ?? 0n;
  const amount = target.amount > reserve ? reserve : target.amount;
  if (amount <= 0n) {
    console.warn(
      `⚠️ R→C request pending but skipped (zero reserve): token=${target.tokenId} ` +
      `cp=${target.counterpartyId.slice(-4)} requested=${target.amount}`,
    );
    run.debug({
      step: 2,
      status: 'blocked',
      event: 'hub_reserve_zero',
      counterpartyId: target.counterpartyId,
      tokenId: target.tokenId,
      requestedAmount: String(target.amount),
    });
    refundOverdueRequest(run, target.counterpartyId, target.tokenId);
    return null;
  }
  effectiveReserves.set(target.tokenId, reserve - amount);
  return { ...target, amount };
};

const collectR2CTargets = (run: RebalanceRun): R2CTarget[] => {
  const targets: R2CTarget[] = [];
  for (const [counterpartyId, account] of rebalanceAccounts(run.replica.state)) {
    for (const [tokenId, amount] of account.state.requestedRebalance ?? []) {
      const target = evaluateR2CRequest(
        run,
        account,
        counterpartyId,
        tokenId,
        amount,
      );
      if (target) targets.push(target);
    }
  }
  if (run.strategy === 'amount') {
    targets.sort((left, right) =>
      compareBigDesc(left.amount, right.amount) ||
      compareBigAsc(BigInt(left.requestedAt), BigInt(right.requestedAt)));
  } else if (run.strategy === 'fee') {
    targets.sort((left, right) =>
      compareBigDesc(left.feePaidUpfront, right.feePaidUpfront) ||
      compareBigDesc(left.amount, right.amount));
  } else {
    targets.sort((left, right) =>
      compareBigAsc(BigInt(left.requestedAt), BigInt(right.requestedAt)) ||
      compareBigDesc(left.amount, right.amount));
  }
  const { entityId, reserves, jBatchState, outDebtsByToken } = run.replica.state;
  const effectiveReserves = draftFreeReserves(entityId, reserves, jBatchState?.batch, outDebtsByToken);
  const funded: R2CTarget[] = [];
  let scanned = 0;
  for (const requested of targets) {
    if (funded.length >= HUB_MAX_R2C_PER_TICK) break;
    const target = fundR2CTarget(run, requested, effectiveReserves);
    scanned += 1;
    if (target) funded.push(target);
  }
  if (scanned < targets.length) {
    console.warn(
      `⚠️ Hub rebalance: capped R→C targets this tick ` +
      `${HUB_MAX_R2C_PER_TICK}/${targets.length}`,
    );
  }
  return funded;
};

type QueuedR2C = { queued: number; waitsForRoom: boolean };

const queueR2CTargets = (
  run: RebalanceRun,
  targets: readonly R2CTarget[],
  canTouchBatch: boolean,
): QueuedR2C => {
  const current = run.replica.state.jBatchState;
  if (!current) throw new Error('HUB_REBALANCE_JBATCH_STATE_MISSING');
  // A recovered batch leaves first and spends reserve that the draft cannot see.
  if (!canTouchBatch || (current.recoveryBatches?.length ?? 0) > 0) {
    if (targets.length > 0) {
      console.warn(`⏳ R→C skipped this tick: an earlier batch is pending (targets=${targets.length})`);
    }
    return { queued: 0, waitsForRoom: false };
  }
  for (const target of targets) {
    const account = run.replica.state.accounts.get(target.counterpartyId);
    if (!account?.state.requestedRebalanceFeeState?.has(target.tokenId)) {
      throw new Error(
        `REBALANCE_TARGET_STATE_CHANGED:${target.counterpartyId}:${target.tokenId}`,
      );
    }
  }
  const candidate = {
    ...current,
    batch: cloneJBatch(current.batch),
  };

  // Build the R→C draft away from live Entity state: a malformed target must reject this Entity frame.
  // A target that the draft has no room or no free reserve for stays requested and waits for a later tick.
  const queued: R2CTarget[] = [];
  let waitsForRoom = false;
  for (const target of targets) {
    if (!hasReserveToCollateralRoom(candidate.batch, run.hubId, target.counterpartyId, target.tokenId)) {
      waitsForRoom = true;
      continue;
    }
    const deposit = {
      receivingEntity: run.hubId,
      counterparty: target.counterpartyId,
      tokenId: target.tokenId,
      amount: target.amount,
    };
    if (
      !depositFitsPair(candidate.batch, deposit) ||
      getReserveCandidateIssue({ ...run.replica.state, jBatchState: candidate }, { type: 'reserveToCollateral', ...deposit })
    ) continue;
    queued.push(target);
    batchAddReserveToCollateral(
      candidate,
      run.hubId,
      target.counterpartyId,
      target.tokenId,
      target.amount,
    );
  }
  current.batch = candidate.batch;
  current.status = candidate.status;

  for (const target of queued) {
    const writableAccount = getEntityAccountForWrite(run.replica.state.accounts, target.counterpartyId);
    if (!writableAccount) throw new Error(`REBALANCE_TARGET_ACCOUNT_MISSING:${target.counterpartyId}`);
    // The marker is hashed Account envelope state, so it moves through the
    // Account stage instead of being written here.
    applyEntityAccountEnvelopeUpdate(run.env, target.counterpartyId, writableAccount, {
      type: 'setRebalanceSubmittedAt',
      tokenId: target.tokenId,
      submittedAt: run.now,
    });
    run.execution.accountChanges.add(target.counterpartyId);
    crontabLog.debug('rebalance.r2c.batch_add', {
      hub: shortId(run.hubId, 8),
      counterparty: shortId(target.counterpartyId),
      tokenId: target.tokenId,
      amount: target.amount.toString(),
      requestedAt: target.requestedAt,
    });
    run.debug({
      step: 2,
      status: 'ok',
      event: 'batch_add',
      counterpartyId: target.counterpartyId,
      tokenId: target.tokenId,
      amount: String(target.amount),
      requestedAt: target.requestedAt,
    });
  }
  return { queued: queued.length, waitsForRoom };
};

const collectC2RAccountWork = (
  run: RebalanceRun,
  counterpartyId: string,
  account: AccountReplica,
  canTouchBatch: boolean,
): { plan?: C2RPlan; executable: boolean } => {
  if (account.pendingFrame || hasPendingSettlementTransition(account)) {
    return { executable: false };
  }
  const hubIsLeft = isLeftEntity(run.hubId, counterpartyId);
  const workspace = account.state.settlementWorkspace;
  if (workspace) {
    const executable =
      canTouchBatch &&
      // The signed intent executes its settlement together with what depends on it.
      !run.replica.state.settlementContinuations?.has(counterpartyId) &&
      workspace.lastModifiedByLeft === hubIsLeft &&
      workspace.ops.length > 0 &&
      workspace.ops.every(op => op.type === 'c2r') &&
      workspace.executorIsLeft === hubIsLeft &&
      workspace.status === 'ready_to_submit' &&
      Boolean(hubIsLeft ? workspace.rightHanko : workspace.leftHanko);
    return { executable };
  }

  const ops: SettlementOp[] = [];
  let totalAmount = 0n;
  for (const [rawTokenId, delta] of account.state.deltas) {
    const tokenId = asTokenId(rawTokenId);
    if ((account.state.requestedRebalance.get(tokenId) ?? 0n) > 0n) continue;
    const derived = deriveDelta(delta, hubIsLeft);
    if (derived.outTotalHold === undefined) {
      throw new Error(
        `deriveDelta missing outTotalHold for token ${String(tokenId)} on ${counterpartyId}`,
      );
    }
    const free =
      derived.outCollateral > derived.outTotalHold
        ? derived.outCollateral - derived.outTotalHold
        : 0n;
    // INVARIANT: the soft limit is a USD amount, so only an anchored token can
    // exceed it. Collateral of an unanchored token stays where it was put.
    const anchor = run.anchorOf(tokenId);
    if (anchor.kind !== 'anchored') continue;
    const softLimit = getDefaultRebalancePolicy(anchor).r2cRequestSoftLimit;
    if (free <= softLimit) continue;
    run.debug({
      step: 2,
      status: 'ok',
      event: 'c2r_withdraw_overcollateralized',
      counterpartyId,
      tokenId,
      outCollateral: String(derived.outCollateral),
      outHold: String(derived.outTotalHold),
      freeOutCollateral: String(free),
      c2rWithdrawSoftLimit: String(softLimit),
      withdrawAmount: String(free),
    });
    ops.push({ type: 'c2r', tokenId, amount: free });
    totalAmount += free;
  }
  return {
    executable: false,
    ...(ops.length > 0 && totalAmount > 0n
      ? { plan: { counterpartyId, ops, totalAmount } }
      : {}),
  };
};

const collectC2RWork = (
  run: RebalanceRun,
  canTouchBatch: boolean,
  room: number,
): { plans: C2RPlan[]; executable: string[]; waitsForRoom: boolean } => {
  const plans: C2RPlan[] = [];
  const executable: string[] = [];
  for (const [counterpartyId, account] of rebalanceAccounts(run.replica.state)) {
    const work = collectC2RAccountWork(run, counterpartyId, account, canTouchBatch);
    if (work.plan) plans.push(work.plan);
    if (work.executable) executable.push(counterpartyId);
  }
  plans.sort((left, right) => compareBigDesc(left.totalAmount, right.totalAmount));
  if (plans.length > HUB_MAX_C2R_PER_TICK) {
    console.warn(
      `⚠️ Hub rebalance: capped C→R proposals this tick ` +
      `${HUB_MAX_C2R_PER_TICK}/${plans.length}`,
    );
  }
  if (executable.length > HUB_MAX_C2R_PER_TICK) {
    console.warn(
      `⚠️ Hub rebalance: capped C→R executes this tick ` +
      `${HUB_MAX_C2R_PER_TICK}/${executable.length}`,
    );
  }
  return {
    plans: plans.slice(0, HUB_MAX_C2R_PER_TICK),
    executable: executable.slice(0, Math.min(HUB_MAX_C2R_PER_TICK, room)),
    waitsForRoom: executable.length > room,
  };
};

const queueC2RWork = (
  run: RebalanceRun,
  plans: readonly C2RPlan[],
  executable: readonly string[],
): void => {
  for (const plan of plans) {
    run.localEntityTxs.push({
      type: 'settle_propose',
      data: {
        counterpartyEntityId: plan.counterpartyId,
        ops: plan.ops,
        executorIsLeft: isLeftEntity(run.hubId, plan.counterpartyId),
        memo: 'auto-c2r-rebalance',
      },
    });
    crontabLog.debug('rebalance.c2r.propose_queued', {
      counterparty: shortId(plan.counterpartyId),
      ops: plan.ops.length,
      amount: plan.totalAmount.toString(),
    });
    run.debug({
      step: 2,
      status: 'ok',
      event: 'c2r_settle_propose_queued',
      counterpartyId: plan.counterpartyId,
      ops: plan.ops.length,
      amount: String(plan.totalAmount),
    });
  }
  for (const counterpartyId of executable) {
    run.localEntityTxs.push({
      type: 'settle_execute',
      data: { counterpartyEntityId: counterpartyId },
    });
    crontabLog.debug('rebalance.c2r.execute_queued', {
      counterparty: shortId(counterpartyId),
    });
    run.debug({
      step: 2,
      status: 'ok',
      event: 'c2r_settle_execute_queued',
      counterpartyId,
    });
  }
};

const queueRebalanceBroadcast = (
  run: RebalanceRun,
  canTouchBatch: boolean,
  queuedR2C: number,
  queuedC2RExec: number,
  waitsForRoom: boolean,
): void => {
  // An aborted batch is the only copy of requests whose submitted marker forbids a new draft.
  // Nothing else sends it again, so waiting for unrelated work would strand it.
  const recovered = run.replica.state.jBatchState?.recoveryBatches?.length ?? 0;
  // Work that found no room waits for the draft, so the draft leaves.
  const hasBatchWork = queuedR2C > 0 || queuedC2RExec > 0 || recovered > 0 || waitsForRoom;
  if (!hasBatchWork) return;
  const sentPending = Boolean(run.replica.state.jBatchState?.sentBatch);
  const shouldBroadcast =
    canTouchBatch &&
    !sentPending &&
    !run.execution.manualBroadcastInInput;
  if (shouldBroadcast) {
    // Not an automatic send: that one takes no deposit. It sends the whole draft, so an operation that an operator of
    // this Hub added and has not signed leaves with it. Accepted for release 3.
    run.localEntityTxs.push({ type: 'j_broadcast', data: {} });
    crontabLog.debug('rebalance.broadcast_queued', {
      hub: shortId(run.hubId, 8),
      sentPending,
      queuedR2C,
      queuedC2RExec,
    });
    run.debug({
      step: 3,
      status: 'ok',
      event: 'j_broadcast_queued',
      queuedCount: queuedR2C + queuedC2RExec,
      sentBatchPending: sentPending,
    });
    return;
  }
  console.warn(
    `[REB][3][BROADCAST_ENTITY_TX_SKIPPED] hub=${run.hubId.slice(-8)} ` +
    `reason=${run.execution.manualBroadcastInInput
      ? 'manual-broadcast-in-input'
      : 'sent_batch_pending-or-batch-locked'} ` +
    `sentPending=${sentPending} canTouchBatch=${canTouchBatch} ` +
    `queuedR2C=${queuedR2C} queuedC2RExec=${queuedC2RExec}`,
  );
  run.debug({
    step: 3,
    status: 'blocked',
    event: 'j_broadcast_skipped',
    queuedCount: queuedR2C + queuedC2RExec,
    sentBatchPending: sentPending,
  });
};

/**
 * A reverted batch leaves no event, and nothing else goes on chain while it counts as in flight: not even the answer to
 * a dispute or its exit. So every Entity, not only a Hub, withdraws a stale batch and signs its operations again.
 * The chain may have spent the nonce of a failed one on the same transfers; only an operator can tell.
 */
const withdrawStaleBatch = (state: EntityState): EntityInput | null => {
  const sent = state.jBatchState?.sentBatch;
  if (!sent || sent.terminalFailure) return null;
  // Only the Entity clock: the Runtime clock differs per validator, and so would the decision.
  const ageMs = state.timestamp - (sent.lastSubmittedAt || state.jBatchState?.lastBroadcast || 0);
  if (ageMs <= SENT_BATCH_STALE_MS) return null;
  return {
    entityId: state.entityId,
    signerId: getEntityLeaderState(state).activeValidatorId,
    entityTxs: [{ type: 'j_abort_sent_batch', data: { reason: 'no chain event', requeueToCurrent: true } }],
  };
};

export async function hubRebalanceHandler(
  env: EntityRuntimeContext,
  replica: EntityTransitionContext,
  _task: CrontabTaskState,
  execution: CrontabExecutionContext,
): Promise<EntityInput[]> {
  const withdrawal = withdrawStaleBatch(replica.state);
  if (withdrawal) return [withdrawal];
  if (!replica.state.hubRebalanceConfig) return [];
  assertNoTokenlessHubRawOverrides(replica.state.hubRebalanceConfig);
  const run = createRebalanceRun(env, replica, execution);
  const canTouchBatch = !(replica.state.jBatchState ??= initJBatch()).sentBatch;

  const r2cTargets = collectR2CTargets(run);
  const r2c = queueR2CTargets(run, r2cTargets, canTouchBatch);
  const room = canTouchBatch ? scheduledBatchRoom(replica.state.jBatchState.batch) : 0;
  const c2r = collectC2RWork(run, canTouchBatch, room);
  queueC2RWork(run, c2r.plans, c2r.executable);
  queueRebalanceBroadcast(
    run, canTouchBatch, r2c.queued, c2r.executable.length, r2c.waitsForRoom || c2r.waitsForRoom,
  );
  if (run.localEntityTxs.length > 0) {
    run.outputs.push({
      entityId: replica.entityId,
      signerId: run.signerId,
      entityTxs: run.localEntityTxs,
    });
  }
  return run.outputs;
}
