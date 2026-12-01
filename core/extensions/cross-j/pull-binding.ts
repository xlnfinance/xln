import type { CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';
import {
  deriveCrossJurisdictionPullId,
  signedCrossJurisdictionAmountForBeneficiary,
} from './index';

/** Both Accounts must lock the same ladder under route-derived IDs and exact
 * leg token/amount/direction. Otherwise a malicious counterparty can flip the
 * payer sign or inflate a pull while matching routeHash (the ladder derives
 * from routeHash, so pull fields cannot be hashed back into routeHash).
 */
export const crossJurisdictionPullBindingError = (route: CrossJurisdictionSwapRoute): string | null => {
  const { sourcePull, targetPull } = route;
  if (!sourcePull || !targetPull) return 'Cross-j opening pulls missing';
  for (const [leg, routeLeg, pull] of [
    ['source', route.source, sourcePull],
    ['target', route.target, targetPull],
  ] as const) {
    for (const hash of [pull.fullHash, pull.partialRoot]) {
      if (!/^0x[0-9a-f]{64}$/.test(hash)) {
        return 'Invalid pull hashladder commitment';
      }
    }
    if (pull.pullId !== deriveCrossJurisdictionPullId(route, leg)) return 'Cross-j pull ID does not match route';
    if (Number(pull.tokenId) !== Number(routeLeg.tokenId)) return 'Cross-j pull tokenId does not match route';
    const expectedAmount = BigInt(routeLeg.amount);
    if (BigInt(pull.amount) !== expectedAmount) return 'Cross-j pull amount does not match route';
    const expectedSigned = signedCrossJurisdictionAmountForBeneficiary(
      routeLeg.counterpartyEntityId,
      routeLeg.entityId,
      expectedAmount,
    );
    if (BigInt(pull.signedAmount) !== expectedSigned) return 'Cross-j pull signedAmount does not match route';
  }
  return sourcePull.fullHash === targetPull.fullHash && sourcePull.partialRoot === targetPull.partialRoot
    ? null : 'Cross-j pull ladders do not match';
};
