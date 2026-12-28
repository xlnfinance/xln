import { automaticBroadcast } from '../j-batch/automatic-broadcast';
import type { AccountReplica } from '../../../../types/account';
import type { EntityInput, EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import { addMessage } from '../../../frame-events';
import { requireAccountClauseEvaluatorAddress } from '../../../../account/consensus/helpers';
import { shortId } from '../../../../support/logger';
import { halt } from '../../processing/failures';
import { wakeLocalProposer } from '../../processing/results';
import { deferDispute, disputeLog, disputeRetryAt, latchDisputeFinalize, warnDisputeUnlessQuiet } from './shared';
import { admitDisputeFinalize } from './finalize-admission';
import { proofBodyRevealDeadline } from './start-admission';
import { classifyCounterProofRoute } from './start-hanko';
import {
  buildFinalProofPayload,
  isDisputeStarter,
  isInitialBodyExitFinalization,
  selectFinalProof,
  verifyCounterProofIdentity,
  type FinalProofSelection,
} from './finalize-proof';
import { toUnixMs, toUnixS, type UnixS, unixMsToUnixSFloor, unixSToUnixMsClamped } from '../../../../protocol/units';
import type { EntityTxHandler } from '../../apply';

type ActiveDispute = NonNullable<AccountReplica['activeDispute']>;

/** When the chain takes this finalization (null: at once), and whether the exit on the starter's body stays beside it. */
type FinalizeTerms = { submitNotBefore: UnixS | null; keepsInitialExit: boolean };

/**
 * Timing gate mirrors Account.sol:
 * - no Payments or Pulls: the non-starter may immediately accept the state
 *   selected and signed by the starter; its fresh outer Hanko makes that mutual consent
 * - the starter has no fresh response from its peer and therefore waits T
 * - Payments or Pulls present: both wait strictly after max(T, every reveal window)
 * Role is security authority, not presentation metadata. Never collapse these
 * branches into a generic fast path.
 */
const resolveFinalizeTerms = (
  state: EntityState,
  account: AccountReplica,
  active: ActiveDispute,
  counterpartyId: string,
  env: EntityRuntimeContext,
  selection: FinalProofSelection,
): FinalizeTerms | undefined => {
  const timeoutSec = toUnixS(Number(active.disputeTimeout || 0));
  const nowSec = unixMsToUnixSFloor(toUnixMs(Number(state.timestamp || 0)));
  const isPastT = timeoutSec > 0 && nowSec >= timeoutSec;
  const clauseEvaluator = requireAccountClauseEvaluatorAddress(env.state, account.state);
  const revealDeadline = proofBodyRevealDeadline(selection.finalProofbody, clauseEvaluator, active.disputeStartTimestamp);
  const awaitsReveal = revealDeadline !== undefined;
  const callerIsStarter = isDisputeStarter(state, account, active);
  const hasSelectedCounterProof = active.selectedCounterNonce !== undefined;
  // Mirror Court._starterMinFinalizeTime: starter grants the non-starter an
  // exclusive response window from max(T, revealDeadline) + 1 whenever either a
  // counter-proof was selected or the ProofBody includes Payments or Pulls.
  const { leftResponseSeconds, rightResponseSeconds } = selection.finalProofbody;
  const nonStarterGrace = callerIsStarter && (hasSelectedCounterProof || awaitsReveal)
    ? Number((active.startedByLeft ? rightResponseSeconds : leftResponseSeconds) || 0)
    : 0;
  const submitAt = (awaitsReveal ? Math.max(timeoutSec, revealDeadline) + 1 : timeoutSec) + nonStarterGrace;
  const waitUntilSubmit = (message: string): undefined =>
    deferDispute(state, counterpartyId, unixSToUnixMsClamped(toUnixS(submitAt)), message);
  if (awaitsReveal && nowSec < submitAt) return waitUntilSubmit(`⏳ Finalization waits until ${submitAt}`);

  // The chain already verified the counter-proof that it selected.
  const route = hasSelectedCounterProof
    ? undefined : classifyCounterProofRoute(state, account, counterpartyId, selection, env, clauseEvaluator);
  if (route && selection.shouldUseCounterProof) {
    // At/after T, Court.sol:583 still accepts reveal-free `'grace'` proofs in 1-tx finalize.
    if (isPastT && route.blockedAfterTWithoutLock) {
      addMessage(state, '❌ Counter-proof can no longer be locked on-chain after dispute timeout');
      return undefined;
    }
    if (!isPastT && route.needsCounterLockBeforeT) {
      return deferDispute(state, counterpartyId, disputeRetryAt(state, timeoutSec),
        '⏳ Counter-proof must be locked on-chain before finalization');
    }
  }
  const keepsInitialExit = route?.freshness === 'grace';
  if (isPastT && nowSec >= submitAt) {
    const isTimed = awaitsReveal || callerIsStarter || hasSelectedCounterProof;
    return { submitNotBefore: isTimed ? toUnixS(submitAt) : null, keepsInitialExit };
  }
  // Once Solidity has selected a registered counter-proof, neither side may
  // execute it before T—even when its ProofBody has no Payments or Pulls. The immediate
  // non-starter path below applies only to the starter-selected initial state.
  if (!route) {
    if (callerIsStarter && nowSec >= timeoutSec && nowSec < submitAt) {
      return waitUntilSubmit(`⏳ Starter waits for non-starter counter-proof grace until ${submitAt}`);
    }
    addMessage(state, `❌ selected counter-proof cannot finalize before timeout: nowSec=${nowSec}, timeoutSec=${timeoutSec}`);
    return undefined;
  }
  if (!route.needsCounterLockBeforeT && !callerIsStarter) return { submitNotBefore: null, keepsInitialExit };
  addMessage(
    state,
    `❌ disputeFinalize too early: nowSec=${nowSec}, timeoutSec=${timeoutSec}` +
      `${awaitsReveal ? ', awaits reveals' : ', starter-unilateral'}`,
  );
  warnDisputeUnlessQuiet(env, 'finalize.too_early', {
    counterparty: shortId(counterpartyId), nowSec, timeoutSec, awaitsReveal,
  });
  return undefined;
};

/** The window of a queued hash-ladder reveal is short: it leaves before disputeFinalize can enter jBatch. */
const deferFinalizeForPendingReveals = (
  state: EntityState,
  counterpartyId: string,
  active: ActiveDispute,
): EntityInput[] | null => {
  const pendingReveals = state.jBatchState?.batch.hashLadderRegistrations.length ?? 0;
  if (pendingReveals === 0) return null;
  const nextSecond = toUnixMs(Number(state.timestamp ?? 0) + 1000);
  const timeoutMs = unixSToUnixMsClamped(toUnixS(Number(active.disputeTimeout || 0)));
  const isBeforeT = Number(state.timestamp ?? 0) < timeoutMs;
  deferDispute(state, counterpartyId, isBeforeT && timeoutMs < nextSecond ? timeoutMs : nextSecond,
    `⏳ disputeFinalize deferred: ${pendingReveals} hashLadderReveal(s) must broadcast first`);
  return wakeLocalProposer(state, [automaticBroadcast()]);
};

export const handleDisputeFinalize: EntityTxHandler<'disputeFinalize'> = (newState, { data }, env) => {
  const { counterpartyEntityId: counterpartyId, description } = data;
  const notQueued = { newState, outputs: [] };
  const admitted = admitDisputeFinalize(env, newState, counterpartyId);
  if (!admitted) return notQueued;
  const { account, active } = admitted;
  const selection = selectFinalProof(newState, account, counterpartyId, env);
  if (!selection) return notQueued;
  verifyCounterProofIdentity(newState, account, counterpartyId, selection);
  const finalProof = buildFinalProofPayload(newState, account, active, counterpartyId, selection, env);
  const terms = resolveFinalizeTerms(newState, account, active, counterpartyId, env, selection);
  if (!terms) return notQueued;
  // F3: never co-batch hash-ladder reveals with finalize. A chain tip still
  // before disputeTimeout reverts RevealWindowActive and drops the reveal
  // with the finalize in the same processBatch. Flush reveals via j_broadcast.
  const revealsFirst = deferFinalizeForPendingReveals(newState, counterpartyId, active);
  if (revealsFirst) return { newState, outputs: revealsFirst };
  const batch = newState.jBatchState?.batch;
  if (!batch) throw halt('DISPUTE_FINALIZE_BATCH_STATE_MISSING');
  // Replace what waits for this peer only after every guard and deferral passed. The exit on the starter's body
  // stays beside a `'grace'` counter-finalize so expiry between broadcast and inclusion never leaves the
  // non-starter without a valid exit.
  const target = counterpartyId.toLowerCase();
  batch.disputeFinalizations = batch.disputeFinalizations.filter(entry =>
    entry.counterentity.toLowerCase() !== target
    || (terms.keepsInitialExit && isInitialBodyExitFinalization(entry, active)));
  const { submitNotBefore } = terms;
  batch.disputeFinalizations.push({
    ...finalProof,
    ...(submitNotBefore === null ? {} : { submitNotBeforeTimestamp: submitNotBefore }),
  });
  latchDisputeFinalize(env, counterpartyId, account, active, true);
  disputeLog.debug('finalize.jbatch_queued', {
    entity: shortId(newState.entityId),
    counterparty: shortId(counterpartyId),
    mode: selection.shouldUseCounterProof ? 'counter' : 'unilateral',
    finalNonce: finalProof.finalNonce,
  });
  addMessage(
    newState,
    `⚖️ Dispute finalized vs ${counterpartyId.slice(-4)} ${description ? `(${description})` : ''} - use jBroadcast to commit`,
  );
  return { newState, outputs: [] };
};
