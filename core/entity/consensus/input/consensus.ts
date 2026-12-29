import { haltRuntimeFailure } from "../../../protocol/errors/failure-taxonomy";

/**
 * Entity consensus: validator replicas agree on entity frames, then route
 * committed account/J-layer side effects back into the runtime.
 */

import { shortHash } from '../../../support/logger';
import { renumberEntityQueue } from '../../command';
import { nodeProcess } from '../../../support/process/runtime-process';
import type { EntityFrame, EntityInput, EntityReplica } from '../../types';
import type { EntityRuntimeContext } from '../../runtime-context';
import type { EntityTx } from '../../../types/entity-tx';
import { hasProposableAccount } from '../account/work-index';
import { isCanonicalEntityFrameDigest } from '../frame';
import {
  commitEntityConsensusInput,
  deferEntityConsensusInput,
  noopEntityConsensusInput,
  rejectEntityConsensusInput,
  effectFreeResult,
  type ApplyEntityInputContext,
  type ApplyEntityInputResult,
} from './types';
import { prepareEntityInputIngress } from './ingress';
import { admitEntityTransactions } from './admission';

import { getValidatorExecutionForFrame, normalizePrecommitBundles } from '../leader/certificates';
import { entityLog } from '../entity-log';
import { ensureLocalJPrefixAttestation, validateFrameJRange } from '../j-prefix/prefix-round';
import { preauthenticateEntityProposal } from '../proposal/preauthentication';
import { calculateQuorumPower, isSingleSignerBoard } from '../replica-validation';
import { selectEntityProposal, type EntityProposalSelection } from '../proposal/selection';
import { hasConsensusEvidence } from './phase-views';
import { handleJPrefixAttestations } from '../j-prefix/prefix-input';
import { handleLeaderTimeoutVote } from '../leader/timeout-input';
import { handleEntityBftMessage } from '../leader/bft-round';
import { replayReceivedFrame, type ReplayedFrame } from '../frame/replay';
import { finalizeCommitNotification } from '../commit/finalization';
import { handleProposedFramePrecommit } from '../proposal/input';
import { handleHashPrecommits } from '../proposal/precommit-input';
import {
  needsLeaderTransitionFrame,
  relayPreparedFrameIfReady,
  startEntityProposalIfReady,
} from '../proposal/start';
import { createEntityConsensusProfile, markEntityPhase } from '../frame/profile';
import { getFrameAuthorityState } from '../authority/board-activation';
import type { FullStateCodec } from '../authority/full-state';
import { handleMemberSync, holdForMissedFrames } from '../authority/member-sync';

export type { EntityInputOutcome } from './types';

// Perf diagnostics only: explains (input shape, mempool depth) at each proposal
// so batching regressions are visible from one HLT run's log.
const ENTITY_PROPOSAL_TRACE = nodeProcess?.env?.['XLN_ENTITY_PROPOSAL_TRACE'] === '1';

const resolveCommitExecution = async (context: ApplyEntityInputContext, frame: EntityFrame): Promise<ReplayedFrame> => {
  const candidate = getValidatorExecutionForFrame(context.workingReplica, frame);
  if (candidate) return { candidate };
  const result = validateFrameJRange(context, frame, 'COMMIT');
  return result ? { result } : replayReceivedFrame(context, frame, 'COMMIT');
};

async function handleCommitNotification(context: ApplyEntityInputContext): Promise<ApplyEntityInputResult | null> {
  const { entityInput, workingReplica } = context;
  const rawFrameCollectedSigs = entityInput.proposedFrame?.collectedSigs;
  if (!rawFrameCollectedSigs?.size || !entityInput.proposedFrame) {
    return null;
  }

  const proposedFrame = entityInput.proposedFrame;
  if (![proposedFrame.hash, proposedFrame.stateRoot, proposedFrame.authorityRoot].every(isCanonicalEntityFrameDigest)) {
    return rejectEntityConsensusInput(context, 'COMMIT_DIGEST_NON_CANONICAL');
  }
  if (proposedFrame.height > workingReplica.state.height + 1) {
    if (holdForMissedFrames(context, proposedFrame)) return commitEntityConsensusInput(context);
    return deferEntityConsensusInput(context, 'COMMIT_CATCH_UP_STATE_WAIT');
  }
  if (proposedFrame.height < workingReplica.state.height) {
    return noopEntityConsensusInput(context, 'COMMIT_STALE');
  }
  if (workingReplica.state.height === proposedFrame.height) {
    return workingReplica.state.prevFrameHash === proposedFrame.hash
      ? noopEntityConsensusInput(context, 'COMMIT_ALREADY_APPLIED')
      : rejectEntityConsensusInput(context, 'COMMIT_HEIGHT_HASH_CONFLICT');
  }
  const authenticationResult = preauthenticateEntityProposal(
    context,
    proposedFrame,
  );
  if (authenticationResult) return authenticationResult;
  const authorityConfig = getFrameAuthorityState(
    context.env,
    workingReplica.state,
    proposedFrame.txs,
  ).config;
  let frameCollectedSigs: Map<string, string[]>;
  try {
    frameCollectedSigs = normalizePrecommitBundles(
      authorityConfig,
      rawFrameCollectedSigs,
      'COMMIT_REJECTED',
    );
  } catch (error) {
    entityLog.error('commit.bundle_rejected', { error: error instanceof Error ? error.message : String(error) });
    return rejectEntityConsensusInput(context, 'COMMIT_BUNDLE_REJECTED');
  }
  proposedFrame.collectedSigs = frameCollectedSigs;
  const signers = Array.from(frameCollectedSigs.keys());
  const totalPower = calculateQuorumPower(authorityConfig, signers);
  if (totalPower < authorityConfig.threshold) {
    return null;
  }

  if (!isSingleSignerBoard(authorityConfig) && !proposedFrame.commitQC) {
    return rejectEntityConsensusInput(context, 'COMMIT_QC_REQUIRED');
  }

  const lockedQCHash =
    workingReplica.lockedQC?.height === proposedFrame.height ? workingReplica.lockedQC.frameHash : undefined;
  const lockedFrameHash =
    workingReplica.lockedFrame?.height === proposedFrame.height ? workingReplica.lockedFrame.hash : undefined;
  const lockedHash = lockedQCHash ?? lockedFrameHash;
  if (lockedHash && lockedHash.toLowerCase() !== proposedFrame.hash.toLowerCase()) {
    entityLog.info('commit.verified_commit_overrides_stale_lock', {
      locked: shortHash(lockedHash),
      committed: shortHash(proposedFrame.hash),
    });
  }

  const resolved = await resolveCommitExecution(context, proposedFrame);
  if ('result' in resolved) {
    const { result } = resolved;
    // INVARIANT(certified-commit-prevents-fork): A proposedFrame that already passed
    // preauthentication + quorum signature checks at height+1 is final. Waiting for local
    // J-history must raise memberSync.signsFrom so pendingLeaderTimeout cannot certify a
    // conflicting frame at the same height (e.g. on a 1-of-2 board).
    if (
      result.outcome.kind === 'deferred' &&
      result.outcome.reason === 'COMMIT_J_PREFIX_HISTORY_WAIT' &&
      holdForMissedFrames(context, proposedFrame)
    ) {
      return commitEntityConsensusInput(context);
    }
    return result;
  }
  return finalizeCommitNotification(context, proposedFrame, resolved.candidate, frameCollectedSigs);
}

const hasLocalConsensusWork = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  trustedLocalEntityTxs: EntityInput['entityTxs'],
): boolean =>
  Boolean(trustedLocalEntityTxs?.length) ||
  replica.mempool.length > 0 ||
  needsLeaderTransitionFrame(replica) ||
  hasProposableAccount(env, replica.state);

const traceEntityProposal = (
  context: ApplyEntityInputContext,
  selection: EntityProposalSelection,
  input: EntityInput,
  deferProposal: boolean,
  accountWorkOnly: boolean,
): void => {
  if (!ENTITY_PROPOSAL_TRACE) return;
  entityLog.info('proposal.trace', {
    entity: String(context.workingReplica.entityId || '').slice(-8),
    height: context.workingReplica.state.height,
    mempoolTxs: context.workingReplica.mempool.length,
    selectedTxs: selection.proposalTxs.length,
    inputTxs: input.entityTxs?.length ?? 0,
    inputLanes: hasConsensusEvidence(input),
    deferred: deferProposal,
    accountWorkOnly,
    singleSigner: selection.isSingleSigner,
  });
};

/**
 * Inputs without consensus evidence may wait for the batch flush.
 *
 * A wake-only input (no txs, no lanes) is Runtime-derived work notification,
 * never remote consensus evidence; proposing inline per poke turned a hub's
 * wake churn into one-frame-per-poke (measured: 75% of proposals carried a
 * single tx while the mempool held p50=1). Deferring pokes to the single
 * end-of-batch flush restores one Entity frame per replica per Runtime frame.
 */
export const isProposalDeferrableEntityInput = (input: EntityInput): boolean => !hasConsensusEvidence(input);

const requiredAtomicAccountTx = (
  input: EntityInput,
  index: number | undefined,
): EntityTx | undefined => {
  if (index === undefined) return undefined;
  const tx = input.entityTxs?.[index];
  if (tx?.type !== 'accountInput') {
    throw haltRuntimeFailure(
      'RUNTIME_CROSS_J_ATOMIC_ACCOUNT_INPUT_INDEX_INVALID',
      `RUNTIME_CROSS_J_ATOMIC_ACCOUNT_INPUT_INDEX_INVALID:${input.entityId}:${index}:` +
        `${tx?.type ?? 'missing'}`,
    );
  }
  return tx;
};

type LaneHandler = (context: ApplyEntityInputContext) => ApplyEntityInputResult | null | Promise<ApplyEntityInputResult | null>;

/** Give the input to each handler of one lane. The first that answers ends the whole input. */
const runLane = async (
  context: ApplyEntityInputContext,
  phase: string,
  ...handlers: LaneHandler[]
): Promise<ApplyEntityInputResult | null> => {
  markEntityPhase(context.env, `apply.entity.${phase}`);
  for (const handle of handlers) {
    const result = await handle(context);
    if (result) return result;
  }
  return null;
};

type ApplyEntityInputOptions = {
  trustedLocalRuntimeProtocol?: 'cross-j' | 'account-work';
  promoteCandidateState?: boolean;
  /** Index of the raw AccountInput required by a Runtime atomic cohort. */
  requiredEntityTxIndex?: number;
  /**
   * Admit the input's transactions into the replica mempool without opening
   * a proposal. The Runtime batch flushes every touched replica once at the
   * end of the frame, so N plain inputs become one Entity frame (R → E → A).
   */
  deferProposal?: boolean;
  /** Runtime owns the backup format in which one device hands the full state to another. */
  fullStateCodec?: FullStateCodec;
};

const updatePaymentHoldWake = (
  workingReplica: EntityReplica,
  { accountWorkOnly, proposalTxs, proposalSelection: { reason, nextHoldRetryAt } }: EntityProposalSelection,
): void => {
  if (
    !accountWorkOnly
    && workingReplica.mempool.length > 0
    && !workingReplica.proposal
    && !workingReplica.lockedFrame
    && proposalTxs.length === 0
    && reason === 'LOCAL_ACCOUNT_QUEUE_CAPACITY_DEFERRED'
    && nextHoldRetryAt !== undefined
  ) {
    workingReplica.paymentHoldWake = {
      retryAt: nextHoldRetryAt,
      entityHeight: workingReplica.state.height,
      mempoolLength: workingReplica.mempool.length,
    };
  } else {
    delete workingReplica.paymentHoldWake;
  }
};

/** Main entity input processor: handles consensus, proposals, and state transitions. */
export const applyEntityInput = async (
  env: EntityRuntimeContext,
  entityReplica: EntityReplica,
  entityInput: EntityInput,
  options: ApplyEntityInputOptions = {},
): Promise<ApplyEntityInputResult> => {
  const profile = createEntityConsensusProfile();
  const trustedLocalCrossJurisdiction = options.trustedLocalRuntimeProtocol === 'cross-j';
  const accountWorkOnly = options.trustedLocalRuntimeProtocol === 'account-work';
  markEntityPhase(env, 'apply.entity.ingress');
  const ingress = prepareEntityInputIngress(
    env,
    entityReplica,
    entityInput,
    options.trustedLocalRuntimeProtocol,
    options.promoteCandidateState !== false,
    options.requiredEntityTxIndex !== undefined,
  );
  if (!ingress.accepted) return ingress.result;
  const phaseContext = ingress.context;
  if (options.fullStateCodec) phaseContext.fullStateCodec = options.fullStateCodec;
  entityInput = phaseContext.entityInput;
  const requiredEntityTx = requiredAtomicAccountTx(entityInput, options.requiredEntityTxIndex);
  const { entityOutbox, workingReplica } = phaseContext;
  profile.checkpoint('ingress');

  const viewResult = await runLane(phaseContext, 'leader-vote', handleLeaderTimeoutVote, handleJPrefixAttestations);
  if (viewResult) return viewResult;
  markEntityPhase(env, 'apply.entity.admission');
  const { localCanPropose, trustedLocalEntityTxs } =
    await admitEntityTransactions(
      phaseContext,
      trustedLocalCrossJurisdiction,
      accountWorkOnly,
    );
  profile.checkpoint('admission');

  const commitResult = await runLane(phaseContext, 'commit-notification', handleCommitNotification)
    ?? await runLane(phaseContext, 'bft-message', handleMemberSync, handleEntityBftMessage);
  if (commitResult) return commitResult;

  if (
    options.deferProposal && !trustedLocalCrossJurisdiction && !accountWorkOnly
    && isProposalDeferrableEntityInput(entityInput)
  ) {
    profile.checkpoint('deferred');
    return commitEntityConsensusInput(phaseContext);
  }

  const proposalLaneResult = await runLane(phaseContext, 'proposal-precommit', handleProposedFramePrecommit)
    ?? await runLane(phaseContext, 'hash-precommit', handleHashPrecommits);
  if (proposalLaneResult) return proposalLaneResult;

  if (entityInput.jPrefixAttestations || hasLocalConsensusWork(env, workingReplica, trustedLocalEntityTxs)) {
    // Commit/proposal notifications above may advance the parent Entity height.
    // Only sign after those terminal paths so this validator never emits a head
    // for a parent that was committed by the same input.
    markEntityPhase(env, 'apply.entity.j-prefix');
    ensureLocalJPrefixAttestation(env, workingReplica, entityOutbox, Boolean(entityInput.jPrefixAttestations));
  }

  markEntityPhase(env, 'apply.entity.proposal-select');
  const proposalSelection = await selectEntityProposal(env, workingReplica, {
    localCanPropose,
    trustedLocalCrossJurisdiction,
    trustedLocalEntityTxs,
    accountWorkOnly,
    ...(requiredEntityTx ? { requiredEntityTx } : {}),
    checkpoint: profile.checkpoint,
  });
  traceEntityProposal(phaseContext, proposalSelection, entityInput, options.deferProposal === true, accountWorkOnly);
  markEntityPhase(env, 'apply.entity.proposal-advance');
  await relayPreparedFrameIfReady(phaseContext, localCanPropose, proposalSelection.isSingleSigner);
  const proposalResult = await startEntityProposalIfReady(phaseContext, proposalSelection, localCanPropose, profile);
  if (proposalResult) {
    delete workingReplica.paymentHoldWake;
    // This command ran before what waits and took the next number, which a waiting one of this seat may carry.
    if (trustedLocalCrossJurisdiction) renumberEntityQueue(env, workingReplica);
    return proposalResult;
  }

  if (trustedLocalCrossJurisdiction) {
    throw haltRuntimeFailure("CROSS_J_LOCAL_COMMAND_NOT_FINALIZED", `CROSS_J_LOCAL_COMMAND_NOT_FINALIZED:${workingReplica.entityId}:` +
        `proposal=${workingReplica.proposal?.hash ?? 'none'}:txs=${trustedLocalEntityTxs.length}`);
  }

  updatePaymentHoldWake(workingReplica, proposalSelection);
  // An Account-only attempt without an Entity frame or proposal leaves no trace: it is not in the WAL, so a kept
  // vote or range would be state that replay cannot rebuild. The ordinary Account wake signs and sends them again.
  return accountWorkOnly && !workingReplica.proposal
    ? effectFreeResult(entityReplica, { kind: 'committed' })
    : commitEntityConsensusInput(phaseContext);
};
