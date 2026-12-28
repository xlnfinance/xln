import { halt } from '../../processing/failures';

import type { AccountReplica } from '../../../../types/account';
import type { EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import { addMessage } from '../../../frame-events';
import { createDisputeProofHashWithNonce } from '../../../../protocol/dispute/proof-builder';
import { verifyHankoForHashSync } from '../../../../hanko/signing';
import { hasNonEmptyHanko, heldPeerDisputeProofs, type HeldPeerDisputeProof } from '../../../../account/tx/handlers/j-events/finality';
import {
  getCertifiedBoardNodeStore,
  resolveObserverCertifiedBoardHash,
} from '../../../../jurisdiction/machine/board-registry';
import { disputeLog, resolveDepositoryHankoDomain } from './shared';
import { proofBodyAwaitsReveals } from './start-admission';
import type { FinalProofSelection } from './finalize-proof';
import type { StartEvidence } from './start-evidence';

export type DisputeHankoFreshness = 'no_domain' | 'current' | 'grace' | 'stale';

/** A dispute proof as its signer bound it: this nonce, this priority, this body. */
export type CompleteDisputeProof = { hanko: string; nonce: number; proposerIsLeft: boolean; proofBodyHash: string };

export type UsableCounterpartyProofResult =
  | Readonly<{ usable: true; source: HeldPeerDisputeProof['source'] }>
  | Readonly<{ usable: false; freshness: DisputeHankoFreshness | 'missing' }>;

const isCompleteAboveJNonce = (proof: HeldPeerDisputeProof, jNonce: number): proof is HeldPeerDisputeProof & CompleteDisputeProof =>
  hasNonEmptyHanko(proof.hanko)
  && Number.isSafeInteger(proof.nonce)
  && Number(proof.nonce) > jNonce
  && Boolean(proof.proofBodyHash)
  && typeof proof.proposerIsLeft === 'boolean';

/**
 * Selects the highest-nonce counterparty dispute proof eligible for `prepareDispute`,
 * `disputeStart`, and `deferIfStalePeerHanko` (standard current / 7-day-grace verification).
 * If an un-adopted `postSettlementDisputeProof` (`N+1`) is `'stale'`/`'no_domain'`, falls back
 * to the stored proof (`N`) only when `N` is a complete proof strictly above `jNonce`.
 */
export const resolveUsableCounterpartyDisputeProof = (
  state: EntityState,
  account: AccountReplica,
  counterpartyId: string,
  env: EntityRuntimeContext,
): UsableCounterpartyProofResult => {
  const jNonce = Number(account.state.jNonce ?? 0);
  const held = heldPeerDisputeProofs(account);
  const [newest] = held;
  if (!hasNonEmptyHanko(newest.hanko)) return { usable: false, freshness: 'missing' };
  const isBareMarker = newest.source === 'stored' && newest.proofBodyHash === undefined && newest.nonce === undefined;
  if (isBareMarker) return { usable: true, source: 'stored' };
  let freshness: DisputeHankoFreshness = 'stale';
  for (const proof of held) {
    if (!isCompleteAboveJNonce(proof, jNonce)) continue;
    freshness = disputeProofFreshness(state, account, counterpartyId, proof, env);
    if (isUsableFreshness(freshness)) return { usable: true, source: proof.source };
  }
  return { usable: false, freshness };
};

export const isUsableFreshness = (freshness: DisputeHankoFreshness): boolean =>
  freshness === 'current' || freshness === 'grace';

/** Who signed this proof by the boards our jurisdiction certified, or null while it has no Depository. */
const verifyPeerDisputeHanko = (
  state: EntityState,
  account: AccountReplica,
  counterpartyId: string,
  { hanko, nonce, proposerIsLeft, proofBodyHash }: CompleteDisputeProof,
  env: EntityRuntimeContext,
): { disputeHash: string; verification: ReturnType<typeof verifyHankoForHashSync> } | null => {
  const domain = resolveDepositoryHankoDomain(state);
  if (!domain) return null;
  const disputeHash = createDisputeProofHashWithNonce(account.state, proofBodyHash, domain, nonce, proposerIsLeft);
  const boardHash = resolveObserverCertifiedBoardHash(state, getCertifiedBoardNodeStore(env), counterpartyId);
  const verification = verifyHankoForHashSync(hanko, disputeHash, counterpartyId, env, {
    ...(boardHash ? { registeredBoardHash: boardHash } : {}),
    observerState: state,
  });
  return { disputeHash, verification };
};

/**
 * Synchronous board-authority classification for a counterparty dispute Hanko.
 * Distinguishes current board from retired board inside 7-day grace so
 * counter-dispute routing avoids time-of-check vs time-of-mining expiry races.
 */
export const disputeProofFreshness = (
  state: EntityState,
  account: AccountReplica,
  counterpartyId: string,
  proof: CompleteDisputeProof,
  env: EntityRuntimeContext,
): DisputeHankoFreshness => {
  const checked = verifyPeerDisputeHanko(state, account, counterpartyId, proof, env);
  if (!checked) return 'no_domain';
  if (!checked.verification.valid) return 'stale';
  return checked.verification.usedPreviousBoard === true ? 'grace' : 'current';
};

type SelectedProof = Pick<
  FinalProofSelection,
  'shouldUseCounterProof' | 'finalNonce' | 'proposerIsLeft' | 'finalProofbody' | 'finalProofbodyHash' | 'finalizeSig'
>;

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
  state: EntityState,
  account: AccountReplica,
  counterpartyId: string,
  selection: SelectedProof,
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
    ? disputeProofFreshness(state, account, counterpartyId, {
        nonce: selection.finalNonce,
        proposerIsLeft: selection.proposerIsLeft,
        proofBodyHash: selection.finalProofbodyHash,
        hanko: selection.finalizeSig,
      }, env)
    : 'current';
  return {
    awaitsReveal,
    freshness,
    needsCounterLockBeforeT: awaitsReveal || (selection.shouldUseCounterProof && freshness !== 'current'),
    blockedAfterTWithoutLock:
      awaitsReveal || (selection.shouldUseCounterProof && (freshness === 'stale' || freshness === 'no_domain')),
  };
};

export const verifyStartHanko = (
  state: EntityState,
  account: AccountReplica,
  counterpartyId: string,
  evidence: StartEvidence,
  env: EntityRuntimeContext,
): boolean => {
  const { counterpartyHanko: hanko, signedNonce: nonce, proposerIsLeft, proofBodyHash, storedDisputeHash } = evidence;
  const checked = verifyPeerDisputeHanko(state, account, counterpartyId, { hanko, nonce, proposerIsLeft, proofBodyHash }, env);
  if (!checked) {
    addMessage(state, '❌ disputeStart blocked: missing jurisdiction depository address');
    return false;
  }
  const { disputeHash, verification } = checked;
  if (storedDisputeHash?.startsWith('0x') && storedDisputeHash.toLowerCase() !== disputeHash.toLowerCase()) {
    throw halt('DISPUTE_STORED_HASH_MISMATCH', counterpartyId, storedDisputeHash, disputeHash);
  }
  if (verification.valid) return true;
  addMessage(
    state,
    `❌ Counterparty dispute proof invalid for current account snapshot; ` +
    `nonce=${nonce} onChain=${evidence.jNonce} source=counterpartyHanko`,
  );
  disputeLog.error('start.preflight_failed', {
    entityId: state.entityId,
    counterpartyEntityId: counterpartyId,
    signedNonce: nonce,
    jNonce: evidence.jNonce,
    proofBodyHash,
    storedDisputeHash,
    disputeHash,
    currentHeight: account.currentHeight,
    pendingFrameHeight: account.pendingFrame?.height ?? null,
    recoveredEntityId: verification.entityId,
  });
  return false;
};
