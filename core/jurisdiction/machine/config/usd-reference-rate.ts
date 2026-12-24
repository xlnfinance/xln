import { type TokenId } from '../../../protocol/units';
import type { UsdReferenceAsset, UsdReferenceToken } from '../../../protocol/config/jurisdiction-config';
/**
 * Deterministic USD reference pricing.
 *
 * Everything priced "in dollars" (rebalance base fee and policy, the
 * credit-request cap, the MM policy mid, UI valuation) converts through the one
 * committed `usdMicros` rate in `CATALOG_TOKENS`. Both Account sides floor
 * identically, so the raw amounts agree byte for byte. A live orderbook mid
 * never enters here.
 *
 * Authority: the deployer of a jurisdiction stack states which token contracts
 * are reference assets, in the `tokens` record of jurisdictions.json that the
 * stack manager writes from its deployment manifest. A Runtime trusts that
 * record exactly as it trusts the Depository address beside it, and checks each
 * row against the chain's registry. An Entity commits the rows in its own
 * config, so every validator prices one frame from the same rows. Anything
 * a token issuer chooses (symbol, name, decimals, the registry id it lands on)
 * never selects a rate. A token without a row is unanchored: it has no USD value
 * in the protocol, which is a state and never a zero amount.
 */
import { CATALOG_TOKENS, defaultTokensForJurisdiction, type DefaultTokenDefinition } from './default-tokens';

const USD_MICROS_PER_DOLLAR = 1_000_000n;
const ERC20_TOKEN_TYPE = 0;

/**
 * What a jurisdiction's authenticated registry says about one listed token. The
 * display strings (symbol, name) are absent on purpose: the registry reader
 * replaces them with a placeholder when the contract does not answer.
 */
export type CommittedTokenListing = Readonly<{
  tokenId: number;
  address: string;
  decimals: number;
  tokenType: number;
  externalTokenId: bigint;
}>;

export type AnchoredToken = Readonly<{ kind: 'anchored'; tokenId: TokenId; decimals: number; usdMicros: bigint }>;
/** No committed reference rate: no rebalance policy, no USD credit cap, no policy mid, no MM quote. */
type UnanchoredToken = Readonly<{ kind: 'unanchored'; tokenId: TokenId }>;
export type TokenUsdAnchor = AnchoredToken | UnanchoredToken;

type ReferenceAssetTerms = Readonly<{ decimals: number; usdMicros: bigint }>;

const catalogTerms = (asset: UsdReferenceAsset): ReferenceAssetTerms => {
  // `symbol` here is the key of the protocol's own catalog row, not chain data.
  const token = CATALOG_TOKENS.find(candidate => candidate.symbol === asset);
  if (!token) throw new Error(`USD_REFERENCE_ASSET_TERMS_MISSING:${asset}`);
  return { decimals: token.decimals, usdMicros: token.usdMicros };
};

/** Decimals and rate of each reference asset. A row may only pin a contract with exactly these decimals. */
const USD_REFERENCE_ASSET_TERMS: Readonly<Record<UsdReferenceAsset, ReferenceAssetTerms>> = {
  USDC: catalogTerms('USDC'),
  WETH: catalogTerms('WETH'),
  USDT: catalogTerms('USDT'),
  TRX: catalogTerms('TRX'),
  SUN: catalogTerms('SUN'),
};

export const requireCatalogAssetDecimals = (asset: UsdReferenceAsset): number =>
  USD_REFERENCE_ASSET_TERMS[asset].decimals;

export const isUsdReferenceAsset = (value: unknown): value is UsdReferenceAsset =>
  typeof value === 'string' && Object.hasOwn(USD_REFERENCE_ASSET_TERMS, value);

const MAX_TOKEN_ID_U32 = 0xffff_ffff;

/** Validate and canonicalize signed reference rows: known asset, unique id and contract, ascending id. */
export const normalizeUsdReferenceTokens = (rows: readonly UsdReferenceToken[]): UsdReferenceToken[] => {
  const ids = new Set<number>();
  const addresses = new Set<string>();
  return rows.map(row => {
    const address = String(row.address).toLowerCase();
    if (!isUsdReferenceAsset(row.asset)) throw new Error(`USD_REFERENCE_TOKEN_ASSET_UNKNOWN:${String(row.asset)}`);
    if (!Number.isSafeInteger(row.tokenId) || row.tokenId < 1 || row.tokenId > MAX_TOKEN_ID_U32 || ids.has(row.tokenId)) {
      throw new Error(`USD_REFERENCE_TOKEN_ID_INVALID:${String(row.tokenId)}`);
    }
    if (!/^0x[0-9a-f]{40}$/.test(address) || /^0x0{40}$/.test(address) || addresses.has(address)) {
      throw new Error(`USD_REFERENCE_TOKEN_ADDRESS_INVALID:${String(row.tokenId)}`);
    }
    ids.add(row.tokenId);
    addresses.add(address);
    return { asset: row.asset, tokenId: row.tokenId, address };
  }).sort((left, right) => left.tokenId - right.tokenId);
};

/**
 * INVARIANT: a reference row enters a J replica only when the authenticated
 * registry lists exactly that ERC-20 contract at that id with the asset's
 * decimals. The Depository never rewrites a listed id, so a verified row stays
 * true. Counterexample this rejects: a configuration written before the listing
 * names id 2 as WETH, a stranger lists another contract first and takes id 2.
 */
export const verifyUsdReferenceTokens = (
  rows: readonly UsdReferenceToken[],
  registry: readonly CommittedTokenListing[],
): UsdReferenceToken[] =>
  normalizeUsdReferenceTokens(rows).map(row => {
    const listing = registry.find(token => token.tokenId === row.tokenId);
    const mismatch = !listing ? 'unlisted'
      : listing.address.toLowerCase() !== row.address ? 'address'
        : listing.tokenType !== ERC20_TOKEN_TYPE || listing.externalTokenId !== 0n ? 'type'
          : listing.decimals !== USD_REFERENCE_ASSET_TERMS[row.asset].decimals ? 'decimals'
            : undefined;
    if (mismatch) throw new Error(`USD_REFERENCE_TOKEN_MISMATCH:${row.asset}:${row.tokenId}:${mismatch}`);
    return row;
  });

/**
 * Reference rows of a development stack whose own deploy listed the development
 * catalog first, in catalog order (`deployBootstrapTokens`, BrowserVM
 * `deployDefaultTokens`). Only the code that ran that deploy may assert this; an
 * attached stack takes its rows from its signed configuration instead.
 */
export const devCatalogUsdReferenceTokens = (
  jurisdiction: Readonly<{ name?: string | null; chainId?: number | null }>,
  registry: readonly CommittedTokenListing[],
): UsdReferenceToken[] =>
  verifyUsdReferenceTokens(defaultTokensForJurisdiction(jurisdiction).map((token, index) => {
    const listing = registry.find(candidate => candidate.tokenId === index + 1);
    if (!listing || !isUsdReferenceAsset(token.symbol)) {
      throw new Error(`DEV_CATALOG_REFERENCE_TOKEN_UNLISTED:${token.symbol}:${index + 1}`);
    }
    return { asset: token.symbol, tokenId: listing.tokenId, address: listing.address };
  }), registry);

/**
 * INVARIANT: a token id is anchored only by a committed reference row for that
 * id. No row, or no rows at all, means unanchored; the built-in catalog never
 * stands in for a missing row.
 */
export const resolveTokenUsdAnchor = (
  referenceTokens: readonly UsdReferenceToken[] | undefined,
  tokenId: TokenId,
): TokenUsdAnchor => {
  const row = referenceTokens?.find(candidate => candidate.tokenId === tokenId);
  if (!row) return { kind: 'unanchored', tokenId };
  return { kind: 'anchored', tokenId, ...USD_REFERENCE_ASSET_TERMS[row.asset] };
};

const catalogToken = (tokenId: TokenId): DefaultTokenDefinition | undefined =>
  Number.isSafeInteger(tokenId) && tokenId > 0 ? CATALOG_TOKENS[tokenId - 1] : undefined;

/**
 * The development catalog row of a token id. Only for a caller that itself
 * deployed the development catalog (dev tooling, UI valuation of a dev stack);
 * never inside an Entity frame.
 */
export const requireCatalogAnchor = (tokenId: TokenId): AnchoredToken => {
  const token = catalogToken(tokenId);
  if (!token) throw new Error(`TOKEN_USD_RATE_UNAVAILABLE:${String(tokenId)}`);
  return { kind: 'anchored', tokenId, decimals: token.decimals, usdMicros: token.usdMicros };
};

export const hasTokenUsdRate = (tokenId: TokenId): boolean => catalogToken(tokenId) !== undefined;

export const getTokenUsdMicros = (tokenId: TokenId): bigint => requireCatalogAnchor(tokenId).usdMicros;

/** What an amount of the token is worth in micro-dollars, rounded up, so a debt never looks smaller than it is. */
export const anchoredAmountToUsdMicros = (anchor: AnchoredToken, amount: bigint): bigint => {
  const scale = 10n ** BigInt(anchor.decimals);
  return (amount * anchor.usdMicros + scale - 1n) / scale;
};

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
