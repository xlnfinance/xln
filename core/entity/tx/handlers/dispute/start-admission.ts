import { haltRuntimeFailure, rejectFailure } from "../../../../protocol/errors/failure-taxonomy";

import { ethers } from 'ethers';

import type { AccountReplica } from '../../../../types/account';
import type { EntityState } from '../../../types';
import type { ProofBodyStruct } from '../../../../../jurisdictions/typechain-types/Depository.sol/Depository';
import { addMessage } from '../../../frame-events';
import { getEntityAccountForWrite } from '../../../state/persistent-account-map';
import { initJBatch } from '../../../../jurisdiction/machine/batch';
import { isCrossJurisdictionTerminalStatus } from '../../../../extensions/cross-j';
import { crossJPullWindowEnd } from '../../../../extensions/cross-j/deadlines';
import { BATCH_ABI } from '../../../../protocol/dispute/proof-body';
import {
  collectDisputeEvidenceReadinessIssues,
  hasQueuedDisputeStart,
} from './shared';

const DELTA_BATCH_PARAM = ethers.ParamType.from(BATCH_ABI);
const ABI_CODER = ethers.AbiCoder.defaultAbiCoder();

type ProofPayment = Readonly<{ hashlock: string; paysLeft: boolean; deadline: number }>;

/** The user names the route, so a wrong name is this command's refusal. */
export const validateCrossJurisdictionDisputeRoute = (
  state: EntityState,
  counterpartyEntityId: string,
  routeId: string | undefined,
): void => {
  if (routeId === undefined) return;
  const route = state.crossJurisdictionSwaps?.get(routeId);
  if (!route || route.orderId !== routeId) {
    throw rejectFailure("DISPUTE_START_CROSS_J_ROUTE_MISSING", `DISPUTE_START_CROSS_J_ROUTE_MISSING:${routeId}`);
  }
  const localEntityId = state.entityId.toLowerCase();
  const counterpartyId = counterpartyEntityId.toLowerCase();
  const accountPairMatches = (left: string, right: string): boolean =>
    (left.toLowerCase() === localEntityId && right.toLowerCase() === counterpartyId)
    || (right.toLowerCase() === localEntityId && left.toLowerCase() === counterpartyId);
  const isSourceAccount = accountPairMatches(
    route.source.entityId,
    route.source.counterpartyEntityId,
  );
  const isTargetAccount = accountPairMatches(
    route.target.entityId,
    route.target.counterpartyEntityId,
  );
  // Either signer of a bilateral Account may start its clock. Restricting this
  // check to the user-facing direction breaks must-close when an online Hub
  // force-starts the sibling leg for an offline user. A route that maps the
  // same Account onto both legs is ambiguous and is rejected rather than
  // silently choosing one financial role.
  if (isSourceAccount === isTargetAccount) {
    throw rejectFailure("DISPUTE_START_CROSS_J_ROUTE_ROLE_MISMATCH", `DISPUTE_START_CROSS_J_ROUTE_ROLE_MISMATCH:${routeId}`);
  }
  if (isCrossJurisdictionTerminalStatus(route.status)
    && !(route.status === 'cancelled' && route.openingRefusal !== undefined)) {
    throw rejectFailure("DISPUTE_START_CROSS_J_ROUTE_INACTIVE", `DISPUTE_START_CROSS_J_ROUTE_INACTIVE:${routeId}:${route.status}`);
  }
  // Owner invariant: a cross-j swap leg is defined by paired registry pulls.
  // Without source+target pull commitments there is nothing for applyPull to
  // settle from the reveal registry — reject before drafting disputeStart.
  if (!route.sourcePull || !route.targetPull) {
    throw rejectFailure("DISPUTE_START_CROSS_J_PULLS_MISSING", `DISPUTE_START_CROSS_J_PULLS_MISSING:${routeId}`);
  }
  // Before the opening is committed the signed proof has no Pull of this order to settle.
  const { pullId } = isSourceAccount ? route.sourcePull : route.targetPull;
  if (!state.accounts.get(counterpartyEntityId)?.state.pulls?.has(pullId)) {
    throw rejectFailure('DISPUTE_START_CROSS_J_PULL_NOT_COMMITTED', `DISPUTE_START_CROSS_J_PULL_NOT_COMMITTED:${routeId}`);
  }
};

/**
 * Cross-j ProofBody must encode ≥1 ClauseEvaluator pull.
 *
 * Why: registry settlement only runs inside applyPull. A signed ProofBody that
 * carries only payments/swaps on a route-bound disputeStart would finalize
 * without consulting hashLadderRegistrations — silent wrong economics. Opaque custom
 * transformers are ignored here; they are not the pull settlement path.
 */
/**
 * The canonical clauses of a signed ProofBody.
 *
 * An ABI-compatible custom transformer is still opaque executable logic: its
 * tuple shape does not grant it ClauseEvaluator timing semantics. Conversely,
 * malformed bytes addressed to the canonical ClauseEvaluator must fail loud,
 * exactly as Solidity abi.decode would, rather than being misclassified as a
 * reveal-free proof eligible for the role-gated non-starter acceptance path.
 */
const canonicalClauses = (
  proofBody: ProofBodyStruct,
  canonicalClauseEvaluatorAddress: string,
): { pulls: { isSource: boolean }[]; payments: ProofPayment[] } => {
  if (!ethers.isAddress(canonicalClauseEvaluatorAddress)) {
    throw haltRuntimeFailure("DISPUTE_CLAUSE_EVALUATOR_ADDRESS_INVALID", `DISPUTE_CLAUSE_EVALUATOR_ADDRESS_INVALID:${canonicalClauseEvaluatorAddress}`);
  }
  const canonicalAddress = canonicalClauseEvaluatorAddress.toLowerCase();
  const clauses = { pulls: [] as { isSource: boolean }[], payments: [] as ProofPayment[] };
  for (const [transformerIndex, transformer] of proofBody.transformers.entries()) {
    if (String(transformer.transformerAddress).toLowerCase() !== canonicalAddress) continue;
    try {
      const decoded = ABI_CODER.decode([DELTA_BATCH_PARAM], transformer.encodedBatch)[0] as {
        pull: readonly { isSource: boolean }[];
        payment: readonly { amount: { negative: boolean }; revealedUntilTimestamp: bigint; hash: string }[];
      };
      clauses.pulls.push(...decoded.pull.map(({ isSource }) => ({ isSource })));
      for (const { amount, revealedUntilTimestamp, hash } of decoded.payment) {
        const deadline = Number(revealedUntilTimestamp);
        if (!Number.isSafeInteger(deadline) || deadline <= 0) throw new Error('REVEAL_DEADLINE_INVALID');
        clauses.payments.push({ hashlock: hash.toLowerCase(), paysLeft: !amount.negative, deadline });
      }
    } catch (error) {
      throw haltRuntimeFailure("DISPUTE_CANONICAL_DELTA_BATCH_INVALID", `DISPUTE_CANONICAL_DELTA_BATCH_INVALID:${transformerIndex}:` +
        `${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return clauses;
};

/** Whether evidence of a Payment or Pull may still arrive in a dispute over this body. */
export const proofBodyAwaitsReveals = (proofBody: ProofBodyStruct, canonicalAddress: string): boolean => {
  const { pulls, payments } = canonicalClauses(proofBody, canonicalAddress);
  return pulls.length + payments.length > 0;
};

/**
 * Mirrors ClauseEvaluator.maxRevealDeadline: until then evidence of a Payment or Pull may still arrive,
 * so nobody finalizes the dispute and a newer proof must be locked on chain before T. A Payment signs its
 * deadline, and the window of a Pull starts with the dispute.
 */
export const proofBodyRevealDeadline = (
  proofBody: ProofBodyStruct,
  canonicalAddress: string,
  disputeStartTimestamp: number | undefined,
): number | undefined => {
  const { pulls, payments } = canonicalClauses(proofBody, canonicalAddress);
  if (pulls.length > 0 && !disputeStartTimestamp) {
    throw haltRuntimeFailure('DISPUTE_START_TIMESTAMP_MISSING', 'DISPUTE_START_TIMESTAMP_MISSING');
  }
  const ends = [
    ...payments.map(({ deadline }) => deadline),
    ...pulls.map(({ isSource }) => crossJPullWindowEnd(isSource, disputeStartTimestamp ?? 0)),
  ];
  return ends.length > 0 ? Math.max(...ends) : undefined;
};

export const proofBodyPayments = (proofBody: ProofBodyStruct, canonicalAddress: string): readonly ProofPayment[] =>
  canonicalClauses(proofBody, canonicalAddress).payments;

export const proofBodyHasPulls = (proofBody: ProofBodyStruct, canonicalAddress: string): boolean =>
  canonicalClauses(proofBody, canonicalAddress).pulls.length > 0;

export const assertCrossJurisdictionDisputeProofHasPulls = (
  proofBody: ProofBodyStruct,
  routeId: string,
  canonicalClauseEvaluatorAddress: string,
): void => {
  if (!proofBodyHasPulls(proofBody, canonicalClauseEvaluatorAddress)) {
    throw haltRuntimeFailure("DISPUTE_START_CROSS_J_PROOF_PULLS_MISSING", `DISPUTE_START_CROSS_J_PROOF_PULLS_MISSING:${routeId}`);
  }
};

export const admitDisputeStart = (
  state: EntityState,
  counterpartyId: string,
): AccountReplica | null => {
  state.jBatchState ??= initJBatch();
  if (state.jBatchState.sentBatch) {
    addMessage(
      state,
      `ℹ️ disputeStart queued to current batch while sentBatch nonce=${state.jBatchState.sentBatch.entityNonce} is still pending`,
    );
  }
  const visible = state.accounts.get(counterpartyId);
  if (!visible) {
    addMessage(state, `❌ No account with ${counterpartyId.slice(-4)} - cannot start dispute`);
    return null;
  }
  const status = visible.status ?? 'active';
  if (status === 'disputed') {
    addMessage(state, `❌ Account with ${counterpartyId.slice(-4)} is disputed - reopen required`);
    return null;
  }
  if (status !== 'dispute_preparing') {
    addMessage(
      state,
      `❌ Account with ${counterpartyId.slice(-4)} must enter dispute preparation before disputeStart`,
    );
    return null;
  }
  const account = getEntityAccountForWrite(state.accounts, counterpartyId);
  if (!account) return null;
  const readinessIssues = collectDisputeEvidenceReadinessIssues(state, account);
  if (readinessIssues.length > 0) {
    addMessage(
      state,
      `⏳ disputeStart blocked until evidence is stable for ${counterpartyId.slice(-4)}: ${readinessIssues.join('; ')}`,
    );
    return null;
  }
  if (hasQueuedDisputeStart(state, counterpartyId)) {
    addMessage(
      state,
      `ℹ️ disputeStart already queued for ${counterpartyId.slice(-4)} (awaiting batch lifecycle)`,
    );
    return null;
  }
  return account;
};
