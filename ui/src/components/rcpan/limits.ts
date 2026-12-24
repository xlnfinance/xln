import { USD_CREDIT_MINOR_DECIMALS, type AccountCreditorEvaluation } from '@xln/core/account/credit-policy/types';
import { anchoredAmountToUsdMicros, type TokenUsdAnchor } from '@xln/core/jurisdiction/machine/config/usd-reference-rate';
import { asTokenDecimals, type TokenDecimals } from '@xln/core/account/tx/units';
import { amountInputText, parseAmount } from '../../runtime/format';
import type { TokenCatalogEntry } from '../../runtime/token-meta';

export type LimitFields = { usd: string; feePercent: string; tokens: Record<number, string> };
export type Limits = {
  usdCreditLimitMinor: bigint | null;
  maxRebalanceFeeBps: number;
  tokenHardLimits: Record<number, bigint>;
};

const percentPlaces = asTokenDecimals(2);

export function limitFields(
  limits: Limits,
  catalog: readonly TokenCatalogEntry[],
  usdDecimals: TokenDecimals,
): LimitFields {
  const tokens: Record<number, string> = {};
  for (const meta of catalog) {
    const limit = limits.tokenHardLimits[meta.tokenId];
    if (limit !== undefined) tokens[meta.tokenId] = amountInputText(limit, meta.decimals);
  }
  return {
    usd: limits.usdCreditLimitMinor === null ? '' : amountInputText(limits.usdCreditLimitMinor, usdDecimals),
    feePercent: amountInputText(BigInt(limits.maxRebalanceFeeBps), percentPlaces),
    tokens,
  };
}

// Blank removes only a visible optional cap. Zero denies further credit.
// An account limit is always explicit and cannot be disabled by clearing an input.
export function parseLimits(
  fields: LimitFields,
  previous: Limits,
  catalog: readonly TokenCatalogEntry[],
  usdDecimals: TokenDecimals,
): Limits {
  const usdCreditLimitMinor = parseAmount(fields.usd, usdDecimals);
  const feeBps = parseAmount(fields.feePercent, percentPlaces);
  if (feeBps > 10000n) throw new Error('Fee threshold must be between 0% and 100%');
  const tokenHardLimits = { ...previous.tokenHardLimits };
  for (const [id, text] of Object.entries(fields.tokens)) {
    const token = catalog.find(meta => String(meta.tokenId) === id);
    if (!token) throw new Error('Token metadata changed. Reopen limits.');
    if (text.trim()) tokenHardLimits[token.tokenId] = parseAmount(text, token.decimals);
    else delete tokenHardLimits[token.tokenId];
  }
  return { usdCreditLimitMinor, maxRebalanceFeeBps: Number(feeBps), tokenHardLimits };
}

const DOLLAR = 10n ** BigInt(USD_CREDIT_MINOR_DECIMALS);

/**
 * One dollar limit covers all tokens of an Account, so a higher line of one token alone may let in nothing more.
 * The dollar limit that lets the whole line be used next to the debts in other tokens, in whole dollars rounded up.
 * Null: the present one is enough, or it does not count this token.
 */
export function dollarLimitForLine(
  policy: Pick<AccountCreditorEvaluation, 'usdCreditLimitMinor' | 'usdUsedMinor' | 'tokens'>,
  tokenId: number,
  anchor: TokenUsdAnchor,
  line: bigint,
): bigint | null {
  if (policy.usdCreditLimitMinor === null || anchor.kind !== 'anchored') return null;
  const otherDebts = policy.usdUsedMinor - (policy.tokens.find(token => token.tokenId === tokenId)?.usdMinor ?? 0n);
  const needed = anchoredAmountToUsdMicros(anchor, line) + otherDebts;
  return needed > policy.usdCreditLimitMinor ? ((needed + DOLLAR - 1n) / DOLLAR) * DOLLAR : null;
}

export function sameLimits(a: Limits, b: Limits): boolean {
  return (
    a.maxRebalanceFeeBps === b.maxRebalanceFeeBps &&
    a.usdCreditLimitMinor === b.usdCreditLimitMinor &&
    Object.keys(a.tokenHardLimits).length === Object.keys(b.tokenHardLimits).length &&
    Object.entries(a.tokenHardLimits).every(([id, value]) => b.tokenHardLimits[Number(id)] === value)
  );
}
