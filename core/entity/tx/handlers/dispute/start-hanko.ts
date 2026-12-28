import { haltRuntimeFailure } from "../../../../protocol/errors/failure-taxonomy";

import type { AccountReplica } from '../../../../types/account';
import type { EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import { addMessage } from '../../../frame-events';
import { createDisputeProofHashWithNonce } from '../../../../protocol/dispute/proof-builder';
import { buildAccountProofBodyFromJurisdictions } from '../../../../account/consensus/helpers';
import { verifyHankoForHash, verifyHankoForHashSync } from '../../../../hanko/signing';
import { hasNonEmptyHanko, resolveEffectiveCounterpartyDisputeProof } from '../../../../account/tx/handlers/j-events/finality';
import {
  getCertifiedBoardNodeStore,
  resolveObserverCertifiedBoardHash,
} from '../../../../jurisdiction/machine/board-registry';
import { disputeLog, resolveDepositoryHankoDomain } from './shared';
import { proofBodyAwaitsReveals } from './start-admission';
import type { FinalProofSelection } from './finalize-proof';
import type { StartEvidence } from './start-evidence';

export type DisputeHankoFreshness = 'no_domain' | 'current' | 'grace' | 'stale';

export type UsableCounterpartyProofResult =
  | Readonly<{
      usable: true;
      source: 'postSettlement' | 'stored';
      freshness: DisputeHankoFreshness;
      hanko: string;
      nonce: number | undefined;
      proposerIsLeft: boolean | undefined;
      proofBodyHash: string | undefined;
      disputeHash: string | undefined;
    }>
  | Readonly<{
      usable: false;
      freshness: DisputeHankoFreshness | 'missing';
      explicitEmpty: boolean;
    }>;

const isCompleteDisputeProofAboveJNonce = (
  candidate: { nonce: number | undefined; proposerIsLeft: boolean | undefined; proofBodyHash: string | undefined },
  jNonce: number,
): boolean =>
  typeof candidate.nonce === 'number'
  && Number.isSafeInteger(candidate.nonce)
  && candidate.nonce > jNonce
  && Boolean(candidate.proofBodyHash)
  && typeof candidate.proposerIsLeft === 'boolean';

const evalDisputeCandidateFreshness = (
  sourceState: EntityState,
  account: AccountReplica,
  counterpartyId: string,
  env: EntityRuntimeContext,
  jNonce: number,
  candidate: { hanko: string; nonce: number | undefined; proposerIsLeft: boolean | undefined; proofBodyHash: string | undefined },
  allowBareMarker: boolean,
): DisputeHankoFreshness => {
  if (allowBareMarker && candidate.proofBodyHash === undefined && candidate.nonce === undefined) return 'current';
  if (!isCompleteDisputeProofAboveJNonce(candidate, jNonce)) return 'stale';
  return checkDisputeProofHankoFreshnessSync(
    sourceState,
    account,
    counterpartyId,
    candidate.nonce as number,
    candidate.proposerIsLeft as boolean,
    candidate.proofBodyHash as string,
    candidate.hanko,
    env,
  );
};

/**
 * Selects the highest-nonce counterparty dispute proof eligible for `prepareDispute`,
 * `disputeStart`, and `deferIfStalePeerHanko` (standard current / 7-day-grace verification).
 * If an un-adopted `postSettlementDisputeProof` (`N+1`) is `'stale'`/`'no_domain'`, falls back
 * to the stored proof (`N`) only when `N` is a complete proof strictly above `jNonce`.
 */
export const resolveUsableCounterpartyDisputeProof = (
  sourceState: EntityState,
  account: AccountReplica,
  counterpartyId: string,
  env: EntityRuntimeContext,
): UsableCounterpartyProofResult => {
  const jNonce = Number(account.state.jNonce ?? 0);
  const effective = resolveEffectiveCounterpartyDisputeProof(account);
  const localIsLeft = account.proofHeader.fromEntity.toLowerCase() === account.state.leftEntity.toLowerCase();
  const post = account.state.settlementWorkspace?.postSettlementDisputeProof;
  const postHanko = localIsLeft ? post?.rightHanko : post?.leftHanko;
  const storedHanko = account.counterpartyDisputeProofHanko;

  if (!hasNonEmptyHanko(effective.hanko)) {
    const explicitEmpty = (storedHanko !== undefined && !hasNonEmptyHanko(storedHanko))
      || (postHanko !== undefined && !hasNonEmptyHanko(postHanko));
    return { usable: false, freshness: 'missing', explicitEmpty };
  }

  const effectiveIsPost = Boolean(
    post
    && hasNonEmptyHanko(postHanko)
    && Number(account.counterpartyDisputeProofNonce ?? 0) < post.nonce
    && effective.nonce === post.nonce
    && effective.hanko === postHanko,
  );
  const effectiveFreshness = evalDisputeCandidateFreshness(
    sourceState, account, counterpartyId, env, jNonce,
    { hanko: effective.hanko, nonce: effective.nonce, proposerIsLeft: effective.proposerIsLeft, proofBodyHash: effective.proofBodyHash },
    !effectiveIsPost,
  );
  if (effectiveFreshness === 'current' || effectiveFreshness === 'grace') {
    return {
      usable: true,
      source: effectiveIsPost ? 'postSettlement' : 'stored',
      freshness: effectiveFreshness,
      hanko: effective.hanko,
      nonce: effective.nonce,
      proposerIsLeft: effective.proposerIsLeft,
      proofBodyHash: effective.proofBodyHash,
      disputeHash: effective.disputeHash,
    };
  }

  // Only when an un-adopted post-settlement proof is expired/no_domain may we use
  // the stored proof, and only if it is complete and strictly above jNonce.
  const storedNonce = account.counterpartyDisputeProofNonce;
  const storedCandidate = {
    hanko: storedHanko ?? '',
    nonce: storedNonce,
    proposerIsLeft: account.counterpartyDisputeProofProposerIsLeft,
    proofBodyHash: account.counterpartyDisputeProofBodyHash,
  };
  if (effectiveIsPost && hasNonEmptyHanko(storedHanko) && isCompleteDisputeProofAboveJNonce(storedCandidate, jNonce)) {
    const storedFreshness = evalDisputeCandidateFreshness(sourceState, account, counterpartyId, env, jNonce, storedCandidate, false);
    if (storedFreshness === 'current' || storedFreshness === 'grace') {
      return {
        usable: true,
        source: 'stored',
        freshness: storedFreshness,
        hanko: storedHanko,
        nonce: storedNonce,
        proposerIsLeft: account.counterpartyDisputeProofProposerIsLeft,
        proofBodyHash: account.counterpartyDisputeProofBodyHash,
        disputeHash: account.counterpartyDisputeHash,
      };
    }
    return { usable: false, freshness: storedFreshness, explicitEmpty: false };
  }

  return { usable: false, freshness: effectiveFreshness, explicitEmpty: false };
};

/**
 * Synchronous board-authority classification for a counterparty dispute Hanko.
 * Distinguishes current board from retired board inside 7-day grace so
 * counter-dispute routing avoids time-of-check vs time-of-mining expiry races.
 */
export const checkDisputeProofHankoFreshnessSync = (
  sourceState: EntityState,
  account: AccountReplica,
  counterpartyId: string,
  signedNonce: number,
  proposerIsLeft: boolean,
  proofBodyHash: string,
  counterpartyHanko: string,
  env: EntityRuntimeContext,
): DisputeHankoFreshness => {
  const domain = resolveDepositoryHankoDomain(sourceState);
  if (!domain) return 'no_domain';
  const disputeHash = createDisputeProofHashWithNonce(
    account.state,
    proofBodyHash,
    domain,
    signedNonce,
    proposerIsLeft,
  );
  const boardHash = resolveObserverCertifiedBoardHash(
    sourceState,
    getCertifiedBoardNodeStore(env),
    counterpartyId,
  );
  const verification = verifyHankoForHashSync(
    counterpartyHanko,
    disputeHash,
    counterpartyId,
    env,
    {
      ...(boardHash ? { registeredBoardHash: boardHash } : {}),
      observerState: sourceState,
    },
  );
  if (!verification.valid) return 'stale';
  return verification.usedPreviousBoard === true ? 'grace' : 'current';
};

/**
 * Shared route classification for `j-events`, `dispute-deadline-hook`, and `finalize`.
 * Any proof requiring reveals OR signed by a non-current board (even while
 * still inside 7-day grace) must lock through `counterDisputes` before `T` to
 * eliminate time-of-check vs time-of-mining expiry races against `Court.sol:583`.
 * At/after `T` without a selected counter-proof, reveal-free `'grace'` proofs
 * remain eligible for 1-tx `disputeFinalize`, while reveal-bearing, `'stale'`,
 * and `'no_domain'` proofs stay blocked.
 */
export const classifyCounterProofRoute = (
  sourceState: EntityState,
  account: AccountReplica,
  counterpartyId: string,
  selection: Pick<
    FinalProofSelection,
    'shouldUseCounterProof' | 'finalNonce' | 'proposerIsLeft' | 'finalProofbody' | 'finalProofbodyHash' | 'finalizeSig'
  >,
  env: EntityRuntimeContext,
  clauseEvaluator: string,
): Readonly<{
  awaitsReveal: boolean;
  freshness: DisputeHankoFreshness;
  needsCounterLockBeforeT: boolean;
  blockedAfterTWithoutLock: boolean;
}> => {
  const awaitsReveal = proofBodyAwaitsReveals(selection.finalProofbody, clauseEvaluator);
  const freshness = selection.shouldUseCounterProof
    ? checkDisputeProofHankoFreshnessSync(
        sourceState,
        account,
        counterpartyId,
        selection.finalNonce,
        selection.proposerIsLeft,
        selection.finalProofbodyHash,
        selection.finalizeSig,
        env,
      )
    : 'current';
  return {
    awaitsReveal,
    freshness,
    needsCounterLockBeforeT: awaitsReveal || (selection.shouldUseCounterProof && freshness !== 'current'),
    blockedAfterTWithoutLock:
      awaitsReveal || (selection.shouldUseCounterProof && (freshness === 'stale' || freshness === 'no_domain')),
  };
};

export const verifyStartHanko = async (
  sourceState: EntityState,
  state: EntityState,
  account: AccountReplica,
  counterpartyId: string,
  evidence: StartEvidence,
  env: EntityRuntimeContext,
): Promise<boolean> => {
  const domain = resolveDepositoryHankoDomain(sourceState);
  if (!domain) {
    addMessage(state, '❌ disputeStart blocked: missing jurisdiction depository address');
    return false;
  }
  const disputeHash = createDisputeProofHashWithNonce(
    account.state,
    evidence.proofBodyHash,
    domain,
    evidence.signedNonce,
    evidence.proposerIsLeft,
  );
  if (
    evidence.storedDisputeHash?.startsWith('0x') &&
    evidence.storedDisputeHash.toLowerCase() !== disputeHash.toLowerCase()
  ) {
    throw haltRuntimeFailure("DISPUTE_STORED_HASH_MISMATCH", `DISPUTE_STORED_HASH_MISMATCH:${counterpartyId}:` +
      `${evidence.storedDisputeHash}:${disputeHash}`);
  }
  const boardHash = resolveObserverCertifiedBoardHash(
    sourceState,
    getCertifiedBoardNodeStore(env),
    counterpartyId,
  );
  const verification = await verifyHankoForHash(
    evidence.counterpartyHanko,
    disputeHash,
    counterpartyId,
    env,
    {
      ...(boardHash ? { registeredBoardHash: boardHash } : {}),
      observerState: sourceState,
    },
  );
  if (verification.valid) return true;
  const currentProof = buildAccountProofBodyFromJurisdictions(env.state, account);
  addMessage(
    state,
    `❌ Counterparty dispute proof invalid for current account snapshot; ` +
    `nonce=${evidence.signedNonce} onChain=${evidence.jNonce} source=${evidence.nonceSource}`,
  );
  disputeLog.error('start.preflight_failed', {
    entityId: sourceState.entityId,
    counterpartyEntityId: counterpartyId,
    signedNonce: evidence.signedNonce,
    nonceSource: evidence.nonceSource,
    jNonce: evidence.jNonce,
    proofHeaderNonce: account.proofHeader.nextProofNonce,
    counterpartyDisputeProofNonce: account.counterpartyDisputeProofNonce,
    storedProofBodyHash: evidence.proofBodyHash,
    storedDisputeHash: evidence.storedDisputeHash,
    currentProofBodyHash: currentProof.proofBodyHash,
    storedHashMatchesCurrent: evidence.proofBodyHash === currentProof.proofBodyHash,
    pendingFrameHeight: account.pendingFrame?.height ?? null,
    currentFrameHeight: account.currentFrame?.height ?? null,
    currentHeight: account.currentHeight,
    lockCount: account.state.locks?.size ?? 0,
    swapOfferCount: account.state.swapOffers?.size ?? 0,
    disputeHashSource: evidence.storedDisputeHash ? 'stored+recomputed' : 'recomputed',
    disputeHash,
    depositoryAddress: domain.depositoryAddress,
    recoveredEntityId: verification.entityId,
    hankoBytes: Math.max(evidence.counterpartyHanko.length - 2, 0) / 2,
  });
  return false;
};
