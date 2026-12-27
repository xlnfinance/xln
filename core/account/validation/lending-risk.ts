import type { AccountReplica, AccountState, Delta, SwapOffer } from '../../types/account';
import { deriveTransferOffdeltaChange } from '../../protocol/transform/delta-movement';
import { compileOps } from '../../protocol/settlement/operations';
import { deriveSide, requantizeRemainingSwapBaseAtPriceForDimensions } from '../../books/swap/types';
import { createDefaultDelta } from '../state/delta';
import { createSettlementDeltaValue } from '../settlement/settlement-projection';
import { deriveDelta } from '../utils';
import { lendingMaximumAmount } from '../../protocol/dispute/lending-covenant';

type TokenRisk = Readonly<{
  left: bigint; right: bigint; leftLimit: bigint; rightLimit: bigint;
  leftCouponCapacity: bigint; rightCouponCapacity: bigint;
}>;
export type LendingRisk = ReadonlyMap<number, TokenRisk>;

export type ProjectedRiskOptions = Readonly<{
  includeSwapOffers?: boolean;
  excludeOfferId?: string;
}>;

const projectedRisk = (
  state: AccountState,
  delta: Delta,
  isLeft: boolean,
  options: ProjectedRiskOptions = {},
) => {
  const view = deriveDelta(delta, isLeft);
  let movement = deriveTransferOffdeltaChange(isLeft, view.outAllowance + view.outTotalHold);
  for (const claim of state.subcontracts?.values() ?? []) {
    if (!('kind' in claim) || claim.tokenId !== delta.tokenId) continue;
    // Principal settles on every exit. For this debtor's risk reserve its whole
    // promised coupon, but never count an opposite unearned coupon as security.
    const amount = claim.creditorIsLeft === isLeft ? claim.principal : lendingMaximumAmount(claim);
    movement += deriveTransferOffdeltaChange(!claim.creditorIsLeft, amount);
  }
  if (options.includeSwapOffers ?? true) {
    // Open resting swap offers commit the counterparty (taker) side to deliver
    // wantAmount if filled unilaterally in a Jurisdiction dispute, so reserve
    // those want legs alongside TermLoan debt (same rule as settle.ts:914-954).
    for (const offer of state.swapOffers?.values() ?? []) {
      if (offer.makerIsLeft === isLeft || offer.wantTokenId !== delta.tokenId) continue;
      if (options.excludeOfferId !== undefined && offer.offerId === options.excludeOfferId) continue;
      movement += deriveTransferOffdeltaChange(isLeft, offer.wantAmount);
    }
  }
  const projected = deriveDelta(delta, isLeft, movement);
  const limit = isLeft ? delta.leftCreditLimit : delta.rightCreditLimit;
  // Funding and its principal claim cancel. Only the new promised coupon adds
  // liability; own money, also the unsecured part, absorbs it before accepted
  // unsecured risk. So a coupon fits exactly when the admission below accepts it.
  const ownMoney = projected.outCollateral + projected.outPeerCredit;
  return { debt: projected.inOwnCredit, couponCapacity: limit + ownMoney - projected.inOwnCredit };
};

const effectiveDeltasWithSubmittedSettlement = (account: AccountReplica): Map<number, Delta> => {
  const deltas = new Map(account.state.deltas);
  const workspace = account.state.settlementWorkspace;
  if (workspace) {
    const { diffs, forgiveDebts } = compileOps(workspace.ops, workspace.lastModifiedByLeft);
    for (const diff of diffs) {
      if (!deltas.has(diff.tokenId)) deltas.set(diff.tokenId, createSettlementDeltaValue(account, diff.tokenId));
      if (workspace.status !== 'submitted') continue;
      // Submit releases workspace holds from Delta before AccountSettled finality;
      // keep reserving c2r collateral reductions without crediting unconfirmed r2c inflows.
      const base = deltas.get(diff.tokenId);
      if (!base) continue;
      const leftReduction = diff.ondeltaDiff < 0n ? -diff.ondeltaDiff : 0n;
      const rightReduction = diff.collateralDiff < diff.ondeltaDiff ? diff.ondeltaDiff - diff.collateralDiff : 0n;
      if (leftReduction === 0n && rightReduction === 0n) continue;
      deltas.set(diff.tokenId, { ...base, leftHold: base.leftHold + leftReduction, rightHold: base.rightHold + rightReduction });
    }
    for (const forgive of forgiveDebts) {
      if (!deltas.has(forgive.tokenId)) deltas.set(forgive.tokenId, createSettlementDeltaValue(account, forgive.tokenId));
    }
  }
  return deltas;
};

/**
 * Spendable outbound capacity including submitted settlement workspace holds,
 * before TermLoan / resting swapOffer exposure adjustments.
 */
export const accountBaseOutCapacity = (
  account: AccountReplica,
  tokenId: number,
  isLeft: boolean,
): bigint => {
  const deltas = effectiveDeltasWithSubmittedSettlement(account);
  const delta = deltas.get(tokenId) ?? createDefaultDelta(tokenId);
  return deriveDelta(delta, isLeft).outCapacity;
};

/**
 * Total counterparty `wantTokenId` obligation for a resting swap offer after a
 * `swap_resolve` fill, using the exact remainder requantization of
 * `applySwapResolveRemainder` (`remainder.ts:75-87`). Clamped `>= offer.wantAmount`
 * so uncommitted cancellations or dust releases never free room early, while
 * partial GTC ask fills with price improvement (`filledWant + remainingWant > wantAmount`)
 * reserve the full surplus before the orderbook publishes the match.
 */
export const postResolveOfferObligation = (
  offer: Pick<
    SwapOffer,
    | 'giveTokenId'
    | 'wantTokenId'
    | 'giveTokenDecimals'
    | 'wantTokenDecimals'
    | 'giveAmount'
    | 'wantAmount'
    | 'priceTicks'
    | 'timeInForce'
  >,
  filledGive: bigint,
  filledWant: bigint,
  cancelRemainder: boolean,
): bigint => {
  const remainingGive = offer.giveAmount - filledGive;
  let remainingWant = 0n;
  if (!cancelRemainder && (offer.timeInForce ?? 0) === 0 && remainingGive > 0n) {
    const side = deriveSide(offer.giveTokenId, offer.wantTokenId);
    const remainingBase = side === 1 ? remainingGive : offer.wantAmount - filledWant;
    if (remainingBase > 0n) {
      const requantized = requantizeRemainingSwapBaseAtPriceForDimensions(
        offer.giveTokenId,
        offer.wantTokenId,
        remainingBase,
        offer.priceTicks,
        {
          giveTokenDecimals: offer.giveTokenDecimals,
          wantTokenDecimals: offer.wantTokenDecimals,
        },
      );
      remainingWant = requantized ? requantized.effectiveWant : 0n;
    }
  }
  const total = filledWant + remainingWant;
  return total > offer.wantAmount ? total : offer.wantAmount;
};

const computeProjectedOutRoom = (
  account: AccountReplica,
  deltas: ReadonlyMap<number, Delta>,
  tokenId: number,
  isLeft: boolean,
  options: ProjectedRiskOptions,
): bigint => {
  const delta = deltas.get(tokenId) ?? createDefaultDelta(tokenId);
  const hasSubcontracts = (account.state.subcontracts?.size ?? 0) > 0;
  const includeSwapOffers = options.includeSwapOffers ?? hasSubcontracts;
  if (!hasSubcontracts && !includeSwapOffers) return deriveDelta(delta, isLeft).outCapacity;
  const projected = projectedRisk(account.state, delta, isLeft, {
    includeSwapOffers,
    ...(options.excludeOfferId !== undefined ? { excludeOfferId: options.excludeOfferId } : {}),
  });
  return projected.couponCapacity > 0n ? projected.couponCapacity : 0n;
};

/**
 * Unclamped projected outbound room after committed TermLoan liabilities and
 * (when TermLoans exist) resting swapOffer want legs. Used independently from
 * `accountBaseOutCapacity` so Hub-creditor loans offset debtor exposure without
 * letting `baseOut` clamping hide valid fills or price-improvement deltas.
 */
export const accountProjectedOutRoom = (
  account: AccountReplica,
  tokenId: number,
  isLeft: boolean,
  options: ProjectedRiskOptions = {},
): bigint => computeProjectedOutRoom(account, effectiveDeltasWithSubmittedSettlement(account), tokenId, isLeft, options);

/**
 * Canonical spendable outbound capacity accounting for committed TermLoan
 * liabilities and (when TermLoans exist) resting swapOffer want legs.
 * Clamped to `<= baseOut` so an unwithdrawn creditor TermLoan claim can never
 * inflate immediately spendable collateral/credit.
 */
export const effectiveAccountOutCapacity = (
  account: AccountReplica,
  tokenId: number,
  isLeft: boolean,
  options: ProjectedRiskOptions = {},
): bigint => {
  const deltas = effectiveDeltasWithSubmittedSettlement(account);
  const baseOut = deriveDelta(deltas.get(tokenId) ?? createDefaultDelta(tokenId), isLeft).outCapacity;
  const room = computeProjectedOutRoom(account, deltas, tokenId, isLeft, options);
  return room < baseOut ? room : baseOut;
};

/** One ephemeral reservation for ordinary debt, outstanding signed claims and
 * pending financial work. Committed holds already reserve non-submitted c2r
 * collateral reductions; never double-subtract them or credit unconfirmed r2c
 * collateral inflows before on-chain finality confirms them. */
export const accountLendingRisk = (account: AccountReplica): LendingRisk => {
  const deltas = effectiveDeltasWithSubmittedSettlement(account);
  return new Map([...deltas].map(([id, delta]) => {
    const left = projectedRisk(account.state, delta, true);
    const right = projectedRisk(account.state, delta, false);
    return [id, {
      left: left.debt, right: right.debt, leftLimit: delta.leftCreditLimit, rightLimit: delta.rightCreditLimit,
      leftCouponCapacity: left.couponCapacity, rightCouponCapacity: right.couponCapacity,
    }];
  }));
};

export const lendingRiskAdmissionError = (before: LendingRisk, after: LendingRisk): string | undefined => {
  for (const [tokenId, risk] of after) for (const side of ['left', 'right'] as const) {
    const previous = before.get(tokenId)?.[side] ?? 0n;
    const limit = side === 'left' ? risk.leftLimit : risk.rightLimit;
    // Lowering a limit is prospective. Repayment, netting and completing
    // already-reserved work must stay possible even above the reduced limit.
    if (risk[side] > limit && risk[side] > previous) {
      return `LENDING_CREDIT_EXPOSURE_EXCEEDED:token=${tokenId}:side=${side}:risk=${risk[side]}:limit=${limit}`;
    }
  }
  return undefined;
};
