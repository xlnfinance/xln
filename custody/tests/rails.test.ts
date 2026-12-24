import { allow } from './fund-ledger';
import { describe, expect, test } from 'bun:test';
import { CustodyStore } from '../store';
import { Exchange } from '../exchange/exchange';
import { FEE_ACCOUNT } from '../exchange/exchange-model';
import { Rails, SocketNetwork, type Network, type Deposit } from '../bridge/rails';

/** The gateway names the test user as the holder of the address, unless a case says otherwise. */
type Payment = Omit<Deposit, 'owner'> & { owner?: string };
import { bridgeConfig } from '../bridge/bridge-config';
import { Bridge } from '../bridge/bridge-api';
import { reconcile } from '../reconcile';
import { recordReserveTransfer } from '../onchain/ledger';
import { reserveDepositFixture } from '../onchain/attribution.fixture';
import { operate } from '../operator';
import { atoms, getAsset } from '../bridge/markets';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sim = bridgeConfig({ BRIDGE_MODE: 'simulation' });
const config = bridgeConfig({ BRIDGE_NATIVE_SOCKET: '/tmp/unused', BRIDGE_NATIVE_ASSETS: 'BTC,XRP' });
const runtime = '0x' + '51'.repeat(20);
const event: Payment = {
  symbol: 'BTC',
  address: 'regtest_address',
  memo: '',
  amount: '0.007',
  txId: 'a'.repeat(64),
  index: 0,
  confirmations: 1,
  finalized: false,
};
const networks = { BTC: 'bitcoin-regtest', XRP: 'xrpl-test' };
const input = { symbol: 'BTC', amount: '0.005', fee: '0.00005', address: 'destination', clientId: 'test-request-1' };
function environment(store = new CustodyStore(':memory:')) {
  let events: Deposit[] = [];
  const offline: string[] = [];
  const network: Network = {
    address: async () => ({ address: event.address, memo: '', confirmations: 2 }),
    poll: async cursor => ({ networks, offline, cursor: cursor + events.length, events }),
    submit: async t => ({ id: t.id, status: 'pending' }),
  };
  const rails = new Rails(store, config, network);
  const { userId: user } = store.openWalletSession(runtime, crypto.randomUUID());
  for (const address of [input.address, 'another', event.address, 'invalid']) allow(store, user, 'BTC', address);
  const available = () => store.getBalanceAmount(user, getAsset('BTC').tokenId);
  const page = async (...items: Payment[]) => {
    events = items.map(item => ({ owner: user, ...item }));
    await rails.sync();
  };
  const fund = async () => {
    await page();
    await rails.address(user, 'BTC');
    await page({ ...event, confirmations: 3, finalized: true });
  };
  return { store, user, network, rails, page, available, fund, offline };
}

describe('Native transfer reconciliation', () => {
  test('a wrong asset list or a replacement chain cannot reuse the same custody database', async () => {
    const { store, network, page, rails } = environment();
    await page();
    network.poll = async () => ({ cursor: 0, offline: [], events: [], networks: { BTC: 'bitcoin-regtest' } });
    await expect(rails.sync()).rejects.toThrow('GATEWAY_ASSET_MISMATCH');
    network.poll = async () => ({ cursor: 0, offline: [], events: [], networks: { ...networks, BTC: 'changed' } });
    await expect(rails.sync()).rejects.toThrow('LEDGER_BOUND_ELSEWHERE');
    expect(rails.available(getAsset('BTC'))).toBeFalse();
    store.close();
  });
  test('offline rails fail closed, deposits wait for finality and count outputs separately', async () => {
    const { store, rails, page, user, available } = environment();
    await expect(rails.address(user, 'BTC')).rejects.toThrow('NATIVE_NETWORK_DISABLED');
    await page();
    await rails.address(user, 'BTC');
    await page(event, { ...event, confirmations: 8 }, { ...event, finalized: true });
    expect(available()).toBe(0n);
    expect(rails.list(user)[0]?.status).toBe('confirming');
    const final = { ...event, confirmations: 2, finalized: true };
    await page(final, final, { ...final, index: 1 });
    await page(final);
    expect(available()).toBe(1400000n);
    expect(rails.list(user)).toHaveLength(2);
    store.close();
  });
  test('a contradicting event stops only its own asset, and the rest of the page is kept', async () => {
    const { store, rails, user, network, page, available } = environment();
    await page();
    await rails.address(user, 'BTC');
    network.address = async () => ({ address: 'rDestination', memo: '123', confirmations: 1 });
    await rails.address(user, 'XRP');
    const final = { ...event, confirmations: 2, finalized: true };
    const xrp = { ...final, symbol: 'XRP', address: 'rDestination', memo: '123', amount: '5' };
    await page(final, { ...final, amount: '0.07' }, xrp);
    expect(store.getStateNumber('native_deposits_cursor')).toBe(3);
    expect(store.getBalanceAmount(user, getAsset('XRP').tokenId)).toBe(5_000_000n);
    expect(rails.unmatched()).toHaveLength(1);
    expect(rails.listing.asset(getAsset('BTC'))).toMatchObject({ deposits: false, withdrawals: false });
    expect(rails.listing.asset(getAsset('XRP'))).toMatchObject({ deposits: true, withdrawals: true });
    expect(rails.waiting()).toEqual({ unassignedReceipts: 1, heldDeposits: 1, withdrawalsInReview: 0 });
    // The first, uncontested amount waits for the operator instead of being credited or lost.
    expect(available()).toBe(0n);
    rails.listing.change('BTC', { deposits: true }, { actor: 'operator', note: 'checked on chain' });
    await page();
    expect(available()).toBe(700000n);
    store.close();
  });
  test('a payment with a wrong memo waits for the operator and blocks nobody', async () => {
    const { store, rails, user, network, page } = environment();
    const balance = () => store.getBalanceAmount(user, getAsset('XRP').tokenId);
    network.address = async () => ({ address: 'rDestination', memo: '123', confirmations: 1 });
    await page();
    await rails.address(user, 'XRP');
    const payment = { ...event, symbol: 'XRP', address: 'rDestination', amount: '5', finalized: true };
    await page({ ...payment, memo: '999' }, { ...payment, memo: '123', index: 1 }, { ...payment, memo: '999' });
    expect(balance()).toBe(5_000_000n);
    expect(rails.listing.asset(getAsset('XRP')).deposits).toBeTrue();
    const [lost, ...rest] = rails.unmatched();
    expect(rest).toHaveLength(0);
    expect(lost?.reason).toBe('DEPOSIT_ROUTE_MISSING');
    expect(() => rails.assign(lost!.id, 'nobody')).toThrow('UNKNOWN_OWNER');
    rails.assign(lost!.id, user);
    expect(() => rails.assign(lost!.id, user)).toThrow('UNKNOWN_DEPOSIT');
    await page();
    await page({ ...payment, memo: '999' });
    expect(balance()).toBe(10_000_000n);
    store.close();
  });
  test('nothing a stranger writes into a payment stops its asset, and the operator can assign it', async () => {
    const { store, rails, user, network, page } = environment();
    new Exchange(store.db, rails.listing);
    const balance = () => store.getBalanceAmount(user, getAsset('XRP').tokenId);
    network.address = async () => ({ address: 'rDestination', memo: '123', confirmations: 1 });
    await page();
    await rails.address(user, 'XRP');
    const payment = { ...event, symbol: 'XRP', address: 'rDestination', amount: '5', finalized: true };
    const memos = ['memo 123', ' 123', '\u00fc\u4e2d', '\u0000\ud800', 'x'.repeat(5000)];
    const odd = memos.map((memo, index) => ({ ...payment, owner: '', memo, index }));
    // Some networks carry transfers of nothing. There is nothing to credit and nothing to assign.
    await page(...odd, { ...payment, memo: '123', index: 8, amount: '0' }, { ...payment, memo: '123', index: 9 });
    expect(rails.listing.asset(getAsset('XRP'))).toMatchObject({ deposits: true, withdrawals: true });
    expect(balance()).toBe(5_000_000n);
    const waiting = rails.unmatched();
    expect(waiting.map(row => row.reason)).toEqual(memos.map(() => 'DEPOSIT_ROUTE_MISSING'));
    expect(reconcile(store.db).assets['XRP']).toMatchObject({ unassignedDeposits: '25', deposits: '5' });
    for (const { id } of waiting) rails.assign(id, user);
    await page();
    expect(balance()).toBe(30_000_000n);
    expect(rails.unmatched()).toHaveLength(0);
    store.close();
  });
  test('an operator cannot overrule the gateway, shorten finality or take a payment to a foreign address', async () => {
    const { store, rails, user, network, page, available } = environment();
    const { userId: other } = store.openWalletSession('0x' + '52'.repeat(20), 'other');
    const owned = { ...event, confirmations: 2, finalized: true };
    const early = { ...owned, index: 1, owner: '', memo: 'typo', confirmations: 1 };
    await page(owned, early, { ...owned, index: 2, owner: '', address: 'elsewhere' });
    const [proven, young, foreign] = rails.unmatched().map(row => row.id);
    // The gateway gave this address to the user. Only the record here was lost in a crash.
    expect(() => rails.assign(proven!, other)).toThrow('DEPOSIT_HAS_OWNER');
    await rails.address(user, 'BTC');
    expect(() => rails.assign(young!, other)).toThrow('DEPOSIT_NOT_FINAL');
    expect(() => rails.assign(foreign!, other)).toThrow('DEPOSIT_ADDRESS_UNKNOWN');
    expect(rails.unmatched().map(row => row.id)).toEqual([young!, foreign!]);
    network.address = async () => ({ address: 'unused', memo: '', confirmations: 2 });
    await page({ ...early, confirmations: 2 });
    rails.assign(young!, other);
    await page();
    expect([available(), store.getBalanceAmount(other, getAsset('BTC').tokenId)]).toEqual([700000n, 700000n]);
    store.close();
  });
  test('a deposit that arrives before its address is recorded here is credited once', async () => {
    const { store, rails, user, page, available } = environment();
    await page();
    const final = { ...event, confirmations: 2, finalized: true };
    await page(final);
    expect(available()).toBe(0n);
    await rails.address(user, 'BTC');
    expect(rails.unmatched()).toHaveLength(0);
    await page(final);
    await page(final);
    expect(available()).toBe(700000n);
    store.close();
  });
  test('a payment older than its address goes to the operator, not to the later holder of the address', async () => {
    const { store, rails, user, page, available } = environment();
    new Exchange(store.db, rails.listing);
    await page();
    const stray = { ...event, owner: '', confirmations: 2, finalized: true };
    await page(stray);
    await rails.address(user, 'BTC');
    // Neither the new route, nor a repeated notice, nor a fresh one makes it the holder's money.
    await page(stray, { ...stray, index: 1 });
    expect(available()).toBe(0n);
    expect(rails.unmatched().map(row => row.reason)).toEqual(['DEPOSIT_BEFORE_ROUTE', 'DEPOSIT_BEFORE_ROUTE']);
    expect(reconcile(store.db).assets['BTC']).toMatchObject({ unassignedDeposits: '0.014', deposits: '0' });
    expect(rails.listing.asset(getAsset('BTC')).deposits).toBeTrue();
    const { userId: payer } = store.openWalletSession('0x' + '52'.repeat(20), 'payer');
    rails.assign(rails.unmatched()[0]!.id, payer);
    await page(stray);
    expect(store.getBalanceAmount(payer, getAsset('BTC').tokenId)).toBe(700000n);
    expect(available()).toBe(0n);
    expect(reconcile(store.db).assets['BTC']).toMatchObject({ unassignedDeposits: '0.007', deposits: '0.007' });
    store.close();
  });
  test('an asset reported offline accepts nothing new from that page on', async () => {
    const { store, rails, user, page, offline, fund, available } = environment();
    await fund();
    expect(rails.available(getAsset('BTC'))).toBeTrue();
    offline.push('BTC');
    await page();
    expect(rails.available(getAsset('BTC'))).toBeFalse();
    expect(() => rails.request(user, 'withdrawal', input)).toThrow('NATIVE_NETWORK_DISABLED');
    expect(available()).toBe(700000n);
    store.close();
  });
  test('a dead node stops its own asset only', async () => {
    const { store, rails, user, network, page, offline, fund } = environment();
    await fund();
    rails.request(user, 'withdrawal', input);
    const sent: string[] = [];
    network.submit = async t => {
      sent.push(t.symbol);
      return { id: t.id, status: 'pending' };
    };
    offline.push('XRP');
    const now = Date.now;
    try {
      Date.now = () => now() + 60_000;
      await page();
      expect(rails.available(getAsset('BTC'))).toBeTrue();
      expect(rails.available(getAsset('XRP'))).toBeFalse();
      expect(sent).toEqual(['BTC']);
      await expect(rails.address(user, 'XRP')).rejects.toThrow('NATIVE_NETWORK_DISABLED');
    } finally {
      Date.now = now;
    }
    store.close();
  });
  test('a deposit below the minimum waits, and is credited when the operator lowers it', async () => {
    const { store, rails, user, page, available } = environment();
    await page();
    await rails.address(user, 'BTC');
    const dust = { ...event, amount: '0.00001', confirmations: 2, finalized: true };
    await page(dust);
    expect(available()).toBe(0n);
    expect(rails.list(user)[0]?.status).toBe('held');
    rails.listing.change('BTC', { minDeposit: '0.00001' }, { actor: 'operator', note: 'lower minimum' });
    await page();
    await page();
    expect(available()).toBe(1000n);
    store.close();
  });
  test('a new asset may join an existing ledger, and an old one may not move to another chain', async () => {
    const first = environment();
    await first.page();
    const wider = { ...config, enabled: ['BTC', 'XRP', 'LTC'] };
    const page = (more: object) => ({ cursor: 0, offline: [], events: [], networks: { ...networks, ...more } });
    first.network.poll = async () => page({ LTC: 'litecoin-test' });
    await new Rails(first.store, wider, first.network).sync();
    first.network.poll = async () => page({ LTC: 'litecoin-main' });
    await expect(new Rails(first.store, wider, first.network).sync()).rejects.toThrow('LEDGER_BOUND_ELSEWHERE');
    first.store.close();
  });
  test('switching one asset off here leaves the others online with the same gateway', async () => {
    const { store, user, network, page, available, rails } = environment();
    await page();
    await rails.address(user, 'BTC');
    const narrow = new Rails(store, { ...config, enabled: ['BTC'] }, network);
    const final = { ...event, owner: user, confirmations: 2, finalized: true };
    const events = [final, { ...final, symbol: 'XRP', address: 'rDestination', amount: '5' }];
    network.poll = async cursor => ({ networks, offline: [], cursor: cursor + 2, events });
    await narrow.sync();
    expect([narrow.available(getAsset('BTC')), narrow.available(getAsset('XRP'))]).toEqual([true, false]);
    expect(available()).toBe(700000n);
    expect(narrow.unmatched().map(row => row.reason)).toEqual(['NATIVE_NETWORK_DISABLED']);
    store.close();
  });
  test('validates new external destinations before reserving funds and preserves receipt retries', async () => {
    const { store, user, network, rails, fund, available } = environment();
    try {
      await fund();
      const before = available();
      network.destination = async (_, address) => ({ valid: address !== 'invalid', address, network: networks.BTC });
      for (const address of [event.address, 'invalid']) {
        await expect(rails.withdraw(user, { ...input, address })).rejects.toThrow('INVALID_DESTINATION');
      }
      expect(() => rails.request(user, 'withdrawal', { ...input, address: event.address })).toThrow(
        'INVALID_DESTINATION',
      );
      expect(available()).toBe(before);
      const receipt = await rails.withdraw(user, input);
      expect(receipt.status).toBe('reserved');
      delete network.destination;
      expect(await rails.withdraw(user, input)).toEqual(receipt);
      expect(available()).toBe(before - 500000n);
    } finally {
      store.close();
    }
  });
  test('timeouts and restarts keep the original reservation, broadcast cannot be refunded', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-test-'));
    const path = join(dir, 'db');
    try {
      const a = environment(new CustodyStore(path));
      await a.fund();
      const initial = a.rails.request(a.user, 'withdrawal', input);
      a.network.submit = async () => {
        throw new Error('NO_REPLY');
      };
      await a.page();
      const issue = () =>
        b.store.db.query<{ issue: string }, [string]>('SELECT issue FROM bridge_transfers WHERE id=?').get(initial.id);
      expect(a.available()).toBe(200000n);
      a.store.close();
      const b = environment(new CustodyStore(path));
      expect(b.user).toBe(a.user);
      expect(b.rails.request(b.user, 'withdrawal', input)).toEqual(initial);
      b.network.submit = async t => ({ id: t.id, status: 'sent', txId: 'chain-id' });
      await b.page();
      expect(issue()).toEqual({ issue: '' });
      b.network.submit = async t => ({ id: t.id, status: 'rejected' });
      await b.page();
      expect(issue()).toEqual({ issue: 'INCONSISTENT_REJECTION' });
      expect(b.rails.listing.asset(getAsset('BTC')).withdrawals).toBeFalse();
      // The pause releases nothing new, yet the payment already broadcast is followed to its end.
      b.network.submit = async t => ({ id: t.id, status: 'finalized', txId: 'chain-id' });
      await b.page();
      expect(b.rails.request(b.user, 'withdrawal', input).status).toBe('finalized');
      expect(b.available()).toBe(200000n);
      b.store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test('a definitive refusal before broadcast releases exactly once', async () => {
    const { store, rails, user, network, page, available, fund } = environment();
    await fund();
    rails.request(user, 'withdrawal', input);
    expect(() => rails.request(user, 'withdrawal', { ...input, address: 'another' })).toThrow('TRANSFER_ID_CONFLICT');
    expect(() => rails.request(user, 'withdrawal', { ...input, clientId: 'a-second-withdrawal' })).toThrow(
      'INSUFFICIENT_BALANCE',
    );
    network.submit = async t => ({ id: t.id, status: 'rejected' });
    await page();
    await page();
    expect(available()).toBe(700000n);
    expect(store.getBalanceAmount(FEE_ACCOUNT, getAsset('BTC').tokenId)).toBe(0n);
    expect(rails.request(user, 'withdrawal', input).status).toBe('failed');
    store.close();
  });
  test('the recipient gets the amount minus the approved fee, and the exchange earns it only at finality', async () => {
    const { store, rails, user, network, page, available, fund } = environment();
    const earned = () => store.getBalanceAmount(FEE_ACCOUNT, getAsset('BTC').tokenId);
    await fund();
    expect(() => rails.request(user, 'withdrawal', { ...input, fee: '0.00001' })).toThrow('FEE_CHANGED_REVIEW_AGAIN');
    expect(() => rails.request(user, 'withdrawal', { ...input, amount: '0.00006' })).toThrow(
      'BELOW_MINIMUM_WITHDRAWAL',
    );
    expect(rails.request(user, 'withdrawal', input)).toMatchObject({ amount: '0.00495', fee: '0.00005' });
    const asked: string[] = [];
    network.submit = async t => {
      asked.push(t.amount);
      return { id: t.id, status: 'sent', txId: 'chain-id' };
    };
    await page();
    expect([available(), earned()]).toEqual([200000n, 0n]);
    network.submit = async t => ({ id: t.id, status: 'finalized', txId: 'chain-id' });
    await page();
    await page();
    expect([available(), earned()]).toEqual([200000n, 5000n]);
    expect(asked).toEqual(['0.00495']);
    store.close();
  });
  test('a paused asset still learns the fate of a payment whose reply was lost, without releasing a new one', async () => {
    const { store, rails, user, network, page, fund, available } = environment();
    await fund();
    rails.request(user, 'withdrawal', input);
    network.submit = async () => {
      throw new Error('reply lost');
    };
    await page();
    rails.request(user, 'withdrawal', { ...input, clientId: 'test-request-2', amount: '0.001' });
    rails.listing.change('BTC', { withdrawals: false }, { actor: 'operator', note: 'incident' });
    const asked: unknown[] = [];
    network.submit = async t => {
      asked.push([t.amount, t.release]);
      return { id: t.id, status: 'failed', txId: 'chain-id' };
    };
    await page();
    await page();
    // The broadcast payment can never execute, so its whole debit returns once. The second one never left.
    expect(asked).toEqual([['0.00495', false]]);
    expect(rails.list(user).map(t => t.status)).toEqual(['reserved', 'failed', 'finalized']);
    expect(available()).toBe(600000n);
    store.close();
  });
  test('deposits wait while their chain is in doubt or their asset is switched off here', async () => {
    const { store, rails, user, network, page, available, offline } = environment();
    await page();
    await rails.address(user, 'BTC');
    const final = { ...event, confirmations: 3, finalized: true };
    offline.push('BTC');
    await page(final);
    expect([available(), rails.list(user)[0]?.status]).toEqual([0n, 'held']);
    const narrow = new Rails(store, { ...config, enabled: ['XRP'] }, network);
    network.poll = async cursor => ({
      networks: { XRP: networks.XRP },
      offline: [],
      cursor: cursor + 1,
      events: [{ ...final, owner: user, index: 1 }],
    });
    await narrow.sync();
    expect(available()).toBe(0n);
    expect(narrow.listing.asset(getAsset('BTC')).deposits).toBeTrue();
    network.poll = async cursor => ({ networks, offline: [], cursor, events: [] });
    await new Rails(store, config, network).sync();
    expect(available()).toBe(1400000n);
    store.close();
  });
  test('deposits below the minimum are not written again on every poll, and hold back no later one', async () => {
    const { store, rails, user, page, available } = environment();
    const operator = { actor: 'operator', note: 'minimum' };
    const paid = (amount: string, index: number) => ({ ...event, amount, index, confirmations: 3, finalized: true });
    const changes = () => store.db.query<{ n: number }, []>('SELECT total_changes() AS n').get()!.n;
    await page();
    await rails.address(user, 'BTC');
    rails.listing.change('BTC', { minDeposit: '0.01' }, operator);
    const dust = Array.from({ length: 200 }, (_, index) => paid(index % 2 ? '0.0099' : '0.00999999', index));
    await page(...dust.slice(0, 100));
    await page(...dust.slice(100));
    await page();
    const before = changes();
    for (let poll = 0; poll < 100; poll++) await rails.sync();
    // The cursor and the time of the last poll are the only rows that a poll writes.
    expect(changes() - before).toBeLessThanOrEqual(200);
    await page(paid('0.01', 300), paid('10', 301), paid('0.009', 302));
    expect(available()).toBe(1_001_000_000n);
    // A lower minimum credits what waited, each amount by its value and not by its length.
    rails.listing.change('BTC', { minDeposit: '0.0099' }, operator);
    await page();
    expect(available()).toBe(1_001_000_000n + 100n * 990_000n + 100n * 999_999n);
    expect(rails.waiting().heldDeposits).toBe(1);
    store.close();
  });
  test('a paused or capped asset releases no new withdrawal, and everything waiting resumes later', async () => {
    const { store, rails, user, network, page, fund } = environment();
    const operator = { actor: 'operator', note: 'node upgrade' };
    await fund();
    rails.request(user, 'withdrawal', { ...input, amount: '0.003' });
    rails.listing.change('BTC', { withdrawals: false }, operator);
    let asked = 0;
    network.submit = async t => {
      asked++;
      return { id: t.id, status: 'finalized', txId: 'chain-id' };
    };
    await page();
    expect(asked).toBe(0);
    const more = { ...input, amount: '0.003', clientId: 'test-request-2' };
    expect(() => rails.request(user, 'withdrawal', more)).toThrow('WITHDRAWALS_PAUSED');
    rails.listing.change('BTC', { withdrawals: true, dailyWithdrawal: '0.005' }, operator);
    expect(() => rails.request(user, 'withdrawal', more)).toThrow('DAILY_WITHDRAWAL_LIMIT');
    await page();
    expect(asked).toBe(1);
    store.close();
  });
  test('Unix transport submits the requested cursor over the private channel', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-socket-'));
    const path = join(dir, 'signer.sock');
    const answer = { networks, offline: [], cursor: 4, events: [{ ...event, owner: 'first' }] };
    const server = Bun.serve({
      unix: path,
      async fetch(req) {
        expect(new URL(req.url).pathname).toBe('/v1/deposits');
        expect(await req.json()).toEqual({ cursor: 3, limit: 100 });
        return Response.json(answer);
      },
    });
    try {
      expect(await new SocketNetwork(path).poll(3)).toEqual(answer);
    } finally {
      await server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
describe('Bridge modes', () => {
  test('no test deposits or XLN assets on the native route, even with positive balances', async () => {
    const { store, rails, user, fund } = environment();
    await fund();
    expect(() => rails.request(user, 'deposit', input)).toThrow('SIMULATION_DISABLED');
    expect(() => rails.request(user, 'withdrawal', { ...input, symbol: 'USDC' })).toThrow('NATIVE_NETWORK_DISABLED');
    expect(() => store.bindMode('simulation')).toThrow('MODE_MISMATCH');
    store.close();
  });
  test('test database, wallet owners and idempotency are independent of login tokens', () => {
    const store = new CustodyStore(':memory:');
    const bridge = new Bridge(store, sim, 'http://localhost:5183/ui/');
    const { userId: user } = store.openWalletSession(runtime, 'old');
    const deposit = { ...input, amount: '0.01' };
    bridge.rails.request(user, 'deposit', deposit);
    store.deleteSession('old');
    expect(store.userExists(user)).toBeTrue();
    const second = store.openWalletSession(runtime, 'new');
    expect(second.userId).toBe(user);
    bridge.rails.request(user, 'deposit', deposit);
    expect(bridge.dashboard(user).portfolio.find(a => a.symbol === 'BTC')?.available).toBe('0.01');
    expect(bridge.catalog().markets).toHaveLength(36);
    expect(bridge.catalog().markets.every(m => !['WETH', 'USDC', 'USDT'].includes(m.base))).toBeTrue();
    expect(() => bridge.rails.request(user, 'withdrawal', input)).toThrow('TEST_DESTINATION_REQUIRED');
    expect(() => store.bindMode('custody')).toThrow('MODE_MISMATCH');
    store.close();
  });
  test('unlabelled existing accounts cannot be adopted by simulation', () => {
    const store = new CustodyStore(':memory:');
    store.createSession('prior', 'prior-account');
    expect(() => store.bindMode('simulation')).toThrow('NOT_EMPTY');
    expect(() => bridgeConfig({ BRIDGE_MODE: 'simulation', BRIDGE_NATIVE_SOCKET: '/tmp/socket' })).toThrow('ISOLATED');
    expect(atoms('0.000000000000000000000001', getAsset('NEAR'))).toEqual(1n);
    store.close();
  });
});

test('the operator assigns every deposit that `unmatched` lists, an untagged on-chain one included', async () => {
  const store = new CustodyStore(':memory:');
  const network: Network = {
    address: async () => ({ address: 'a', memo: '', confirmations: 2 }),
    poll: async cursor => ({ networks: {}, offline: [], cursor, events: [] }),
    submit: async transfer => ({ id: transfer.id, status: 'pending' }),
  };
  const rails = new Rails(store, bridgeConfig({ BRIDGE_NATIVE_SOCKET: '/tmp/unused', BRIDGE_NATIVE_ASSETS: 'BTC' }), network);
  const { userId } = store.openWalletSession('0x' + '51'.repeat(20), 'token');
  const { transfer } = await reserveDepositFixture(userId, 'r2r');
  recordReserveTransfer(store, transfer);

  const [listed] = operate(rails, ['unmatched']) as { id: string }[];
  operate(rails, ['assign', listed!.id, userId]);

  expect(store.getBalanceAmount(userId, transfer.tokenId)).toBe(transfer.amountMinor);
  expect(operate(rails, ['unmatched'])).toEqual([]);
});
