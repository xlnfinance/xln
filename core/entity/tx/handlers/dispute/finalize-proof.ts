import { haltRuntimeFailure } from "../../../../protocol/errors/failure-taxonomy";

import type { AccountReplica } from '../../../../types/account';
import type { EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import type { ProofBodyStruct } from '../../../../../jurisdictions/typechain-types/Depository.sol/Depository';
import { addMessage } from '../../../frame-events';
import {
  assertDisputeArgumentsWithinContractLimits,
  assertDisputeProofBodyWithinContractLimits,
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
import type { DisputeArgumentSide } from '../../../../protocol/dispute/arguments';
import { buildDisputeArgumentsForCurrentState } from '../../../dispute-arguments';
import { beatsDisputeProof } from '../../../../account/consensus/dispute/hanko';
import { hasNonEmptyHanko } from '../../../../account/tx/handlers/j-events/finality';
import { checkDisputeProofHankoFreshnessSync, classifyCounterProofRoute } from './start-hanko';
import { shortId } from '../../../../support/logger';
import {
  canonicalizeProofBodyStruct,
  disputeLog,
  reportOptionalArgumentWarnings,
  resolveDepositoryHankoDomain,
} from './shared';

export type FinalProofSelection = {
  finalNonce: number;
  finalNonceSource: string;
  finalizeSig: string;
  finalProofbody: ProofBodyStruct;
  finalProofbodyHash: string;
  shouldUseCounterProof: boolean;
  proposerIsLeft: boolean;
  callerSide: DisputeArgumentSide;
  counterDisputeHash?: string;
};

export type FinalProofPayload = {
  counterentity: string;
  initialNonce: number;
  finalNonce: number;
  proposerIsLeft: boolean;
  initialProofbodyHash: string;
  finalProofbody: ProofBodyStruct;
  starterArguments: string;
  otherArguments: string;
  sig: string;
  startedByLeft: boolean;
  cooperative: false;
  submitNotBeforeTimestamp?: number;
};

type CounterProofCandidate =
  | Readonly<{ usable: false; blocked: boolean }>
  | Readonly<{
      usable: true;
      blocked: false;
      nonce: number;
      proposerIsLeft: boolean;
      hash: string;
      hanko: string;
      disputeHash?: string;
    }>;

type StrongerCounterProofEntry = Readonly<{
  nonce: number;
  proposerIsLeft: boolean;
  hash: string;
  hanko: string;
  disputeHash?: string;
}>;

/**
 * Stronger peer-signed dispute proofs (highest-first: un-adopted `postSettlementDisputeProof`
 * before stored `counterpartyDisputeProof*`) that beat the on-chain `activeDispute` starter proof.
 */
export const listStrongerCounterProofCandidates = (
  account: AccountReplica,
  active: NonNullable<AccountReplica['activeDispute']>,
): StrongerCounterProofEntry[] => {
  const starter = { nonce: active.initialNonce, proposerIsLeft: active.initialProposerIsLeft };
  const candidates: StrongerCounterProofEntry[] = [];
  const localIsLeft = account.proofHeader.fromEntity.toLowerCase() === account.state.leftEntity.toLowerCase();
  const post = account.state.settlementWorkspace?.postSettlementDisputeProof;
  const postHanko = localIsLeft ? post?.rightHanko : post?.leftHanko;
  if (
    post
    && hasNonEmptyHanko(postHanko)
    && post.nonce > Number(account.counterpartyDisputeProofNonce ?? 0)
    && typeof post.proposerIsLeft === 'boolean'
    && post.proofBodyHash
    && beatsDisputeProof({ nonce: post.nonce, proposerIsLeft: post.proposerIsLeft }, starter)
  ) {
    candidates.push({
      nonce: post.nonce,
      proposerIsLeft: post.proposerIsLeft,
      hash: post.proofBodyHash,
      hanko: postHanko,
      ...(post.disputeHash ? { disputeHash: post.disputeHash } : {}),
    });
  }
  const nonce = account.counterpartyDisputeProofNonce;
  const proposerIsLeft = account.counterpartyDisputeProofProposerIsLeft;
  const hash = account.counterpartyDisputeProofBodyHash;
  const hanko = account.counterpartyDisputeProofHanko;
  if (
    hasNonEmptyHanko(hanko)
    && nonce !== undefined
    && typeof proposerIsLeft === 'boolean'
    && hash
    && beatsDisputeProof({ nonce, proposerIsLeft }, starter)
  ) {
    candidates.push({
      nonce,
      proposerIsLeft,
      hash,
      hanko,
      ...(account.counterpartyDisputeHash ? { disputeHash: account.counterpartyDisputeHash } : {}),
    });
  }
  return candidates;
};

const resolveCounterProofCandidate = (
  state: EntityState,
  account: AccountReplica,
  counterpartyId: string,
  active: NonNullable<AccountReplica['activeDispute']>,
  env: EntityRuntimeContext,
): CounterProofCandidate => {
  const selectedNonce = active.selectedCounterNonce;
  if (selectedNonce !== undefined) {
    const hash = active.selectedCounterProofbodyHash;
    const proposerIsLeft = active.selectedCounterProposerIsLeft;
    if (typeof proposerIsLeft === 'boolean' && hash) {
      return {
        usable: true,
        blocked: false,
        nonce: selectedNonce,
        proposerIsLeft,
        hash,
        hanko: '0x',
      };
    }
    addMessage(state, `⏳ Selected counter-proof N${selectedNonce} body is not locally available yet`);
    return { usable: false, blocked: true };
  }
  const callerIsStarter = (account.state.leftEntity === state.entityId) === active.startedByLeft;
  if (callerIsStarter) return { usable: false, blocked: false };
  const candidates = listStrongerCounterProofCandidates(account, active);
  let chosen = candidates[0];
  if (!chosen) return { usable: false, blocked: false };
  // Prefer the highest-nonce proof whose Hanko passes current/7d-grace verification
  // both before and at/after T (so a stale post-settlement N+1 never shadows a fresh stored N).
  if (candidates.length > 1) {
    const fresh = candidates.find(candidate => {
      const freshness = checkDisputeProofHankoFreshnessSync(
        state,
        account,
        counterpartyId,
        candidate.nonce,
        candidate.proposerIsLeft,
        candidate.hash,
        candidate.hanko,
        env,
      );
      return freshness === 'current' || freshness === 'grace';
    });
    if (fresh) chosen = fresh;
  }
  return { usable: true, blocked: false, ...chosen };
};

export const selectFinalProof = (
  sourceState: EntityState,
  state: EntityState,
  account: AccountReplica,
  counterpartyId: string,
  env: EntityRuntimeContext,
): FinalProofSelection | null => {
  const activeDispute = account.activeDispute;
  if (!activeDispute) {
    throw haltRuntimeFailure('DISPUTE_FINALIZE_ACTIVE_MISSING', `DISPUTE_FINALIZE_ACTIVE_MISSING:${counterpartyId}`);
  }
  const currentProof = buildAccountProofBodyFromJurisdictions(env.state, account);
  const counter = resolveCounterProofCandidate(state, account, counterpartyId, activeDispute, env);
  if (counter.blocked) return null;
  const finalNonce = counter.usable ? counter.nonce : activeDispute.initialNonce;
  const proposerIsLeft = counter.usable
    ? counter.proposerIsLeft
    : activeDispute.initialProposerIsLeft;
  const finalNonceSource = counter.usable
    ? 'counterpartyDisputeProof'
    : 'initialNonce (unilateral)';
  if (finalNonce <= 0) {
    addMessage(state, `❌ Invalid dispute finalNonce=${finalNonce} — must be > 0`);
    disputeLog.error('finalize.nonce_invalid', {
      counterparty: shortId(counterpartyId),
      finalNonce,
      finalNonceSource,
    });
    return null;
  }
  const currentBody = canonicalizeProofBodyStruct(
    currentProof.proofBodyStruct,
    sourceState.entityId,
    counterpartyId,
    'current',
  );
  const finalProofbodyHash = counter.usable ? counter.hash : activeDispute.initialProofbodyHash;
  if (currentProof.proofBodyHash.toLowerCase() !== finalProofbodyHash.toLowerCase()) {
    // Only our stored counterparty proof must sign our committed body. A body
    // the chain chose (the starter's initial body or an on-chain selected
    // counter) may be our own signed-but-unACKed frame or an older state. The
    // state holds no bytes for it: the exit queued at its event closes the
    // dispute, else its holder does, and DisputeFinalized reconciles us.
    // Halting here was permanent (every replay re-halts).
    if (counter.usable && activeDispute.selectedCounterNonce === undefined) {
      throw haltRuntimeFailure(
        'DISPUTE_FROZEN_ACCOUNT_STATE_MISMATCH',
        `DISPUTE_FROZEN_ACCOUNT_STATE_MISMATCH:finalize:${counterpartyId}:` +
        `${finalProofbodyHash}:${currentProof.proofBodyHash}`,
      );
    }
    addMessage(
      state,
      `⏳ Dispute final body ${finalProofbodyHash.toLowerCase()} is not our committed state; its holder finalizes`,
    );
    disputeLog.warn('finalize.body_not_committed', {
      counterparty: shortId(counterpartyId),
      finalProofbodyHash,
      committedProofbodyHash: currentProof.proofBodyHash,
    });
    return null;
  }
  const shouldUseCounterProof = counter.usable;
  return {
    finalNonce,
    finalNonceSource,
    finalizeSig: counter.usable ? counter.hanko : '0x',
    finalProofbody: currentBody,
    finalProofbodyHash,
    shouldUseCounterProof,
    proposerIsLeft,
    callerSide: account.state.leftEntity === state.entityId ? 'left' : 'right',
    ...(counter.usable && counter.disputeHash ? { counterDisputeHash: counter.disputeHash } : {}),
  };
};

export const verifyCounterProofIdentity = (
  sourceState: EntityState,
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
    throw haltRuntimeFailure(
      'DISPUTE_COUNTER_FINALIZE_HASH_MISSING',
      `DISPUTE_COUNTER_FINALIZE_HASH_MISSING:${counterpartyId}:${selection.finalNonce}`,
    );
  }
  const domain = resolveDepositoryHankoDomain(sourceState);
  if (!domain) throw haltRuntimeFailure("DISPUTE_COUNTER_FINALIZE_DEPOSITORY_MISSING", 'DISPUTE_COUNTER_FINALIZE_DEPOSITORY_MISSING');
  const expectedHash = createDisputeProofHashWithNonce(
    account.state,
    selection.finalProofbodyHash,
    domain,
    selection.finalNonce,
    selection.proposerIsLeft,
  );
  if (storedHash.toLowerCase() !== expectedHash.toLowerCase()) {
    throw haltRuntimeFailure("DISPUTE_COUNTER_FINALIZE_HASH_MISMATCH", `DISPUTE_COUNTER_FINALIZE_HASH_MISMATCH:${counterpartyId}:` +
      `${storedHash}:${expectedHash}`);
  }
};

export const isInitialBodyExitFinalization = (
  entry: Readonly<{ sig: string; finalNonce: number }>,
  active: NonNullable<AccountReplica['activeDispute']>,
): boolean => entry.sig === '0x' && entry.finalNonce === active.initialNonce;

export const hasActiveQueuedCounterDispute = (
  state: EntityState,
  accountId: string,
  nowSec: number,
  timeoutSec: number,
): boolean => {
  // Unmined counterDisputes can no longer register at/after T on Court.sol.
  if (timeoutSec > 0 && nowSec >= timeoutSec) return false;
  const accountIdNorm = accountId.toLowerCase();
  const draft = state.jBatchState?.batch?.counterDisputes || [];
  const sent = state.jBatchState?.sentBatch?.batch?.counterDisputes || [];
  return draft.some(entry => String(entry?.counterentity || '').toLowerCase() === accountIdNorm)
    || sent.some(entry => String(entry?.counterentity || '').toLowerCase() === accountIdNorm);
};

/**
 * True when a stronger counter-proof keeps the exact same `proofBodyHash` as the
 * starter's initial body AND contains zero transformers (clauses). Swap-bearing
 * same-body proofs (`transformers.length > 0`) MUST route through `counterDispute`
 * or direct counter finalize so the non-starter attaches `otherArguments` rather
 * than letting the starter finalize at `T` with empty arguments (zero-fill).
 */
export const isIdenticalClauseFreeDisputeBody = (
  selection: FinalProofSelection,
  active: NonNullable<AccountReplica['activeDispute']>,
): boolean =>
  selection.finalProofbodyHash.toLowerCase() === active.initialProofbodyHash.toLowerCase()
  && selection.finalProofbody.transformers.length === 0;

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
  visible: AccountReplica,
  accountId: string,
  nowSec: number,
  timeoutSec: number,
): boolean => {
  const activeDispute = visible.activeDispute;
  if (!activeDispute || activeDispute.selectedCounterNonce !== undefined) return false;
  if (hasActiveQueuedCounterDispute(state, accountId, nowSec, timeoutSec)) return false;
  if ((visible.state.leftEntity === state.entityId) === activeDispute.startedByLeft) return false;
  if (env.state.jReplicas.size === 0) return false;
  const selection = selectFinalProof(state, state, visible, accountId, env);
  if (
    !selection?.shouldUseCounterProof
    || isIdenticalClauseFreeDisputeBody(selection, activeDispute)
  ) return false;
  const clauseEvaluator = requireAccountClauseEvaluatorAddress(env.state, visible.state);
  const route = classifyCounterProofRoute(state, visible, accountId, selection, env, clauseEvaluator);
  return nowSec < timeoutSec ? !route.needsCounterLockBeforeT : !route.blockedAfterTWithoutLock;
};

export const buildFinalProofPayload = (
  account: AccountReplica,
  counterpartyId: string,
  selection: FinalProofSelection,
  env: EntityRuntimeContext,
): FinalProofPayload => {
  const activeDispute = account.activeDispute;
  if (!activeDispute) {
    throw haltRuntimeFailure('DISPUTE_FINALIZE_ACTIVE_MISSING', `DISPUTE_FINALIZE_ACTIVE_MISSING:${counterpartyId}`);
  }
  const callerIsStarter = selection.callerSide ===
    (activeDispute.startedByLeft ? 'left' : 'right');
  const builtArguments = callerIsStarter
    ? { leftArguments: '0x', rightArguments: '0x', warnings: [] }
    : buildDisputeArgumentsForCurrentState(account, env.state, selection.finalProofbodyHash);
  reportOptionalArgumentWarnings(env, counterpartyId, builtArguments.warnings);
  const starterArguments = starterArgumentsFor(activeDispute, selection.finalProofbodyHash);
  const otherArguments = callerIsStarter
    ? '0x'
    : activeDispute.startedByLeft
      ? builtArguments.rightArguments
      : builtArguments.leftArguments;
  assertDisputeProofBodyWithinContractLimits(
    selection.finalProofbody,
    'disputeFinalize.final',
  );
  const recomputedHash = hashProofBodyStruct(selection.finalProofbody);
  if (recomputedHash.toLowerCase() !== selection.finalProofbodyHash.toLowerCase()) {
    throw haltRuntimeFailure("DISPUTE_FINALIZE_PROOFBODY_HASH_MISMATCH", `DISPUTE_FINALIZE_PROOFBODY_HASH_MISMATCH:${counterpartyId}:` +
      `${selection.finalProofbodyHash}:${recomputedHash}`);
  }
  assertDisputeArgumentsWithinContractLimits(
    [starterArguments],
    'disputeFinalize.starterArguments',
  );
  assertDisputeArgumentsWithinContractLimits(
    [otherArguments],
    'disputeFinalize.otherArguments',
  );
  return {
    counterentity: counterpartyId,
    initialNonce: activeDispute.initialNonce,
    finalNonce: selection.finalNonce,
    proposerIsLeft: selection.proposerIsLeft,
    initialProofbodyHash: activeDispute.initialProofbodyHash,
    finalProofbody: selection.finalProofbody,
    starterArguments,
    otherArguments,
    sig: selection.finalizeSig,
    startedByLeft: activeDispute.startedByLeft,
    cooperative: false,
  };
};
