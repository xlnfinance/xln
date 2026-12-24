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
import { beatsDisputeProof } from '../../../../account/consensus/dispute/hanko';
import { accountAfterOwnProposal, buildDisputeArgumentsForCurrentState } from '../../../dispute-arguments';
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
  starterCounterProofbodyHash: string;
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

/** The page the peer signed: without it no chain takes a dispute start, so nothing may freeze the Account for one. */
export const requirePeerDisputeHanko = (
  state: EntityState,
  account: AccountReplica,
  counterpartyId: string,
): string | null => {
  const hanko = account.counterpartyDisputeProofHanko;
  if (hanko && hanko !== '0x' && hanko.length > 2) return hanko;
  addMessage(state, '❌ Missing counterparty dispute hanko - cannot start dispute');
  disputeLog.error('start.hanko_missing', { counterparty: shortId(counterpartyId) });
  return null;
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
  | 'starterCounterProofbodyHash'
> | null => {
  const counterpartyHanko = requirePeerDisputeHanko(state, account, counterpartyId);
  if (!counterpartyHanko) return null;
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

type CounterEvidence = Readonly<{ rawArguments: string; proofBodyHash: string; warnings: readonly OptionalDisputeArgumentWarning[] }>;

/**
 * INVARIANT: the peer may answer our start with a newer proof that only we signed, and our fills must
 * survive every such answer.
 *
 * An ACK or a refusal signs the committed body again, and for that body the chain takes our initial
 * arguments. Our unanswered proposal is the only other body the peer can hold: a proposal goes away
 * only through an ACK, a winning LEFT frame or a refusal, and each leaves us a peer proof that beats it.
 * So the one other body that the chain lets us name is that of the proposal. Both argument sets always fit the
 * contract limit: an Account holds at most 32 orders of this chain, a few KB beside 64 KB.
 *
 * Counterexample: the Hub fills Bob's order while its frame waits for Bob's ACK and pays the taker.
 * Bob stays silent and answers the Hub's start with that frame. Unless the start names that body the chain
 * takes empty Hub arguments and Bob keeps the tokens he sold.
 */
const buildCounterEvidence = async (
  state: EntityState,
  account: AccountReplica,
  counterpartyId: string,
  initial: Pick<StartEvidence, 'signedNonce' | 'proposerIsLeft' | 'proofBodyHash'>,
  starterIsLeft: boolean,
  env: EntityRuntimeContext,
): Promise<CounterEvidence | undefined> => {
  const proposal = account.pendingAccountInput?.proposal.disputeHanko;
  if (!proposal) return undefined;
  const { proofNonce: nonce, proposerIsLeft, proofBodyHash } = proposal;
  if (!beatsDisputeProof({ nonce, proposerIsLeft }, { nonce: initial.signedNonce, proposerIsLeft: initial.proposerIsLeft })) return undefined;
  const signedHash = proofBodyHash.toLowerCase();
  if (signedHash === initial.proofBodyHash.toLowerCase()) return undefined;
  const next = await accountAfterOwnProposal(account, createAccountConsensusContext(env, state));
  const rebuiltHash = next && buildAccountProofBodyFromJurisdictions(env.state, next).proofBodyHash.toLowerCase();
  if (!next || rebuiltHash !== signedHash) {
    // Never expected: only an Account frame changes what a body holds, none commits beside our open one, and chain
    // finality changes only collateral, ondelta and the chain nonce. The start still goes out, because a dispute
    // that never starts loses more than this fill.
    disputeLog.error('start.counter_arguments_unavailable', {
      counterparty: shortId(counterpartyId),
      nonce,
      signed: shortHash(signedHash),
      rebuilt: rebuiltHash ? shortHash(rebuiltHash) : null,
    });
    return undefined;
  }
  const built = buildDisputeArgumentsForCurrentState(next, env.state, proofBodyHash);
  return {
    rawArguments: starterIsLeft ? built.leftArguments : built.rightArguments,
    proofBodyHash,
    warnings: built.warnings,
  };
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
  | 'starterCounterProofbodyHash'
>> => {
  const starterIsLeft = account.state.leftEntity === state.entityId;
  const initial = buildDisputeArgumentsForCurrentState(account, env.state, initialProof.proofBodyHash);
  const rawInitial =
    overrideInitial && overrideInitial !== '0x'
      ? overrideInitial
      : starterIsLeft
        ? initial.leftArguments
        : initial.rightArguments;
  const counter = await buildCounterEvidence(
    state, account, counterpartyId, initialProof, starterIsLeft, env,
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
    starterCounterProofbodyHash: counter && sanitized.counter !== '0x' ? counter.proofBodyHash : ethers.ZeroHash,
  };
};
