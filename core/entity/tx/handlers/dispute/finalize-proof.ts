import { haltRuntimeFailure } from "../../../../protocol/errors/failure-taxonomy";

import type { AccountReplica } from '../../../../types/account';
import type { EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import type { ProofBodyStruct } from '../../../../../jurisdictions/typechain-types/Depository.sol/Depository';
import { ethers } from 'ethers';
import { addMessage } from '../../../frame-events';
import {
  assertDisputeArgumentsWithinContractLimits,
  assertDisputeProofBodyWithinContractLimits,
} from '../../../../jurisdiction/machine/batch';
import {
  createDisputeProofHashWithNonce,
  hashProofBodyStruct,
} from '../../../../protocol/dispute/proof-builder';
import { buildAccountProofBodyFromJurisdictions } from '../../../../account/consensus/helpers';
import {
  buildDisputeArgumentsForCurrentState,
  type DisputeArgumentSide,
} from '../../../dispute-arguments';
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
    }>;

const resolveCounterProofCandidate = (
  state: EntityState,
  account: AccountReplica,
  active: NonNullable<AccountReplica['activeDispute']>,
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
  const nonce = account.counterpartyDisputeProofNonce;
  const proposerIsLeft = account.counterpartyDisputeProofProposerIsLeft;
  const hash = account.counterpartyDisputeProofBodyHash;
  const hanko = account.counterpartyDisputeProofHanko;
  const callerIsStarter = (account.state.leftEntity === state.entityId) === active.startedByLeft;
  if (
    !callerIsStarter &&
    hanko &&
    hanko !== '0x' &&
    nonce !== undefined &&
    typeof proposerIsLeft === 'boolean' &&
    hash &&
    (nonce > active.initialNonce || (
      nonce === active.initialNonce && proposerIsLeft && !active.initialProposerIsLeft
    ))
  ) {
    return { usable: true, blocked: false, nonce, proposerIsLeft, hash, hanko };
  }
  return { usable: false, blocked: false };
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
  const counter = resolveCounterProofCandidate(state, account, activeDispute);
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
    // counter) may be our own signed-but-unACKed frame or an older state: we
    // hold no bytes for it, so its holder finalizes and DisputeFinalized
    // reconciles us. Halting here was permanent (every replay re-halts).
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
  };
};

export const verifyCounterProofIdentity = (
  sourceState: EntityState,
  account: AccountReplica,
  counterpartyId: string,
  selection: FinalProofSelection,
): void => {
  // An on-chain selected counter is already bound by the chain (Rust never
  // re-checks it); our stored tuple belongs to the peer's signature instead.
  if (
    !selection.shouldUseCounterProof
    || !account.counterpartyDisputeHash
    || account.activeDispute?.selectedCounterNonce !== undefined
  ) return;
  const domain = resolveDepositoryHankoDomain(sourceState);
  if (!domain) throw haltRuntimeFailure("DISPUTE_COUNTER_FINALIZE_DEPOSITORY_MISSING", 'DISPUTE_COUNTER_FINALIZE_DEPOSITORY_MISSING');
  const expectedHash = createDisputeProofHashWithNonce(
    account.state,
    selection.finalProofbodyHash,
    domain,
    selection.finalNonce,
    selection.proposerIsLeft,
  );
  if (account.counterpartyDisputeHash.toLowerCase() !== expectedHash.toLowerCase()) {
    throw haltRuntimeFailure("DISPUTE_COUNTER_FINALIZE_HASH_MISMATCH", `DISPUTE_COUNTER_FINALIZE_HASH_MISMATCH:${counterpartyId}:` +
      `${account.counterpartyDisputeHash}:${expectedHash}`);
  }
};

export const buildFinalProofPayload = (
  state: EntityState,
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
    : buildDisputeArgumentsForCurrentState(
        account,
        state,
        env.state,
        counterpartyId,
        selection.finalProofbodyHash,
        { secretsSide: selection.callerSide },
      );
  reportOptionalArgumentWarnings(env, counterpartyId, builtArguments.warnings);
  const selectedCounterCommitment = selection.shouldUseCounterProof
    ? ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
        ['uint256', 'bool', 'bytes32'],
        [selection.finalNonce, selection.proposerIsLeft, selection.finalProofbodyHash],
      ))
    : ethers.ZeroHash;
  // Contract parity: the starter precommits positional evidence for one exact
  // newer branch. Another valid newer bilateral proof still wins, but receives
  // empty starter-side evidence so unrelated positional arguments cannot be
  // paired with it and the starter cannot veto state progression.
  const starterArguments = selection.shouldUseCounterProof
    ? selectedCounterCommitment.toLowerCase() ===
        activeDispute.starterCounterProofCommitment.toLowerCase()
      ? activeDispute.starterCounterArguments
      : '0x'
    : activeDispute.starterInitialArguments;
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
