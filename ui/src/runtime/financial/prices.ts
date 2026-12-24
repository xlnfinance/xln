import { getTokenUsdMicros, hasTokenUsdRate } from '@xln/core/jurisdiction/machine/config/usd-reference-rate';
import type { TokenId } from '@xln/core/protocol/units';
import { getAssetUsdMicros, getAssetUsdPrice } from '$lib/utils/assetPricing';
import { getAssetValueUsd } from '$lib/components/Entity/assets/entity-asset-values';
import { formatMoney, formatUsd } from '../format';
import { getTokenMeta, type TokenCatalogEntry } from '../token-meta';

/** Token numbers repeat between networks. Without a catalog the token is one of the active network. */
type Catalog = readonly TokenCatalogEntry[] | undefined;

/**
 * USD valuation for the visceral scale. Reads the committed catalog
 * reference rate that protocol fees, caps and the MM mid derive from.
 */
export function usdOf(tokenId: number, amount: bigint, catalog?: Catalog): number {
	if (amount === 0n) return 0;
	const meta = getTokenMeta(tokenId, catalog);
	if (meta.symbol === '?') return 0;
	return getAssetValueUsd(amount, meta);
}

/** Signed claims in dollars: savings add, loans subtract. */
export const claimsUsd = (claims: Iterable<readonly [number, bigint]>, catalog?: Catalog): number =>
	[...claims].reduce((sum, [tokenId, amount]) => sum + usdOf(tokenId, amount, catalog), 0);

export function hasUsdPrice(tokenId: number, catalog?: Catalog): boolean {
	const meta = getTokenMeta(tokenId, catalog);
	return meta.symbol !== '?' && getAssetUsdPrice(meta.symbol) > 0;
}

/**
 * The committed rate is found by the number of a token, and numbers repeat between networks: the shares of a company can
 * carry the number that TRX has elsewhere. So the rate counts only when the name of the token has the same one.
 */
export const hasDollarRate = (tokenId: TokenId): boolean =>
	hasTokenUsdRate(tokenId) && getTokenUsdMicros(tokenId) === getAssetUsdMicros(getTokenMeta(tokenId).symbol);

export function isUsdStable(tokenId: number, catalog?: Catalog): boolean {
	return hasUsdPrice(tokenId, catalog) && getAssetUsdPrice(getTokenMeta(tokenId, catalog).symbol) === 1;
}

/** A fee a person can weigh: dollars where a reference price exists, else the token itself. The exact amount stays in the receipt. */
export function feeText(tokenId: number, fee: bigint): string {
	if (fee === 0n) return 'Free';
	const meta = getTokenMeta(tokenId);
	if (!hasUsdPrice(tokenId)) return `${formatMoney(fee, meta.decimals)} ${meta.symbol}`;
	const usd = usdOf(tokenId, fee);
	return usd < 0.01 ? 'under $0.01' : formatUsd(usd);
}
