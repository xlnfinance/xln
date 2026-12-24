import type { AccountReplica, AccountState, Delta } from '../../types/account';
import { deriveTransferOffdeltaChange } from '../../protocol/transform/delta-movement';
import { compileOps } from '../../protocol/settlement/operations';
import { createSettlementDeltaValue } from '../settlement/settlement-projection';
import { deriveDelta } from '../utils';
import { lendingMaximumAmount } from '../../protocol/dispute/lending-covenant';

type TokenRisk = Readonly<{
  left: bigint; right: bigint; leftLimit: bigint; rightLimit: bigint;
  leftCouponCapacity: bigint; rightCouponCapacity: bigint;
}>;
export type LendingRisk = ReadonlyMap<number, TokenRisk>;

const projectedRisk = (state: AccountState, delta: Delta, isLeft: boolean) => {
  const view = deriveDelta(delta, isLeft);
  let movement = deriveTransferOffdeltaChange(isLeft, view.outAllowance + view.outTotalHold);
  for (const claim of state.subcontracts?.values() ?? []) {
    if (!('kind' in claim) || claim.tokenId !== delta.tokenId) continue;
    // Principal settles on every exit. For this debtor's risk reserve its whole
    // promised coupon, but never count an opposite unearned coupon as security.
    const amount = claim.creditorIsLeft === isLeft ? claim.principal : lendingMaximumAmount(claim);
    movement += deriveTransferOffdeltaChange(!claim.creditorIsLeft, amount);
  }
  const projected = deriveDelta(delta, isLeft, movement);
  const limit = isLeft ? delta.leftCreditLimit : delta.rightCreditLimit;
  // Funding and its principal claim cancel. Only the new promised coupon adds
  // liability; own money, also the unsecured part, absorbs it before accepted
  // unsecured risk. So a coupon fits exactly when the admission below accepts it.
  const ownMoney = projected.outCollateral + projected.outPeerCredit;
  return { debt: projected.inOwnCredit, couponCapacity: limit + ownMoney - projected.inOwnCredit };
};

/** One ephemeral reservation for ordinary debt, outstanding signed claims and
 * pending financial work. Committed holds already reserve non-submitted c2r
 * collateral reductions; never double-subtract them or credit unconfirmed r2c
 * collateral inflows before on-chain finality confirms them. */
export const accountLendingRisk = (account: AccountReplica): LendingRisk => {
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
