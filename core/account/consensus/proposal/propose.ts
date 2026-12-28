/**
 * Account frame proposal path. This module owns local mempool validation,
 * frame construction, and the hash manifest that Entity consensus certifies.
 */

import {
  computeAccountStateRoot,
  computeAccountStateSectionHashes,
  type AccountStateRootTiming,
} from '../../commitment/state-root';
import {
  preparedCommitCoversTxs,
  preparedCommitKey,
  preparedCommitLeavesPrivateStateUntouched,
  rememberPreparedProposalCommit,
} from './prepared-commit';
import type { AccountFrame, AccountReplica, AccountTx } from '../../../types/account';
import type { AccountConsensusContext } from '../context';
import { removeCommittedTxsFromMempool } from '../../../protocol/state/tx-multiset';
import { getPerfMs } from '../../../support/time';
import { HEAVY_LOGS } from '../../../support/debug-flags';
import { createStructuredLogger, shortId } from '../../../support/logger';
import type { ProposeAccountFrameIdle, ProposeAccountFrameResult } from '../types';
import { nonEmptyLists, proposeAccountFrameIdle, proposeAccountFrameRejected } from '../result';
import { cumulativeMarksToPhases } from '../../../support/performance/profile';
import { isRuntimePerfProfileEnabled, readRuntimePerfSlowMs } from '../../../support/performance/runtime-flags';
import { validateProposalTransactions, type ValidatedProposalTransactions } from './transactions';
import { buildProposalFrame } from './frame';
import { prepareProposalProof } from './proof';
import { finalizeAccountProposal } from './finalize';
import { rejectUnavailableProposal, selectProposalWindow } from './admission';
import { MAX_ACCOUNT_FRAME_TXS } from '../frame/hash';
import { getAccountPerspective } from '../../state/perspective';
import { traceHltSwapProposalOutcomes } from '../../../support/performance/account-delivery-trace';

const accountLog = createStructuredLogger('account');
const ACCOUNT_PROPOSAL_PROFILE =
  typeof process !== 'undefined' && process.env?.['XLN_ACCOUNT_PROPOSAL_PROFILE'] === '1';
const ACCOUNT_PROPOSAL_SLOW_MS = Math.max(
  0,
  Number(typeof process !== 'undefined' ? process.env?.['XLN_ACCOUNT_PROPOSAL_SLOW_MS'] || '250' : '250'),
);
const accountProposalProfileEnabled = (): boolean =>
  ACCOUNT_PROPOSAL_PROFILE || isRuntimePerfProfileEnabled('XLN_ACCOUNT_PROPOSAL_PROFILE');
const accountProposalSlowMs = (): number =>
  readRuntimePerfSlowMs('XLN_ACCOUNT_PROPOSAL_SLOW_MS', ACCOUNT_PROPOSAL_SLOW_MS);

const finishEmptyProposal = (
  account: AccountReplica,
  validation: ValidatedProposalTransactions,
): ProposeAccountFrameIdle => {
  const accountChanged = validation.txsToRemove.length > 0;
  if (accountChanged) {
    account.mempool = removeCommittedTxsFromMempool(account.mempool, validation.txsToRemove);
  }
  return proposeAccountFrameIdle({
    message:
      validation.deferredTxCount > 0
        ? `Transactions deferred until signed settlement finalizes: ${validation.deferredTxCount}`
        : 'All transactions failed validation',
    events: validation.events,
    proposalDroppedTransactions: validation.droppedTransactions,
    ...nonEmptyLists(validation.failed),
    ...(accountChanged ? { accountChanged: true as const } : {}),
  });
};

/** The proposer's own validated transition is reused at ACK when the live root still matches. */
const rememberProposalForAck = (
  account: AccountReplica,
  newFrame: AccountFrame,
  { clonedMachine: candidate, candidateEffects, timedOutHashlocks }: ValidatedProposalTransactions,
): void => {
  if (!preparedCommitCoversTxs(newFrame.accountTxs)) return;
  if (!preparedCommitLeavesPrivateStateUntouched(account, candidate)) return;
  rememberPreparedProposalCommit(preparedCommitKey(account, newFrame.stateHash), {
    baseRoot: computeAccountStateRoot(account.state),
    baseStatus: account.status,
    state: candidate.state,
    accountStateRoot: newFrame.accountStateRoot,
    candidateEffects,
    timedOutHashlocks,
  });
};

const logProposalStart = (account: AccountReplica, counterparty: string): void => {
  accountLog.debug('proposal.start', {
    counterparty: shortId(counterparty),
    mempool: account.mempool.length,
    pendingFrame: Boolean(account.pendingFrame),
    height: account.currentHeight,
  });
};

const logProposalWindow = (account: AccountReplica, proposalWindow: readonly AccountTx[]): void => {
  accountLog.info('proposal.frame_create', {
    txs: proposalWindow.map(tx => tx.type),
    mempool: account.mempool.length,
    frameMax: MAX_ACCOUNT_FRAME_TXS,
  });
};

const logBuiltFrame = (frame: AccountFrame, candidate: AccountReplica): void => {
  accountLog.debug('proposal.frame_built', {
    height: frame.height,
    stateHash: frame.stateHash,
    accountStateRoot: frame.accountStateRoot,
    accountStateSectionHashes: computeAccountStateSectionHashes(candidate.state),
    txs: frame.accountTxs.map(tx => tx.type),
  });
};

const proposalTimestamp = (account: AccountReplica, entityFrameTimestamp: number): number => {
  // Dual-Runtime peers advance Entity clocks independently. A lagging
  // proposer must not mint an Account frame behind the already-committed
  // bilateral watermark — clamp to the watermark (receiver-side skew checks
  // in incoming-preflight still reject hostile peer skew).
  const frameTimestamp = Math.max(entityFrameTimestamp, account.currentFrame?.timestamp ?? 0);
  if (!Number.isSafeInteger(frameTimestamp) || frameTimestamp < 0) {
    throw new Error(`ACCOUNT_PROPOSAL_ENTITY_TIMESTAMP_INVALID:${String(frameTimestamp)}`);
  }
  return frameTimestamp;
};

export async function proposeAccountFrame(
  context: AccountConsensusContext,
  account: AccountReplica,
  entityFrameTimestamp: number,
  entityJHeight?: number, // Optional: J-height from entity state for HTLC consensus
  selectedMempoolTxs?: readonly AccountTx[],
): Promise<ProposeAccountFrameResult> {
  const frameJHeight = entityJHeight ?? account.state.lastFinalizedJHeight ?? 0;
  if (context.accountAuthorityExecutionScope !== undefined) {
    return context.accountAuthorityExecutionScope.executeAccountProposal({
      account,
      timestamp: entityFrameTimestamp,
      jHeight: frameJHeight,
      entityTimestamp: entityFrameTimestamp,
      finalizedJHeight: frameJHeight,
      ...(selectedMempoolTxs === undefined ? {} : { selectedMempoolTxs }),
    });
  }
  const profileStartMs = getPerfMs();
  const profileCheckpoints: Record<string, number> = {};
  const checkpointProfile = (label: string): void => {
    profileCheckpoints[label] = Math.round(getPerfMs() - profileStartMs);
  };
  const quiet = context.quietLogs;
  const { counterparty } = getAccountPerspective(account.state, account.proofHeader.fromEntity);
  if (!quiet) logProposalStart(account, counterparty);
  const unavailable = rejectUnavailableProposal(account, quiet);
  if (unavailable) return unavailable;
  // Both sides may propose their independently observed J claim. Requiring a
  // previously committed peer claim here would deadlock bilateral finality;
  // the proof-verified Account transition is the only 2-of-2 gate.
  const proposalWindow = selectProposalWindow(account, selectedMempoolTxs);
  if (!quiet) logProposalWindow(account, proposalWindow);
  const frameTimestamp = proposalTimestamp(account, entityFrameTimestamp);
  checkpointProfile('admission');
  if (HEAVY_LOGS) {
    accountLog.debug('proof.header', {
      from: shortId(account.proofHeader.fromEntity, 8),
      to: shortId(account.proofHeader.toEntity, 8),
    });
  }
  const validation = await validateProposalTransactions({
    consensusContext: context, account, proposalWindow, frameTimestamp, frameJHeight,
  });
  traceHltSwapProposalOutcomes(proposalWindow, validation.droppedTransactions);
  checkpointProfile('validateTxs');
  if (validation.validTxs.length === 0) return finishEmptyProposal(account, validation);

  const candidate = validation.clonedMachine;
  const creditorError = context.validateLocalCreditorRisk?.(account, candidate);
  if (creditorError) {
    return proposeAccountFrameRejected(creditorError, [...validation.events, creditorError]);
  }

  // Fine-grained timing bypasses the Account-root memo by design. Enabling it
  // unconditionally made production compute the same candidate root again
  // when the Account leaf entered the Entity radix. The phase checkpoint is
  // sufficient for slow-path logs; detailed sections are explicit profiling.
  const stateRootTiming: AccountStateRootTiming | undefined = accountProposalProfileEnabled() ? {} : undefined;
  let accountStateRoot: string;
  try {
    accountStateRoot = computeAccountStateRoot(candidate.state, stateRootTiming, 'proposalFrame');
  } catch (error) {
    return proposeAccountFrameRejected(`ACCOUNT_STATE_ROOT_BUILD_FAILED: ${(error as Error).message}`);
  }
  checkpointProfile('stateRoot');
  const frame = buildProposalFrame(account, validation.validTxs, frameTimestamp, frameJHeight, accountStateRoot);
  checkpointProfile('frameHash');
  if (HEAVY_LOGS) logBuiltFrame(frame, candidate);
  const proof = prepareProposalProof(context, account, candidate);
  if ('ok' in proof) return proof;
  checkpointProfile('disputeProof');
  // Cache strictly after proof preparation succeeds so rejected proposals never populate it.
  rememberProposalForAck(account, frame, validation);
  const result = finalizeAccountProposal(account, validation, frame, proof, counterparty);
  checkpointProfile('finalize');

  const totalMs = Math.round(getPerfMs() - profileStartMs);
  if (accountProposalProfileEnabled() || totalMs >= accountProposalSlowMs()) {
    accountLog.info('proposal.profile', {
      entity: shortId(account.proofHeader.fromEntity, 8),
      counterparty: shortId(counterparty, 8),
      height: frame.height,
      txs: frame.accountTxs.length,
      txTypes: Array.from(new Set(frame.accountTxs.map(tx => tx.type))).sort(),
      optimisticBatch: validation.optimisticBatch,
      totalMs,
      phases: cumulativeMarksToPhases(profileCheckpoints, totalMs),
      stateRoot: stateRootTiming ?? {},
    });
  }
  return result;
}
