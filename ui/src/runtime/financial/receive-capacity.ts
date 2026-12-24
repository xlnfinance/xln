import { USD_CREDIT_MINOR_DECIMALS, type AccountCreditorEvaluation } from '@xln/core/account/credit-policy/types';
import { anchoredAmountToUsdMicros, resolveTokenUsdAnchor } from '@xln/core/jurisdiction/machine/config/usd-reference-rate';
import { asTokenId } from '@xln/core/protocol/units';
import { formatAmount, formatUsdMinor } from '../format';
import type { TokenCatalogEntry } from '../token-meta';
import type { AccountTokenView, AccountView } from '../views';
import { tokenCatalogMeta } from './swap-assets/metadata';

export type CreditWindow = Pick<AccountCreditorEvaluation,
  'usdCreditLimitMinor' | 'usdRemainingMinor' | 'tokens' | 'reduceOnly'>;
/** The committed dollar rates of the network that an Account lives on. */
export type ReferenceTokens = Parameters<typeof resolveTokenUsdAnchor>[0];

const min = (a: bigint, b: bigint) => a < b ? a : b;
const positive = (amount: bigint) => amount > 0n ? amount : 0n;

/** Only new unsecured debt consumes the shared limit. Holds already reduce inCapacity. */
export function receiveLane(token: AccountTokenView, policy: CreditWindow | undefined) {
  const d = token.derived;
  const free = positive(d.inCapacity - d.inPeerCredit);
  const row = policy?.tokens.find(entry => entry.tokenId === token.tokenId);
  const credit = min(d.inPeerCredit, row?.additionalCreditMinor ?? 0n);
  return { incoming: min(d.inCapacity, free + credit), credit, free };
}

/** A token without a committed rate has no dollar value, so the dollar limit does not bound it. */
export const hasDollarValue = (policy: CreditWindow | undefined, tokenId: number | undefined): boolean =>
  policy?.tokens.some(row => row.tokenId === tokenId && row.usdMinor !== null) ?? false;

/**
 * In words, the person's own limit for this hub that receiving `amount` would pass, or null.
 * The wallet signs a larger line for one token by itself, but it never raises these limits.
 */
export function passedLimit(
  policy: CreditWindow | undefined,
  token: AccountTokenView | undefined,
  tokenId: number,
  amount: bigint,
  { referenceTokens, catalog }: { referenceTokens: ReferenceTokens; catalog: readonly TokenCatalogEntry[] },
): string | null {
  const growth = positive(amount - (token ? receiveLane(token, policy).free : 0n));
  if (!policy || growth === 0n) return null;
  // One passed cap stops new debt in every token.
  for (const { tokenId: id, debtMinor, hardLimitMinor } of policy.tokens) {
    if (hardLimitMinor === null || debtMinor + (id === tokenId ? growth : 0n) <= hardLimitMinor) continue;
    const { symbol, decimals } = tokenCatalogMeta(catalog, id);
    return `${formatAmount(hardLimitMinor, decimals)} ${symbol}`;
  }
  if (policy.usdCreditLimitMinor === null || policy.usdRemainingMinor === null) return null;
  const anchor = resolveTokenUsdAnchor(referenceTokens, asTokenId(tokenId));
  const row = policy.tokens.find(entry => entry.tokenId === tokenId);
  const added = anchor.kind === 'anchored'
    ? anchoredAmountToUsdMicros(anchor, (row?.debtMinor ?? 0n) + growth) - (row?.usdMinor ?? 0n)
    : 0n;
  return policy.reduceOnly || added > policy.usdRemainingMinor ? formatUsdMinor(policy.usdCreditLimitMinor) : null;
}

/** Single-token limits are alternatives. Apply each bilateral USD pool once across its assets. */
export function receiveUsdBreakdown(
  accounts: readonly Pick<AccountView, 'dispute' | 'tokens' | 'creditorPolicy'>[],
  usdOf: (id: number, amount: bigint) => number,
  tokenId?: number,
) {
  let inDebtUsd = 0;
  let inCollUsd = 0;
  let inRoomUsd = 0;
  for (const account of accounts) {
    if (account.dispute !== 'none') continue;
    const policy = account.creditorPolicy;
    let shared = 0;
    for (const token of account.tokens) {
      if (tokenId !== undefined && tokenId !== token.tokenId) continue;
      const { incoming, free } = receiveLane(token, policy);
      const collateral = min(free, token.derived.inCollateral);
      inCollUsd += usdOf(token.tokenId, collateral);
      inDebtUsd += usdOf(token.tokenId, free - collateral);
      const room = usdOf(token.tokenId, incoming - free);
      if (hasDollarValue(policy, token.tokenId)) shared += room;
      else inRoomUsd += room;
    }
    const remaining = policy?.usdRemainingMinor ?? null;
    inRoomUsd += remaining === null ? shared : Math.min(shared, Number(remaining) / 10 ** USD_CREDIT_MINOR_DECIMALS);
  }
  return { inDebtUsd, inCollUsd, inRoomUsd, receiveUsd: inDebtUsd + inCollUsd + inRoomUsd };
}
