import { allow, fundLedger } from './fund-ledger';
import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { Bridge } from '../bridge/bridge-api';
import { Payouts } from '../bridge/payouts';
import { Rails, type Network } from '../bridge/rails';
import { FEE_ACCOUNT } from '../exchange/exchange';
import { reconcile } from '../reconcile';
import { CustodyStore } from '../store';

const input = { symbol: 'BTC', address: 'bcrt1q' + 'a'.repeat(38), amount: '0.0001' };
const txId = 'e'.repeat(64);
const stores: CustodyStore[] = [];
afterEach(() => {
  setSystemTime();
  for (const store of stores.splice(0)) store.close();
});

async function env(reject = false) {
  const store = new CustodyStore(':memory:');
  stores.push(store);
  const config = { mode: 'custody' as const, dbPath: ':memory:', enabled: ['BTC'] };
  const bridge = new Bridge(store, config, 'http://localhost/');
  const opened = { actor: 'test', note: 'open' };
  bridge.listing.change('BTC-USDC', { phase: 'full' }, opened);
  bridge.listing.change('BTC', { withdrawalFee: '0.00001', minWithdrawal: '0.00005' }, opened);
  const requests: Parameters<Network['submit']>[0][] = [];
  const network: Network = {
    async destination(symbol, address) {
      return { valid: symbol === 'BTC' && address === input.address, address, network: 'bitcoin-regtest' };
    },
    async poll(cursor) {
      return { cursor, offline: [], events: [], networks: { BTC: 'bitcoin-regtest' } };
    },
    async address() {
      throw new Error('Payouts never allocate deposit addresses');
    },
    async submit(transfer) {
      requests.push(transfer);
      const { id, status } = transfer;
      if (reject) return { id, status: 'rejected' };
      return { id, status: status === 'reserved' ? 'sent' : 'finalized', txId };
    },
  };
  const rails = new Rails(store, config, network);
  Object.assign(bridge, { rails });
  await rails.sync();
  const payouts = new Payouts(store, bridge);
  const owner = store.openWalletSession('0x' + 'a'.repeat(40), 'buyer').userId;
  const maker = store.openWalletSession('0x' + 'b'.repeat(40), 'maker').userId;
  const other = store.openWalletSession('0x' + 'c'.repeat(40), 'other').userId;
  allow(store, owner, 'BTC', input.address);
  fundLedger(store, owner, 1, 11_000_000n);
  fundLedger(store, owner, 10001, 137n); // Existing BTC must survive the payout.
  fundLedger(store, maker, 10001, 20_000n);
  fundLedger(store, other, 1, 15_000_000n);
  const ask = (price = '50000') =>
    bridge.exchange.place(maker, {
      clientOrderId: crypto.randomUUID(),
      amount: input.amount,
      price,
      market: 'BTC-USDC',
      side: 'sell',
      postOnly: true,
      timeInForce: 'GTC',
    });
  ask();
  const snapshot = () => ({
    accounts: [owner, maker, other].map(user => bridge.dashboard(user)),
    fees: store.getBalances(FEE_ACCOUNT),
    book: bridge.exchange.book('BTC-USDC'),
  });
  return { store, bridge, rails, network, requests, payouts, owner, maker, other, ask, snapshot };
}

test('payout reserves only the purchased net BTC and replays one order and withdrawal through finality', async () => {
  const { store, bridge, rails, requests, payouts, owner, maker, snapshot } = await env();
  const before = snapshot();
  const q = await payouts.quote(owner, input);
  expect(q).toMatchObject({
    ...input,
    status: 'quoted',
    network: 'Bitcoin regtest',
    price: '50000',
    cost: '5',
    maxCost: '5',
    fee: '0.0000001',
    networkFee: '0.00001',
    net: '0.0000899',
  });
  expect(q.expiresAt).toBeGreaterThan(Date.now());
  expect(snapshot()).toEqual(before);
  const reserved = payouts.confirm(owner, q.id);
  expect(reserved).toMatchObject({ status: 'reserved', spent: '5', net: q.net });
  expect(payouts.confirm(owner, q.id)).toEqual(reserved);
  expect(requests).toHaveLength(0);
  expect(rails.list(owner).filter(t => t.direction === 'withdrawal')).toHaveLength(1);
  expect(rails.list(owner).filter(t => t.direction === 'withdrawal')[0]).toMatchObject({
    id: reserved.transferId,
    symbol: 'BTC',
    direction: 'withdrawal',
    address: input.address,
    amount: q.net,
    status: 'reserved',
  });
  expect(store.getBalanceAmount(owner, 10001)).toBe(137n);
  expect(store.getBalanceAmount(owner, 1)).toBe(6_000_000n);
  expect(store.getBalanceAmount(maker, 1)).toBe(5_000_000n);
  expect(store.getBalanceAmount(FEE_ACCOUNT, 10001)).toBe(10n);
  await rails.sync();
  const sent = payouts.status(owner, q.id);
  expect(sent).toMatchObject({ status: 'sent', txId });
  expect(payouts.confirm(owner, q.id)).toEqual(sent);
  await rails.sync();
  const final = payouts.status(owner, q.id);
  expect(final).toMatchObject({
    status: 'finalized',
    txId,
    transferId: reserved.transferId,
    orderId: reserved.orderId,
  });
  expect(payouts.confirm(owner, q.id)).toEqual(final);
  await rails.sync();
  expect(requests.map(t => [t.id, t.status, t.txId])).toEqual([
    [reserved.transferId!, 'reserved', ''],
    [reserved.transferId!, 'sent', txId],
  ]);
  expect(rails.list(owner).filter(t => t.direction === 'withdrawal')).toHaveLength(1);
  const { orders, fills } = bridge.exchange.account(owner);
  expect(orders).toHaveLength(1);
  expect(orders[0]).toMatchObject({ id: reserved.orderId, side: 'buy', timeInForce: 'FOK', status: 'filled' });
  expect(fills).toHaveLength(1);
  expect(fills[0]).toMatchObject({ fee: q.fee, feeAsset: 'BTC', amount: input.amount });
  expect(store.getBalanceAmount(owner, 10001)).toBe(137n);
  expect(reconcile(store.db).payouts).toBe(1);
});

test('a pre-broadcast rejection returns the net BTC exactly once without undoing the fill', async () => {
  const { store, bridge, rails, requests, payouts, owner, maker } = await env(true);
  const q = await payouts.quote(owner, input);
  payouts.confirm(owner, q.id);
  await rails.sync();
  const failed = payouts.status(owner, q.id);
  expect(failed.status).toBe('failed');
  expect(payouts.confirm(owner, q.id)).toEqual(failed);
  await rails.sync();
  expect(requests).toHaveLength(1);
  expect(rails.list(owner).filter(t => t.direction === 'withdrawal')).toHaveLength(1);
  expect(rails.list(owner).filter(t => t.direction === 'withdrawal')[0]).toMatchObject({ status: 'failed', txId: '' });
  expect(bridge.exchange.account(owner).fills).toHaveLength(1);
  expect(store.getBalanceAmount(owner, 10001)).toBe(137n + 9_990n);
  expect(store.getBalanceAmount(owner, 1)).toBe(6_000_000n);
  expect(store.getBalanceAmount(maker, 1)).toBe(5_000_000n);
  expect(store.getBalanceAmount(FEE_ACCOUNT, 10001)).toBe(10n);
  expect(reconcile(store.db).payouts).toBe(1);
});

test('a payout that died after its broadcast keeps its transaction id and still reconciles', async () => {
  const { store, rails, network, payouts, owner } = await env();
  const q = await payouts.quote(owner, input);
  payouts.confirm(owner, q.id);
  await rails.sync();
  network.submit = async ({ id }) => ({ id, status: 'failed', txId });
  await rails.sync();
  expect(payouts.status(owner, q.id)).toMatchObject({ status: 'failed', txId });
  expect(store.getBalanceAmount(owner, 10001)).toBe(137n + 9_990n);
  expect(reconcile(store.db).payouts).toBe(1);
  // A reservation never has one, and a broadcast always does.
  for (const change of ["status='reserved'", "status='sent',txId=''"]) {
    store.db.run(`UPDATE bridge_transfers SET ${change} WHERE direction='withdrawal'`);
    expect(() => reconcile(store.db)).toThrow();
  }
});

test('an invalid gateway destination cannot create a payout', async () => {
  const { payouts, owner, snapshot } = await env();
  const before = snapshot();
  await expect(payouts.quote(owner, { ...input, address: 'bcrt1q' + 'b'.repeat(38) })).rejects.toThrow();
  expect(snapshot()).toEqual(before);
});

test('another funded user cannot inspect or confirm the quote, even after the owner confirms', async () => {
  const { bridge, payouts, owner, other, snapshot } = await env();
  const before = snapshot();
  const q = await payouts.quote(owner, input);
  expect(() => payouts.status(other, q.id)).toThrow();
  expect(() => payouts.confirm(other, q.id)).toThrow();
  expect(snapshot()).toEqual(before);
  payouts.confirm(owner, q.id);
  expect(() => payouts.confirm(other, q.id)).toThrow();
  expect(() => payouts.status(other, q.id)).toThrow();
  expect(bridge.dashboard(other)).toEqual(before.accounts[2]!);
});

test('USDC spent after quoting cannot be sourced from a different account', async () => {
  const { store, payouts, owner, snapshot } = await env();
  const q = await payouts.quote(owner, input);
  store.db.transaction(() => store.moveAvailable(owner, 1, -6_000_001n)).immediate();
  const before = snapshot();
  await expect(payouts.quote(owner, input)).rejects.toThrow();
  expect(() => payouts.confirm(owner, q.id)).toThrow();
  expect(snapshot()).toEqual(before);
});

test('expired quotes cannot reserve funds even with a fresh node poll', async () => {
  const { rails, payouts, owner, snapshot } = await env();
  const q = await payouts.quote(owner, input);
  setSystemTime(q.expiresAt + 1);
  await rails.sync();
  const before = snapshot();
  expect(payouts.status(owner, q.id).status).toBe('expired');
  expect(() => payouts.confirm(owner, q.id)).toThrow();
  expect(snapshot()).toEqual(before);
});

test('losing half the quoted depth leaves no partial fill, fee or withdrawal', async () => {
  const { bridge, payouts, maker, owner, ask, snapshot } = await env();
  const second = ask();
  const q = await payouts.quote(owner, { ...input, amount: '0.0002' });
  bridge.exchange.cancel(maker, second.id);
  const before = snapshot();
  expect(() => payouts.confirm(owner, q.id)).toThrow();
  expect(snapshot()).toEqual(before);
});

test('a better ask reduces actual USDC spend and preserves the quoted BTC payout', async () => {
  const { store, rails, payouts, owner, ask } = await env();
  const q = await payouts.quote(owner, input);
  ask('49000');
  const result = payouts.confirm(owner, q.id);
  expect(result).toMatchObject({ status: 'reserved', spent: '4.9', net: q.net });
  expect(rails.list(owner).filter(t => t.direction === 'withdrawal')[0]?.amount).toBe('0.0000899');
  expect(store.getBalanceAmount(owner, 1)).toBe(6_100_000n);
  expect(store.getBalanceAmount(owner, 10001)).toBe(137n);
  expect(reconcile(store.db).payouts).toBe(1);
});

test('a fill within the price limit but above the quoted cost rolls back both the buy and withdrawal', async () => {
  const { bridge, payouts, maker, owner, ask, snapshot } = await env();
  const cheap = ask('49000');
  const q = await payouts.quote(owner, { ...input, amount: '0.0002' });
  expect(q).toMatchObject({ cost: '9.9', maxCost: '10' });
  bridge.exchange.cancel(maker, cheap.id);
  ask();
  const before = snapshot();
  expect(() => payouts.confirm(owner, q.id)).toThrow();
  expect(snapshot()).toEqual(before);
});

test('a quote lease that expires during confirmation cannot hide the real cost', async () => {
  const { store, bridge, payouts, maker, owner, ask, snapshot } = await env();
  const cheap = ask('49000');
  const q = await payouts.quote(owner, { ...input, amount: '0.0002' });
  bridge.exchange.cancel(maker, cheap.id);
  ask();
  // The buyer is also quoting: its own leased bid frees 0.1 USDC inside the same transaction.
  fundLedger(store, owner, 1, 1_000_000n);
  const bid = {
    market: 'BTC-USDC',
    side: 'buy',
    clientOrderId: 'leased-bid',
    amount: '0.0001',
    price: '1000',
  } as const;
  const lease = Date.now() + 1000;
  bridge.listing.change('BTC-USDC', { minNotional: '0' }, { actor: 'test', note: 'small bid' });
  bridge.exchange.replaceQuotes(owner, [{ ...bid, postOnly: true, timeInForce: 'GTC' }], lease);
  setSystemTime(lease + 1);
  const before = snapshot();
  expect(() => payouts.confirm(owner, q.id)).toThrow('PRICE_CHANGED_REVIEW_AGAIN');
  expect(snapshot()).toEqual(before);
});

test('reconciliation checks every fill and ties the withdrawal destination to the confirmed quote', async () => {
  const { store, payouts, owner, ask } = await env();
  ask('49000');
  const q = await payouts.quote(owner, { ...input, amount: '0.0002' });
  expect(reconcile(store.db).payouts).toBe(0);
  const accepted = payouts.confirm(owner, q.id);
  expect(accepted).toMatchObject({ spent: '9.9', fee: '0.0000002', net: '0.0001898' });
  expect(reconcile(store.db)).toMatchObject({ payouts: 1, trades: 2 });
  store.db.run("UPDATE bridge_transfers SET address='different' WHERE id=?", [accepted.transferId]);
  expect(() => reconcile(store.db)).toThrow('PAYOUT_TRANSFER_MISMATCH');
});

test('a quote that nobody used leaves the ledger a minute after its end, and still answers that it expired', async () => {
  const { store, rails, payouts, owner } = await env();
  const start = Date.now();
  const first = await payouts.quote(owner, input);
  try {
    for (let i = 1; i < 1_000; i++) {
      setSystemTime(start + i * 1_000);
      await rails.sync();
      await payouts.quote(owner, input);
    }
    const { n } = store.db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM payouts').get()!;
    expect(n).toBeLessThanOrEqual(92);
    for (const ask of [() => payouts.status(owner, first.id), () => payouts.confirm(owner, first.id)])
      expect(ask).toThrow('QUOTE_EXPIRED');
    expect(() => payouts.status(owner, 'po_unknown')).toThrow('INVALID_PAYOUT');
  } finally {
    setSystemTime();
  }
});
