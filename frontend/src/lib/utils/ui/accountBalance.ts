import type { DerivedDelta } from '@xln/core/node/api/public/runtime-module';

/** Owned collateral plus the peer's debt, minus our drawn debt. Unused credit
 * and holds change spendable capacity, not ownership. deriveDelta has already
 * selected the viewer's side, including RIGHT's share of collateral. */
export const accountNetBalance = (derived: DerivedDelta): bigint => derived.outCollateral + derived.outPeerCredit - derived.inOwnCredit;

/** Capacity already deducts holds and allowances. Unused credit is not property. */
export function accountFunds(derived: DerivedDelta, frozen: boolean) {
  const available = frozen ? 0n : derived.outCapacity - derived.outOwnCredit;
  const disputed = frozen ? accountNetBalance(derived) : 0n;
  return { available: available > 0n ? available : 0n, disputed: disputed > 0n ? disputed : 0n };
}
