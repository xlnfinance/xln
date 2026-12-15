import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { encodeBase58 } from 'ethers';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Rails, type Network } from '../bridge/rails';
import { CustodyStore } from '../store';
import { NodeGateway, type Approve } from './gateway';
import { bitcoin, solana } from './scanners';
import { DEVNET, MAINNET, object, rpcJson, type Rpc } from './rpc';

const db = () => new Database(':memory:', { strict: true });
const btc = 'bcrt1qtesttesttesttesttest';
const sol = encodeBase58(new Uint8Array(32).fill(3));
const sig = (n: number) => encodeBase58(new Uint8Array(64).fill(n));
const hex = (n: number) => n.toString(16).padStart(64, '0');
const disabled: Approve = async () => {
  throw Error('No approver');
};
const call = async (gateway: NodeGateway, method: string, body: object) => {
  const response = await gateway.handle(
    new Request('http://localhost/v1/' + method, { method: 'POST', body: JSON.stringify(body) }),
  );
  return response.json();
};

function fixture() {
  let tip = 100;
  let reorg = false;
  const rpc: Rpc = async (method, params = []) => {
    const h = Number(params[0]);
    switch (method) {
      case 'getblockchaininfo':
        return { chain: 'regtest', initialblockdownload: false, blocks: tip, bestblockhash: hex(tip) };
      case 'validateaddress':
        return { isvalid: true, address: params[0] };
      case 'getblockhash':
        return hex(reorg ? h + 1 : h);
      case 'getblock': {
        const height = parseInt(String(params[0]), 16);
        expect(params[1]).toBe(2);
        const vout = Array.from({ length: 103 }, (_, n) => ({
          n,
          value: '0.00000001',
          scriptPubKey: { address: btc },
        }));
        vout[0]!.value = String(object(rpcJson('{"value":12345678.12345678}'))['value']);
        vout[1]!.value = String(object(rpcJson('{"value":1e-8}'))['value']);
        return {
          height,
          hash: hex(height),
          previousblockhash: hex(height - 1),
          confirmations: tip - height + 1,
          tx: [
            { txid: hex(7), vin: [{ coinbase: 'abc' }], vout },
            { txid: hex(8), vin: [{ txid: hex(1) }], vout },
          ],
        };
      }
      default:
        throw Error(method);
    }
  };
  return {
    nodes: { BTC: { scanner: bitcoin(rpc), pool: [btc] } },
    setTip: (n: number) => {
      tip = n;
    },
    fork: () => {
      reorg = true;
    },
  };
}

describe('node gateway', () => {
  test('regtest block checkpoint + immutable allocation survive restart and journal pagination', async () => {
    const store = db();
    const { nodes, setTip, fork } = fixture();
    const gateway = new NodeGateway(store, nodes, disabled);
    await gateway.prepare();
    const assigned = await call(gateway, 'address', { owner: 'first', symbol: 'BTC' });
    expect(assigned).toEqual({ address: btc, memo: '', confirmations: 6 });
    expect(await gateway.address('first', 'BTC')).toEqual(assigned);
    await expect(gateway.address('second', 'BTC')).rejects.toThrow('POOL_EMPTY');
    setTip(105);
    await gateway.sync();
    expect(gateway.page(0, 100).events).toHaveLength(0);
    setTip(106);
    await gateway.sync();
    const page = gateway.page(0, 100);
    expect(page.events).toHaveLength(100);
    expect(page.events[0]).toMatchObject({
      symbol: 'BTC',
      txId: hex(8),
      index: 0,
      amount: '12345678.12345678',
      confirmations: 6,
      finalized: true,
    });
    expect(page.events[1]!.amount).toBe('0.00000001');
    const restart = new NodeGateway(store, nodes, disabled);
    await restart.prepare();
    expect(await restart.address('first', 'BTC')).toEqual(assigned);
    expect(await call(restart, 'deposits', { cursor: 0, limit: 100 })).toEqual(page);
    const tail = restart.page(page.cursor, 100);
    expect(tail.events.map(row => row.index)).toEqual([100, 101, 102]);
    expect(restart.page(tail.cursor, 100)).toEqual({ networks: { BTC: 'bitcoin-regtest' }, cursor: 103, events: [] });
    expect(() => restart.page(104, 100)).toThrow('UNKNOWN_CURSOR');
    fork();
    await expect(restart.sync()).rejects.toThrow('BTC_CHECKPOINT_CHANGED');
    expect(() => restart.page(0, 100)).toThrow('NODES_OFFLINE');
    store.close();
  });

  test('Rails credits each output once across a durable restart between 100-event pages', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'gateway-'));
    const file = join(folder, 'nodes.db');
    const store = new CustodyStore(':memory:');
    const { nodes, setTip } = fixture();
    let disk = new Database(file, { create: true, strict: true });
    let service = new NodeGateway(disk, nodes, disabled);
    const network: Network = {
      address: (owner, symbol) => call(service, 'address', { owner, symbol }) as ReturnType<Network['address']>,
      poll: cursor => call(service, 'deposits', { cursor, limit: 100 }) as ReturnType<Network['poll']>,
      submit: transfer => call(service, 'withdrawal', transfer) as ReturnType<Network['submit']>,
    };
    try {
      const rails = new Rails(store, { mode: 'custody', enabled: ['BTC'], dbPath: ':memory:' }, network);
      await service.prepare();
      await rails.sync();
      await rails.address('first', 'BTC');
      setTip(106);
      await service.sync();
      await rails.sync();
      expect(store.getBalanceAmount('first', 10001)).toBe(1234567812345678n + 99n);
      disk.close();
      disk = new Database(file, { strict: true });
      service = new NodeGateway(disk, nodes, disabled);
      await service.prepare();
      await rails.sync();
      await rails.sync();
      expect(store.getBalanceAmount('first', 10001)).toBe(1234567812345678n + 102n);
      const payout = { symbol: 'BTC', clientId: 'approval-test', amount: '1' };
      expect(() => rails.request('first', 'withdrawal', { ...payout, address: btc })).toThrow('INVALID_DESTINATION');
      rails.request('first', 'withdrawal', { ...payout, address: 'bcrt1qoutsideoutsideoutside' });
      await rails.sync();
      expect(rails.list('first')[0]?.status).toBe('reserved');
      expect(store.getBalanceAmount('first', 10001)).toBe(1234567812345678n + 102n - 100000000n);
    } finally {
      store.close();
      disk.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test('finalized SOL pages use before, pin the ceiling, and retry missing transactions on restart', async () => {
    const store = db();
    let tip = 100,
      absent = true;
    const seen: string[] = [];
    const entry = (n: number, slot: number, err: unknown = null) => ({
      slot,
      signature: sig(n),
      err,
      confirmationStatus: 'finalized',
    });
    const rpc: Rpc = async (method, params = []) => {
      switch (method) {
        case 'getGenesisHash':
          return DEVNET;
        case 'getSlot':
          return tip;
        case 'getFirstAvailableBlock':
          return 1;
        case 'getSignaturesForAddress': {
          const settings = object(params[1]);
          expect(settings['commitment']).toBe('finalized');
          if (settings['before'] === sig(3)) return [entry(2, 104), entry(1, 100)];
          if (tip === 112) return [entry(5, 112), entry(4, 104)];
          return [entry(4, 104), entry(3, 104, { error: 'fail' })];
        }
        case 'getTransaction': {
          const tx = String(params[0]);
          seen.push(tx);
          if (tx === sig(2) && absent) return null;
          return {
            slot: tx === sig(5) ? 112 : 104,
            transaction: { signatures: [tx], message: { accountKeys: [{ pubkey: sol, writable: true }] } },
            meta: rpcJson('{"err":null,"preBalances":[9007199254740992],"postBalances":[9007199254740993]}'),
          };
        }
        default:
          throw Error(method);
      }
    };
    const nodes = { SOL: { scanner: solana(rpc, DEVNET), pool: [sol] } };
    const first = new NodeGateway(store, nodes, disabled);
    await first.prepare();
    await first.address('first', 'SOL');
    tip = 110;
    await first.sync();
    expect(first.page(0, 100).events[0]).toMatchObject({ txId: sig(4), amount: '0.000000001' });
    tip = 112;
    await expect(first.sync()).rejects.toThrow('EXPECTED_OBJECT');
    absent = false;
    const second = new NodeGateway(store, nodes, disabled);
    await second.prepare();
    await second.sync();
    expect(second.page(0, 100).events.map(row => row.txId)).toEqual([sig(4), sig(2), sig(5)]);
    expect(seen).toEqual([sig(4), sig(2), sig(2), sig(5)]);
    store.close();
  });

  test('wrong genesis, non-regtest BTC, slot rollback and pruning stop receipt publication', async () => {
    expect(() => solana(async () => null, MAINNET)).toThrow('SOL_MAINNET_FORBIDDEN');
    await expect(solana(async () => MAINNET, DEVNET).head()).rejects.toThrow('SOL_GENESIS_CHANGED');
    await expect(bitcoin(async () => ({ chain: 'main' })).head()).rejects.toThrow('BTC_REGTEST_REQUIRED');
    const cursor = { height: 7, before: '', ceiling: 0, anchor: '' };
    const scanner = solana(async () => 12, DEVNET);
    await expect(scanner.scan(sol, cursor, { ...cursor, height: 15 })).rejects.toThrow('SOL_HISTORY_PRUNED');
    await expect(scanner.scan(sol, cursor, { ...cursor, height: 6 })).rejects.toThrow('SOL_SLOT_REGRESSION');
  });

  test('approval retries forward the same intent, fail pending, and latch final results', async () => {
    const store = db();
    const { nodes } = fixture();
    const id = 'tr_' + '1'.repeat(32);
    const body = {
      id,
      direction: 'withdrawal',
      status: 'reserved',
      owner: 'first',
      symbol: 'BTC',
      amount: '1',
      memo: '',
      address: btc,
      txId: '',
    };
    const calls: unknown[] = [];
    const approve: Approve = async intent => {
      calls.push(intent);
      if (calls.length === 1) throw Error('timeout');
      if (calls.length === 2) return { id, status: 'sent', txId: hex(5) };
      if (calls.length === 3) return { id, status: 'rejected' };
      return { id, status: 'finalized', txId: hex(5) };
    };
    const first = new NodeGateway(store, nodes, approve);
    await first.prepare();
    const pending = { id, status: 'pending' };
    expect(await call(first, 'withdrawal', body)).toEqual(pending);
    expect(await call(first, 'withdrawal', { ...body, amount: '2' })).toEqual(pending);
    const second = new NodeGateway(store, nodes, approve);
    await second.prepare();
    expect(await call(second, 'withdrawal', body)).toEqual({ id, status: 'sent', txId: hex(5) });
    const sent = { ...body, status: 'sent', txId: hex(5) };
    expect(await call(second, 'withdrawal', sent)).toEqual(pending);
    for (let i = 0; i < 2; i++)
      expect(await call(second, 'withdrawal', sent)).toEqual({ id, status: 'finalized', txId: hex(5) });
    expect(calls).toHaveLength(4);
    for (const intent of calls) expect(intent).toEqual(calls[0]);
    store.close();
  });
});
