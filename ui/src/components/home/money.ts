import { asTokenId } from '@xln/core/protocol/units';
import { hasDollarRate, hasUsdPrice, isUsdStable, usdOf } from '../../runtime/financial/prices';
import { formatAmount, formatMoney, formatUsd } from '../../runtime/format';
import { useApp } from '../../runtime/store';
import { getTokenMeta, type TokenCatalogEntry } from '../../runtime/token-meta';
import type { TokenTotals, WalletView } from '../../runtime/views';
import { nativeGasAsset } from '../../runtime/financial/move';
import { accountPosition, addPositions, cashPosition, claimPosition, coinPosition, tokenPosition, type Position } from '../rcpan/position';

/** Exact amounts of one token; whole cents of a dollar stable read as money. */
export const tokenMoney = (tokenId: number, catalog?: readonly TokenCatalogEntry[]) => (value: bigint): string => {
  const meta = getTokenMeta(tokenId, catalog);
  // Fresh shares arrive before their name and decimals are read: a guessed scale would show a wrong amount.
  if (meta.verified !== true) return '…';
  return isUsdStable(tokenId, catalog) && value % 10n ** BigInt(Math.max(0, meta.decimals - 2)) === 0n
    ? formatMoney(value, meta.decimals)
    : formatAmount(value, meta.decimals, meta.decimals);
};

/** The same amount cut to the width of a column. The opened line says every digit. */
export const rowMoney = (tokenId: number, catalog?: readonly TokenCatalogEntry[]) => (value: bigint): string => {
  const meta = getTokenMeta(tokenId, catalog);
  if (meta.verified !== true) return '…';
  if (isUsdStable(tokenId, catalog)) return formatMoney(value, meta.decimals);
  const cut = formatAmount(value, meta.decimals, 6);
  // An amount that the column cuts away is small, never nothing.
  return value !== 0n && /^−?0$/.test(cut) ? `${value < 0n ? '−' : ''}<0.000001` : cut;
};

/** One amount as every row of a list says it: dollars, with the token under them. A token without a rate has only its own unit. */
export function rowAmount(tokenId: number, amount: bigint, catalog?: readonly TokenCatalogEntry[]): { value: string; under: string | null } {
  const { symbol, verified } = getTokenMeta(tokenId, catalog);
  const native = verified === true ? `${rowMoney(tokenId, catalog)(amount)} ${symbol}` : '…';
  return verified === true && hasUsdPrice(tokenId, catalog)
    ? { value: formatUsd(usdOf(tokenId, amount, catalog)), under: native } : { value: native, under: null };
}

type Places = ReturnType<typeof useApp.getState>['places'];

/** What this token is worth to the wallet in the places that the person chose to see. */
export const visibleNet = (total: TokenTotals, lending: bigint, places: Places): bigint =>
  (places.onchain ? total.onchain : 0n) + (places.reserve ? total.reserve : 0n) + (places.accounts ? total.receivable + total.owed + lending : 0n);

export const dollarEstimate = (tokenId: number, amount: bigint): string =>
  isUsdStable(tokenId) || !hasDollarRate(asTokenId(tokenId)) ? '' : `≈ ${formatUsd(usdOf(tokenId, amount))}`;

/** For a screen that shows all places, whatever a person hides on Home, and no savings or loans. */
export const EVERYWHERE: Places = { onchain: true, reserve: true, accounts: true };
export const NO_CLAIMS: ReadonlyMap<number, bigint> = new Map();

/** The balance that the total names, for its bar: the same places and the same token, in dollars. */
export function useBalancePosition(wallet: WalletView, lending: Iterable<readonly [number, bigint]>, tokenId: number | undefined, shown?: Places): Position {
  const visible = useApp(s => s.places);
  const places = shown ?? visible;
  const catalog = useApp(s => s.tokenCatalog);
  const external = useApp(s => s.externalWallet);
  const chosen = (id: number): boolean => tokenId === undefined || id === tokenId;
  const cash = (rows: WalletView['reserves']) =>
    rows.filter(row => chosen(row.tokenId)).map(row => cashPosition(row.tokenId, row.amount, row.pending, catalog));
  const accounts = wallet.accounts.flatMap(account => tokenId === undefined
    ? [accountPosition(account, catalog)]
    : account.tokens.filter(token => token.tokenId === tokenId).map(token => tokenPosition(token, account, catalog)));
  const parts = [
    ...(places.accounts ? [...accounts, ...[...lending].filter(([id]) => chosen(id)).map(([id, amount]) => claimPosition(id, amount, catalog))] : []),
    ...(places.reserve ? cash(wallet.reserves) : []),
    ...(places.onchain ? cash(wallet.onchain) : []),
    // The coin for network fees is counted in the sum of all tokens and belongs to no one token.
    ...(places.onchain && tokenId === undefined && external?.native
      ? [coinPosition(nativeGasAsset(external.chainId, external.depository), external.native)] : []),
  ];
  return addPositions(parts.filter(part => part !== null));
}
