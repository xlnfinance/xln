/**
 * Commit one already-authenticated Account frame through one Account overlay.
 * FIFO transaction order is preserved, while all touched Patricia paths are
 * prepared once at the frame boundary instead of once per transaction.
 * Human-audit importance: 100/100 — this is the bilateral money commit path.
 */
import type {
  AccountFrame,
  AccountOutput,
  AccountReplica,
} from '../../../types/account';
import type { AccountDraftReplica } from '../../state/account-state-draft';
import type { StateHash } from '../../../protocol/hashes';
import type { AccountJClaimSession } from '../../j-claims/j-claim-session';
import {
  accountTransitionView,
  beginAccountTransition,
  commitAccountTransition,
  discardAccountTransition,
  publishAccountOverlay,
} from '../../state/candidate-overlay';
import { applyAccountTx } from '../../tx/apply';
import { isLocallySentHtlcFailure } from '../../tx/apply-result';
import type { AccountConsensusContext } from '../context';
import type { HtlcEnforcementClock } from '../../htlc-deadline';
import { assertLiveCommitMatchesFrame } from '../incoming/commit-root';
import { timePerfPhase } from '../../../support/performance/profile';

export type CommittedAccountFrameTransition = Readonly<{
  accountStateRoot: StateHash;
  candidateEffects: readonly AccountOutput[];
  timedOutHashlocks: readonly string[];
}>;

type CommitAccountFrameTransitionOptions = Readonly<{
  context: AccountConsensusContext;
  account: AccountReplica;
  frame: AccountFrame;
  proposerIsLeft: boolean;
  jClaimSession: AccountJClaimSession;
  role: 'proposer/commit' | 'receiver/collision-commit';
  counterpartyCertifiedBoardHash?: string;
  htlcEnforcementClock?: HtlcEnforcementClock;
}>;

type RewoundProposalProofCursors = Readonly<{
  currentDisputeProofNonce: number | undefined;
  nextProofNonce: number | undefined;
}>;

// Proposal finalization advances currentDisputeProofNonce=N and nextProofNonce=N+1
// immediately after tx validation; worker/WAL replay without preparedCommitCache
// must see the pre-finalization floor N so the frame's own settle_transition passes.
const rewindOwnProposalProofCursors = (
  account: AccountReplica,
  draft: AccountDraftReplica,
  role: CommitAccountFrameTransitionOptions['role'],
  settlementNonce: number,
): RewoundProposalProofCursors | undefined => {
  if (role !== 'proposer/commit') return undefined;
  const pendingNonce = account.pendingAccountInput?.proposal?.disputeHanko?.proofNonce;
  if (
    typeof pendingNonce !== 'number'
    || !Number.isSafeInteger(pendingNonce)
    || pendingNonce <= 0
    || settlementNonce !== pendingNonce
    || draft.currentDisputeProofNonce !== pendingNonce
    || draft.proofHeader.nextProofNonce !== pendingNonce + 1
  ) {
    return undefined;
  }
  const saved: RewoundProposalProofCursors = {
    currentDisputeProofNonce: draft.currentDisputeProofNonce,
    nextProofNonce: draft.proofHeader.nextProofNonce,
  };
  draft.currentDisputeProofNonce = pendingNonce - 1;
  draft.proofHeader.nextProofNonce = pendingNonce;
  return saved;
};

const restoreOwnProposalProofCursors = (
  draft: AccountDraftReplica,
  saved: RewoundProposalProofCursors | undefined,
): void => {
  if (!saved) return;
  if (saved.currentDisputeProofNonce !== undefined) {
    draft.currentDisputeProofNonce = Math.max(
      Number(draft.currentDisputeProofNonce ?? 0),
      saved.currentDisputeProofNonce,
    );
  }
  if (saved.nextProofNonce !== undefined) {
    draft.proofHeader.nextProofNonce = Math.max(
      Number(draft.proofHeader.nextProofNonce ?? 0),
      saved.nextProofNonce,
    );
  }
};

/**
 * Apply ordered frame transactions to one draft, then atomically publish the
 * prepared replica shell. A failure discards every touched branch; callers
 * never observe a prefix of the frame.
 */
export const commitAccountFrameTransition = async (
  options: CommitAccountFrameTransitionOptions,
): Promise<CommittedAccountFrameTransition> => {
  const { account, frame } = options;
  const owner = timePerfPhase(
    'account.commit.beginOverlay',
    () => beginAccountTransition(account),
  );
  const draft = accountTransitionView(owner);
  const candidateEffects: AccountOutput[] = [];
  const timedOutHashlocks: string[] = [];
  const jHeight = frame.jHeight ?? account.state.lastFinalizedJHeight ?? 0;

  try {
    await timePerfPhase('account.commit.applyTxs', async () => {
      for (const tx of frame.accountTxs) {
        const savedProofCursors = tx.type === 'settle_transition' && tx.data.kind === 'hanko'
          ? rewindOwnProposalProofCursors(account, draft, options.role, tx.data.settlementNonce)
          : undefined;
        let result: Awaited<ReturnType<typeof applyAccountTx>>;
        try {
          result = await applyAccountTx(
            draft,
            tx,
            options.proposerIsLeft,
            frame.timestamp,
            jHeight,
            false,
            options.context,
            options.jClaimSession,
            options.counterpartyCertifiedBoardHash,
            options.htlcEnforcementClock,
          );
        } finally {
          restoreOwnProposalProofCursors(draft, savedProofCursors);
        }
        if (!result.ok) {
          throw new Error(
            `Frame ${frame.height} commit failed: ${tx.type} - ${result.rejection.message}`,
          );
        }
        candidateEffects.push(...(result.candidateEffects ?? []));
        if (result.outcome === 'htlc_error' && isLocallySentHtlcFailure(account, result)) {
          timedOutHashlocks.push(result.hashlock);
        }
      }
    });

    const committed = timePerfPhase(
      'account.commit.prepareOverlay',
      () => commitAccountTransition(owner, 'frameCommit'),
    );
    timePerfPhase('account.commit.publishOverlay', () => {
      publishAccountOverlay(account, committed.account);
      assertLiveCommitMatchesFrame(
        account,
        frame.accountStateRoot,
        options.role === 'proposer/commit' ? 'proposer' : 'receiver',
        frame.height,
        committed.account,
        committed.accountStateRoot,
      );
    });
    return Object.freeze({
      accountStateRoot: committed.accountStateRoot,
      candidateEffects: Object.freeze(candidateEffects),
      timedOutHashlocks: Object.freeze(timedOutHashlocks),
    });
  } catch (error) {
    if (owner.lifecycle.status === 'active') discardAccountTransition(owner);
    throw error;
  }
};
