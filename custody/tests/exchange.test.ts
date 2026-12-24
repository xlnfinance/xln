import { allow } from './fund-ledger';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CustodyStore } from '../store';
import { Exchange, FEE_ACCOUNT, type OrderInput } from '../exchange/exchange';
import { Listing } from '../bridge/listing';
import { ASSETS, atoms, getAsset, MARKETS, units } from '../bridge/markets';
import { plansOf } from './fund-ledger';

const pair = 'BTC-USDC';
let dir: string;
let path: string;
let db: Database;
let store: CustodyStore;
let exchange: Exchange;
const initial = new Map<string, bigint>();

function reopen() {
  db = new Database(path, { strict: true });
  exchange = new Exchange(db, new Listing(db, true));
}

beforeEach(() => {
  initial.clear();
  dir = mkdtempSync(join(tmpdir(), 'xln-exchange-'));
  path = join(dir, 'custody.db');
  store = new CustodyStore(path);
  reopen();
  // Matching rules are tested here without the listing's price band and minimum.
  const listing = new Listing(db, true);
  for (const { id } of MARKETS)
    listing.change(id, { minNotional: '0', bandBps: 10_000 }, { actor: 'test', note: 'open' });
});
afterEach(() => {
  db.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function fund(owner: string, symbol: string, total: string) {
  const asset = getAsset(symbol);
  initial.set(owner + ':' + asset.tokenId, atoms(total, asset));
  db.query('INSERT INTO balances(user_id,token_id,amount_minor,updated_at) VALUES(?,?,?,?)').run(
    owner,
    asset.tokenId,
    atoms(total, asset).toString(),
    Date.now(),
  );
}
function balance(owner: string, symbol: string) {
  const asset = getAsset(symbol);
  return units(store.getBalanceAmount(owner, asset.tokenId), asset);
}

function order(side: 'buy' | 'sell', amount: string, price: string, options: Partial<OrderInput> = {}): OrderInput {
  return {
    market: pair,
    side,
    amount,
    price,
    timeInForce: 'GTC',
    postOnly: false,
    clientOrderId: crypto.randomUUID(),
    ...options,
  };
}

function conservation() {
  const changes = new Map<string, bigint>();
  const accounts = new Map<string, { owner: string; token: number; free: bigint; held: bigint }>();
  type Leg = { owner: string; trade_id: string | null; token_id: number; available_delta: string; held_delta: string };
  for (const leg of db.query<Leg, []>('SELECT * FROM exchange_ledger ORDER BY seq').iterate()) {
    const key = leg.owner + ':' + leg.token_id;
    const balance = accounts.get(key) ?? {
      owner: leg.owner,
      token: leg.token_id,
      free: initial.get(key) ?? 0n,
      held: 0n,
    };
    balance.free += BigInt(leg.available_delta);
    balance.held += BigInt(leg.held_delta);
    expect(balance.free >= 0n && balance.held >= 0n).toBe(true);
    accounts.set(key, balance);
    const trade = leg.trade_id + ':' + leg.token_id;
    const net = BigInt(leg.available_delta) + BigInt(leg.held_delta);
    changes.set(trade, (changes.get(trade) ?? 0n) + net);
  }
  expect(changes.size).toBeGreaterThan(0);
  for (const delta of changes.values()) expect(delta).toBe(0n);
  for (const { owner, token, free, held } of accounts.values()) {
    const asset = ASSETS.find(a => a.tokenId === token)!;
    expect(store.getBalanceAmount(owner, token)).toBe(free);
    expect(exchange.account(owner).held[asset.symbol] ?? '0').toBe(units(held, asset));
  }
}

describe('custody spot', () => {
  test('price priority, FIFO after a restart, partial maker, unspent quote and fee', () => {
    for (const seller of ['alice', 'bob', 'carol']) fund(seller, 'BTC', '1');
    fund('buyer', 'USDC', '100');
    exchange.place('alice', order('sell', '0.4', '100'));
    const bob = exchange.place('bob', order('sell', '0.4', '100'));
    exchange.place('carol', order('sell', '0.1', '90'));
    db.close();
    reopen();
    expect(exchange.book(pair).asks).toEqual([
      { price: '90', amount: '0.1' },
      { price: '100', amount: '0.8' },
    ]);
    const buy = order('buy', '0.6', '105', { timeInForce: 'FOK' });
    const filled = exchange.place('buyer', buy);
    expect(filled.status).toBe('filled');
    expect(exchange.place('buyer', buy)).toEqual(filled);
    expect(balance('buyer', 'BTC')).toBe('0.5994');
    expect(balance('buyer', 'USDC')).toBe('41');
    expect(balance('carol', 'USDC')).toBe('9');
    expect(balance('alice', 'USDC')).toBe('40');
    expect(balance('bob', 'USDC')).toBe('10');
    expect(balance(FEE_ACCOUNT, 'BTC')).toBe('0.0006');
    expect(exchange.account('bob').held).toEqual({ BTC: '0.3' });
    expect(exchange.account('bob').fills[0]).toMatchObject({
      fee: '0',
      feeAsset: 'USDC',
      liquidity: 'maker',
      amount: '0.1',
    });
    expect(exchange.account('buyer').fills).toHaveLength(3);
    expect(exchange.book(pair).asks).toEqual([{ price: '100', amount: '0.3' }]);
    expect(() => exchange.cancel('alice', bob.id)).toThrow('Order not found');
    const cancelled = exchange.cancel('bob', bob.id);
    expect(cancelled).toMatchObject({ remaining: '0.3', filled: '0.1', status: 'cancelled' });
    expect(exchange.cancel('bob', bob.id)).toEqual(cancelled);
    expect(balance('bob', 'BTC')).toBe('0.9');
    conservation();
  });

  test('a taker can leave a resting remainder at its limit and pay no maker fee on that remainder', () => {
    fund('maker', 'BTC', '0.5');
    fund('taker', 'USDC', '100');
    fund('seller', 'BTC', '0.5');
    exchange.place('maker', order('sell', '0.5', '80'));
    const bid = exchange.place('taker', order('buy', '1', '100'));
    expect(bid).toMatchObject({ remaining: '0.5', status: 'open' });
    expect(balance('taker', 'USDC')).toBe('10');
    expect(exchange.account('taker').held).toEqual({ USDC: '50' });
    exchange.place('seller', order('sell', '0.5', '90', { timeInForce: 'FOK' }));
    expect(exchange.account('taker').held).toEqual({});
    expect(balance('taker', 'BTC')).toBe('0.9995');
    expect(balance('seller', 'USDC')).toBe('49.95');
    expect(balance(FEE_ACCOUNT, 'USDC')).toBe('0.05');
    expect(exchange.account('seller').fills[0]).toMatchObject({
      price: '100',
      quoteAmount: '50',
      feeAsset: 'USDC',
      fee: '0.05',
      side: 'sell',
      feeBps: 10,
    });
    conservation();
  });

  test('partial fills accumulate fee dust in atomic units', () => {
    for (const user of ['first', 'second']) {
      fund(user, 'USDC', '0.0005');
      exchange.place(user, order('buy', '0.05', '0.01'));
    }
    fund('seller', 'BTC', '0.1');
    exchange.place('seller', order('sell', '0.1', '0.01'));
    expect(balance('seller', 'USDC')).toBe('0.000999');
    expect(balance(FEE_ACCOUNT, 'USDC')).toBe('0.000001');
    conservation();
  });

  test('failed FOK, self-trade, post-only cross and insufficient funds leave the original book untouched', () => {
    fund('other', 'BTC', '0.5');
    fund('me', 'BTC', '0.5');
    fund('me', 'USDC', '100');
    exchange.place('other', order('sell', '0.5', '80'));
    exchange.place('me', order('sell', '0.5', '90'));
    const book = exchange.book(pair);
    expect(() => exchange.place('me', order('buy', '1', '85', { timeInForce: 'FOK' }))).toThrow('FOK');
    expect(() => exchange.place('me', order('buy', '1', '100'))).toThrow('STP');
    expect(() => exchange.place('me', order('buy', '1', '80', { postOnly: true }))).toThrow('postOnly');
    expect(() => exchange.place('outsider', order('buy', '1', '100'))).toThrow('Insufficient');
    expect(exchange.book(pair)).toEqual(book);
    expect(exchange.account('me').fills).toEqual([]);
    expect(balance('me', 'USDC')).toBe('100');
    conservation();
  });

  test('atomic rollback after the last ledger leg and after releasing a nested savepoint', () => {
    fund('maker', 'BTC', '1');
    fund('taker', 'USDC', '100');
    const sale = order('sell', '1', '100');
    const buy = order('buy', '1', '100');
    exchange.place('maker', sale);
    db.exec(
      "CREATE TRIGGER abort_fill BEFORE INSERT ON exchange_trades BEGIN SELECT RAISE(ABORT, 'injected fault'); END",
    );
    expect(() => exchange.place('taker', buy)).toThrow('injected fault');
    db.exec('DROP TRIGGER abort_fill');
    expect(() =>
      db.transaction(() => {
        exchange.place('taker', buy);
        throw new Error('outer aborted');
      })(),
    ).toThrow('outer aborted');
    expect(balance('taker', 'USDC')).toBe('100');
    expect(exchange.book(pair).asks).toHaveLength(1);
    expect(exchange.account('taker').orders).toEqual([]);
    expect(exchange.place('taker', buy).status).toBe('filled');
    expect(exchange.book(pair).trades).toHaveLength(1);
    conservation();
  });

  test('separate SQLite writers observe custody reservations, fills and client retries', () => {
    fund('trader', 'USDC', '100');
    fund('maker', 'BTC', '1');
    allow(store, 'trader', 'XLN', 'destination');
    const request = order('buy', '1', '100');
    const second = new Database(path, { strict: true });
    try {
      const peer = new Exchange(second, new Listing(second, true));
      expect(peer.book(pair).bids).toHaveLength(0);
      const first = exchange.place('trader', request);
      expect(peer.place('trader', request)).toEqual(first);
      expect(() => peer.place('trader', { ...request, amount: '2' })).toThrow('clientOrderId');
      expect(() =>
        store.reserveWithdrawal({
          id: 'withdrawal',
          userId: 'trader',
          tokenId: getAsset('USDC').tokenId,
          amountMinor: 1n,
          requestedAmountMinor: 1n,
          feeMinor: 0n,
          targetEntityId: 'destination',
          description: 'test',
          routeJson: '{}',
          commandId: 'id',
          createdAt: Date.now(),
        }),
      ).toThrow('Insufficient custody balance');
      peer.place('maker', order('sell', '1', '100', { clientOrderId: request.clientOrderId }));
      expect(exchange.book(pair).bids).toEqual([]);
      expect(exchange.place('trader', request).status).toBe('filled');
      expect(exchange.account('maker').fills).toHaveLength(1);
      conservation();
    } finally {
      second.close();
    }
  });
});

describe('custody exchange controls', () => {
  test('a rejected or repeated maker batch never displaces live quotes or manual orders', () => {
    fund('maker', 'BTC', '2');
    fund('maker', 'USDC', '200');
    const manual = exchange.place('maker', order('sell', '0.1', '120'));
    const expiry = Date.now() + 60000;
    const batch = [order('buy', '1', '90', { postOnly: true }), order('sell', '1', '110', { postOnly: true })];
    const first = exchange.replaceQuotes('maker', batch, expiry);
    expect(exchange.replaceQuotes('maker', batch, expiry)).toEqual(first);
    expect(exchange.account('maker').held).toEqual({ BTC: '1.1', USDC: '90' });
    const book = exchange.book(pair);
    expect(() =>
      exchange.replaceQuotes(
        'maker',
        [order('buy', '1', '92', { postOnly: true }), order('sell', '2', '110', { postOnly: true })],
        expiry + 1,
      ),
    ).toThrow('Insufficient');
    expect(exchange.book(pair)).toEqual(book);
    const next = exchange.replaceQuotes(
      'maker',
      [order('buy', '1', '91', { postOnly: true }), order('sell', '1', '109', { postOnly: true })],
      expiry + 1,
    );
    expect(exchange.replaceQuotes('maker', batch, expiry).every(q => q.status === 'cancelled')).toBe(true);
    expect(exchange.account('maker').held).toEqual({ BTC: '1.1', USDC: '91' });
    expect(exchange.sweep(expiry)).toBe(0);
    expect(exchange.sweep(expiry + 1)).toBe(2);
    expect(exchange.sweep(expiry + 1)).toBe(0);
    for (const q of next) expect(exchange.cancel('maker', q.id).status).toBe('expired');
    exchange.replaceQuotes('maker', [order('buy', '1', '90', { postOnly: true })], expiry + 2);
    exchange.replaceQuotes('maker', [], 0);
    expect(exchange.book(pair).asks).toEqual([{ price: manual.price, amount: manual.amount }]);
    expect(balance('maker', 'BTC')).toBe('1.9');
    expect(balance('maker', 'USDC')).toBe('200');
    conservation();
  });

  test('overdue makers cannot execute, with no timer or maker process running', () => {
    fund('maker', 'BTC', '1');
    fund('taker', 'USDC', '100');
    const clock = Date.now;
    const at = Date.now() + 60000;
    const request = order('sell', '1', '100', { postOnly: true });
    exchange.place('maker', request, at);
    try {
      Date.now = () => at;
      expect(() => exchange.place('taker', order('buy', '1', '100', { timeInForce: 'FOK' }))).toThrow('FOK');
      expect(exchange.book(pair)).toEqual({ bids: [], asks: [], trades: [] });
      expect(exchange.place('maker', request, at).status).toBe('expired');
      expect(balance('maker', 'BTC')).toBe('1');
      expect(balance('taker', 'USDC')).toBe('100');
      conservation();
    } finally {
      Date.now = clock;
    }
  });

  test('no rounding, scientific notation, invalid parser defaults or off-grid orders', () => {
    fund('trader', 'BTC', '1');
    const sell = order('sell', '0.1', '100');
    for (const patch of [
      { price: '0' },
      { price: '0.001' },
      { amount: '0.00001' },
      { amount: '1e-4' },
      { price: 10 },
      { amount: 0.1 },
      { price: ' 99' },
      { price: '-100' },
      { price: '1.0000000' },
      { market: 'WETH-USDC' },
      { side: 'ask' },
      { timeInForce: 'IOC' },
      { timeInForce: 'FOK', postOnly: true },
      { postOnly: 'false' },
      { clientOrderId: '' },
    ]) {
      expect(() => exchange.place('trader', { ...sell, ...patch } as OrderInput)).toThrow();
    }
    expect(() => exchange.place('trader', sell, Date.now() + 10000)).toThrow('post-only');
    expect(() => exchange.place('trader', { ...sell, postOnly: true }, Date.now())).toThrow('expired');
    expect(exchange.account('trader').orders).toEqual([]);
    expect(balance('trader', 'BTC')).toBe('1');
  });

  test('all configured lot/tick combinations remain exact across different decimal scales', () => {
    for (const { base, quote, id, lot, tick } of MARKETS) {
      const value = (lot * tick) / 10n ** BigInt(base.decimals);
      const amount = units(lot, base);
      const price = units(tick, quote);
      const seller = 'ask-' + id;
      const buyer = 'bid-' + id;
      fund(seller, base.symbol, amount);
      fund(buyer, quote.symbol, units(value, quote));
      exchange.place(seller, order('sell', amount, price, { market: id }));
      exchange.place(buyer, order('buy', amount, price, { market: id, timeInForce: 'FOK' }));
      expect(balance(seller, quote.symbol)).toBe(units(value, quote));
      expect(balance(buyer, base.symbol)).toBe(units(lot - lot / 1000n, base));
      expect(exchange.book(id).asks).toEqual([]);
    }
    conservation();
  });

  test('FIFO persists across multiple book pages and partial fills after restart', () => {
    fund('buyer', 'USDC', '100');
    for (let i = 0; i < 40; i++) {
      fund('m' + i, 'BTC', '0.01');
      exchange.place('m' + i, order('sell', '0.01', '100'));
    }
    exchange.place('buyer', order('buy', '0.215', '100'));
    db.close();
    reopen();
    exchange.place('buyer', order('buy', '0.12', '100'));
    for (let i = 0; i < 40; i++) expect(balance('m' + i, 'USDC')).toBe(i < 33 ? '1' : i === 33 ? '0.5' : '0');
    expect(exchange.book(pair).asks).toEqual([{ price: '100', amount: '0.065' }]);
    conservation();
  });
});

test('an open page reads its history by an index, from one snapshot, while another connection writes', () => {
  const owner = store.openWalletSession('0x' + 'd'.repeat(40), 'reader').userId;
  fund(owner, 'BTC', '1');
  const { id } = exchange.place(owner, order('sell', '0.01', '100'));
  const writer = new Database(path, { strict: true });
  db.run('PRAGMA busy_timeout=0');
  try {
    writer.run('BEGIN IMMEDIATE');
    writer.run("UPDATE balances SET amount_minor='7' WHERE user_id=?", [owner]);
    const read = () => exchange.account(owner).orders.map(row => [row.id, row.status]);
    // A page does not wait for a writer, and what the writer commits meanwhile does not mix into the answer.
    const seen = exchange.snapshot(() => {
      const before = read();
      writer.run('COMMIT');
      // An order that ends now is closed by the next sweep: a write here would lose against the other writer.
      writer.run('UPDATE exchange_orders SET expires_at=1 WHERE id=?', [id]);
      return [before, read()];
    });
    expect(seen).toEqual([[[id, 'open']], [[id, 'open']]]);
    expect(exchange.snapshot(read)).toEqual([[id, 'expired']]);
  } finally {
    writer.close();
  }
  const plans = plansOf(store.db, () => store.getRecentActivity(owner, 24));
  expect(plans.filter(step => /SCAN|TEMP B-TREE/.test(step))).toEqual([]);
  expect(plans.join()).toContain('withdrawals_by_time');
  expect(plans.join()).toContain('deposits_by_time');
});
