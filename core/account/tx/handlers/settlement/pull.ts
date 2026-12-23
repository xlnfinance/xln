import { toUnixMs, unixMsToUnixSFloor } from '../../../../protocol/units';
import { accountDisputeGasCharge, disputeGasAdmissionError } from '../../../validation/dispute-gas-budget';
import { UINT256_MAX } from '../../../../protocol/boundary/integer-ranges';
import type { AccountState, AccountTx } from '../../../../types/account';
import type { AccountDraftState } from '../../../state/account-state-draft';
import type { CrossJurisdictionPullLeg, CrossJurisdictionSwapRoute } from '../../../../types/cross-jurisdiction';
import { deriveDelta } from '../../../utils';
import { LIMITS, TOKENS } from '../../../../config/constants';
import {
  buildCrossJurisdictionPullBinding,
  crossJurisdictionLegPull,
  projectCrossJurisdictionFill,
  withCanonicalCrossJurisdictionRouteHash,
} from '../../../../extensions/cross-j/index';
import { getJurisdictionStackId } from '../../../../jurisdiction/machine/jurisdiction-stack';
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
import { isCrossJOpeningLate } from '../../../../extensions/cross-j/deadlines';
import { crossJurisdictionOrderTermsError } from '../../../../extensions/cross-j/market';
import { crossJurisdictionPullBindingError, isOrderIdLive } from '../../../../extensions/cross-j/pull-binding';
import {
  assertCrossJurisdictionSwapRoute,
  isCrossJurisdictionOpeningRoute,
} from '../../../../extensions/cross-j/route-shape';

type PullLockTx = Extract<AccountTx, { type: 'cross_pull_lock' }>;
type CrossPullCloseTx = Extract<AccountTx, { type: 'cross_pull_close' }>;

const absBigInt = (value: bigint): bigint => (value >= 0n ? value : -value);

const validateCrossJurisdictionPullRoute = (
  account: AccountState,
  { leg: side, route: supplied }: PullLockTx['data'],
): string | null => {
  if (side !== 'source' && side !== 'target') return 'Cross-j pull leg invalid';
  let route: CrossJurisdictionSwapRoute;
  try {
    assertCrossJurisdictionSwapRoute(supplied, 'CROSS_J_SWAP_OFFER_ROUTE');
    route = withCanonicalCrossJurisdictionRouteHash(supplied);
  } catch (error) {
    return `Cross-j pull route invalid: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (safeStringify(route) !== safeStringify(supplied)) return 'Cross-j pull route is not canonical';
  const bindingError = crossJurisdictionPullBindingError(route);
  if (bindingError) return bindingError;
  if (!isCrossJurisdictionOpeningRoute(route)) {
    return 'Cross-j pull opening must be a zero-progress resting route';
  }
  const leg = route[side];
  const endpoints = new Set([account.leftEntity.toLowerCase(), account.rightEntity.toLowerCase()]);
  if (!endpoints.has(leg.entityId.toLowerCase()) || !endpoints.has(leg.counterpartyEntityId.toLowerCase())) {
    return 'Cross-j pull Account endpoints do not match route leg';
  }
  if (getJurisdictionStackId(account.domain) !== leg.jurisdiction.toLowerCase()) {
    return 'Cross-j pull jurisdiction does not match Account domain';
  }
  try {
    return crossJurisdictionOrderTermsError(route);
  } catch (error) {
    return `Cross-j pull order invalid: ${error instanceof Error ? error.message : String(error)}`;
  }
};

/** Why this Account has no free place for one more pull, or null. */
export const getNewPullSlotError = (
  account: AccountState,
  pullId: string,
  orderId: string,
): string | null => {
  if (!pullId || pullId.includes(':')) return 'Invalid pullId';
  if (account.pulls?.has(pullId)) return `Pull ${pullId} already exists`;
  if (isOrderIdLive(account, orderId)) return `Order ${orderId} already exists`;
  return (account.pulls?.size ?? 0) >= LIMITS.MAX_ACCOUNT_CROSS_J_SWAP_OFFERS
    ? `Too many open cross-j pulls: max ${LIMITS.MAX_ACCOUNT_CROSS_J_SWAP_OFFERS}`
    : null;
};

/** One reveal must not settle two orders. A validated route spells its hashes in lower case. */
const pullLadderCollisionError = (account: AccountState, { fullHash, partialRoot }: CrossJurisdictionPullLeg): string | null => {
  for (const existing of account.pulls?.values() ?? []) {
    if (existing.fullHash === fullHash || existing.partialRoot === partialRoot) {
      return `Pull hash material collides with live pull ${existing.pullId}`;
    }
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

/** The Pull that a valid opening creates, or why this Account refuses it. */
const admitOpeningPull = (
  account: AccountState,
  { data }: PullLockTx,
): { pull: CrossJurisdictionPullLeg } | { error: string } => {
  const routeError = validateCrossJurisdictionPullRoute(account, data);
  const pull = crossJurisdictionLegPull(data.route, data.leg);
  if (routeError !== null || !pull) return { error: routeError ?? 'Cross-j opening pulls missing' };
  const { pullId, tokenId, signedAmount } = pull;
  const error = getNewPullSlotError(account, pullId, data.route.orderId) ?? pullLadderCollisionError(account, pull);
  if (error) return { error };
  if (tokenId > TOKENS.MAX_TOKEN_ID) return { error: 'Invalid pull tokenId' };
  return absBigInt(signedAmount) > UINT256_MAX
    ? { error: `Pull amount out of bounds: ${absBigInt(signedAmount)}` }
    : { pull };
};

const getPullLockDisputeGasError = (account: AccountState, accountTx: PullLockTx, tokenId: number): string | null =>
  disputeGasAdmissionError(
    undefined,
    accountDisputeGasCharge(account, account.deltas.has(tokenId) ? 0 : 1, 1),
    accountTx,
  ) ?? null;

/** Non-mutating preflight shared by Entity and Account; reserve one new clause
 * for a pull before queueing. Account apply checks the actual resulting proof. */
export const getPullLockAdmissionError = (account: AccountState, accountTx: PullLockTx, reserved = 0n): string | null => {
  const admitted = admitOpeningPull(account, accountTx);
  if ('error' in admitted) return admitted.error;
  const { tokenId, signedAmount } = admitted.pull;
  return getPullCapacityError(account, tokenId, signedAmount, reserved) ??
    getPullLockDisputeGasError(account, accountTx, tokenId);
};

/** The peer chooses when its ACK arrives, so work queued in time may come up late. It is dropped, never a fault. */
const sourceExpired = (events: string[]): ApplyAccountTxResult => accountTxRejected({
  kind: 'cross_j_source_expired',
  code: ACCOUNT_TX_REJECTION_CODES.crossJSourceExpired,
  message: 'Cross-j source deadline exceeded',
}, events);

export async function handlePullLock(
  account: AccountDraftState,
  accountTx: PullLockTx,
  _byLeft: boolean,
  currentHeight: number,
  currentTimestamp: number,
): Promise<ApplyAccountTxResult> {
  const { leg, route } = accountTx.data;
  const events: string[] = [];

  const admitted = admitOpeningPull(account, accountTx);
  if ('error' in admitted) return accountTxValidationRejected(admitted.error, events);
  const { pullId, tokenId, signedAmount: amount, deadline, fullHash, partialRoot } = admitted.pull;
  if (isCrossJOpeningLate(route, currentTimestamp)) return sourceExpired(events);
  const capacityError = getPullCapacityError(account, tokenId, amount);
  if (capacityError) return accountTxExposureCapacityRejected(capacityError, events);
  const gasBudgetError = getPullLockDisputeGasError(account, accountTx, tokenId);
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
    deadline,
    fullHash,
    partialRoot,
    crossJurisdiction: buildCrossJurisdictionPullBinding(route, leg),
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
  const { pullId, binary, crossJurisdiction, executionAmount } = accountTx.data;
  const events: string[] = [];
  const pull = account.pulls?.get(pullId);
  if (!pull) {
    return accountTxValidationRejected(`Cross-j close pull missing: ${pullId.slice(0, 8)}...`, events);
  }
  const binding = pull.crossJurisdiction;
  if (safeStringify(crossJurisdiction) !== safeStringify(binding)) {
    return accountTxValidationRejected('Cross-j close binding does not match pull', events);
  }
  // The peer chooses `binary`, so a wrong one is this tx's refusal, never a fault. Both engines read the same shape.
  if (!/^0x(?:[0-9a-fA-F]{2})*$/.test(binary)) return accountTxValidationRejected('Invalid cross-j close binary', events);
  let ratio: number;
  try {
    ratio = verifyHashLadderBinary(pull, binary).fillRatio;
  } catch (error) {
    return accountTxValidationRejected(
      `Invalid cross-j close binary: ${error instanceof Error ? error.message : String(error)}`, events);
  }
  // A late Source signature pays the Hub after the Target port can no longer settle; one without a fill pays nobody.
  // Target closes pay the user and retain their cooperative late-close authority.
  if (binding.leg === 'source' && ratio > 0 && unixMsToUnixSFloor(toUnixMs(currentTimestamp)) > pull.deadline) {
    return sourceExpired(events);
  }

  const beneficiaryIsLeft = pull.amount > 0n;
  // Cross-j close economics are authored by the Hub Runtime as one exact
  // source+target cohort. The source Hub is the source-pull beneficiary; the
  // target Hub is the target-pull payer. Letting the target User (beneficiary)
  // propose its own close would let it close one leg without the other.
  const authorizedHubIsLeft = binding.leg === 'source' ? beneficiaryIsLeft : !beneficiaryIsLeft;
  if (byLeft !== authorizedHubIsLeft) {
    return accountTxValidationRejected(`Only the ${binding.leg} Hub can close cross-j pull`, events);
  }

  const absAmount = absBigInt(pull.amount);
  // The chain pays a dispute by the same rule. The Hub can only reduce its own source claim,
  // so the smaller exact spend of a buyer's order needs no proof.
  const ladderAmount = projectCrossJurisdictionFill(absAmount, ratio);
  if (executionAmount !== undefined
    && (binding.leg !== 'source' || executionAmount <= 0n || executionAmount > ladderAmount)) {
    return accountTxValidationRejected('Cross-j cooperative execution amount invalid', events);
  }
  const applied = executionAmount ?? ladderAmount;
  const delta = createDeltaDraft(account, pull.tokenId);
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
  return accountTxApplied(events);
}
