import type { AccountState, PullCommitment } from '../../types/account';
import type { CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';
import { compareStableText } from '../../protocol/serialization';
import {
  deriveCrossJurisdictionPullId,
  signedCrossJurisdictionAmountForBeneficiary,
} from './index';

/** The live source Pull of this order. Its payer is the maker, and the order is open while the Pull is. */
export const findLiveSourcePull = (account: Pick<AccountState, 'pulls'>, orderId: string): PullCommitment | undefined => {
  for (const pull of account.pulls?.values() ?? []) {
    if (pull.crossJurisdiction?.leg === 'source' && pull.crossJurisdiction.orderId === orderId) return pull;
  }
  return undefined;
};

/** The open cross-chain orders of this Account that are funded by it, in order of their ids. */
export const liveSourceOrderIds = (account: Pick<AccountState, 'pulls'>): string[] =>
  [...account.pulls?.values() ?? []]
    .flatMap(({ crossJurisdiction }) => crossJurisdiction.leg === 'source' ? [crossJurisdiction.orderId] : [])
    .sort(compareStableText);

/** One order id names one live thing in an Account: a same-chain offer or the Pulls of one cross-chain order. */
export const isOrderIdLive = (account: Pick<AccountState, 'pulls' | 'swapOffers'>, orderId: string): boolean => {
  if (account.swapOffers.has(orderId)) return true;
  for (const pull of account.pulls?.values() ?? []) if (pull.crossJurisdiction?.orderId === orderId) return true;
  return false;
};

const isStrictTokenId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 0xffff_ffff;

const parseStrictBigInt = (value: unknown): bigint | null => {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'string' && /^-?[0-9]+$/.test(value)) {
    try {
      return BigInt(value);
    } catch {
      return null;
    }
  }
  return null;
};

const normalizedEntity = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
};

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
    if (!routeLeg) return 'Cross-j opening pulls missing';
    for (const hash of [pull.fullHash, pull.partialRoot]) {
      if (typeof hash !== 'string' || !/^0x[0-9a-f]{64}$/.test(hash)) {
        return 'Invalid pull hashladder commitment';
      }
    }
    if (pull.pullId !== deriveCrossJurisdictionPullId(route, leg)) return 'Cross-j pull ID does not match route';
    if (!isStrictTokenId(routeLeg.tokenId) || !isStrictTokenId(pull.tokenId) || pull.tokenId !== routeLeg.tokenId) {
      return 'Cross-j pull tokenId does not match route';
    }
    const expectedAmount = parseStrictBigInt(routeLeg.amount);
    const actualAmount = parseStrictBigInt(pull.amount);
    if (expectedAmount === null || expectedAmount <= 0n || actualAmount !== expectedAmount) {
      return 'Cross-j pull amount does not match route';
    }
    const beneficiary = normalizedEntity(routeLeg.counterpartyEntityId);
    const payer = normalizedEntity(routeLeg.entityId);
    const actualSigned = parseStrictBigInt(pull.signedAmount);
    if (!beneficiary || !payer || beneficiary === payer || actualSigned === null) {
      return 'Cross-j pull signedAmount does not match route';
    }
    const expectedSigned = signedCrossJurisdictionAmountForBeneficiary(
      beneficiary,
      payer,
      expectedAmount,
    );
    if (actualSigned !== expectedSigned) return 'Cross-j pull signedAmount does not match route';
  }
  return sourcePull.fullHash === targetPull.fullHash && sourcePull.partialRoot === targetPull.partialRoot
    ? null : 'Cross-j pull ladders do not match';
};
