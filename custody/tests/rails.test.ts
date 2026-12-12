import { describe, expect, test } from 'bun:test';
import { CustodyStore } from '../store';
import { Rails, SocketNetwork, type Network, type Deposit } from '../bridge/rails';
import { bridgeConfig } from '../bridge/bridge-config';
import { Bridge } from '../bridge/bridge-api';
import { atoms, getAsset } from '../bridge/markets';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sim = bridgeConfig({ BRIDGE_MODE: 'simulation' });
const config = bridgeConfig({ BRIDGE_NATIVE_SOCKET: '/tmp/unused', BRIDGE_NATIVE_ASSETS: 'BTC,XRP' });
const runtime = '0x' + '51'.repeat(20);
const event: Deposit = {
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
const input = { symbol: 'BTC', amount: '0.005', address: 'destination', clientId: 'test-request-1' };
function environment(store = new CustodyStore(':memory:')) {
  let events: Deposit[] = [];
  const network: Network = {
    address: async () => ({ address: event.address, memo: '', confirmations: 2 }),
    poll: async cursor => ({ networks, cursor: cursor + events.length, events }),
    submit: async t => ({ id: t.id, status: 'pending' }),
  };
  const rails = new Rails(store, config, network);
  const { userId: user } = store.openWalletSession(runtime, crypto.randomUUID());
  const available = () => store.getBalanceAmount(user, getAsset('BTC').tokenId);
  const page = async (...items: Deposit[]) => {
    events = items;
    await rails.sync();
  };
  const fund = async () => {
    await page();
    await rails.address(user, 'BTC');
    await page({ ...event, confirmations: 3, finalized: true });
  };
  return { store, user, network, rails, page, available, fund };
}

describe('Native transfer reconciliation', () => {
  test('a wrong asset list or a replacement chain cannot reuse the same custody database', async () => {
    const { store, network, page, rails } = environment();
    await page();
    network.poll = async () => ({ cursor: 0, events: [], networks: { BTC: 'bitcoin-regtest' } });
    await expect(rails.sync()).rejects.toThrow('GATEWAY_ASSET_MISMATCH');
    network.poll = async () => ({ cursor: 0, events: [], networks: { ...networks, BTC: 'changed' } });
    await expect(rails.sync()).rejects.toThrow('GATEWAY_NETWORK_CHANGED');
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
  test('conflicting event aborts the whole cursor page, including earlier credits', async () => {
    const { store, rails, user, page, available } = environment();
    await page();
    await rails.address(user, 'BTC');
    const final = { ...event, confirmations: 2, finalized: true };
    await expect(page(final, { ...final, amount: '0.07' })).rejects.toThrow('DEPOSIT_CONFLICT');
    expect(available()).toBe(0n);
    expect(store.getStateNumber('native_deposits_cursor')).toBe(0);
    expect(rails.available(getAsset('BTC'))).toBeFalse();
    store.close();
  });
  test('mapping includes destination tag and never infers a recipient', async () => {
    const { store, rails, user, network, page } = environment();
    network.address = async () => ({ address: 'rDestination', memo: '123', confirmations: 1 });
    await page();
    await rails.address(user, 'XRP');
    const payment = { ...event, symbol: 'XRP', address: 'rDestination', finalized: true };
    await expect(page(payment)).rejects.toThrow('DEPOSIT_ROUTE_MISSING');
    await page({ ...payment, memo: '123' });
    expect(store.getBalanceAmount(user, getAsset('XRP').tokenId)).toBe(7000n);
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
      expect(() => rails.request(user, 'withdrawal', { ...input, address: event.address })).toThrow('INVALID_DESTINATION');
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
      await expect(a.page()).rejects.toThrow('NO_REPLY');
      expect(a.available()).toBe(200000n);
      a.store.close();
      const b = environment(new CustodyStore(path));
      expect(b.user).toBe(a.user);
      expect(b.rails.request(b.user, 'withdrawal', input)).toEqual(initial);
      b.network.submit = async t => ({ id: t.id, status: 'sent', txId: 'chain-id' });
      await b.page();
      b.network.submit = async t => ({ id: t.id, status: 'rejected' });
      await expect(b.page()).rejects.toThrow('INCONSISTENT_REJECTION');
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
    expect(rails.request(user, 'withdrawal', input).status).toBe('failed');
    store.close();
  });
  test('Unix transport submits the requested cursor over the private channel', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-socket-'));
    const path = join(dir, 'signer.sock');
    const server = Bun.serve({
      unix: path,
      async fetch(req) {
        expect(new URL(req.url).pathname).toBe('/v1/deposits');
        expect(await req.json()).toEqual({ cursor: 3, limit: 100 });
        return Response.json({ networks, cursor: 4, events: [event] });
      },
    });
    try {
      expect(await new SocketNetwork(path).poll(3)).toEqual({ networks, cursor: 4, events: [event] });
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
