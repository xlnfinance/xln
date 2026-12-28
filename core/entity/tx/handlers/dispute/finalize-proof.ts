import { halt } from '../../processing/failures';

import type { AccountReplica } from '../../../../types/account';
import type { EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import type { ProofBodyStruct } from '../../../../../jurisdictions/typechain-types/Depository.sol/Depository';
import { addMessage } from '../../../frame-events';
import {
  assertDisputeArgumentsWithinContractLimits,
  assertDisputeProofBodyWithinContractLimits,
  batchAddCounterDispute,
  initJBatch,
  type JBatch,
} from '../../../../jurisdiction/machine/batch';
import {
  createDisputeProofHashWithNonce,
  hashProofBodyStruct,
} from '../../../../protocol/dispute/proof-builder';
import { starterArgumentsFor } from '../../../../protocol/dispute/dispute-hash';
import {
  buildAccountProofBodyFromJurisdictions,
  requireAccountClauseEvaluatorAddress,
} from '../../../../account/consensus/helpers';
import { buildDisputeArgumentsForCurrentState } from '../../../dispute-arguments';
import { beatsDisputeProof } from '../../../../account/consensus/dispute/hanko';
import { hasNonEmptyHanko, heldPeerDisputeProofs } from '../../../../account/tx/handlers/j-events/finality';
import { classifyCounterProofRoute, disputeProofFreshness, isUsableFreshness, type CompleteDisputeProof } from './start-hanko';
import { shortId } from '../../../../support/logger';
import {
  canonicalizeProofBodyStruct,
  disputeLog,
  queuedForPeer,
  reportOptionalArgumentWarnings,
  resolveDepositoryHankoDomain,
} from './shared';

type ActiveDispute = NonNullable<AccountReplica['activeDispute']>;
type CounterProof = Readonly<CompleteDisputeProof & { disputeHash?: string }>;

export type FinalProofSelection = {
  finalNonce: number;
  finalizeSig: string;
  finalProofbody: ProofBodyStruct;
  finalProofbodyHash: string;
  shouldUseCounterProof: boolean;
  proposerIsLeft: boolean;
  counterDisputeHash?: string;
};

export const isDisputeStarter = (
  state: EntityState,
  { state: { leftEntity } }: AccountReplica,
  active: ActiveDispute,
): boolean => (leftEntity === state.entityId) === active.startedByLeft;

/**
 * Stronger peer-signed dispute proofs (highest-first: un-adopted `postSettlementDisputeProof`
 * before stored `counterpartyDisputeProof*`) that beat the on-chain `activeDispute` starter proof.
 */
export const listStrongerCounterProofCandidates = (account: AccountReplica, active: ActiveDispute): CounterProof[] => {
  const starter = { nonce: active.initialNonce, proposerIsLeft: active.initialProposerIsLeft };
  return heldPeerDisputeProofs(account).flatMap(({ nonce, proposerIsLeft, proofBodyHash, hanko, disputeHash }) =>
    hasNonEmptyHanko(hanko) && nonce !== undefined && typeof proposerIsLeft === 'boolean' && proofBodyHash
      && beatsDisputeProof({ nonce, proposerIsLeft }, starter)
      ? [{ nonce, proposerIsLeft, proofBodyHash, hanko, ...(disputeHash ? { disputeHash } : {}) }]
      : []);
};

/** The newer proof that ends this dispute, undefined when the starter's does, or null while its body is not here. */
const resolveCounterProof = (
  state: EntityState,
  account: AccountReplica,
  counterpartyId: string,
  active: ActiveDispute,
  env: EntityRuntimeContext,
): CounterProof | undefined | null => {
  const nonce = active.selectedCounterNonce;
  if (nonce !== undefined) {
    const { selectedCounterProofbodyHash: proofBodyHash, selectedCounterProposerIsLeft: proposerIsLeft } = active;
    if (typeof proposerIsLeft === 'boolean' && proofBodyHash) return { nonce, proposerIsLeft, proofBodyHash, hanko: '0x' };
    addMessage(state, `⏳ Selected counter-proof N${nonce} body is not locally available yet`);
    return null;
  }
  if (isDisputeStarter(state, account, active)) return undefined;
  const candidates = listStrongerCounterProofCandidates(account, active);
  if (candidates.length < 2) return candidates[0];
  // Prefer the highest-nonce proof whose Hanko passes current/7d-grace verification
  // both before and at/after T (so a stale post-settlement N+1 never shadows a fresh stored N).
  return candidates.find(proof => isUsableFreshness(disputeProofFreshness(state, account, counterpartyId, proof, env)))
    ?? candidates[0];
};

export const selectFinalProof = (
  state: EntityState,
  account: AccountReplica,
  counterpartyId: string,
  env: EntityRuntimeContext,
): FinalProofSelection | null => {
  const active = account.activeDispute;
  if (!active) throw halt('DISPUTE_FINALIZE_ACTIVE_MISSING', counterpartyId);
  const committed = buildAccountProofBodyFromJurisdictions(env.state, account);
  const counter = resolveCounterProof(state, account, counterpartyId, active, env);
  if (counter === null) return null;
  const { nonce: finalNonce, proposerIsLeft, proofBodyHash: finalProofbodyHash, hanko: finalizeSig } = counter ?? {
    nonce: active.initialNonce,
    proposerIsLeft: active.initialProposerIsLeft,
    proofBodyHash: active.initialProofbodyHash,
    hanko: '0x',
  };
  if (finalNonce <= 0) {
    addMessage(state, `❌ Invalid dispute finalNonce=${finalNonce} — must be > 0`);
    disputeLog.error('finalize.nonce_invalid', { counterparty: shortId(counterpartyId), finalNonce });
    return null;
  }
  const finalProofbody = canonicalizeProofBodyStruct(
    committed.proofBodyStruct, state.entityId, counterpartyId, 'current',
  );
  if (committed.proofBodyHash.toLowerCase() !== finalProofbodyHash.toLowerCase()) {
    // Only our stored counterparty proof must sign our committed body. A body
    // the chain chose (the starter's initial body or an on-chain selected
    // counter) may be our own signed-but-unACKed frame or an older state. The
    // state holds no bytes for it: the exit queued at its event closes the
    // dispute, else its holder does, and DisputeFinalized reconciles us.
    // Halting here was permanent (every replay re-halts).
    if (counter && active.selectedCounterNonce === undefined) {
      throw halt('DISPUTE_FROZEN_ACCOUNT_STATE_MISMATCH', `finalize:${counterpartyId}:${finalProofbodyHash}:${committed.proofBodyHash}`);
    }
    addMessage(
      state,
      `⏳ Dispute final body ${finalProofbodyHash.toLowerCase()} is not our committed state; its holder finalizes`,
    );
    disputeLog.warn('finalize.body_not_committed', {
      counterparty: shortId(counterpartyId),
      finalProofbodyHash,
      committedProofbodyHash: committed.proofBodyHash,
    });
    return null;
  }
  return {
    finalNonce,
    finalizeSig,
    finalProofbody,
    finalProofbodyHash,
    shouldUseCounterProof: counter !== undefined,
    proposerIsLeft,
    ...(counter?.disputeHash ? { counterDisputeHash: counter.disputeHash } : {}),
  };
};

export const verifyCounterProofIdentity = (
  state: EntityState,
  account: AccountReplica,
  counterpartyId: string,
  selection: FinalProofSelection,
): void => {
  // An on-chain selected counter is already bound by the chain (Rust never
  // re-checks it); verify strictly against the selected proof's own disputeHash.
  if (
    !selection.shouldUseCounterProof
    || account.activeDispute?.selectedCounterNonce !== undefined
  ) return;
  const storedHash = selection.counterDisputeHash;
  if (!storedHash) {
    throw halt('DISPUTE_COUNTER_FINALIZE_HASH_MISSING', counterpartyId, selection.finalNonce);
  }
  const domain = resolveDepositoryHankoDomain(state);
  if (!domain) throw halt('DISPUTE_COUNTER_FINALIZE_DEPOSITORY_MISSING');
  const expectedHash = createDisputeProofHashWithNonce(
    account.state,
    selection.finalProofbodyHash,
    domain,
    selection.finalNonce,
    selection.proposerIsLeft,
  );
  if (storedHash.toLowerCase() !== expectedHash.toLowerCase()) {
    throw halt('DISPUTE_COUNTER_FINALIZE_HASH_MISMATCH', counterpartyId, storedHash, expectedHash);
  }
};

export const isInitialBodyExitFinalization = (
  entry: Readonly<{ sig: string; finalNonce: number }>,
  active: ActiveDispute,
): boolean => entry.sig === '0x' && entry.finalNonce === active.initialNonce;

/**
 * The newer peer proof this non-starter may use on its own now, and the way the chain takes it. None while
 * the chain selected one or a queued counter-dispute may still register, and none when the starter's body
 * says the same: a stronger proof with the exact same `proofBodyHash` and zero transformers (clauses).
 * Swap-bearing same-body proofs (`transformers.length > 0`) MUST route through `counterDispute`
 * or direct counter finalize so the non-starter attaches `otherArguments` rather
 * than letting the starter finalize at `T` with empty arguments (zero-fill).
 */
export const findOpenCounterProof = (
  env: EntityRuntimeContext,
  state: EntityState,
  account: AccountReplica,
  accountId: string,
  nowSec: number,
): { active: ActiveDispute; selection: FinalProofSelection; route: ReturnType<typeof classifyCounterProofRoute> } | null => {
  const active = account.activeDispute;
  if (!active || active.selectedCounterNonce !== undefined) return null;
  // Unmined counterDisputes can no longer register at/after T on Court.sol.
  if (active.disputeTimeout <= 0 || nowSec < active.disputeTimeout) {
    const { draft, sent } = queuedForPeer(state, accountId, 'counterDisputes');
    if (draft.length + sent.length > 0) return null;
  }
  if (isDisputeStarter(state, account, active) || env.state.jReplicas.size === 0) return null;
  const selection = selectFinalProof(state, account, accountId, env);
  if (
    !selection?.shouldUseCounterProof
    || (selection.finalProofbodyHash.toLowerCase() === active.initialProofbodyHash.toLowerCase()
      && selection.finalProofbody.transformers.length === 0)
  ) return null;
  const clauseEvaluator = requireAccountClauseEvaluatorAddress(env.state, account.state);
  return { active, selection, route: classifyCounterProofRoute(state, account, accountId, selection, env, clauseEvaluator) };
};

/** Register the newer proof on chain before T. */
export const queueCounterDispute = (
  state: EntityState,
  counterentity: string,
  active: ActiveDispute,
  selection: FinalProofSelection,
): void => batchAddCounterDispute(state.jBatchState ??= initJBatch(), {
  counterentity,
  initialNonce: active.initialNonce,
  initialProofbodyHash: active.initialProofbodyHash,
  counterNonce: selection.finalNonce,
  proposerIsLeft: selection.proposerIsLeft,
  counterProofbody: selection.finalProofbody,
  sig: selection.finalizeSig,
});

/**
 * Shared predicate for `dispute-deadline-hook`, `finalize-admission`, and `j-broadcast`:
 * true when the non-starter holds a newer proof (distinct `proofbodyHash`, or same body
 * carrying transformers/clauses) that is eligible for 1-tx `disputeFinalize` at `nowSec`:
 * - before T: reveal-free and `'current'` board authority (`!route.needsCounterLockBeforeT`);
 * - at/after T: reveal-free and `'current'` or `'grace'` board authority (`!route.blockedAfterTWithoutLock`).
 */
export const canSupersedeInitialBodyExitWithDirectFinalize = (
  env: EntityRuntimeContext,
  state: EntityState,
  account: AccountReplica,
  accountId: string,
  nowSec: number,
): boolean => {
  const open = findOpenCounterProof(env, state, account, accountId, nowSec);
  if (!open) return false;
  const { active, route } = open;
  return nowSec < active.disputeTimeout ? !route.needsCounterLockBeforeT : !route.blockedAfterTWithoutLock;
};

export const buildFinalProofPayload = (
  state: EntityState,
  account: AccountReplica,
  active: ActiveDispute,
  counterentity: string,
  selection: FinalProofSelection,
  env: EntityRuntimeContext,
): JBatch['disputeFinalizations'][number] => {
  const { finalNonce, proposerIsLeft, finalProofbody, finalProofbodyHash, finalizeSig: sig } = selection;
  const { initialNonce, initialProofbodyHash, startedByLeft } = active;
  const starterArguments = starterArgumentsFor(active, finalProofbodyHash);
  let otherArguments = '0x';
  if (!isDisputeStarter(state, account, active)) {
    const built = buildDisputeArgumentsForCurrentState(account, env.state, finalProofbodyHash);
    reportOptionalArgumentWarnings(env, counterentity, built.warnings);
    otherArguments = startedByLeft ? built.rightArguments : built.leftArguments;
  }
  assertDisputeProofBodyWithinContractLimits(finalProofbody, 'disputeFinalize.final');
  const recomputedHash = hashProofBodyStruct(finalProofbody);
  if (recomputedHash.toLowerCase() !== finalProofbodyHash.toLowerCase()) {
    throw halt('DISPUTE_FINALIZE_PROOFBODY_HASH_MISMATCH', counterentity, finalProofbodyHash, recomputedHash);
  }
  assertDisputeArgumentsWithinContractLimits([starterArguments], 'disputeFinalize.starterArguments');
  assertDisputeArgumentsWithinContractLimits([otherArguments], 'disputeFinalize.otherArguments');
  return {
    counterentity,
    initialNonce,
    finalNonce,
    proposerIsLeft,
    initialProofbodyHash,
    finalProofbody,
    starterArguments,
    otherArguments,
    sig,
    startedByLeft,
    cooperative: false,
  };
};
