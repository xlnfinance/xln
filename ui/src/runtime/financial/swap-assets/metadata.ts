import { asTokenDecimals } from '@xln/core/account/tx/units';
import type { TokenCatalogEntry, TokenMeta } from '../../token-meta';

/** Token ids belong to a Depository + chainId; fail closed when either is missing or mismatches. */
export function catalogForDepository(
  externalWallet: { depository?: string | undefined; chainId?: number | undefined } | null,
  tokenCatalog: readonly TokenCatalogEntry[],
  depositoryAddress?: string | null,
  chainId?: number | null,
): readonly TokenCatalogEntry[] {
  const expected = String(depositoryAddress ?? '').trim().toLowerCase();
  const actual = String(externalWallet?.depository ?? '').trim().toLowerCase();
  if (!expected || !actual || actual !== expected) return [];
  if (chainId !== undefined && chainId !== null) {
    if (typeof externalWallet?.chainId !== 'number' || externalWallet.chainId !== chainId) return [];
  }
  return tokenCatalog;
}

/** Metadata cannot be borrowed from another Depository when its local id is absent. */
export function tokenCatalogMeta(catalog: readonly TokenCatalogEntry[], tokenId: number): TokenMeta {
  const token = catalog.find(token => token.tokenId === tokenId);
  return token
    ? { symbol: token.symbol, name: token.name, decimals: token.decimals, color: '#2775ca', verified: true }
    : { symbol: '?', name: 'Unknown', decimals: asTokenDecimals(18), color: '#888888', verified: false };
}

/** Preserve `null` (confirmed missing account) distinctly from `undefined` (loading). */
export function projectSwapTargetAccount<TState>(
  doc: { state: TState } | null | undefined,
): TState | null | undefined {
  return doc === null ? null : doc?.state;
}
