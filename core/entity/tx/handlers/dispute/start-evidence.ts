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
import { hasNonEmptyHanko } from '../../../../account/tx/handlers/j-events/finality';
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

type StartProof = {
  initialProofbody: ProofBodyStruct;
  proofBodyHash: string;
  counterpartyHanko: string;
  storedDisputeHash?: string;
  proposerIsLeft: boolean;
};
type StarterArguments = {
  starterInitialArguments: string;
  starterCounterArguments: string;
  starterCounterProofbodyHash: string;
};
export type StartEvidence = StartProof & StarterArguments & { signedNonce: number; jNonce: number };

/**
 * A Hanko is bound to the nonce stored alongside that exact counterparty
 * proof; mixing the local nonce with the peer Hanko makes valid evidence
 * unverifiable and can halt dispute preparation.
 */
export const resolveStoredDisputeStartNonce = (account: AccountReplica, proofBodyHash: string): number => {
  const signedHash = account.counterpartyDisputeProofBodyHash;
  if (signedHash?.toLowerCase() !== proofBodyHash.toLowerCase()) {
    throw new Error(`DISPUTE_START_HANKO_PROOFBODY_MISMATCH:${String(signedHash)}:${proofBodyHash}`);
  }
  const signedNonce = account.counterpartyDisputeProofNonce;
  if (!Number.isSafeInteger(signedNonce) || signedNonce === undefined || signedNonce <= 0) {
    throw new Error(`DISPUTE_START_HANKO_NONCE_INVALID:${String(signedNonce)}`);
  }
  return signedNonce;
};

export const loadStartProof = (
  state: EntityState,
  account: AccountReplica,
  counterpartyId: string,
  jurisdictions: AccountJurisdictionView,
): StartProof | null => {
  // The page the peer signed: without it no chain takes a dispute start, so nothing may freeze the Account for one.
  const counterpartyHanko = account.counterpartyDisputeProofHanko;
  if (!hasNonEmptyHanko(counterpartyHanko)) {
    addMessage(state, '❌ Missing counterparty dispute hanko - cannot start dispute');
    disputeLog.error('start.hanko_missing', { counterparty: shortId(counterpartyId) });
    return null;
  }
  const {
    counterpartyDisputeProofBodyHash: proofBodyHash,
    counterpartyDisputeProofProposerIsLeft: proposerIsLeft,
    counterpartyDisputeHash: storedDisputeHash,
  } = account;
  if (typeof proposerIsLeft !== 'boolean') throw new Error(`DISPUTE_START_PROPOSER_ROLE_MISSING:${counterpartyId}`);
  if (!proofBodyHash) {
    addMessage(state, '❌ Missing stored counterparty proofBodyHash - cannot start dispute safely');
    disputeLog.error('start.proof_body_hash_missing', { counterparty: shortId(counterpartyId) });
    return null;
  }
  const { proofBodyStruct } = buildAccountProofBodyFromJurisdictions(jurisdictions, account);
  const initialProofbody = canonicalizeProofBodyStruct(
    proofBodyStruct, state.entityId, counterpartyId, 'disputeStart.initial',
  );
  assertDisputeProofBodyWithinContractLimits(initialProofbody, 'disputeStart.initial');
  const revealedHash = hashProofBodyStruct(initialProofbody);
  if (revealedHash.toLowerCase() !== proofBodyHash.toLowerCase()) {
    throw new Error(`DISPUTE_START_PROOFBODY_HASH_MISMATCH:${counterpartyId}:${proofBodyHash}:${revealedHash}`);
  }
  return {
    initialProofbody,
    proofBodyHash,
    counterpartyHanko,
    proposerIsLeft,
    ...(storedDisputeHash ? { storedDisputeHash } : {}),
  };
};

export const resolveStartNonce = (
  state: EntityState,
  account: AccountReplica,
  counterpartyId: string,
  proofBodyHash: string,
): Pick<StartEvidence, 'signedNonce' | 'jNonce'> | null => {
  const signedNonce = resolveStoredDisputeStartNonce(account, proofBodyHash);
  const jNonce = Number(account.state.jNonce ?? 0);
  if (signedNonce > jNonce) return { signedNonce, jNonce };
  addMessage(state, `❌ Stale dispute proof nonce ${signedNonce} (on-chain=${jNonce}) - reopen required`);
  disputeLog.warn('start.nonce_stale', { counterparty: shortId(counterpartyId), signedNonce, jNonce });
  return null;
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
): Promise<StarterArguments> => {
  const starterIsLeft = account.state.leftEntity === state.entityId;
  const initial = buildDisputeArgumentsForCurrentState(account, env.state, initialProof.proofBodyHash);
  const ownInitial = starterIsLeft ? initial.leftArguments : initial.rightArguments;
  const counter = await buildCounterEvidence(
    state, account, counterpartyId, initialProof, starterIsLeft, env,
  );
  const sanitized = sanitizeOptionalDisputeStarterArgumentPair(
    overrideInitial && overrideInitial !== '0x' ? overrideInitial : ownInitial,
    counter?.rawArguments ?? '0x',
    'disputeStart.starterArguments',
  );
  reportOptionalArgumentWarnings(env, counterpartyId, [
    ...initial.warnings, ...(counter?.warnings ?? []), ...sanitized.warnings,
  ]);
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
