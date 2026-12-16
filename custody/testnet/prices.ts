import { renameSync, writeFileSync } from 'node:fs';
import { CATALOG_TOKENS } from '../../core/jurisdiction/machine/config/default-tokens';
import { atoms, MARKETS, units } from '../bridge/markets';
import { list, object } from '../node-gateway/rpc';

/** Kraken's names of the dollar pairs. Our testnet coins trade at the real price. */
const PAIRS: Record<string, string> = {
  USDC: 'USDCUSD',
  USDT: 'USDTZUSD',
  BTC: 'XXBTZUSD',
  SOL: 'SOLUSD',
  XRP: 'XXRPZUSD',
  ZEC: 'XZECZUSD',
  DOGE: 'XDGUSD',
  XMR: 'XXMRZUSD',
  ADA: 'ADAUSD',
  XLM: 'XXLMZUSD',
  BCH: 'BCHUSD',
  NEAR: 'NEARUSD',
  LTC: 'XLTCZUSD',
  TRX: 'TRXUSD',
};
const URL = 'https://api.kraken.com/0/public/Ticker?pair=' + Object.values(PAIRS).join(',');
/**
 * Our hubs swap WETH at this committed rate. With Kraken's price here, anyone could buy WETH in the wallet and sell
 * it to our market maker for the difference.
 */
const WETH_USD_MICROS = CATALOG_TOKENS.find(token => token.symbol === 'WETH')!.usdMicros;
const SCALE = { tokenId: 0, symbol: 'USD', name: 'US dollar', network: '', decimals: 18 };

/** Quote units for one whole base coin, for every market, from the middle of the best bid and ask. */
export function marks(reply: unknown): Record<string, string> {
  const { error, result } = object(reply);
  if (list(error).length) throw new Error('PRICE_SOURCE_REFUSED');
  const dollars = (symbol: string) => {
    if (symbol === 'WETH') return WETH_USD_MICROS * 10n ** BigInt(SCALE.decimals - 6);
    const row = object(object(result)[PAIRS[symbol]!]);
    const [bid, ask] = [row['b'], row['a']].map(side => atoms(list(side)[0], SCALE)) as [bigint, bigint];
    if (bid > ask) throw new Error('PRICE_CROSSED:' + symbol);
    return (bid + ask) / 2n;
  };
  return Object.fromEntries(
    MARKETS.map(({ id, base, quote }) => [
      id,
      units((dollars(base.symbol) * 10n ** BigInt(quote.decimals)) / dollars(quote.symbol), quote),
    ]),
  );
}

/** A failed read leaves the old file. The market maker then withdraws its quotes within 30 seconds. */
export async function publishPrices(path: string): Promise<void> {
  const response = await fetch(URL, { redirect: 'error', signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error('PRICE_SOURCE_HTTP_' + response.status);
  const data = { prices: marks(await response.json()), timestamp: Date.now() };
  writeFileSync(path + '.new', JSON.stringify(data));
  renameSync(path + '.new', path);
}
