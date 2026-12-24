import type { TokenDecimals } from '@xln/core/account/tx/units';
import { asTokenId, type TokenId } from '@xln/core/protocol/units';
import { useApp } from './store';
import { walletMoney } from './money-asset';
import type { WalletView } from './views';
import { catalogForDepository, tokenCatalogMeta } from './financial/swap-assets/metadata';

export type TokenMeta = { symbol: string; name: string; decimals: TokenDecimals; color: string; verified?: boolean };
export type TokenCatalogEntry = Omit<TokenMeta, 'color' | 'verified'> & { tokenId: TokenId };

/** Token ids belong to a Depository, so the active chain owns their metadata. */
function activeTokens() {
  return useApp.getState().tokenCatalog;
}

export { catalogForDepository };

export function getTokenMeta(tokenId: number, catalog: readonly TokenCatalogEntry[] = activeTokens()): TokenMeta {
  return tokenCatalogMeta(catalog, tokenId);
}

export function knownTokenIds(catalog: readonly TokenCatalogEntry[] = activeTokens()): TokenId[] {
  return catalog.map(token => token.tokenId);
}

/** What a form starts with: the last token chosen, else the dollar of this network, else the first token it lists. */
export function useStartToken(wallet: WalletView): TokenId {
  const chosen = useApp(state => state.selectedTokenId);
  const first = useApp(state => state.tokenCatalog[0]?.tokenId);
  // Id 0 is listed nowhere: until the network answers, the form shows an unknown asset and signs nothing.
  return chosen ?? walletMoney(wallet)?.tokenId ?? first ?? asTokenId(0);
}
