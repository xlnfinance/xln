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
} from '../../../../jurisdiction/machine/batch';
import { hashProofBodyStruct } from '../../../../protocol/dispute/proof-builder';
import type { DisputeArgumentSide } from '../../../../protocol/dispute/arguments';
import { buildDisputeArgumentsForCurrentState } from '../../../dispute-arguments';
import { buildAccountProofBodyFromJurisdictions } from '../../../../account/consensus/helpers';
import type { AccountJurisdictionView } from '../../../../account/consensus/helpers';
import { forkAccountReplicaShell } from '../../../../account/state/account-replica-shell';
import { applyAccountTxToMutableReplica } from '../../../../account/tx/apply';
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

const buildPendingCounterArguments = async (
  state: EntityState,
  account: AccountReplica,
  counterpartyId: string,
  starterIsLeft: boolean,
  starterSide: DisputeArgumentSide,
  env: EntityRuntimeContext,
): Promise<{
  rawCounter: string;
  commitment: string;
  warnings: readonly import('../../../../jurisdiction/machine/batch').OptionalDisputeArgumentWarning[];
}> => {
  const pendingFrame = account.pendingFrame;
  const pendingDispute = account.pendingAccountInput?.proposal.disputeHanko;
  if (!pendingFrame || !pendingDispute) {
    return { rawCounter: '0x', commitment: ethers.ZeroHash, warnings: [] };
  }
  const candidate = forkAccountReplicaShell(account);
  delete candidate.pendingFrame;
  delete candidate.pendingAccountInput;
  candidate.mempool = [...(account.mempool ?? [])];
  for (const tx of pendingFrame.accountTxs) {
    const applied = await applyAccountTxToMutableReplica(
      candidate,
      tx,
      pendingDispute.proposerIsLeft,
      pendingFrame.timestamp,
      pendingFrame.jHeight ?? candidate.state.lastFinalizedJHeight ?? 0,
      false,
    );
    if (!applied.ok) {
      return { rawCounter: '0x', commitment: ethers.ZeroHash, warnings: [] };
    }
  }
  const candidateProof = buildAccountProofBodyFromJurisdictions(env.state, candidate);
  if (candidateProof.proofBodyHash.toLowerCase() !== pendingDispute.proofBodyHash.toLowerCase()) {
    return { rawCounter: '0x', commitment: ethers.ZeroHash, warnings: [] };
  }
  const built = buildDisputeArgumentsForCurrentState(
    candidate,
    state,
    env.state,
    counterpartyId,
    pendingDispute.proofBodyHash,
    { secretsSide: starterSide },
  );
  const rawCounter = starterIsLeft ? built.leftArguments : built.rightArguments;
  if (!rawCounter || rawCounter === '0x') {
    return { rawCounter: '0x', commitment: ethers.ZeroHash, warnings: built.warnings };
  }
  const commitment = ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      ['uint256', 'bool', 'bytes32'],
      [BigInt(pendingDispute.proofNonce), pendingDispute.proposerIsLeft, pendingDispute.proofBodyHash],
    ),
  );
  return { rawCounter, commitment, warnings: built.warnings };
};

export const buildStarterArguments = async (
  state: EntityState,
  account: AccountReplica,
  counterpartyId: string,
  proofBodyHash: string,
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
    proofBodyHash,
    { secretsSide: starterSide },
  );
  const rawInitial =
    overrideInitial && overrideInitial !== '0x'
      ? overrideInitial
      : starterIsLeft
        ? initial.leftArguments
        : initial.rightArguments;
  const pendingCounter = await buildPendingCounterArguments(
    state,
    account,
    counterpartyId,
    starterIsLeft,
    starterSide,
    env,
  );
  const warnings = [...initial.warnings, ...pendingCounter.warnings];
  const sanitized = sanitizeOptionalDisputeStarterArgumentPair(
    rawInitial,
    pendingCounter.rawCounter,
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
    starterCounterProofCommitment:
      sanitized.counter !== '0x' ? pendingCounter.commitment : ethers.ZeroHash,
  };
};
