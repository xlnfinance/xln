import { type TokenId } from '../../../protocol/units';
/**
 * Deterministic USD reference pricing for built-in catalog tokens.
 *
 * Everything priced "in dollars" (rebalance base fee and policy, the
 * credit-request cap, the MM policy mid, UI valuation) converts through the one
 * committed `usdMicros` rate in `CATALOG_TOKENS`. Both Account sides and the
 * Rust twin (`rscore/crates/protocol/src/tokens.rs`) floor identically, so the
 * raw amounts agree byte for byte. A live orderbook mid never enters here.
 *
 * Token ids are slots of one jurisdiction's registry, so a row prices a token
 * only when that jurisdiction's committed registry lists the same asset in the
 * slot (`resolveTokenUsdAnchor`). Any other listed token is unanchored: it has
 * no USD value in the protocol, which is a state and never a zero amount.
 */
import { CATALOG_TOKENS, type DefaultTokenDefinition } from './default-tokens';

const USD_MICROS_PER_DOLLAR = 1_000_000n;
const ERC20_TOKEN_TYPE = 0;

/** What a jurisdiction's committed registry says about one listed token. */
export type CommittedTokenListing = Readonly<{ tokenId: number; symbol: string; decimals: number; tokenType: number }>;

export type AnchoredToken = Readonly<{ kind: 'anchored'; tokenId: TokenId; decimals: number; usdMicros: bigint }>;
/** No committed reference rate: no rebalance policy, no USD credit cap, no policy mid, no MM quote. */
type UnanchoredToken = Readonly<{ kind: 'unanchored'; tokenId: TokenId }>;
export type TokenUsdAnchor = AnchoredToken | UnanchoredToken;

type ReferenceRateRow = Readonly<{ tokenId: number; symbol: string; decimals: number; usdMicros: bigint }>;

/**
 * Every (slot, asset) pair with a committed reference rate: the development
 * catalog, plus the one token a production stack lists at genesis (USDT at id 1
 * with 6 decimals, `STACK_MANAGER_USDT_CANONICAL_INVALID`).
 */
const REFERENCE_RATE_ROWS: readonly ReferenceRateRow[] = [
  ...CATALOG_TOKENS.map((token, index) => ({
    tokenId: index + 1,
    symbol: token.symbol,
    decimals: token.decimals,
    usdMicros: token.usdMicros,
  })),
  { tokenId: 1, symbol: 'USDT', decimals: 6, usdMicros: USD_MICROS_PER_DOLLAR },
];

const catalogToken = (tokenId: TokenId): DefaultTokenDefinition | undefined =>
  Number.isSafeInteger(tokenId) && tokenId > 0 ? CATALOG_TOKENS[tokenId - 1] : undefined;

const catalogAnchor = (tokenId: TokenId): TokenUsdAnchor => {
  const token = catalogToken(tokenId);
  return token
    ? { kind: 'anchored', tokenId, decimals: token.decimals, usdMicros: token.usdMicros }
    : { kind: 'unanchored', tokenId };
};

/**
 * INVARIANT: a listed token is anchored only when slot, symbol, decimals and
 * ERC-20 type all equal one reference row. Matching the slot alone would price
 * whatever asset the Foundation lists next at the rate of a catalog asset, in
 * that asset's decimals. A token the registry does not list is unanchored.
 *
 * `registry === undefined` means this Runtime holds no committed registry for
 * the stack (no J machine imported); only then does the catalog row stand in.
 * A node always imports the registry with its J machine
 * (`PRIMARY_RPC_DEPLOYED_TOKEN_REGISTRY_MISSING`).
 */
export const resolveTokenUsdAnchor = (
  registry: readonly CommittedTokenListing[] | undefined,
  tokenId: TokenId,
): TokenUsdAnchor => {
  if (registry === undefined) return catalogAnchor(tokenId);
  const listing = registry.find(token => token.tokenId === tokenId);
  const row = listing?.tokenType === ERC20_TOKEN_TYPE
    ? REFERENCE_RATE_ROWS.find(candidate =>
        candidate.tokenId === tokenId &&
        candidate.symbol === listing.symbol &&
        candidate.decimals === listing.decimals)
    : undefined;
  return row
    ? { kind: 'anchored', tokenId, decimals: row.decimals, usdMicros: row.usdMicros }
    : { kind: 'unanchored', tokenId };
};

export const requireCatalogAnchor = (tokenId: TokenId): AnchoredToken => {
  const anchor = catalogAnchor(tokenId);
  if (anchor.kind !== 'anchored') throw new Error(`TOKEN_USD_RATE_UNAVAILABLE:${String(tokenId)}`);
  return anchor;
};

export const hasTokenUsdRate = (tokenId: TokenId): boolean => catalogAnchor(tokenId).kind === 'anchored';

export const getTokenUsdMicros = (tokenId: TokenId): bigint => requireCatalogAnchor(tokenId).usdMicros;

/** Floor of `usdMicros` worth of the token in raw units; a positive USD amount never becomes zero. */
export const usdMicrosToAnchoredAmount = (anchor: AnchoredToken, usdMicros: bigint): bigint => {
  const { tokenId } = anchor;
  if (usdMicros < 0n) throw new Error(`USD_AMOUNT_NEGATIVE:token=${tokenId}:usdMicros=${usdMicros}`);
  const amount = (usdMicros * 10n ** BigInt(anchor.decimals)) / anchor.usdMicros;
  if (usdMicros > 0n && amount === 0n) {
    throw new Error(`USD_AMOUNT_UNREPRESENTABLE:token=${tokenId}:usdMicros=${usdMicros}`);
  }
  return amount;
};

export const wholeUsdToAnchoredAmount = (anchor: AnchoredToken, dollars: bigint): bigint =>
  usdMicrosToAnchoredAmount(anchor, dollars * USD_MICROS_PER_DOLLAR);

export const usdMicrosToTokenAmount = (tokenId: TokenId, usdMicros: bigint): bigint =>
  usdMicrosToAnchoredAmount(requireCatalogAnchor(tokenId), usdMicros);

export const wholeUsdToTokenAmount = (tokenId: TokenId, dollars: bigint): bigint =>
  usdMicrosToTokenAmount(tokenId, dollars * USD_MICROS_PER_DOLLAR);
