import type { AccountReplica } from '../../../../types/account';
import type { EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import type { ProofBodyStruct } from '../../../../../jurisdictions/typechain-types/Depository.sol/Depository';
import { ethers } from 'ethers';
import { addMessage } from '../../../frame-events';
import {
  assertDisputeArgumentsWithinContractLimits,
  assertDisputeProofBodyWithinContractLimits,
  sanitizeOptionalDisputeStarterArgumentPair,
  type OptionalDisputeArgumentWarning,
} from '../../../../jurisdiction/machine/batch';
import { hashProofBodyStruct } from '../../../../protocol/dispute/proof-builder';
import type { DisputeArgumentSide } from '../../../../protocol/dispute/arguments';
import { counterProofCommitment } from '../../../../protocol/dispute/dispute-hash';
import { beatsDisputeProof } from '../../../../account/consensus/dispute/hanko';
import { buildDisputeArgumentsForCurrentState } from '../../../dispute-arguments';
import { accountAfterOwnProposal } from '../../../dispute-secret-arguments';
import { createAccountConsensusContext } from '../../../account/account-consensus-context';
import {
  buildAccountProofBodyFromJurisdictions,
  type AccountJurisdictionView,
} from '../../../../account/consensus/helpers';
import { shortHash, shortId } from '../../../../support/logger';
import {
  canonicalizeProofBodyStruct,
  disputeLog,
  reportOptionalArgumentWarnings,
} from './shared';

export type StartEvidence = {
  initialProofbody: ProofBodyStruct;
  proofBodyHash: string;
  counterpartyHanko: string;
  storedDisputeHash?: string;
  signedNonce: number;
  proposerIsLeft: boolean;
  nonceSource: string;
  jNonce: number;
  starterInitialArguments: string;
  starterCounterArguments: string;
  starterCounterProofCommitment: string;
};

export const resolveStoredDisputeStartNonce = (
  account: AccountReplica,
  proofBodyHash: string,
): { signedNonce: number; nonceSource: string } => {
  const counterpartyHankoProofBodyHash = account.counterpartyDisputeProofBodyHash;
  if (!counterpartyHankoProofBodyHash || counterpartyHankoProofBodyHash.toLowerCase() !== proofBodyHash.toLowerCase()) {
    throw new Error(
      `DISPUTE_START_HANKO_PROOFBODY_MISMATCH:${String(counterpartyHankoProofBodyHash)}:${proofBodyHash}`,
    );
  }
  const signedNonce = account.counterpartyDisputeProofNonce;
  if (!Number.isSafeInteger(signedNonce) || signedNonce === undefined || signedNonce <= 0) {
    throw new Error(`DISPUTE_START_HANKO_NONCE_INVALID:${String(signedNonce)}`);
  }
  // A Hanko is bound to the nonce stored alongside that exact counterparty
  // proof; mixing the local nonce with the peer Hanko makes valid evidence
  // unverifiable and can halt dispute preparation.
  return { signedNonce, nonceSource: 'counterpartyHanko' };
};

export const loadStartProof = (
  sourceState: EntityState,
  state: EntityState,
  account: AccountReplica,
  counterpartyId: string,
  jurisdictions: AccountJurisdictionView,
): Omit<
  StartEvidence,
  | 'signedNonce'
  | 'nonceSource'
  | 'jNonce'
  | 'starterInitialArguments'
  | 'starterCounterArguments'
  | 'starterCounterProofCommitment'
> | null => {
  const counterpartyHanko = account.counterpartyDisputeProofHanko;
  if (!counterpartyHanko || counterpartyHanko === '0x' || counterpartyHanko.length <= 2) {
    addMessage(state, '❌ Missing counterparty dispute hanko - cannot start dispute');
    disputeLog.error('start.hanko_missing', { counterparty: shortId(counterpartyId) });
    return null;
  }
  disputeLog.debug('start.hanko_loaded', {
    counterparty: shortId(counterpartyId),
    length: counterpartyHanko.length,
    prefix: shortHash(counterpartyHanko, 18),
    sigBytes: Math.max(counterpartyHanko.length - 2, 0) / 2,
  });
  const proofBodyHash = account.counterpartyDisputeProofBodyHash;
  const proposerIsLeft = account.counterpartyDisputeProofProposerIsLeft;
  if (typeof proposerIsLeft !== 'boolean') {
    throw new Error(`DISPUTE_START_PROPOSER_ROLE_MISSING:${counterpartyId}`);
  }
  if (!proofBodyHash) {
    addMessage(
      state,
      '❌ Missing stored counterparty proofBodyHash - cannot start dispute safely',
    );
    disputeLog.error('start.proof_body_hash_missing', { counterparty: shortId(counterpartyId) });
    return null;
  }
  const currentProof = buildAccountProofBodyFromJurisdictions(jurisdictions, account);
  const initialProofbody = canonicalizeProofBodyStruct(
    currentProof.proofBodyStruct,
    sourceState.entityId,
    counterpartyId,
    'disputeStart.initial',
  );
  assertDisputeProofBodyWithinContractLimits(initialProofbody, 'disputeStart.initial');
  const revealedHash = hashProofBodyStruct(initialProofbody);
  if (revealedHash.toLowerCase() !== proofBodyHash.toLowerCase()) {
    throw new Error(
      `DISPUTE_START_PROOFBODY_HASH_MISMATCH:${counterpartyId}:${proofBodyHash}:${revealedHash}`,
    );
  }
  return {
    initialProofbody,
    proofBodyHash,
    counterpartyHanko,
    proposerIsLeft,
    ...(account.counterpartyDisputeHash
      ? { storedDisputeHash: account.counterpartyDisputeHash }
      : {}),
  };
};

export const resolveStartNonce = (
  state: EntityState,
  account: AccountReplica,
  counterpartyId: string,
  proofBodyHash: string,
): Pick<StartEvidence, 'signedNonce' | 'nonceSource' | 'jNonce'> | null => {
  const { signedNonce, nonceSource } = resolveStoredDisputeStartNonce(account, proofBodyHash);
  if (signedNonce <= 0) {
    addMessage(state, `❌ Invalid dispute signedNonce=${signedNonce} — must be > 0`);
    disputeLog.error('start.signed_nonce_invalid', {
      counterparty: shortId(counterpartyId),
      signedNonce,
      nonceSource,
    });
    return null;
  }
  const jNonce = Number(account.state.jNonce ?? 0);
  disputeLog.debug('start.nonce', {
    counterparty: shortId(counterpartyId),
    signedNonce,
    nonceSource,
    jNonce,
  });
  if (signedNonce <= jNonce) {
    addMessage(
      state,
      `❌ Stale dispute proof nonce ${signedNonce} (on-chain=${jNonce}) - reopen required`,
    );
    disputeLog.warn('start.nonce_stale', {
      counterparty: shortId(counterpartyId),
      signedNonce,
      jNonce,
    });
    return null;
  }
  return { signedNonce, nonceSource, jNonce };
};

type SignedProof = Readonly<{ nonce: number; proposerIsLeft: boolean; proofBodyHash: string }>;
type CounterEvidence = Readonly<{ rawArguments: string; commitment: string; warnings: readonly OptionalDisputeArgumentWarning[] }>;

/** The strongest proof we signed above the peer's: our refusal of its frame, or our unanswered proposal. */
const strongestOwnProof = (
  account: AccountReplica,
  initial: Pick<StartEvidence, 'signedNonce' | 'proposerIsLeft'>,
): Readonly<{ proof: SignedProof; proposed: boolean }> | undefined => {
  const proposal = account.pendingAccountInput?.proposal.disputeHanko;
  const { currentDisputeProofNonce: nonce, currentDisputeProofProposerIsLeft: proposerIsLeft, currentDisputeProofBodyHash: proofBodyHash } = account;
  let bar: Readonly<{ nonce: number; proposerIsLeft: boolean }> = { nonce: initial.signedNonce, proposerIsLeft: initial.proposerIsLeft };
  let strongest: Readonly<{ proof: SignedProof; proposed: boolean }> | undefined;
  // The current proof repeats an unanswered proposal, so the proposal goes first and keeps the tie.
  for (const candidate of [
    ...(proposal ? [{ proof: { ...proposal, nonce: proposal.proofNonce }, proposed: true }] : []),
    ...(nonce !== undefined && proposerIsLeft !== undefined && proofBodyHash !== undefined
      ? [{ proof: { nonce, proposerIsLeft, proofBodyHash }, proposed: false }] : []),
  ]) {
    if (!beatsDisputeProof(candidate.proof, bar)) continue;
    bar = candidate.proof;
    strongest = candidate;
  }
  return strongest;
};

/**
 * INVARIANT: the peer may answer our start with a newer proof that only we signed. Our arguments for
 * that proof are bound here, or the chain takes none.
 *
 * Signer and authority: we signed the proof, the peer alone chooses whether to use it.
 * Nonce: the commitment names the exact nonce, proposer side and ProofBody hash.
 * Old state: a fill queued behind that proof is in no signed state.
 * New state: it is an argument for the initial proof and for the newer one alike.
 *
 * Counterexample: the Hub fills Bob's order while its frame waits for Bob's ACK and pays the taker.
 * Bob stays silent and answers the Hub's start with that frame. Without this commitment the chain
 * takes empty Hub arguments and Bob keeps the tokens he sold.
 *
 * Limit: the chain takes one commitment. After we refused a peer frame while our own was unanswered the
 * peer may hold two newer proofs of ours, and only the stronger one is covered.
 */
const buildCounterEvidence = async (
  state: EntityState,
  account: AccountReplica,
  counterpartyId: string,
  initial: Pick<StartEvidence, 'signedNonce' | 'proposerIsLeft' | 'proofBodyHash'>,
  rawInitial: string,
  secretsSide: DisputeArgumentSide,
  env: EntityRuntimeContext,
): Promise<CounterEvidence | undefined> => {
  const strongest = strongestOwnProof(account, initial);
  if (!strongest) return undefined;
  const { proof, proposed } = strongest;
  const commitment = counterProofCommitment(proof.nonce, proof.proposerIsLeft, proof.proofBodyHash);
  const signedHash = proof.proofBodyHash.toLowerCase();
  // A refusal signs the committed state again, so the initial arguments fit it.
  const next = proposed ? await accountAfterOwnProposal(account, createAccountConsensusContext(env, state)) : undefined;
  const rebuiltHash = proposed
    ? next && buildAccountProofBodyFromJurisdictions(env.state, next).proofBodyHash.toLowerCase()
    : initial.proofBodyHash.toLowerCase();
  if (rebuiltHash !== signedHash) {
    // Chain finality moved this Account after we signed. The start must still go out.
    disputeLog.warn('start.counter_arguments_unavailable', {
      counterparty: shortId(counterpartyId),
      nonce: proof.nonce,
      signed: shortHash(signedHash),
      rebuilt: rebuiltHash ? shortHash(rebuiltHash) : null,
    });
    return undefined;
  }
  if (!next) return { rawArguments: rawInitial, commitment, warnings: [] };
  const built = buildDisputeArgumentsForCurrentState(
    next, state, env.state, counterpartyId, proof.proofBodyHash, { secretsSide },
  );
  return { rawArguments: secretsSide === 'left' ? built.leftArguments : built.rightArguments, commitment, warnings: built.warnings };
};

export const buildStarterArguments = async (
  state: EntityState,
  account: AccountReplica,
  counterpartyId: string,
  initialProof: Pick<StartEvidence, 'signedNonce' | 'proposerIsLeft' | 'proofBodyHash'>,
  overrideInitial: string | undefined,
  env: EntityRuntimeContext,
): Promise<Pick<
  StartEvidence,
  | 'starterInitialArguments'
  | 'starterCounterArguments'
  | 'starterCounterProofCommitment'
>> => {
  const starterIsLeft = account.state.leftEntity === state.entityId;
  const starterSide: DisputeArgumentSide = starterIsLeft ? 'left' : 'right';
  const initial = buildDisputeArgumentsForCurrentState(
    account,
    state,
    env.state,
    counterpartyId,
    initialProof.proofBodyHash,
    { secretsSide: starterSide },
  );
  const rawInitial =
    overrideInitial && overrideInitial !== '0x'
      ? overrideInitial
      : starterIsLeft
        ? initial.leftArguments
        : initial.rightArguments;
  const counter = await buildCounterEvidence(
    state, account, counterpartyId, initialProof, rawInitial, starterSide, env,
  );
  const warnings = [...initial.warnings, ...(counter?.warnings ?? [])];
  const sanitized = sanitizeOptionalDisputeStarterArgumentPair(
    rawInitial,
    counter?.rawArguments ?? '0x',
    'disputeStart.starterArguments',
  );
  warnings.push(...sanitized.warnings);
  reportOptionalArgumentWarnings(env, counterpartyId, warnings);
  assertDisputeArgumentsWithinContractLimits(
    [sanitized.initial, sanitized.counter],
    'disputeStart.starterArguments',
  );
  return {
    starterInitialArguments: sanitized.initial,
    starterCounterArguments: sanitized.counter,
    starterCounterProofCommitment: counter && sanitized.counter !== '0x' ? counter.commitment : ethers.ZeroHash,
  };
};
