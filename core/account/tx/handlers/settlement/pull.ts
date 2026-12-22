import { toUnixMs, unixMsToUnixSFloor } from '../../../../protocol/units';
import { accountDisputeGasCharge, disputeGasAdmissionError } from '../../../validation/dispute-gas-budget';
import { UINT256_MAX } from '../../../../protocol/boundary/integer-ranges';
import type { AccountState, AccountTx, PullCommitment } from '../../../../types/account';
import type { AccountDraftState } from '../../../state/account-state-draft';
import type { CrossJurisdictionPullBinding, CrossJurisdictionSwapRoute } from '../../../../types/cross-jurisdiction';
import { deriveDelta } from '../../../utils';
import { LIMITS, TOKENS } from '../../../../config/constants';
import {
  buildCrossJurisdictionPullBinding,
  cloneCrossJurisdictionPullBinding,
  hashCrossJurisdictionCloseBinary,
  withCanonicalCrossJurisdictionRouteHash,
} from '../../../../extensions/cross-j/index';
import { getJurisdictionStackId } from '../../../../jurisdiction/machine/jurisdiction-stack';
import { deriveCanonicalCrossJurisdictionMarket } from '../../../../extensions/cross-j/market';
import { safeStringify } from '../../../../protocol/serialization';
import { HASHLADDER_MAX_FILL_RATIO, verifyHashLadderBinary } from '../../../../protocol/htlc/hash-ladder';
import { addHold, releaseHold } from '../../hold-utils';
import { commitDeltaDraft, createDeltaDraft, getOffdeltaRepresentationError } from '../../delta-utils';
import { deriveTransferOffdeltaChange } from '../../../../protocol/transform/delta-movement';
import { createDefaultDelta } from '../../../state/delta';
import { ACCOUNT_TX_REJECTION_CODES, type ApplyAccountTxResult } from '../../apply-types';
import {
  accountTxApplied,
  accountTxDisputeGasBudgetRejected,
  accountTxExposureCapacityRejected,
  accountTxRejected,
  accountTxValidationRejected,
} from '../../apply-result';
import { crossJurisdictionPullBindingError } from '../../../../extensions/cross-j/pull-binding';

type PullLockTx = Extract<AccountTx, { type: 'cross_pull_lock' }>;
type CrossPullCloseTx = Extract<AccountTx, { type: 'cross_pull_close' }>;

const HEX_32_RE = /^0x[0-9a-f]{64}$/;

const absBigInt = (value: bigint): bigint => (value >= 0n ? value : -value);
const crossProofMatchesBinding = (
  binding: CrossJurisdictionPullBinding,
  proof: CrossPullCloseTx['data']['proof'],
  pull: PullCommitment,
): string | null => {
  const pullId = pull.pullId;
  if (proof.orderId !== binding.orderId) return `order ${proof.orderId} != ${binding.orderId}`;
  if ((proof.routeHash || '').toLowerCase() !== (binding.routeHash || '').toLowerCase()) {
    return `routeHash ${proof.routeHash} != ${binding.routeHash}`;
  }
  const expectedPullId = binding.leg === 'source' ? proof.sourcePullId : proof.targetPullId;
  if (expectedPullId !== pullId) return `${binding.leg} pull ${expectedPullId} != ${pullId}`;
  // The ladder binds the dispute ceiling on both legs. A cooperative source
  // buyer close can spend less at the exact book price; the target and dispute
  // still use this ratio. No fill notice authorizes a bilateral Account close.
  const chainProportional = (total: bigint): bigint =>
    proof.fillRatio >= HASHLADDER_MAX_FILL_RATIO
      ? total
      : (total * BigInt(proof.fillRatio)) / BigInt(HASHLADDER_MAX_FILL_RATIO);
  const expectedLegAmount = chainProportional(absBigInt(pull.amount));
  const proofLegAmount = binding.leg === 'source' ? proof.cumulativeSourceAmount : proof.cumulativeTargetAmount;
  if (proofLegAmount !== expectedLegAmount) {
    return `${binding.leg} amount ${proofLegAmount} != chain-proportional ${expectedLegAmount}`;
  }
  return null;
};

const validateCrossPullCloseEvidence = (
  pull: PullCommitment,
  binding: CrossJurisdictionPullBinding,
  tx: CrossPullCloseTx,
): Readonly<{ ok: true; ratio: number } | { ok: false; error: string }> => {
  const { binary, proof } = tx.data;
  if (!Number.isSafeInteger(proof.fillRatio) || proof.fillRatio < 0 || proof.fillRatio > HASHLADDER_MAX_FILL_RATIO) {
    return { ok: false, error: `Cross-j close proof ratio out of uint16 range: ${proof.fillRatio}` };
  }
  if (
    proof.closeMode !== 'full' &&
    proof.closeMode !== 'partial_cancel_remainder' &&
    proof.closeMode !== 'pure_cancel'
  ) {
    return { ok: false, error: `Cross-j close mode invalid: ${String(proof.closeMode)}` };
  }
  const proofError = crossProofMatchesBinding(binding, proof, pull);
  if (proofError) return { ok: false, error: `Cross-j close proof mismatch: ${proofError}` };
  // The peer chooses `binary`; ethers.keccak256 threw on non-hex text and
  // halted the Runtime. Same shape and message as Rust variable_hex_bytes.
  if (!/^0x(?:[0-9a-fA-F]{2})*$/.test(binary)) {
    return { ok: false, error: 'Invalid cross-j close binary' };
  }
  const binaryHash = hashCrossJurisdictionCloseBinary(binary);
  if (binaryHash.toLowerCase() !== proof.binaryHash.toLowerCase()) {
    return { ok: false, error: 'Cross-j close binary hash mismatch' };
  }
  let decodedRatio: number;
  try {
    decodedRatio = verifyHashLadderBinary(
      {
        fullHash: pull.fullHash,
        partialRoot: pull.partialRoot,
      },
      binary,
    ).fillRatio;
  } catch (error) {
    return {
      ok: false,
      error: `Invalid cross-j close binary: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const ratio = proof.fillRatio;
  if (decodedRatio !== ratio) {
    return { ok: false, error: `Cross-j close ratio mismatch: binary ${decodedRatio} != proof ${ratio}` };
  }
  return { ok: true, ratio };
};

const validateCrossJurisdictionPullRoute = (account: AccountState, tx: PullLockTx): string | null => {
  const binding = tx.data.crossJurisdiction;
  const supplied = tx.data.crossJurisdictionRoute;
  if (!binding || !supplied) return 'Cross-j pull requires both route and binding';
  let route: CrossJurisdictionSwapRoute;
  try {
    route = withCanonicalCrossJurisdictionRouteHash(supplied);
  } catch (error) {
    return `Cross-j pull route invalid: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (safeStringify(route) !== safeStringify(supplied)) return 'Cross-j pull route is not canonical';
  const bindingError = crossJurisdictionPullBindingError(route);
  if (bindingError) return bindingError;
  if (
    route.status !== 'resting' ||
    binding.status !== 'resting' ||
    route.sourceCloseProof !== undefined ||
    route.targetCloseProof !== undefined ||
    route.fillSeq !== undefined ||
    route.cumulativeFillRatio !== undefined ||
    route.fillNumerator !== undefined ||
    route.fillDenominator !== undefined ||
    route.filledSourceAmount !== undefined ||
    route.filledTargetAmount !== undefined ||
    route.executionSourceAmount !== undefined ||
    route.executionTargetAmount !== undefined ||
    route.pendingClearRequestedAt !== undefined ||
    route.claimedRatio !== undefined ||
    route.sourceClaimed !== undefined ||
    route.targetClaimed !== undefined ||
    route.sourceRegistryFillRatio !== undefined ||
    route.targetRegistryFillRatio !== undefined ||
    route.sourceReveal !== undefined ||
    route.targetReveal !== undefined ||
    route.settledAt !== undefined
  ) {
    return 'Cross-j pull opening must be a zero-progress resting route';
  }
  if (binding.leg !== 'source' && binding.leg !== 'target') return 'Cross-j pull binding leg invalid';
  if (safeStringify(binding) !== safeStringify(buildCrossJurisdictionPullBinding(route, binding.leg))) {
    return 'Cross-j pull binding does not match route';
  }
  const leg = binding.leg === 'source' ? route.source : route.target;
  const pull = binding.leg === 'source' ? route.sourcePull : route.targetPull;
  if (
    !pull ||
    tx.data.pullId !== pull.pullId ||
    tx.data.tokenId !== pull.tokenId ||
    tx.data.amount !== pull.signedAmount ||
    tx.data.deadline !== pull.deadline ||
    tx.data.fullHash.toLowerCase() !== pull.fullHash.toLowerCase() ||
    tx.data.partialRoot.toLowerCase() !== pull.partialRoot.toLowerCase()
  )
    return 'Cross-j pull terms do not match route';
  const endpoints = new Set([account.leftEntity.toLowerCase(), account.rightEntity.toLowerCase()]);
  if (!endpoints.has(leg.entityId.toLowerCase()) || !endpoints.has(leg.counterpartyEntityId.toLowerCase())) {
    return 'Cross-j pull Account endpoints do not match route leg';
  }
  return getJurisdictionStackId(account.domain) === leg.jurisdiction.toLowerCase()
    ? null
    : 'Cross-j pull jurisdiction does not match Account domain';
};

/** Why this Account has no free place for one more pull, or null. */
export const getNewPullSlotError = (
  account: AccountState,
  pullId: string,
  crossJurisdiction: PullLockTx['data']['crossJurisdiction'],
): string | null => {
  if (!pullId || pullId.includes(':')) return 'Invalid pullId';
  if (account.pulls?.has(pullId)) return `Pull ${pullId} already exists`;
  if ((account.pulls?.size ?? 0) >= LIMITS.MAX_ACCOUNT_SWAP_OFFERS) return 'Too many open pulls';
  if (!crossJurisdiction) return null;
  let liveCrossJurisdictionPulls = 0;
  for (const existing of account.pulls?.values() ?? []) {
    if (existing.crossJurisdiction) liveCrossJurisdictionPulls += 1;
  }
  return liveCrossJurisdictionPulls >= LIMITS.MAX_ACCOUNT_CROSS_J_SWAP_OFFERS
    ? `Too many open cross-j pulls: max ${LIMITS.MAX_ACCOUNT_CROSS_J_SWAP_OFFERS}`
    : null;
};

const validatePullHashMaterial = (
  account: AccountState,
  fullHash: string,
  partialRoot: string,
  orderId: string,
): string | null => {
  if (!HEX_32_RE.test(fullHash) || !HEX_32_RE.test(partialRoot)) {
    return 'Invalid pull hashladder commitment';
  }
  const normalizedFullHash = fullHash.toLowerCase();
  const normalizedPartialRoot = partialRoot.toLowerCase();
  for (const existing of account.pulls?.values() ?? []) {
    const existingOrderId = String(existing.crossJurisdiction?.orderId || '').trim();
    if (existingOrderId && orderId && existingOrderId === orderId) continue;
    if (
      existing.fullHash.toLowerCase() === normalizedFullHash ||
      existing.partialRoot.toLowerCase() === normalizedPartialRoot
    )
      return `Pull hash material collides with live pull ${existing.pullId}`;
  }
  return null;
};

/** `reserved` is what the payer's uncommitted openings already take from the same token. */
export const getPullCapacityError = (account: AccountState, tokenId: number, amount: bigint, reserved = 0n): string | null => {
  const delta = account.deltas.get(tokenId) ?? createDefaultDelta(tokenId);
  const absAmount = absBigInt(amount);
  const loserCapacity = deriveDelta(delta, amount < 0n).outCapacity - reserved;
  return absAmount > loserCapacity ? `Insufficient pull capacity: need ${absAmount}, available ${loserCapacity}` : null;
};

const getPullLockCoreAdmissionError = (account: AccountState, accountTx: PullLockTx): string | null => {
  const { pullId, tokenId, amount, fullHash, partialRoot, crossJurisdiction } = accountTx.data;
  const routeError = validateCrossJurisdictionPullRoute(account, accountTx);
  if (routeError) return routeError;
  const slotError = getNewPullSlotError(account, pullId, crossJurisdiction);
  if (slotError) return slotError;
  const orderId = String(crossJurisdiction?.orderId || '').trim();
  const hashError = validatePullHashMaterial(account, fullHash, partialRoot, orderId);
  if (hashError) return hashError;
  if (!Number.isSafeInteger(tokenId) || tokenId < 0 || tokenId > TOKENS.MAX_TOKEN_ID) {
    return 'Invalid pull tokenId';
  }
  if (amount === 0n) return 'Pull amount must be non-zero';
  const absAmount = absBigInt(amount);
  if (absAmount > UINT256_MAX) {
    return `Pull amount out of bounds: ${absAmount}`;
  }
  return null;
};

const getPullLockDisputeGasError = (account: AccountState, accountTx: PullLockTx): string | null =>
  disputeGasAdmissionError(
    undefined,
    accountDisputeGasCharge(account, account.deltas.has(accountTx.data.tokenId) ? 0 : 1, 1),
    accountTx,
  ) ?? null;

/** Non-mutating preflight shared by Entity and Account; reserve one new clause
 * for a pull before queueing. Account apply checks the actual resulting proof. */
export const getPullLockAdmissionError = (account: AccountState, accountTx: PullLockTx, reserved = 0n): string | null =>
  getPullLockCoreAdmissionError(account, accountTx) ??
  getPullCapacityError(account, accountTx.data.tokenId, accountTx.data.amount, reserved) ??
  getPullLockDisputeGasError(account, accountTx);

export async function handlePullLock(
  account: AccountDraftState,
  accountTx: PullLockTx,
  _byLeft: boolean,
  currentHeight: number,
  currentTimestamp: number,
): Promise<ApplyAccountTxResult> {
  const { pullId, tokenId, amount, fullHash, partialRoot, crossJurisdiction } = accountTx.data;
  const events: string[] = [];

  const coreError = getPullLockCoreAdmissionError(account, accountTx);
  if (coreError) return accountTxValidationRejected(coreError, events);
  const capacityError = getPullCapacityError(account, tokenId, amount);
  if (capacityError) return accountTxExposureCapacityRejected(capacityError, events);
  const gasBudgetError = getPullLockDisputeGasError(account, accountTx);
  if (gasBudgetError) return accountTxDisputeGasBudgetRejected(gasBudgetError, events);
  const absAmount = absBigInt(amount);

  const beneficiaryIsLeft = amount > 0n;
  const loserIsLeft = !beneficiaryIsLeft;
  // Either side may propose a pull. A proposal signed only by its proposer is
  // pending bilateral state: it cannot become enforceable or resolvable until
  // the counterparty validates the exact frame and returns its ACK/Hanko. This
  // is what lets a cross-j Hub propose the source pull while the User Runtime
  // atomically decides whether to ACK it beside the matching target pull.

  const delta = createDeltaDraft(account, tokenId);

  const holdError = addHold(delta, loserIsLeft ? 'left' : 'right', absAmount);
  if (holdError) return accountTxValidationRejected(holdError, events);

  // Persist the same deadline signed in the route and next Account proof.
  commitDeltaDraft(account, delta);
  account.pulls.put(pullId, {
    pullId,
    tokenId,
    amount,
    claimedRatio: 0,
    deadline: accountTx.data.deadline,
    claimedAmount: 0n,
    fullHash,
    partialRoot,
    crossJurisdiction: cloneCrossJurisdictionPullBinding(crossJurisdiction),
    createdHeight: currentHeight,
    createdTimestamp: currentTimestamp,
  });

  events.push(`🪝 Pull locked: ${pullId.slice(0, 8)}... amount ${amount} token${tokenId}`);
  return accountTxApplied(events);
}

export async function handleCrossPullClose(
  account: AccountDraftState,
  accountTx: CrossPullCloseTx,
  byLeft: boolean,
  currentTimestamp: number,
): Promise<ApplyAccountTxResult> {
  const { pullId, proof } = accountTx.data;
  const events: string[] = [];
  const pull = account.pulls?.get(pullId);
  if (!pull) {
    return accountTxValidationRejected(`Cross-j close pull missing: ${pullId.slice(0, 8)}...`, events);
  }
  const binding = pull.crossJurisdiction;
  if (!binding) return accountTxValidationRejected(`Cross-j close requires pull binding`, events);
  // A late Source signature pays the Hub after the Target port can no longer settle; one without a fill pays nobody.
  // Target closes pay the user and retain their cooperative late-close authority.
  if (binding.leg === 'source' && proof.fillRatio > 0 && unixMsToUnixSFloor(toUnixMs(currentTimestamp)) > pull.deadline) {
    return accountTxRejected({
      kind: 'cross_j_source_close_expired',
      code: ACCOUNT_TX_REJECTION_CODES.crossJSourceCloseExpired,
      message: 'Cross-j source close deadline exceeded',
    }, events);
  }
  const evidence = validateCrossPullCloseEvidence(pull, binding, accountTx);
  if (!evidence.ok) return accountTxValidationRejected(evidence.error, events);
  const ratio = evidence.ratio;

  const executionAmount = accountTx.data.executionAmount;
  if (executionAmount !== undefined) {
    const offer = account.swapOffers?.get(binding.orderId);
    if (
      binding.leg !== 'source' ||
      !offer?.crossJurisdiction ||
      deriveCanonicalCrossJurisdictionMarket(offer.crossJurisdiction).sourceIsBase ||
      executionAmount <= 0n ||
      executionAmount > proof.cumulativeSourceAmount
    ) {
      return accountTxValidationRejected('Cross-j cooperative execution amount invalid', events);
    }
  }

  const beneficiaryIsLeft = pull.amount > 0n;
  // Cross-j close economics are authored by the Hub Runtime as one exact
  // source+target cohort. The source Hub is the source-pull beneficiary; the
  // target Hub is the target-pull payer. Letting the target User (beneficiary)
  // propose its own close would let it choose cumulative settlement amounts
  // that the target pull commitment alone does not bind.
  const authorizedHubIsLeft = binding.leg === 'source' ? beneficiaryIsLeft : !beneficiaryIsLeft;
  if (byLeft !== authorizedHubIsLeft) {
    return accountTxValidationRejected(`Only the ${binding.leg} Hub can close cross-j pull`, events);
  }

  const delta = createDeltaDraft(account, pull.tokenId);

  const absAmount = absBigInt(pull.amount);
  // Release the full hold; transfer the exact buyer spend when supplied,
  // otherwise the ladder amount. The hub can only reduce its own source claim.
  const applied = executionAmount ?? (binding.leg === 'source' ? proof.cumulativeSourceAmount : proof.cumulativeTargetAmount);
  const payerIsLeft = !beneficiaryIsLeft;
  const holdError = releaseHold(
    delta,
    payerIsLeft ? 'left' : 'right',
    absAmount,
    () => `Pull ${payerIsLeft ? 'left' : 'right'} hold underflow`,
  );
  if (holdError) return accountTxValidationRejected(holdError, events);
  if (applied > 0n) {
    delta.offdelta += deriveTransferOffdeltaChange(payerIsLeft, applied);
  }
  const representationError = getOffdeltaRepresentationError(account, delta);
  if (representationError) return accountTxValidationRejected(representationError, events);
  commitDeltaDraft(account, delta);
  account.pulls.del(pullId);
  events.push(
    `🪝 Cross-j pull closed: ${pullId.slice(0, 8)}... ratio ${ratio}/${HASHLADDER_MAX_FILL_RATIO} claimed ${applied} released ${absAmount - applied}`,
  );
  // The source offer is bound to this pull; the close is the only Account tx
  // that retires it (fill progress never touches the Account offer).
  const offer = binding.leg === 'source' ? account.swapOffers?.get(binding.orderId) : undefined;
  if (offer?.crossJurisdiction) {
    account.swapOffers.del(binding.orderId);
    events.push(`🌉 Cross-j offer ${binding.orderId.slice(0, 8)} closed with pull`);
  }
  return accountTxApplied(events);
}
