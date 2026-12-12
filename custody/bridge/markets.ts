import { formatUnits, parseUnits } from 'ethers';
import { DEFAULT_TOKENS } from '../../core/jurisdiction/machine/config/default-tokens';

export type Asset = { tokenId: number; symbol: string; name: string; network: string; decimals: number };
export type Market = { id: string; base: Asset; quote: Asset; lot: bigint; tick: bigint };

export const XLN_ASSETS: Asset[] = DEFAULT_TOKENS.map(({ symbol, name, decimals }, index) => ({
  symbol,
  name,
  decimals,
  network: 'XLN',
  tokenId: index + 1,
}));

// Local-only ledger IDs, never accepted as XLN daemon token IDs. Do not renumber.
const listed: [number, string, string, number, number][] = [
  [10001, 'BTC', 'Bitcoin', 8, 4],
  [10002, 'SOL', 'Solana', 9, 3],
  [10003, 'XRP', 'XRP Ledger', 6, 1],
  [10004, 'ZEC', 'Zcash', 8, 3],
  [10005, 'DOGE', 'Dogecoin', 8, 0],
  [10006, 'XMR', 'Monero', 12, 3],
  [10007, 'ADA', 'Cardano', 6, 1],
  [10008, 'XLM', 'Stellar', 7, 1],
  [10009, 'BCH', 'Bitcoin Cash', 8, 3],
  [10010, 'NEAR', 'NEAR Protocol', 24, 1],
  [10011, 'LTC', 'Litecoin', 8, 3],
  [10012, 'TRX', 'TRON', 6, 1],
];

export const NATIVE_ASSETS: Asset[] = listed.map(([tokenId, symbol, name, decimals]) => ({
  tokenId,
  symbol,
  name,
  network: name,
  decimals,
}));
export const ASSETS: Asset[] = [...XLN_ASSETS, ...NATIVE_ASSETS];
export const MARKETS: Market[] = NATIVE_ASSETS.flatMap((base, i) => {
  const places = listed[i]![4];
  return XLN_ASSETS.map(quote => ({
    id: base.symbol + '-' + quote.symbol,
    base,
    quote,
    lot: 10n ** BigInt(base.decimals - places),
    tick: 10n ** BigInt(places + (quote.symbol === 'WETH' ? 8 : 0)),
  }));
});

export function getMarket(id: string): Market {
  const market = MARKETS.find(m => m.id === id);
  if (!market) throw new Error('UNKNOWN_MARKET');
  return market;
}
export function getAsset(symbol: string): Asset {
  const asset = ASSETS.find(a => a.symbol === symbol);
  if (!asset) throw new Error('UNKNOWN_ASSET');
  return asset;
}
export const units = (amount: bigint, asset: Asset): string => formatUnits(amount, asset.decimals).replace(/\.0$/, '');
export function atoms(amount: unknown, asset: Asset): bigint {
  if (
    typeof amount !== 'string' ||
    amount.length > 78 ||
    !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(amount) ||
    (amount.split('.')[1]?.length ?? 0) > asset.decimals
  )
    throw new Error('INVALID_AMOUNT');
  const value = parseUnits(amount, asset.decimals);
  if (value <= 0n || value >= 1n << 256n) throw new Error('INVALID_AMOUNT');
  return value;
}
