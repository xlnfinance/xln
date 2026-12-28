import type { AccountReplica, SettlementWorkspace } from '../../../../types/account';
import type { AccountDraftReplica } from '../../../state/account-state-draft';
import type { JurisdictionEvent } from '../../../../types/jurisdiction-events';
import { clearFinalizedSettlementWorkspace } from '../settlement/transition';
import { hankoOfSide, hasSettlementEvidence } from '../settlement/workspace-views';
import { buildAccountProofBody } from '../../../../protocol/dispute/proof-builder';
import { createSettlementDeltaValue } from '../../../settlement/settlement-projection';
import { commitDeltaDraft } from '../../delta-utils';
import { assertSettlementTokenId } from '../../../../protocol/settlement/operations';
import { INT512_MAX, INT512_MIN, UINT256_MAX } from '../../../../protocol/boundary/integer-ranges';

type AccountSettledEvent = Extract<JurisdictionEvent, { type: 'AccountSettled' }>;

const normalizedEntityId = (value: unknown): string => String(value ?? '').trim().toLowerCase();

const assertAccountSettledEvent = (
  account: Readonly<{
    state: Readonly<{ leftEntity: string; rightEntity: string }>;
  }>,
  event: AccountSettledEvent,
): number => {
  const left = normalizedEntityId(event.data.leftEntity);
  const right = normalizedEntityId(event.data.rightEntity);
  if (left !== account.state.leftEntity.toLowerCase() || right !== account.state.rightEntity.toLowerCase()) {
    throw new Error(
      `ACCOUNT_SETTLED_PAIR_MISMATCH:${left}:${right}:${account.state.leftEntity.toLowerCase()}:${account.state.rightEntity.toLowerCase()}`,
    );
  }
  const nonce = event.data.nonce;
  if (typeof nonce !== 'number' || !Number.isSafeInteger(nonce) || nonce < 0) {
    throw new Error(`ACCOUNT_SETTLED_NONCE_INVALID:${String(nonce)}`);
  }
  assertSettlementTokenId(event.data.tokenId, 'AccountSettled');
  return nonce;
};

// Only growth of the hub's share serves its prepaid deposit request. The
// requester's own r2c raises total collateral too, but must not consume the
// hub's obligation or clear its pending submission.
const creditServedRebalance = (
  account: AccountDraftReplica, tokenId: number, collateralDiff: bigint, ondeltaDiff: bigint,
): void => {
  const requested = account.state.requestedRebalance.get(tokenId);
  if (requested === undefined) return;
  const feeState = account.state.requestedRebalanceFeeState.get(tokenId);
  if (!feeState) throw new Error(`REBALANCE_REQUEST_FEE_STATE_MISSING:token=${tokenId}`);
  const served = feeState.requestedByLeft ? collateralDiff - ondeltaDiff : ondeltaDiff;
  if (served <= 0n) return;
  const remaining = requested > served ? requested - served : 0n;
  if (remaining > 0n) account.state.requestedRebalance.put(tokenId, remaining);
  else {
    account.state.requestedRebalance.del(tokenId);
    account.state.requestedRebalanceFeeState.del(tokenId);
  }
  account.shadow.rebalance.submittedAtByToken.del(tokenId);
};

const applyAccountSettledEvent = (account: AccountDraftReplica, event: AccountSettledEvent): void => {
  const { tokenId, collateral, ondelta } = event.data;
  const tokenIdNum = assertSettlementTokenId(tokenId, 'AccountSettled');
  // A custody receipt authenticates balances, not bilateral asset admission.
  // Anyone can donate a new token on-chain. Importing it here would enlarge
  // the peer's signed exit proof without consent and exhaust its gas budget.
  // add_delta / an agreed settlement reserves the row before it can be funded.
  if (!account.state.deltas.has(tokenIdNum)) return;
  const delta = createSettlementDeltaValue(account, tokenIdNum);
  const nextCollateral = BigInt(collateral);
  const nextOndelta = BigInt(ondelta);
  if (nextCollateral < 0n || nextCollateral > UINT256_MAX) {
    throw new Error(`ACCOUNT_SETTLED_COLLATERAL_OUT_OF_RANGE:${tokenIdNum}:${nextCollateral.toString()}`);
  }
  if (nextOndelta < INT512_MIN || nextOndelta > INT512_MAX) {
    throw new Error(`ACCOUNT_SETTLED_ONDELTA_OUT_OF_RANGE:${tokenIdNum}:${nextOndelta.toString()}`);
  }
  const previousCollateral = delta.collateral;
  const previousOndelta = delta.ondelta;
  delta.collateral = nextCollateral;
  delta.ondelta = nextOndelta;
  commitDeltaDraft(account.state, delta);
  creditServedRebalance(account, tokenIdNum, delta.collateral - previousCollateral, delta.ondelta - previousOndelta);
};

const localIsLeft = (account: AccountReplica): boolean =>
  account.proofHeader.fromEntity.toLowerCase() === account.state.leftEntity.toLowerCase();

type PostSettlementProof = NonNullable<SettlementWorkspace['postSettlementDisputeProof']>;

const installCounterpartyProof = (account: AccountReplica, proof: PostSettlementProof, hanko: string): void => {
  account.counterpartyDisputeProofHanko = hanko;
  account.counterpartyDisputeProofNonce = proof.nonce;
  account.counterpartyDisputeProofProposerIsLeft = proof.proposerIsLeft;
  account.counterpartyDisputeProofBodyHash = proof.proofBodyHash;
  account.counterpartyDisputeHash = proof.disputeHash;
};

export const hasNonEmptyHanko = (hanko: string | undefined): hanko is string =>
  hanko !== undefined && hanko.length > '0x'.length;

/** The peer's half of the proof that follows the signed settlement, if it is newer than the stored one. */
const newerPostSettlementHalf = (
  account: AccountReplica,
): Readonly<{ proof: PostSettlementProof; hanko: string }> | undefined => {
  const proof = account.state.settlementWorkspace?.postSettlementDisputeProof;
  const hanko = hankoOfSide(proof, !localIsLeft(account));
  return proof && hasNonEmptyHanko(hanko) && Number(account.counterpartyDisputeProofNonce ?? 0) < proof.nonce
    ? { proof, hanko }
    : undefined;
};

export type HeldPeerDisputeProof = Readonly<{
  source: 'postSettlement' | 'stored';
  hanko: string | undefined;
  nonce: number | undefined;
  proposerIsLeft: boolean | undefined;
  proofBodyHash: string | undefined;
  disputeHash: string | undefined;
}>;

/**
 * The dispute proofs that the peer signed for us, the newest first: the one that follows a signed settlement,
 * if the stored one is older, and the stored one. A dispute starts with the first after `adoptPostSettlementProof`.
 */
export const heldPeerDisputeProofs = (
  account: AccountReplica,
): readonly [HeldPeerDisputeProof, ...HeldPeerDisputeProof[]] => {
  const stored: HeldPeerDisputeProof = {
    source: 'stored',
    hanko: account.counterpartyDisputeProofHanko,
    nonce: account.counterpartyDisputeProofNonce,
    proposerIsLeft: account.counterpartyDisputeProofProposerIsLeft,
    proofBodyHash: account.counterpartyDisputeProofBodyHash,
    disputeHash: account.counterpartyDisputeHash,
  };
  const newer = newerPostSettlementHalf(account);
  return newer ? [{ source: 'postSettlement', ...newer.proof, hanko: newer.hanko }, stored] : [stored];
};

/**
 * A signed settlement voids every older proof once it is mined, and its executor may mine it at any time: a dispute
 * start signed with the older one would revert for ever. The proof that follows the settlement has the same body and
 * is valid whether or not the settlement ever runs, so the dispute starts with that one.
 */
export const adoptPostSettlementProof = (account: AccountReplica): void => {
  const newer = newerPostSettlementHalf(account);
  if (newer) installCounterpartyProof(account, newer.proof, newer.hanko);
};

const activatePostSettlementProof = (
  account: AccountDraftReplica,
  counterpartyId: string,
  finalizedNonce: number,
  clauseEvaluatorAddress: string,
): void => {
  const workspace = account.state.settlementWorkspace;
  if (!workspace) return;
  if (!hasSettlementEvidence(workspace)) {
    clearFinalizedSettlementWorkspace(account);
    return;
  }
  const signedNonce = workspace.nonceAtSign;
  if (typeof signedNonce !== 'number' || !Number.isSafeInteger(signedNonce) || signedNonce < 1) {
    throw new Error(`SETTLEMENT_SIGNED_NONCE_MISSING:${String(signedNonce)}`);
  }
  if (finalizedNonce < signedNonce) return;
  if (finalizedNonce > signedNonce) {
    clearFinalizedSettlementWorkspace(account);
    return;
  }

  const proof = workspace.postSettlementDisputeProof;
  if (!proof) throw new Error(`POST_SETTLEMENT_PROOF_MISSING:${counterpartyId}`);
  if (proof.nonce !== signedNonce + 1) {
    throw new Error(`POST_SETTLEMENT_PROOF_NONCE_MISMATCH:${proof.nonce}:${signedNonce + 1}`);
  }
  if (!proof.disputeHash) throw new Error(`POST_SETTLEMENT_DISPUTE_HASH_MISSING:${counterpartyId}`);
  if (!proof.proofBodyHash) throw new Error(`POST_SETTLEMENT_PROOF_BODY_HASH_MISSING:${counterpartyId}`);
  const finalizedProofBodyHash = buildAccountProofBody(account, clauseEvaluatorAddress).proofBodyHash;
  if (finalizedProofBodyHash.toLowerCase() !== proof.proofBodyHash.toLowerCase()) {
    throw new Error(
      `POST_SETTLEMENT_FINALIZED_PROOF_BODY_MISMATCH:${proof.proofBodyHash}:${finalizedProofBodyHash}`,
    );
  }

  const weAreLeft = localIsLeft(account);
  // The chain needs only the settlement Hanko, so the executor can reach nonce N
  // and withhold its own half of proof N+1. That is the peer's choice, never a
  // halt here: install the halves that exist. A side left with a proof at or
  // below N then refuses peer frames until one carries a fresh dispute Hanko.
  const localHanko = hankoOfSide(proof, weAreLeft);
  const counterpartyHanko = hankoOfSide(proof, !weAreLeft);
  const localNonce = Number(account.currentDisputeProofNonce ?? 0);
  const counterpartyNonce = Number(account.counterpartyDisputeProofNonce ?? 0);
  if (localNonce === proof.nonce) {
    if (
      account.currentDisputeProofBodyHash?.toLowerCase() !== proof.proofBodyHash.toLowerCase() ||
      account.currentDisputeProofProposerIsLeft !== proof.proposerIsLeft ||
      account.currentDisputeHash?.toLowerCase() !== proof.disputeHash.toLowerCase()
    ) throw new Error(`POST_SETTLEMENT_LOCAL_PROOF_EQUIVOCATION:${proof.nonce}`);
  } else if (localHanko && localNonce < proof.nonce) {
    account.currentDisputeProofHanko = localHanko;
    account.currentDisputeProofNonce = proof.nonce;
    account.currentDisputeProofProposerIsLeft = proof.proposerIsLeft;
    account.currentDisputeProofBodyHash = proof.proofBodyHash;
    account.currentDisputeHash = proof.disputeHash;
  }
  if (counterpartyNonce === proof.nonce) {
    if (
      account.counterpartyDisputeProofBodyHash?.toLowerCase() !== proof.proofBodyHash.toLowerCase() ||
      account.counterpartyDisputeProofProposerIsLeft !== proof.proposerIsLeft ||
      account.counterpartyDisputeHash?.toLowerCase() !== proof.disputeHash.toLowerCase()
    ) throw new Error(`POST_SETTLEMENT_COUNTERPARTY_PROOF_EQUIVOCATION:${proof.nonce}`);
  } else if (counterpartyHanko && counterpartyNonce < proof.nonce) {
    installCounterpartyProof(account, proof, counterpartyHanko);
  }
  // Account settlement and dispute proofs share one on-chain nonce namespace.
  // Once the N+1 recovery proof becomes active, no later settlement may reuse
  // N+1 or an older locally reserved value.
  account.proofHeader.nextProofNonce = Math.max(
    Number(account.proofHeader.nextProofNonce ?? 0),
    proof.nonce + 1,
    Number(account.currentDisputeProofNonce ?? 0) + 1,
    Number(account.counterpartyDisputeProofNonce ?? 0) + 1,
    finalizedNonce + 1,
  );
  clearFinalizedSettlementWorkspace(account);
};

/**
 * The token of a signed settlement that this claim would leave behind, if any.
 *
 * Finality of block H prunes every older claim, and any wallet can add 1 wei of
 * another token to the pair right after the settlement: that event carries the
 * same nonce N. Counterexample: the settlement withdraws token 1 in block 100;
 * the peer claims only block 101. Nonce N then looked final, the holds were
 * released and token 1 kept its withdrawn collateral in the Account forever.
 * The contract reports every token of the settlement in the event that sets N,
 * so old state (signed, frozen) becomes new state (cleared) only on that event.
 */
export const findSkippedSettlementToken = (
  account: AccountReplica,
  events: readonly JurisdictionEvent[],
): number | undefined => {
  const workspace = account.state.settlementWorkspace;
  if (workspace?.nonceAtSign === undefined) return undefined;
  const settled = events.filter(event => event.type === 'AccountSettled');
  if (!settled.some(event => event.data.nonce === workspace.nonceAtSign)) return undefined;
  return workspace.ops.find(op => !settled.some(event => event.data.tokenId === op.tokenId))?.tokenId;
};

/** Installs what the chain settled and returns how many events named a token this Account never admitted. */
export const applyFinalizedAccountJEventsOnView = (
  account: AccountDraftReplica,
  counterpartyId: string,
  events: readonly JurisdictionEvent[],
  clauseEvaluatorAddress: string,
): number => {
  const settledEvents = events.filter(event => event.type === 'AccountSettled');
  if (settledEvents.length === 0) return 0;
  let finalizedNonce = account.state.jNonce ?? 0;
  for (const event of settledEvents) {
    const nonce = assertAccountSettledEvent(account, event);
    if (nonce < finalizedNonce) throw new Error(`ACCOUNT_SETTLED_NONCE_REGRESSION:${finalizedNonce}:${nonce}`);
    finalizedNonce = nonce;
  }
  const unadmitted = settledEvents.filter(event => !account.state.deltas.has(event.data.tokenId)).length;
  for (const event of settledEvents) applyAccountSettledEvent(account, event);
  activatePostSettlementProof(account, counterpartyId, finalizedNonce, clauseEvaluatorAddress);
  account.state.jNonce = finalizedNonce;
  return unadmitted;
};
