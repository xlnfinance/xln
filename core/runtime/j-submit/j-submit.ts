import { EvmFeeReadError, prepareEvmFeeReplacement } from './evm/evm-replacement';
import { ethers } from 'ethers';
import { parseReceiptLogsToJEvents, eventCarriers, type JEventCarrier } from '../../jurisdiction/machine/events/log-decoder';
import { beginJPreparation } from './preparation-driver';
import { decodePreparedJWires, InvalidPreparedWireError, type PreparedJWires } from '../decode/prepared-j-wire';
import { findSubmitReplica, normalizeSubmitId } from '../command/submit-identity';
import type { EntityInput } from '../../entity/types';
import type { RuntimeReplica, RuntimeTx } from '../types';
import type { JInput } from '../../jurisdiction/machine/input';
import type { JAdapterFailure, JAdapterFailureCategory, JReplica, JTx } from '../../types/jurisdiction-runtime';
import type { JAdapter, JSubmitResult } from '../../jurisdiction/adapter/types';
import { getLocalSignerPrivateKey } from '../../account/crypto';
import { isBatchEmpty } from '../../jurisdiction/machine/batch';
import { indexReserveUpdatedEvents } from '../../jurisdiction/machine/events/event-evidence';
import { classifyJAdapterFailure, makeJAdapterFailureResult } from '../../protocol/errors/j-adapter-failure';
import { ensureLiveJAdapterThroughPort, getLiveJAdapter } from './live-jadapters';
import { createStructuredLogger, shortId } from '../../support/logger';
import {
  completedJSubmitAttempt,
  hasInFlightJPreparation,
  isMaintenanceJTx,
  isMatchingJSubmitBatch,
  jSubmitDueClockMs,
  makeJSubmitResultRuntimeTx,
  supersededJBatchWires,
} from './j-submit-state';
import {
  isEntityRegistryActionJTx,
  requireCanonicalEntityRegistryActionAttempt,
  type ActionJTx,
} from '../registration/entity-registry-action-submit-state';
import { makeEntityRegistryActionResultRuntimeTx } from '../registration/entity-registry-action-submit-result';
import {
  governanceAttemptIsDue,
  isGovernanceJTx,
  makeGovernanceSubmitResultRuntimeTx,
  requireCanonicalGovernanceAttempt,
  type GovernanceJTx,
} from '../registration/governance-submit-state';
import { isEntityActiveLeader } from '../../entity/consensus/leader';
import { findAwaitedReveal } from '../registration/reveal-carrier';
import { requireRuntimeMempool } from '../mempool/input-queue';
import { waitForPromiseBeforeTimeout } from '../loop/loop-drain';
import { haltRuntimeRequiresOperator } from '../replica/lifecycle';

const jSubmitLog = createStructuredLogger('runtime.jsubmit');

export type RuntimeJOutboxQueue = (
  env: RuntimeReplica,
  inputs?: EntityInput[],
  runtimeTxs?: RuntimeTx[],
  jInputs?: JInput[],
  explicitTimestamp?: number,
) => void;

export type RuntimeJSubmitDeps = {
  enqueueRuntimeInputs: RuntimeJOutboxQueue;
};

// Empty prefix attestations prove only chain liveness. They contain no event
// body, cannot advance an Entity nonce, and therefore must not starve a sealed
// submit while the watcher keeps extending an otherwise empty chain. A prefix
// with blocks is different: applying those authenticated events may retire the
// sealed nonce, so external I/O must wait for that deterministic frame.
const hasSemanticJHistoryTx = (input: EntityInput): boolean =>
  (input.entityTxs ?? []).some((tx) => tx?.type === 'j_event') ||
  [...(input.jPrefixAttestations?.values() ?? [])].some(
    (attestation) => attestation.blocks.length > 0,
  );

const captureQueuedEntityInputs = (env: RuntimeReplica): EntityInput[] => {
  const mempool = requireRuntimeMempool(env);
  return Array.isArray(mempool?.entityInputs) ? [...mempool.entityInputs] : [];
};

const prioritizeJEventsQueuedAfterSubmit = (env: RuntimeReplica, beforePoll: EntityInput[]): number => {
  const mempool = requireRuntimeMempool(env);
  if (!Array.isArray(mempool.entityInputs)) return 0;
  const current = mempool.entityInputs;
  if (current.length <= beforePoll.length) return 0;

  const newlyQueued = current.slice(beforePoll.length);
  const newlyQueuedJEvents = newlyQueued.filter(hasSemanticJHistoryTx);
  if (newlyQueuedJEvents.length === 0) return 0;

  const newlyQueuedOtherInputs = newlyQueued.filter((input) => !hasSemanticJHistoryTx(input));
  // Chain receipts caused by the just-submitted J batch must be visible before
  // same-entity local follow-ups already queued for the next R-frame. Otherwise
  // a follow-up such as j_broadcast can observe a stale sentBatch latch and
  // fail even though the chain transaction has already finalized.
  mempool.entityInputs = [...newlyQueuedJEvents, ...beforePoll, ...newlyQueuedOtherInputs];
  env.runtimeMempool = mempool;
  return newlyQueuedJEvents.length;
};

const J_EVENT_POLL_BUDGET_MS = 1_000;

// This runs under the Runtime frame writer. An RPC watcher poll first sleeps
// through its transport cooldown, up to 30 s, and a failed poll resolves like a
// complete one, so a returned poll does not prove a fresh view. Past the budget
// the poll keeps running and its events reach the mempool like those of a timer
// poll. A scenario drives the watcher by hand and waits for the whole poll.
const pollJEvents = async (env: RuntimeReplica, jAdapter: { pollNow?: () => Promise<void> }): Promise<number> => {
  if (typeof jAdapter.pollNow !== 'function') return 0;
  const beforePoll = captureQueuedEntityInputs(env);
  const poll = jAdapter.pollNow();
  if (env.scenarioMode) await poll;
  else if (!(await waitForPromiseBeforeTimeout(poll, J_EVENT_POLL_BUDGET_MS))) {
    jSubmitLog.warn('j_event.poll_over_budget', { budgetMs: J_EVENT_POLL_BUDGET_MS });
    void poll.catch(error => haltRuntimeRequiresOperator(env, error));
  }
  return prioritizeJEventsQueuedAfterSubmit(env, beforePoll);
};

const pollSubmittedJEventsBeforeFollowups = async (env: RuntimeReplica, jAdapter: { pollNow?: () => Promise<void> }): Promise<void> => {
  const prioritized = await pollJEvents(env, jAdapter);
  if (prioritized > 0) {
    jSubmitLog.debug('j_event.prioritized', { prioritized });
  }
};

const awaitAuthenticatedJEventsBeforeSubmit = async (
  env: RuntimeReplica,
  jAdapter: { pollNow?: () => Promise<void> },
): Promise<number> => {
  const alreadyQueued = captureQueuedEntityInputs(env).filter(hasSemanticJHistoryTx).length;
  return alreadyQueued > 0 ? alreadyQueued : pollJEvents(env, jAdapter);
};

const normalizedEntityId = (value: unknown): string => String(value || '').trim().toLowerCase();

const validateSealedBatchJTx = (jTx: JTx): void => {
  if (jTx.type !== 'batch') return;
  if (isBatchEmpty(jTx.data.batch)) return;
  const missing: string[] = [];
  if (!jTx.data.encodedBatch) missing.push('encodedBatch');
  if (typeof jTx.data.entityNonce !== 'number') missing.push('entityNonce');
  if (!jTx.data.hankoSignature) missing.push('hankoSignature');
  if (missing.length === 0) return;
  throw new Error(
    `J_SUBMIT_FATAL: J_BATCH_CONSENSUS_HANKO_MISSING:${jTx.entityId}:missing=${missing.join(',')}`,
  );
};

const validateDurableEntityRegistryAction = (jurisdictionName: string, jTx: JTx): void => {
  if (!isEntityRegistryActionJTx(jTx)) return;
  if (!jTx.data.runtimeSubmitAttempt) {
    throw new Error(`ENTITY_REGISTRY_ACTION_UNDURABLE_SUBMIT_REJECTED:${jTx.entityId}`);
  }
  if (!jTx.data.hankoSignature) {
    throw new Error(`ENTITY_REGISTRY_ACTION_CONSENSUS_HANKO_MISSING:${jTx.entityId}`);
  }
  requireCanonicalEntityRegistryActionAttempt(jurisdictionName, jTx);
};

const queueBatchResult = (
  env: RuntimeReplica,
  deps: RuntimeJSubmitDeps,
  jurisdictionName: string,
  jTx: Extract<JTx, { type: 'batch' }>,
  outcome: Extract<RuntimeTx, { type: 'recordJSubmitResult' }>['data']['outcome'],
  extra: { message?: string; txHash?: string; adapterFailure?: JAdapterFailure } = {},
): void => {
  const resultTx = makeJSubmitResultRuntimeTx(jTx, jurisdictionName, outcome, extra);
  deps.enqueueRuntimeInputs(env, undefined, [resultTx], undefined, env.state.timestamp);
  jSubmitLog.info('tx.result_queued', {
    entityId: shortId(jTx.entityId),
    jurisdictionName,
    attemptId: resultTx.data.attemptId,
    outcome,
  });
};

const queueEntityRegistryActionResult = (
  env: RuntimeReplica,
  deps: RuntimeJSubmitDeps,
  jurisdictionName: string,
  jTx: ActionJTx,
  outcome: Extract<RuntimeTx, { type: 'recordEntityRegistryActionSubmitResult' }>['data']['outcome'],
  extra: { message?: string; txHash?: string; adapterFailure?: JAdapterFailure } = {},
): void => {
  const resultTx = makeEntityRegistryActionResultRuntimeTx(jTx, jurisdictionName, outcome, extra);
  deps.enqueueRuntimeInputs(env, undefined, [resultTx], undefined, env.state.timestamp);
  jSubmitLog.info('entity_registry_action.result_queued', {
    entityId: shortId(jTx.entityId),
    jurisdictionName,
    attemptId: resultTx.data.attemptId,
    outcome,
  });
};

const queueGovernanceResult = (
  env: RuntimeReplica,
  deps: RuntimeJSubmitDeps,
  jurisdictionName: string,
  jTx: GovernanceJTx,
  outcome: Extract<RuntimeTx, { type: 'recordGovernanceJSubmitResult' }>['data']['outcome'],
  extra: { message?: string; txHash?: string; adapterFailure?: JAdapterFailure } = {},
): void => {
  const resultTx = makeGovernanceSubmitResultRuntimeTx(jurisdictionName, jTx, outcome, extra);
  deps.enqueueRuntimeInputs(env, undefined, [resultTx], undefined, env.state.timestamp);
};

const shouldSubmitFromThisRuntime = (env: RuntimeReplica, jTx: JTx): boolean => {
  if (jTx.type !== 'batch' && !isEntityRegistryActionJTx(jTx) && !isGovernanceJTx(jTx)) return true;
  const signerId = typeof jTx.data?.signerId === 'string' ? jTx.data.signerId.toLowerCase() : '';
  const runtimeId = typeof env.runtimeId === 'string' ? env.runtimeId.toLowerCase() : '';
  if (!signerId || !runtimeId) return true;
  if (signerId === runtimeId) return true;
  if (getLocalSignerPrivateKey(env, signerId)) return true;
  jSubmitLog.warn('sealed_batch.non_local_skipped', {
    entityId: shortId(jTx.entityId),
    signer: shortId(signerId, 8),
    runtime: shortId(runtimeId, 8),
  });
  return false;
};

const reconcileDurablyStaleEntityRegistryAction = (
  env: RuntimeReplica,
  deps: RuntimeJSubmitDeps,
  jurisdictionName: string,
  jTx: JTx,
): boolean => {
  if (!isEntityRegistryActionJTx(jTx) || !jTx.data.runtimeSubmitAttempt) return false;
  const replica = findSubmitReplica(env, jTx.entityId, jTx.data.signerId);
  if (!replica) {
    throw new Error(`ENTITY_REGISTRY_ACTION_LOCAL_REPLICA_MISSING:${jTx.entityId}:${jTx.data.signerId}`);
  }
  const pending = replica.state.entityRegistryActionState?.pending;
  if (
    pending &&
    isEntityActiveLeader(replica) &&
    normalizeSubmitId(pending.actionHash) === normalizeSubmitId(jTx.data.intent.actionHash) &&
    pending.actionNonce === jTx.data.intent.actionNonce &&
    pending.generation === jTx.data.intent.generation
  ) return false;
  queueEntityRegistryActionResult(env, deps, jurisdictionName, jTx, 'reconciled', {
    message: pending ? 'entity-registry-action-leader-changed-before-submit' : 'entity-registry-action-finalized-before-submit',
  });
  return true;
};

const reconcileDurablyAbortedBatch = (
  env: RuntimeReplica,
  deps: RuntimeJSubmitDeps,
  jurisdictionName: string,
  jTx: JTx,
): boolean => {
  if (jTx.type !== 'batch' || !jTx.data.runtimeSubmitAttempt) return false;
  const signerId = normalizedEntityId(jTx.data.signerId);
  const replica = findSubmitReplica(env, jTx.entityId, signerId);
  if (!replica) {
    throw new Error(`J_SUBMIT_FATAL: LOCAL_REPLICA_MISSING:${jTx.entityId}:${signerId}`);
  }
  const sent = replica.state.jBatchState?.sentBatch;
  if (
    sent &&
    !sent.terminalFailure &&
    isMatchingJSubmitBatch(sent, String(jTx.data.batchHash || ''), Number(jTx.data.entityNonce)) &&
    replica.state.jBatchState?.broadcastCount === jTx.data.runtimeSubmitAttempt.batchGeneration
  ) {
    return false;
  }

  // The Entity abort/rebuild or finalized nonce-collision quarantine is already
  // durable while this exact external attempt was paused. Its absence or
  // terminal marker is the authoritative tombstone: submitting the stale
  // payload after restore would resurrect an operator-aborted/impossible batch.
  queueBatchResult(env, deps, jurisdictionName, jTx, 'reconciled', {
    message: 'committed-batch-cancelled-before-submit',
  });
  // This is a successful idempotent recovery outcome: the durable abort is
  // already authoritative and the stale external attempt is tombstoned.
  // Keep it observable without classifying a healthy recovery as a warning.
  jSubmitLog.info('sealed_batch.durable_abort_reconciled', {
    entityId: shortId(jTx.entityId),
    jurisdictionName,
    attemptId: jTx.data.runtimeSubmitAttempt.attemptId,
  });
  return true;
};

/**
 * Result recording is part of the next Runtime frame, never an in-memory
 * mutation of Entity state. This is the durable bridge between external J I/O
 * and deterministic RJEA execution.
 */
const queueKnownFailure = (
  env: RuntimeReplica,
  deps: RuntimeJSubmitDeps,
  jurisdictionName: string,
  jTx: JTx,
  failure: JAdapterFailure,
  txHash?: string,
): boolean => {
  const outcome = failure.category === 'transient' ? 'transientFailure' : 'terminalFailure';
  const extra = { message: failure.message, adapterFailure: failure, ...(txHash ? { txHash } : {}) };
  if (jTx.type === 'batch') {
    queueBatchResult(env, deps, jurisdictionName, jTx, outcome, extra);
    return true;
  }
  if (isEntityRegistryActionJTx(jTx)) {
    queueEntityRegistryActionResult(env, deps, jurisdictionName, jTx, outcome, extra);
    return true;
  }
  if (isGovernanceJTx(jTx)) {
    queueGovernanceResult(env, deps, jurisdictionName, jTx, outcome, extra);
    return true;
  }
  if (isMaintenanceJTx(jTx)) {
    // These carry no Entity result to journal: a failed submit is the
    // operator's to retry. Any RPC error here used to halt the Runtime.
    jSubmitLog.error('tx.maintenance_failed', {
      type: jTx.type,
      entityId: shortId(jTx.entityId),
      jurisdictionName,
      category: failure.category,
      error: failure.message,
    });
    return true;
  }
  return false;
};

// External preparation can finish between frames. Its first result already owns
// this attempt; wait for that canonical queued input instead of producing a
// second observation (for example after-submit versus before-submit barriers).
const hasQueuedJSubmitResult = (env: RuntimeReplica, jTx: JTx): boolean => {
  if (jTx.type !== 'batch' || !jTx.data.runtimeSubmitAttempt) return false;
  const attemptId = jTx.data.runtimeSubmitAttempt.attemptId;
  return requireRuntimeMempool(env).runtimeTxs.some(tx =>
    (tx.type === 'recordJSubmitResult' || tx.type === 'replaceJPreparedTransaction')
    && tx.data.attemptId === attemptId);
};

const collectActiveJTxs = (
  env: RuntimeReplica,
  deps: RuntimeJSubmitDeps,
  jInput: JInput,
): JTx[] => {
  const now = jSubmitDueClockMs(env);
  return jInput.jTxs.filter(jTx =>
    !completedJSubmitAttempt(env, jTx) &&
    // A non-first preparation is not awaited and may still queue its own
    // preflight result; a barrier or reconcile result here would conflict.
    !hasInFlightJPreparation(env, jTx) &&
    !hasQueuedJSubmitResult(env, jTx) &&
    !reconcileDurablyAbortedBatch(env, deps, jInput.jurisdictionName, jTx) &&
    !reconcileDurablyStaleEntityRegistryAction(env, deps, jInput.jurisdictionName, jTx) &&
    (!isGovernanceJTx(jTx) || governanceAttemptIsDue(jTx, now)));
};

const queueUnavailableAdapterResults = (
  env: RuntimeReplica,
  deps: RuntimeJSubmitDeps,
  jurisdictionName: string,
  jTxs: JTx[],
  failure: JAdapterFailure,
): void => {
  for (const jTx of jTxs) {
    if (!queueKnownFailure(env, deps, jurisdictionName, jTx, failure)) {
      throw new Error(`J_SUBMIT_FATAL: ${failure.message}`);
    }
  }
};

const resolveJSubmitAdapter = async (
  env: RuntimeReplica,
  deps: RuntimeJSubmitDeps,
  jurisdictionName: string,
  activeJTxs: JTx[],
): Promise<{ adapter: JAdapter; replica: JReplica } | null> => {
  const replica = env.state.jReplicas?.get(jurisdictionName);
  if (!replica) {
    const failure = classifyJAdapterFailure(`missing_jReplica:${jurisdictionName}`, {
      category: 'transient',
      code: 'J_SUBMIT_MISSING_JREPLICA',
    });
    queueUnavailableAdapterResults(env, deps, jurisdictionName, activeJTxs, failure);
    return null;
  }

  let adapter = getLiveJAdapter(env, jurisdictionName) ?? null;
  try {
    adapter ??= await ensureLiveJAdapterThroughPort(env, jurisdictionName, {
      allowBrowserVm: typeof window !== 'undefined',
      context: `j-submit:${jurisdictionName}`,
    });
  } catch (error) {
    const failure = classifyJAdapterFailure(error);
    for (const jTx of activeJTxs) {
      if (!queueKnownFailure(env, deps, jurisdictionName, jTx, failure)) throw error;
    }
    return null;
  }
  if (adapter) return { adapter, replica };

  const failure = classifyJAdapterFailure(`missing_jAdapter:${jurisdictionName}`, {
    category: 'transient',
    code: 'J_SUBMIT_MISSING_JADAPTER',
  });
  queueUnavailableAdapterResults(env, deps, jurisdictionName, activeJTxs, failure);
  return null;
};

const deferSealedAttemptsForAuthenticatedEvents = (
  env: RuntimeReplica,
  deps: RuntimeJSubmitDeps,
  jurisdictionName: string,
  activeJTxs: JTx[],
  authenticatedJInputs: number,
): JTx[] => {
  if (authenticatedJInputs === 0) return activeJTxs;
  for (const jTx of activeJTxs) {
    if (jTx.type === 'batch') {
      queueBatchResult(env, deps, jurisdictionName, jTx, 'eventBarrier', {
        message: 'authenticated-j-events-before-submit',
      });
    } else if (isEntityRegistryActionJTx(jTx)) {
      queueEntityRegistryActionResult(env, deps, jurisdictionName, jTx, 'eventBarrier', {
        message: 'authenticated-j-events-before-submit',
      });
    } else if (isGovernanceJTx(jTx)) {
      queueGovernanceResult(env, deps, jurisdictionName, jTx, 'transientFailure', {
        message: 'authenticated-j-events-before-submit',
      });
    }
  }
  jSubmitLog.info('outbox.deferred_for_j_events', {
    jurisdictionName,
    authenticatedJInputs,
  });
  return activeJTxs.filter(jTx =>
    jTx.type !== 'batch' && !isEntityRegistryActionJTx(jTx) && !isGovernanceJTx(jTx));
};

const validateSubmitAttempt = (
  env: RuntimeReplica,
  deps: RuntimeJSubmitDeps,
  jurisdictionName: string,
  jTx: JTx,
  nativeTron: boolean,
): { wires: PreparedJWires | null } | null => {
  let wires: PreparedJWires | null = null;
  try {
    validateSealedBatchJTx(jTx);
    if (jTx.type === 'batch') {
      const attempt = jTx.data.runtimeSubmitAttempt;
      wires = decodePreparedJWires(attempt?.rawTransaction, attempt?.competingTransactions, nativeTron);
    }
    validateDurableEntityRegistryAction(jurisdictionName, jTx);
    if (isGovernanceJTx(jTx)) requireCanonicalGovernanceAttempt(jurisdictionName, jTx);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (jTx.type === 'batch') {
      queueBatchResult(env, deps, jurisdictionName, jTx, 'terminalFailure', {
        message,
        ...(error instanceof InvalidPreparedWireError
          ? { adapterFailure: { category: 'terminal', code: error.code, message } }
          : {}),
      });
      return null;
    }
    if (isEntityRegistryActionJTx(jTx) && jTx.data.runtimeSubmitAttempt) {
      queueEntityRegistryActionResult(env, deps, jurisdictionName, jTx, 'terminalFailure', { message });
      return null;
    }
    if (isGovernanceJTx(jTx) && jTx.data.runtimeSubmitAttempt) {
      queueGovernanceResult(env, deps, jurisdictionName, jTx, 'terminalFailure', { message });
      return null;
    }
    throw error;
  }

  if (shouldSubmitFromThisRuntime(env, jTx)) return { wires };
  if (jTx.type === 'batch') {
    queueBatchResult(env, deps, jurisdictionName, jTx, 'terminalFailure', {
      message: 'sealed_batch_non_local_submitter',
    });
  } else if (isEntityRegistryActionJTx(jTx)) {
    queueEntityRegistryActionResult(env, deps, jurisdictionName, jTx, 'terminalFailure', {
      message: 'entity_registry_action_non_local_submitter',
    });
  } else if (isGovernanceJTx(jTx)) {
    queueGovernanceResult(env, deps, jurisdictionName, jTx, 'terminalFailure', {
      message: 'governance_non_local_submitter',
    });
  }
  return null;
};

export const successfulJReceiptResult = (
  receipt: Parameters<typeof parseReceiptLogsToJEvents>[0],
  carriers: JEventCarrier[],
): JSubmitResult => ({
  success: true,
  txHash: receipt.hash,
  blockNumber: receipt.blockNumber,
  // Receipt evidence serves API observers only; Entity state still advances via authenticated watcher ingress.
  events: parseReceiptLogsToJEvents(receipt, carriers),
});

const reconcileKnownBatchTransaction = async (
  env: RuntimeReplica, adapter: JAdapter, jTx: JTx,
): Promise<JSubmitResult | null> => {
  if (jTx.type !== 'batch' || !jTx.data.runtimeSubmitAttempt) return null;
  const local = findSubmitReplica(env, jTx.entityId, normalizedEntityId(jTx.data.signerId))?.jSubmitState;
  if (!local?.txHash || normalizeSubmitId(local.batchHash) !== normalizeSubmitId(jTx.data.batchHash)
    || local.entityNonce !== Number(jTx.data.entityNonce)
    || local.batchGeneration !== jTx.data.runtimeSubmitAttempt.batchGeneration) return null;
  const txHash = local.txHash;
  const receipt = await adapter.provider.getTransactionReceipt(txHash);
  if (!receipt) return { success: false, txHash, error: 'J_SUBMIT_TRANSACTION_NOT_MINED', failure: {
    category: 'transient', code: 'J_SUBMIT_TRANSACTION_NOT_MINED', message: 'J_SUBMIT_TRANSACTION_NOT_MINED',
  } };
  if (receipt.hash.toLowerCase() !== txHash.toLowerCase()) throw new Error('J_SUBMIT_RECEIPT_HASH_MISMATCH');
  if (receipt.status !== 1) return { success: false, txHash, error: 'J_SUBMIT_RECEIPT_REVERTED', failure: {
    category: 'terminal', code: 'J_SUBMIT_RECEIPT_REVERTED', message: 'J_SUBMIT_RECEIPT_REVERTED',
  } };
  // Receipt observation never advances Entity state: authenticated watcher ingress does.
  return successfulJReceiptResult(receipt, eventCarriers(adapter.depository, adapter.entityRegistry));
};

/** A failed read about an already-signed wire proves nothing about that wire's fate. */
class PreparedWireReadError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'PreparedWireReadError';
  }
}

const readPreparedWire = async <T>(read: () => Promise<T>): Promise<T> => {
  try {
    return await read();
  } catch (error) {
    throw new PreparedWireReadError(error);
  }
};

const preparedWireFailure = (txHash: string, code: string, category: JAdapterFailureCategory = 'terminal'): JSubmitResult =>
  ({ ...makeJAdapterFailureResult(code, { category, code }), txHash });

const REVERT_AWAITING_FINALITY = 'J_PREPARED_RECEIPT_REVERTED_AWAITING_FINALITY';

// A revert is final only at the watcher's boundary (safe head - finality depth)
// on the canonical block. On EVM the safe head is the latest block, so without
// the depth every unfinalized revert quarantined a batch a reorg could include.
const classifyPreparedRevert = async (
  adapter: JAdapter,
  txHash: string,
  receipt: { blockNumber: number; blockHash: string },
): Promise<JSubmitResult> => {
  const awaitingFinality = preparedWireFailure(txHash, REVERT_AWAITING_FINALITY, 'transient');
  const depth = adapter.getFinalityDepth?.();
  const safeHead = await readPreparedWire(async () => adapter.getCurrentBlockNumber?.());
  if (safeHead === undefined || depth === undefined || !Number.isSafeInteger(depth) || depth < 0
    || safeHead - depth < receipt.blockNumber) return awaitingFinality;
  const block = await readPreparedWire(async () => adapter.provider.getBlock(receipt.blockNumber));
  if (!block || String(block.hash).toLowerCase() !== receipt.blockHash.toLowerCase()) return awaitingFinality;
  return { ...makeJAdapterFailureResult('transaction reverted', { category: 'terminal' }), txHash };
};

// Only a contradiction or a finalized revert is terminal for a signed wire. A
// read failure is retried: ethers reports most node errors ("header not found",
// rate limits) as UNKNOWN_ERROR, which the generic classifier calls terminal.
const submitPreparedJBatch = async (adapter: JAdapter, wires: PreparedJWires): Promise<JSubmitResult> => {
  const { active, raw, siblings } = wires;
  const txHash = active.hash;
  try {
    const notMined = preparedWireFailure(txHash, 'J_SUBMIT_TRANSACTION_NOT_MINED', 'transient');
    let receipt: ethers.TransactionReceipt | null = null;
    for (const { hash } of [...siblings, active]) {
      receipt = await readPreparedWire(() => adapter.provider.getTransactionReceipt(hash));
      if (receipt) {
        if (receipt.hash.toLowerCase() !== hash.toLowerCase()) return preparedWireFailure(hash, 'J_PREPARED_RECEIPT_HASH_MISMATCH');
        if (receipt.status !== 1) return await classifyPreparedRevert(adapter, hash, receipt);
        return successfulJReceiptResult(receipt, eventCarriers(adapter.depository, adapter.entityRegistry));
      }
    }
    if (!receipt) {
      const pending = adapter.mode === 'tron' ? null : await readPreparedWire(() => adapter.provider.getTransaction(txHash));
      if (pending) return notMined;
      const hash = await adapter.broadcastPreparedTransaction(raw);
      if (hash.toLowerCase() !== txHash.toLowerCase()) return preparedWireFailure(txHash, 'J_PREPARED_BROADCAST_HASH_MISMATCH');
      // This runs under the Runtime frame writer: read once, never wait for
      // mining. The receipt only serves API observers; the watcher and the next
      // retry of this exact wire observe inclusion.
      receipt = await readPreparedWire(() => adapter.provider.getTransactionReceipt(txHash));
      if (!receipt) return notMined;
    }
    if (receipt.hash.toLowerCase() !== txHash.toLowerCase()) return preparedWireFailure(txHash, 'J_PREPARED_RECEIPT_HASH_MISMATCH');
    if (receipt.status !== 1) return await classifyPreparedRevert(adapter, txHash, receipt);
    return successfulJReceiptResult(receipt, eventCarriers(adapter.depository, adapter.entityRegistry));
  } catch (error) {
    if (error instanceof PreparedWireReadError) {
      return { ...makeJAdapterFailureResult(error, { category: 'transient', code: 'J_PREPARED_CHAIN_READ_UNAVAILABLE' }), txHash };
    }
    const classified = classifyJAdapterFailure(error);
    const isRevert = /staticCall revert|execution reverted|\brevert(?:ed)?\b|panic\b/i.test(classified.message);
    return {
      ...makeJAdapterFailureResult(error, { category: isRevert ? 'terminal' : 'transient' }),
      txHash,
    };
  }
};

const submitJTxToAdapter = async (
  env: RuntimeReplica,
  adapter: JAdapter,
  jTx: JTx,
  wires: PreparedJWires | null,
): Promise<JSubmitResult> => {
  if (wires) return submitPreparedJBatch(adapter, wires);
  const known = await reconcileKnownBatchTransaction(env, adapter, jTx);
  if (known) return known;
  const submitData = jTx.data as { signerId?: unknown } | undefined;
  const signerId = typeof submitData?.signerId === 'string' ? submitData.signerId : undefined;
  const signerPrivateKey = signerId ? getLocalSignerPrivateKey(env, signerId) : null;
  return adapter.submitTx(jTx, {
    env,
    ...(signerId ? { signerId } : {}),
    ...(signerPrivateKey ? { signerPrivateKey } : {}),
    timestamp: jTx.timestamp ?? env.state.timestamp,
  });
};

const recordSuccessfulSubmit = async (
  env: RuntimeReplica,
  deps: RuntimeJSubmitDeps,
  jurisdictionName: string,
  adapter: JAdapter,
  jTx: JTx,
  result: JSubmitResult,
): Promise<void> => {
  indexReserveUpdatedEvents(env, result.events);
  jSubmitLog.debug('tx.submit_ok', {
    type: jTx.type,
    entityId: shortId(jTx.entityId),
    jurisdictionName,
    events: result.events?.length ?? 0,
    txHash: result.txHash ?? null,
  });
  await pollSubmittedJEventsBeforeFollowups(env, adapter);
  const extra = result.txHash ? { txHash: result.txHash } : {};
  if (jTx.type === 'batch') {
    queueBatchResult(env, deps, jurisdictionName, jTx, 'submitted', extra);
  } else if (isEntityRegistryActionJTx(jTx)) {
    queueEntityRegistryActionResult(env, deps, jurisdictionName, jTx, 'submitted', extra);
  } else if (isGovernanceJTx(jTx)) {
    queueGovernanceResult(env, deps, jurisdictionName, jTx, 'submitted', extra);
  }
};

const recordFailedSubmit = async (
  env: RuntimeReplica,
  deps: RuntimeJSubmitDeps,
  jurisdictionName: string,
  adapter: JAdapter,
  jTx: JTx,
  result: JSubmitResult,
): Promise<void> => {
  if (jTx.type === 'batch') {
    const authenticatedJInputs = await awaitAuthenticatedJEventsBeforeSubmit(env, adapter);
    if (authenticatedJInputs > 0) {
      queueBatchResult(env, deps, jurisdictionName, jTx, 'eventBarrier', {
        message: 'authenticated-j-events-after-submit-failure',
      });
      jSubmitLog.info('tx.failure_deferred_for_j_events', {
        entityId: shortId(jTx.entityId),
        jurisdictionName,
        authenticatedJInputs,
        error: result.error,
        failure: result.failure,
        txHash: result.txHash,
      });
      return;
    }
  }
  const message = result.error || 'unknown';
  const failure = result.failure ?? classifyJAdapterFailure(message);
  const fields = {
    type: jTx.type,
    entityId: shortId(jTx.entityId),
    jurisdictionName,
    error: message,
  };
  const attempt = jTx.type === 'batch' ? jTx.data.runtimeSubmitAttempt : undefined;
  if (attempt && attempt.attemptNumber >= 3 && !attempt.rawTransaction && !result.txHash &&
    failure.category === 'transient' && ['CALL_EXCEPTION', 'NO_ACTIVE_DISPUTE'].includes(failure.code)) {
    // RPC simulation is not chain authority: alert the operator, but retain retries.
    jSubmitLog.warn('tx.preflight_revert_retrying', {
      ...fields, attemptNumber: attempt.attemptNumber, batchHash: jTx.type === 'batch' ? jTx.data.batchHash : undefined,
    });
  } else if (failure.code === 'STALE_FINALIZATION_AWAITING_FINALITY') {
    jSubmitLog.info('tx.competing_finalization_awaiting_finality', fields);
  } else if (failure.code === 'DISPUTE_FINALIZATION_AWAITING_CHAIN_TIME') {
    jSubmitLog.info('tx.dispute_finalization_awaiting_chain_time', fields);
  } else if (failure.code === 'DISPUTE_FINALIZATION_AWAITING_OWN_REVEAL') {
    jSubmitLog.info('tx.dispute_finalization_awaiting_own_reveal', fields);
  } else if (failure.code === 'J_SUBMIT_TRANSACTION_NOT_MINED') {
    jSubmitLog.info('tx.broadcast_awaiting_inclusion', { ...fields, txHash: result.txHash ?? null });
  } else {
    jSubmitLog.error('tx.submit_failed', fields);
  }
  if (queueKnownFailure(env, deps, jurisdictionName, jTx, failure, result.txHash)) return;
  if (failure.category === 'transient') throw new Error(`J_SUBMIT_TRANSIENT: ${message}`);
  throw new Error(`J_SUBMIT_FATAL: ${message}`);
};

const submitOneJTx = async (
  env: RuntimeReplica,
  deps: RuntimeJSubmitDeps,
  jurisdictionName: string,
  adapter: JAdapter,
  jTx: JTx,
): Promise<void> => {
  jSubmitLog.debug('tx.submit_start', {
    type: jTx.type,
    entityId: shortId(jTx.entityId),
    jurisdictionName,
  });
  const validated = validateSubmitAttempt(env, deps, jurisdictionName, jTx, adapter.mode === 'tron');
  if (!validated) return;
  const { wires } = validated;

  const finish = async (result: JSubmitResult): Promise<void> => {
    if (result.success) await recordSuccessfulSubmit(env, deps, jurisdictionName, adapter, jTx, result);
    else await recordFailedSubmit(env, deps, jurisdictionName, adapter, jTx, result);
  };
  // Before every signature and every broadcast, so also for a higher fee, after an expiry and after a restart. A signed
  // batch would keep the reveal itself waiting behind its nonce. In the in-process chain of the simulator nothing carries.
  const awaited = adapter.mode === 'browservm' ? undefined : findAwaitedReveal(env, jTx);
  if (awaited) {
    const code = 'DISPUTE_FINALIZATION_AWAITING_OWN_REVEAL';
    const { orderId, source, target } = awaited;
    await finish(makeJAdapterFailureResult(`${code}:${orderId}:hub=${target.entityId}:from=${source.jurisdiction}`, {
      category: 'transient', code,
    }));
    return;
  }
  let result: JSubmitResult;
  try {
    const raw = wires?.raw;
    if (wires && jTx.type === 'batch' && adapter.mode !== 'tron') {
      const feeReplacement = await prepareEvmFeeReplacement(env, adapter, jurisdictionName, jTx, wires);
      if (feeReplacement) {
        deps.enqueueRuntimeInputs(env, undefined, [feeReplacement], undefined, env.state.timestamp);
        return;
      }
    }
    const replacement = raw && adapter.mode === 'tron' && adapter.getTronExpiryEvidence
      ? await adapter.getTronExpiryEvidence(raw) : null;
    if (jTx.type === 'batch' && adapter.mode !== 'browservm' && (!raw || replacement)) {
      const signerId = jTx.data.signerId;
      const signerPrivateKey = signerId ? getLocalSignerPrivateKey(env, signerId) : null;
      await beginJPreparation(env, adapter, jurisdictionName, jTx, { env,
        ...(signerId ? { signerId } : {}), ...(signerPrivateKey ? { signerPrivateKey } : {}),
        timestamp: jTx.timestamp ?? env.state.timestamp,
        competingWires: supersededJBatchWires(env, jurisdictionName, jTx) },
        tx => deps.enqueueRuntimeInputs(env, undefined, [tx], undefined, env.state.timestamp), finish, replacement ?? undefined);
      return;
    }
    if ((env.infrastructure?.jPreparationTasks?.size ?? 0) > 0) {
      jSubmitLog.debug('tx.deferred_for_in_flight_preparation', {
        type: jTx.type,
        entityId: shortId(jTx.entityId),
        jurisdictionName,
        inFlightCount: env.infrastructure?.jPreparationTasks?.size ?? 0,
      });
      return;
    }
    result = await submitJTxToAdapter(env, adapter, jTx, wires);
  } catch (error) {
    const failure = error instanceof EvmFeeReadError
      ? classifyJAdapterFailure(error, { category: 'transient', code: 'EVM_REPLACEMENT_RPC_UNAVAILABLE' })
      : classifyJAdapterFailure(error);
    jSubmitLog.error('tx.submit_threw', {
      type: jTx.type,
      entityId: shortId(jTx.entityId),
      jurisdictionName,
      error: failure.message,
    });
    if (queueKnownFailure(env, deps, jurisdictionName, jTx, failure)) return;
    if (failure.category === 'transient') {
      throw new Error(`J_SUBMIT_TRANSIENT: ${failure.message}`);
    }
    throw error;
  }

  await finish(result);
};

const submitJInput = async (
  env: RuntimeReplica,
  deps: RuntimeJSubmitDeps,
  jInput: JInput,
): Promise<void> => {
  const activeJTxs = collectActiveJTxs(env, deps, jInput);
  if (activeJTxs.length === 0) return;
  const context = await resolveJSubmitAdapter(
    env,
    deps,
    jInput.jurisdictionName,
    activeJTxs,
  );
  if (!context) return;

  const authenticatedJInputs = await awaitAuthenticatedJEventsBeforeSubmit(env, context.adapter);
  const submitJTxs = deferSealedAttemptsForAuthenticatedEvents(
    env,
    deps,
    jInput.jurisdictionName,
    activeJTxs,
    authenticatedJInputs,
  );
  for (const jTx of [
    ...submitJTxs.filter(isMaintenanceJTx),
    ...submitJTxs.filter(tx => !isMaintenanceJTx(tx)),
  ]) {
    await submitOneJTx(env, deps, jInput.jurisdictionName, context.adapter, jTx);
  }

  // Submission does not own the watcher cursor. The authoritative J-height
  // path is watcher poll -> processEventBatch.
  context.replica.lastBlockTimestamp = env.state.timestamp;
};

/**
 * Submit post-commit J batches after the R-frame is durable.
 *
 * This is deliberately outside Entity consensus. Every batch attempt was
 * committed by retryJSubmit before this function runs; every result is queued
 * as recordJSubmitResult so restart/replay cannot lose failure classification.
 */
export async function submitRuntimeJOutbox(
  env: RuntimeReplica,
  jOutbox: JInput[],
  deps: RuntimeJSubmitDeps,
): Promise<void> {
  if (jOutbox.length === 0) return;
  const totalJTxs = jOutbox.reduce((count, input) => count + input.jTxs.length, 0);
  jSubmitLog.debug('outbox.submit_start', { jTxs: totalJTxs, jInputs: jOutbox.length });
  const maintenanceOnly = jOutbox.filter(input => input.jTxs.every(isMaintenanceJTx));
  const otherInputs = jOutbox.filter(input => input.jTxs.some(tx => !isMaintenanceJTx(tx)));
  for (const jInput of [...maintenanceOnly, ...otherInputs]) await submitJInput(env, deps, jInput);
}
