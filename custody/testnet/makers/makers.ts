import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { TestCoins } from '../coins';
import { TestAccount } from './accounts';
import { Funding, type Funded } from './funding';
import { testLadder } from './ladder';
import { QuoteHistory } from './prune';
import { TestTrades } from './trades';
import { type BridgeConfig, bridgeConfig } from '../../bridge/bridge-config';
import { Listing } from '../../bridge/listing';
import { ASSETS, atoms, getAsset, MARKETS, units } from '../../bridge/markets';
import { Exchange } from '../../exchange/exchange';
import { MarketMaker, openMakerLedger } from '../../market-maker';
import type { CustodyStore } from '../../store';

const TICK = 3_000;
const HOUSEKEEPING = 60_000;
const RETRY = 10_000;
const usd = getAsset('USDC');

/** Dollars on each side of a market. The totals fit what the public faucet gives in a few minutes. */
const DEPTH: Record<string, number> = { BTC: 900, SOL: 600, XRP: 400 };
const depth = (base: string, quote: string) => (DEPTH[base] ?? 300) * (quote === 'WETH' ? 0.5 : 1);
/** What the second account holds of each asset, in dollars. */
const TAKER = 600;

type Prices = Record<string, string>;
type Options = { coins: TestCoins; marks: string; seed: string; exchange: string; api: string; seedFile: string };

/** Whole and fractional units for an amount of dollars at the present reference price. */
function worth(symbol: string, dollars: number, prices: Prices): bigint {
  const asset = getAsset(symbol);
  const value = atoms(dollars.toFixed(2), usd) * 10n ** BigInt(asset.decimals);
  if (symbol === 'USDC' || symbol === 'USDT') return value / 10n ** BigInt(usd.decimals);
  // BTC in dollars over BTC in ether is ether in dollars.
  const price =
    symbol === 'WETH'
      ? (atoms(prices['BTC-USDC'], usd) * 10n ** 18n) / atoms(prices['BTC-WETH'], getAsset('WETH'))
      : atoms(prices[symbol + '-USDC'], usd);
  return value / price;
}

function targets(prices: Prices) {
  const maker = new Map<string, bigint>();
  const taker = new Map<string, bigint>();
  for (const { symbol, network } of ASSETS) {
    const markets = MARKETS.filter(market => (network === 'XLN' ? market.quote : market.base).symbol === symbol);
    const dollars = markets.reduce((sum, { base, quote }) => sum + depth(base.symbol, quote.symbol), 0);
    // Uneven levels need more than the plain sum, and the balance may fall to 85 percent before it is filled up.
    maker.set(symbol, worth(symbol, dollars * (network === 'XLN' ? 1.4 : 2), prices));
    taker.set(symbol, worth(symbol, TAKER, prices));
  }
  return { maker, taker };
}

/** A new ledger starts with closed markets. An operator's decision, whatever it is, always stays. */
function openMarkets(store: CustodyStore, listing: Listing) {
  const decided = store.db.query('SELECT 1 FROM listing_rules WHERE subject=? LIMIT 1');
  for (const { id } of MARKETS)
    if (!decided.get(id)) listing.change(id, { phase: 'full' }, { actor: 'test exchange', note: 'first start' });
}

async function quote(store: CustodyStore, config: BridgeConfig, options: Options, signal: AbortSignal) {
  const readPrices = () => (JSON.parse(readFileSync(options.marks, 'utf8')) as { prices: Prices }).prices;
  const listing = new Listing(store.db, false);
  openMarkets(store, listing);
  const accounts = ['maker', 'taker'].map(name => new TestAccount(options.seed, name, store, options.exchange));
  const [makerId, takerId] = [await accounts[0]!.userId(), await accounts[1]!.userId()];
  const exchange = new Exchange(store.db, listing);
  const trades = new TestTrades(store, exchange, listing, takerId);
  const history = new QuoteHistory(store.db);
  const { api, seedFile } = options;
  const funding = new Funding(store, exchange, options.coins, { api, seedFile, root: dirname(options.marks) });
  const limits = MARKETS.map(({ id, base, quote }) => {
    const dollars = depth(base.symbol, quote.symbol);
    return [id, quote.symbol === 'WETH' ? units(worth('WETH', dollars, readPrices()), quote) : String(dollars)];
  });
  const env = {
    BRIDGE_MM_RUNTIME: accounts[0]!.runtimeId,
    BRIDGE_MM_MARKS: options.marks,
    BRIDGE_MM_LIMITS: JSON.stringify(Object.fromEntries(limits)),
  };
  const maker = new MarketMaker(store, config, env, testLadder);
  try {
    let state = '';
    let nextRound = 0;
    let round: Promise<void> | null = null;
    while (!signal.aborted) {
      const now = Date.now();
      const result = maker.tick();
      if (result !== state) console.info('Test market maker', result);
      state = result;
      if (result === 'quoting') trades.tick(readPrices(), now);
      if (now >= nextRound && !round) {
        nextRound = now + HOUSEKEEPING;
        history.prune(makerId);
        const want = targets(readPrices());
        const funded: Funded[] = [
          { account: accounts[0]!, user: makerId, targets: want.maker },
          { account: accounts[1]!, user: takerId, targets: want.taker },
        ];
        // The exchange or the hub may be restarting. The orders that stand need neither.
        round = funding
          .fill(funded, now)
          .catch(error => console.error('Test accounts were not filled', error))
          .finally(() => (round = null));
      }
      await sleep(TICK, undefined, { signal }).catch(() => {});
    }
    await round;
  } finally {
    maker.stop();
    await funding.stop();
  }
}

/**
 * Runs both test accounts until the signal. The simulated networks in the same process must stay up for everybody,
 * so a failure here is logged and tried again. Right after a reset the ledger does not exist yet.
 */
export async function runTestMakers(options: Options, signal: AbortSignal): Promise<void> {
  let last = '';
  while (!signal.aborted) {
    try {
      const config = bridgeConfig();
      const store = openMakerLedger(config);
      try {
        await quote(store, config, options, signal);
      } finally {
        store.close();
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (reason !== last) console.error('Test market makers try again', error);
      last = reason;
    }
    await sleep(RETRY, undefined, { signal }).catch(() => {});
  }
}
