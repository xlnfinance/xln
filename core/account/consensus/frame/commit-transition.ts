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
  AccountTx,
} from '../../../types/account';
import type { AccountDraftReplica } from '../../state/account-state-draft';
import type { StateHash } from '../../../protocol/hashes';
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
import type { AccountFailedHtlcLock } from '../types';
import { accountInputProposal } from '../flush';
import { assertLiveCommitMatchesFrame } from '../incoming/commit-root';
import { timePerfPhase } from '../../../support/performance/profile';

export type CommittedAccountFrameTransition = Readonly<{
  accountStateRoot: StateHash;
  candidateEffects: readonly AccountOutput[];
  timedOutHashlocks: readonly AccountFailedHtlcLock[];
}>;

type CommitAccountFrameTransitionOptions = Readonly<{
  context: AccountConsensusContext;
  account: AccountReplica;
  frame: AccountFrame;
  proposerIsLeft: boolean;
  role: 'proposer/commit' | 'receiver/collision-commit';
  counterpartyCertifiedBoardHash?: string;
  htlcEnforcementClock?: HtlcEnforcementClock;
}>;

type ProposalProofCursors = Readonly<{
  currentDisputeProofNonce: number | undefined;
  nextProofNonce: number;
}>;

/** Makes `nonce` the first one that this side has not used. The caller puts the saved cursors back. */
const rewindProofCursors = (account: AccountReplica | AccountDraftReplica, nonce: number): ProposalProofCursors => {
  const saved = {
    currentDisputeProofNonce: account.currentDisputeProofNonce,
    nextProofNonce: account.proofHeader.nextProofNonce,
  };
  if (saved.currentDisputeProofNonce !== undefined) {
    account.currentDisputeProofNonce = Math.min(saved.currentDisputeProofNonce, nonce - 1);
  }
  account.proofHeader.nextProofNonce = Math.min(saved.nextProofNonce, nonce);
  return saved;
};

/**
 * Signing our proposal moved the proof cursors past the nonce its settlement Hanko used, and a
 * refusal may have moved them again. A replay of the signed proposal starts below that nonce.
 * Parity: Rust `before_own_proposal`.
 */
export const rewindOwnProposalProofCursors = (
  account: AccountReplica | AccountDraftReplica,
  tx: AccountTx,
): ProposalProofCursors | undefined => {
  if (tx.type !== 'settle_transition' || tx.data.kind !== 'hanko') return undefined;
  return rewindProofCursors(account, tx.data.settlementNonce);
};

/**
 * Our own Hankos in our own proposal were made by the board of that moment, and it may have been replaced since. The
 * chain takes a dispute proof of that board for seven more days, and the peer may have acknowledged the frame already.
 * So a replay of the proposal does not judge them by the board of today. A Hanko of anyone else is checked as always.
 * Parity: Rust `replays_own_proposal`.
 */
export const trustingOwnHankos = (context: AccountConsensusContext, ownEntityId: string): AccountConsensusContext => {
  const isOwn = (entityId: string): boolean => entityId.toLowerCase() === ownEntityId.toLowerCase();
  return {
    ...context,
    resolveSettlementBoardAuthority: async (entityId, certifiedBoardHash) =>
      isOwn(entityId) ? undefined : context.resolveSettlementBoardAuthority(entityId, certifiedBoardHash),
    verifyHanko: async (hanko, hash, entityId, authority) =>
      isOwn(entityId) ? { valid: true, entityId } : context.verifyHanko(hanko, hash, entityId, authority),
  };
};

/**
 * The frame of LEFT that beats ours was signed before LEFT saw ours, so LEFT numbered its settlement from
 * what both had agreed. RIGHT judges that number by its cursors from before its own losing frame: the first
 * number that frame used. If RIGHT has signed another proof since, a refusal, nothing is turned back.
 * Parity: Rust `before_losing_proposal`.
 */
export const rewindLosingProposalProofCursors = (
  account: AccountReplica | AccountDraftReplica,
  tx: AccountTx,
): ProposalProofCursors | undefined => {
  if (tx.type !== 'settle_transition' || tx.data.kind !== 'hanko') return undefined;
  const signed = account.pendingAccountInput && accountInputProposal(account.pendingAccountInput)?.disputeHanko;
  if (!account.pendingFrame || !signed || signed.hash !== account.currentDisputeHash) return undefined;
  const settlements = account.pendingFrame.accountTxs.flatMap(own =>
    own.type === 'settle_transition' && own.data.kind === 'hanko' ? [own.data.settlementNonce] : []);
  return rewindProofCursors(account, Math.min(signed.proofNonce, ...settlements));
};

export const restoreOwnProposalProofCursors = (
  draft: AccountReplica | AccountDraftReplica,
  saved: ProposalProofCursors | undefined,
): void => {
  if (!saved) return;
  if (saved.currentDisputeProofNonce !== undefined) {
    draft.currentDisputeProofNonce = Math.max(
      Number(draft.currentDisputeProofNonce ?? 0),
      saved.currentDisputeProofNonce,
    );
  }
  draft.proofHeader.nextProofNonce = Math.max(draft.proofHeader.nextProofNonce, saved.nextProofNonce);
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
  const context = options.role === 'proposer/commit'
    ? trustingOwnHankos(options.context, account.proofHeader.fromEntity)
    : options.context;
  const owner = timePerfPhase(
    'account.commit.beginOverlay',
    () => beginAccountTransition(account),
  );
  const draft = accountTransitionView(owner);
  const candidateEffects: AccountOutput[] = [];
  const timedOutHashlocks: AccountFailedHtlcLock[] = [];
  const jHeight = frame.jHeight ?? account.state.lastFinalizedJHeight ?? 0;

  try {
    await timePerfPhase('account.commit.applyTxs', async () => {
      for (const tx of frame.accountTxs) {
        const savedProofCursors = options.role === 'proposer/commit'
          ? rewindOwnProposalProofCursors(draft, tx)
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
            context,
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
          timedOutHashlocks.push({ hashlock: result.hashlock, reason: result.reason ?? 'unknown' });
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
