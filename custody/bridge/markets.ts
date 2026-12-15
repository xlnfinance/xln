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
// The last two columns are the network fee charged to the user and the smallest
// withdrawal. Operators change them in the listing log, never here after launch.
const listed: [number, string, string, number, number, string, string][] = [
  [10001, 'BTC', 'Bitcoin', 8, 4, '0.00005', '0.0002'],
  [10002, 'SOL', 'Solana', 9, 3, '0.001', '0.01'],
  [10003, 'XRP', 'XRP Ledger', 6, 1, '0.2', '2'],
  [10004, 'ZEC', 'Zcash', 8, 3, '0.0005', '0.005'],
  [10005, 'DOGE', 'Dogecoin', 8, 0, '2', '10'],
  [10006, 'XMR', 'Monero', 12, 3, '0.0003', '0.01'],
  [10007, 'ADA', 'Cardano', 6, 1, '0.8', '3'],
  [10008, 'XLM', 'Stellar', 7, 1, '0.1', '5'],
  [10009, 'BCH', 'Bitcoin Cash', 8, 3, '0.0005', '0.002'],
  [10010, 'NEAR', 'NEAR Protocol', 24, 1, '0.05', '0.5'],
  [10011, 'LTC', 'Litecoin', 8, 3, '0.0005', '0.005'],
  [10012, 'TRX', 'TRON', 6, 1, '1', '5'],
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

/** Launch fee and minimum of a native asset. XLN routes quote their own fee. */
export function launchFees(asset: Asset) {
  const row = listed.find(([, symbol]) => symbol === asset.symbol);
  return { withdrawalFee: row?.[5] ?? '0', minWithdrawal: row?.[6] ?? '0' };
}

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
/** A configured amount or a fee, where zero is a valid value. */
export const atomsOrZero = (amount: unknown, asset: Asset): bigint => (amount === '0' ? 0n : atoms(amount, asset));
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
