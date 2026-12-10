import { type TokenId } from '../../../protocol/units';
/**
 * Deterministic USD reference pricing for built-in catalog tokens.
 *
 * Everything priced "in dollars" (rebalance base fee and policy, the
 * credit-request cap, the MM policy mid, UI valuation) converts through the one
 * committed `usdMicros` rate in `CATALOG_TOKENS`. Both Account sides and the
 * Rust twin (`rscore/crates/protocol/src/tokens.rs`) floor identically, so the
 * raw amounts agree byte for byte. A live orderbook mid never enters here.
 */
import { CATALOG_TOKENS, type DefaultTokenDefinition } from './default-tokens';

const USD_MICROS_PER_DOLLAR = 1_000_000n;

const MAX_TOKEN_DECIMALS = 77;

const formatTokenId = (tokenId: unknown): string => {
  if (typeof tokenId === 'symbol') return tokenId.description ? `Symbol(${tokenId.description})` : 'Symbol()';
  if (typeof tokenId === 'string' || typeof tokenId === 'number' || typeof tokenId === 'bigint' || typeof tokenId === 'boolean') {
    return String(tokenId);
  }
  if (tokenId === null) return 'null';
  if (tokenId === undefined) return 'undefined';
  return Object.prototype.toString.call(tokenId);
};

const catalogToken = (tokenId: TokenId): DefaultTokenDefinition | undefined => {
  if (!Number.isSafeInteger(tokenId) || tokenId <= 0 || tokenId > CATALOG_TOKENS.length) {
    return undefined;
  }
  const index = tokenId - 1;
  return Object.hasOwn(CATALOG_TOKENS, index) ? CATALOG_TOKENS[index] : undefined;
};

const requireCatalogToken = (tokenId: TokenId): DefaultTokenDefinition => {
  const token = catalogToken(tokenId);
  if (!token) throw new Error(`TOKEN_USD_RATE_UNAVAILABLE:${formatTokenId(tokenId)}`);
  return token;
};

export const hasTokenUsdRate = (tokenId: TokenId): boolean => catalogToken(tokenId) !== undefined;

export const getTokenUsdMicros = (tokenId: TokenId): bigint => requireCatalogToken(tokenId).usdMicros;

/** Floor of `usdMicros` worth of the token in raw units; a positive USD amount never becomes zero. */
export const usdMicrosToTokenAmount = (tokenId: TokenId, usdMicros: bigint): bigint => {
  if (typeof usdMicros !== 'bigint') {
    throw new Error(`USD_AMOUNT_INVALID:token=${formatTokenId(tokenId)}`);
  }
  if (usdMicros < 0n) throw new Error(`USD_AMOUNT_NEGATIVE:token=${tokenId}:usdMicros=${usdMicros}`);
  const { decimals, usdMicros: rate } = requireCatalogToken(tokenId);
  if (typeof rate !== 'bigint' || rate <= 0n || !Number.isSafeInteger(decimals) || decimals < 0 || decimals > MAX_TOKEN_DECIMALS) {
    throw new Error(`TOKEN_USD_RATE_INVALID:token=${formatTokenId(tokenId)}`);
  }
  const amount = (usdMicros * 10n ** BigInt(decimals)) / rate;
  if (usdMicros > 0n && amount === 0n) {
    throw new Error(`USD_AMOUNT_UNREPRESENTABLE:token=${tokenId}:usdMicros=${usdMicros}`);
  }
  return amount;
};

export const wholeUsdToTokenAmount = (tokenId: TokenId, dollars: bigint): bigint => {
  if (typeof dollars !== 'bigint') {
    throw new Error(`USD_DOLLARS_INVALID:token=${formatTokenId(tokenId)}`);
  }
  return usdMicrosToTokenAmount(tokenId, dollars * USD_MICROS_PER_DOLLAR);
};
