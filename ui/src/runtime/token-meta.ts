import type { TokenDecimals } from '@xln/core/account/tx/units';
import type { TokenId } from '@xln/core/protocol/units';
import { useApp } from './store';
import { tokenCatalogMeta } from './financial/swap-assets/metadata';

export type TokenMeta = { symbol: string; name: string; decimals: TokenDecimals; color: string; verified?: boolean };
export type TokenCatalogEntry = Omit<TokenMeta, 'color' | 'verified'> & { tokenId: TokenId };

/** Token ids belong to a Depository, so the active chain owns their metadata. */
function activeTokens() {
  return useApp.getState().tokenCatalog;
}

export function catalogForDepository(
  externalWallet: { depository?: string } | null,
  tokenCatalog: readonly TokenCatalogEntry[],
  depositoryAddress?: string | null,
): readonly TokenCatalogEntry[] {
  const expected = String(depositoryAddress ?? '').trim().toLowerCase();
  const actual = String(externalWallet?.depository ?? '').trim().toLowerCase();
  if (!expected || !actual || actual !== expected) return [];
  return tokenCatalog;
}

export function getTokenMeta(tokenId: number, catalog: readonly TokenCatalogEntry[] = activeTokens()): TokenMeta {
  return tokenCatalogMeta(catalog, tokenId);
}

export function knownTokenIds(catalog: readonly TokenCatalogEntry[] = activeTokens()): TokenId[] {
  return catalog.map(token => token.tokenId);
}
