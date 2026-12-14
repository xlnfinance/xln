import { expect, test } from 'bun:test';
import { toQuantity, ZeroHash } from 'ethers';
import { safeStringify } from '../../../../../protocol/serialization';
import {
  RPC_RECEIPT_BATCH_METHOD,
  RPC_RECEIPT_SETTLE_METHOD,
} from '../../../../../jurisdiction/adapter/rpc/watcher/rpc-watcher-block-range';
import { positions, stand, verify } from './stand';

const call = async (url: string, auth: string | null, method: string, params: unknown[]) => {
  const headers = new Headers({ 'content-type': 'application/json' });
  if (auth) headers.set('x-xln-watcher', auth);
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: safeStringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return response.json();
};

test('concurrent reads share by chain, height and hash, with independent cancellation and confirmation', async () => {
  const s = await stand();
  const gate = Promise.withResolvers<void>();
  try {
    const gateway = await s.launch();
    const pairs = await Promise.all(s.lanes.map(positions));
    const controllers = s.lanes.map(() => new AbortController());
    const waiting = s.lanes.map((lane, i) => {
      const first = pairs[i]![0]!;
      lane.upstream.state.delay = () => gate.promise;
      return verify(lane, 'hub', first.height, first.height, { signal: controllers[i]!.signal });
    });
    const cancelled = Promise.allSettled(waiting);
    await gateway.wait('upstream', 2);
    const active = s.lanes.map((lane, i) => {
      const first = pairs[i]![0]!;
      return verify(lane, 'mm', first.height, first.height);
    });
    await gateway.wait('shared', 2);
    const conflicts = Promise.allSettled(
      s.lanes.map((lane, i) =>
        lane.batch('user').openRange!().batch.read([{ height: pairs[i]![0]!.height, blockHash: ZeroHash }]),
      ),
    );
    await gateway.wait('upstream', 4);
    controllers.forEach(c => c.abort());
    expect((await cancelled).map(r => r.status)).toEqual(['rejected', 'rejected']);
    gate.resolve();
    expect((await conflicts).map(r => r.status)).toEqual(['rejected', 'rejected']);
    for (const range of await Promise.all(active)) expect(range.logs.length).toBeGreaterThan(0);
    for (const lane of s.lanes) expect(lane.receipts()).toHaveLength(2);
    // A later conflicting request can suppress storage, never the surviving read.
    expect(gateway.events('completed')).toHaveLength(0);
    for (const [i, lane] of s.lanes.entries()) {
      const hold = Promise.withResolvers<void>();
      lane.upstream.state.delay = () => hold.promise;
      const abort = new AbortController();
      const { height } = pairs[i]![0]!;
      const first = Promise.allSettled([verify(lane, 'hub', height, height, { signal: abort.signal })]);
      const second = verify(lane, 'user', height, height);
      try {
        await gateway.wait('shared', 3 + i);
        abort.abort();
        expect((await first)[0]!.status).toBe('rejected');
      } finally {
        hold.resolve();
      }
      expect((await second).logs.length).toBeGreaterThan(0);
      await gateway.wait('completed', i + 1);
      expect(lane.receipts()).toHaveLength(3);
      await verify(lane, 'mm', height, height);
      expect(lane.receipts()).toHaveLength(3);
    }
  } finally {
    gate.resolve();
    await s.close();
  }
}, 30_000);

test('IDs bind the response, requesting watcher and Gateway instance with bounded expiry and idempotent repeats', async () => {
  const s = await stand();
  try {
    let gateway = await s.launch({ POC_RECEIPT_PENDING_MS: '400', POC_RECEIPT_PENDING_IDS: '1' });
    const lane = s.lanes[0]!;
    const block = (await positions(lane))[0]!;
    const url = lane.chain.rpc;
    const scope = crypto.randomUUID();
    const auth = s.token('hub') + '.' + scope;
    const read = async () => {
      const response = await call(url, auth, RPC_RECEIPT_BATCH_METHOD, [[block]]);
      expect(response.result[1]).toHaveLength(1);
      return response.result[1][0];
    };
    const settle = (id: string, action = 'confirm', caller: string | null = auth, target = url) =>
      call(target, caller, RPC_RECEIPT_SETTLE_METHOD, [action, [id]]);
    const expired = await read();
    await gateway.wait('skipped');
    expect(gateway.events('skipped')[0]).toMatchObject({ reason: 'expired', identifiers: 0, bytes: 0 });
    const cancelled = await read();
    for (const other of [null, s.token('mm') + '.' + scope, s.token('hub') + '.' + crypto.randomUUID()])
      expect((await settle(cancelled, 'confirm', other)).error).toBeDefined();
    for (const other of [
      s.lanes[1]!.chain.rpc,
      url.replace('/rpc', '/current/rpc'),
      url.replace('/rpc', '/history/rpc'),
    ])
      expect((await settle(cancelled, 'confirm', auth, other)).error).toBeDefined();
    expect((await settle(cancelled, 'cancel')).result).toEqual([0, 1]);
    expect(gateway.events('cancel')[0]).toMatchObject({ bytes: 0, identifiers: 0 });
    const previous = await read();
    const excess = await call(url, auth, RPC_RECEIPT_BATCH_METHOD, [[(await positions(lane))[1]!]]);
    expect(excess.result[1]).toHaveLength(0);
    expect(gateway.events('skipped').at(-1)).toMatchObject({ reason: 'identifiers', identifiers: 1 });
    await gateway.stop();
    expect(gateway.events('shutdown')[0]).toMatchObject({ bytes: 0, identifiers: 0 });
    gateway = await s.launch();
    const stale = await read();
    const current = await read();
    for (const id of [expired, cancelled, previous, stale]) expect((await settle(id)).result).toEqual([0, 1]);
    expect(gateway.events('accepted')).toHaveLength(0);
    expect((await settle(current)).result).toEqual([1, 0]);
    expect((await settle(current)).result).toEqual([0, 1]);
    await gateway.wait('completed');
    expect(gateway.events('put')).toHaveLength(1);
    expect(gateway.logs()).not.toContain(auth);
  } finally {
    await s.close();
  }
}, 30_000);

test('late confirmations and delayed provider responses cannot replace a newer Anvil fork', async () => {
  const s = await stand();
  try {
    const gateway = await s.launch();
    for (const lane of s.lanes) {
      const provider = lane.direct;
      await provider.send('evm_setIntervalMining', [0]);
      for (const late of ['reply', 'confirmation']) {
        const snapshot = await provider.send('evm_snapshot', []);
        const mine = async () => {
          await provider.send('evm_mine', []);
          const height = Number(await provider.send('eth_blockNumber', []));
          const blockHash = (await provider.send('eth_getBlockByNumber', [toQuantity(height), false])).hash;
          return { height, blockHash };
        };
        const before = await mine();
        const hold = Promise.withResolvers<void>();
        const received = Promise.withResolvers<void>();
        lane.upstream.state.delay = () => {
          received.resolve();
          return hold.promise;
        };
        const first = lane.batch('hub').openRange!();
        const read = first.batch.read([before]);
        await received.promise;
        delete lane.upstream.state.delay;
        if (late === 'confirmation') {
          hold.resolve();
          expect(await read).toEqual([[]]);
        }
        try {
          expect(await provider.send('evm_revert', [snapshot])).toBe(true);
          await provider.send('evm_increaseTime', [10]);
          const after = await mine();
          expect(after.height).toBe(before.height);
          expect(after.blockHash).not.toBe(before.blockHash);
          const second = lane.batch('user').openRange!();
          expect(await second.batch.read([after])).toEqual([[]]);
          await second.settle(true);
          hold.resolve();
          expect(await read).toEqual([[]]);
          await first.settle(true);
          const count = lane.receipts().length;
          expect(await lane.batch('mm').openRange!().batch.read([after])).toEqual([[]]);
          expect(lane.receipts()).toHaveLength(count);
          expect(gateway.events('lookup').at(-1)).toMatchObject({ outcome: 'hit', ...after });
        } finally {
          hold.resolve();
        }
      }
    }
    expect(gateway.events('completed')).toHaveLength(4);
  } finally {
    await s.close();
  }
}, 30_000);
