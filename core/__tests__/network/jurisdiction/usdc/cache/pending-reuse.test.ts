import { expect, test } from 'bun:test';
import { createRpcReceiptBatch } from '../../../../../jurisdiction/adapter/rpc/watcher/rpc-watcher-block-range';
import { tlsUpstream } from './upstreams';
import { positions, stand, verify } from './stand';

test('a later watcher authenticates pending receipts before the first watcher settles', async () => {
  const s = await stand();
  try {
    const gateway = await s.launch();
    for (const [i, lane] of s.lanes.entries()) {
      const block = (await positions(lane))[0]!;
      const hub = lane.batch('hub').openRange!();
      const mm = lane.batch('mm').openRange!();
      const original = await hub.batch.read([block]);
      expect(await mm.batch.read([block])).toEqual(original);
      expect(lane.receipts()).toHaveLength(1);
      expect(gateway.events('accepted')).toHaveLength(i);
      await hub.settle(false);
      // The surviving MM ticket keeps the exact bytes available to Hosted.
      const observed = await verify(lane, 'user', block.height, block.height);
      expect(observed.logs.length).toBeGreaterThan(0);
      expect(lane.headers()).toHaveLength(4);
      expect(lane.receipts()).toHaveLength(1);
      await gateway.wait('completed', i + 1);
      await mm.settle(true);
      expect(gateway.events('accepted')).toHaveLength(i + 1);
      expect(gateway.events('confirm').at(-1)).toMatchObject({ bytes: 0, identifiers: 0, accepted: 0 });
      expect(await verify(lane, 'hub', block.height, block.height)).toEqual(observed);
      expect(lane.receipts()).toHaveLength(1);
      expect(gateway.events('lookup').at(-1)).toMatchObject({ outcome: 'hit', ...block });
    }
    expect(gateway.events('pendingHit')).toHaveLength(4);
  } finally {
    await s.close();
  }
}, 30_000);

test('a pending response with an invalid receipt root fails independent validation and never reaches disk', async () => {
  const s = await stand();
  try {
    const gateway = await s.launch();
    for (const lane of s.lanes) {
      const block = (await positions(lane))[0]!;
      const hub = lane.batch('hub').openRange!();
      lane.upstream.state.damage = true;
      await hub.batch.read([block]);
      lane.upstream.state.damage = false;
      await expect(verify(lane, 'mm', block.height, block.height)).rejects.toThrow('J_RECEIPT_ROOT_MISMATCH');
      await hub.settle(false);
      expect(gateway.events('cancel').at(-1)).toMatchObject({ bytes: 0, identifiers: 0 });
      expect(lane.receipts()).toHaveLength(1);
    }
    expect(gateway.events('accepted')).toHaveLength(0);
    await gateway.stop();
    const restarted = await s.launch();
    for (const lane of s.lanes) {
      const { height } = (await positions(lane))[0]!;
      expect((await verify(lane, 'user', height, height)).logs.length).toBeGreaterThan(0);
      expect(lane.receipts()).toHaveLength(2);
    }
    expect(restarted.events('lookup').map(e => e.outcome)).toEqual(['miss', 'miss']);
  } finally {
    await s.close();
  }
}, 40_000);

test('pending reuse respects the ID limit and never revives expired bytes', async () => {
  const s = await stand();
  try {
    const gateway = await s.launch({ POC_RECEIPT_PENDING_IDS: '1', POC_RECEIPT_PENDING_MS: '400' });
    const lane = s.lanes[1]!;
    const block = (await positions(lane))[0]!;
    const hub = lane.batch('hub').openRange!();
    await hub.batch.read([block]);
    expect((await verify(lane, 'mm', block.height, block.height)).logs.length).toBeGreaterThan(0);
    expect(lane.receipts()).toHaveLength(1);
    expect(gateway.events('skipped')[0]).toMatchObject({ reason: 'identifiers', identifiers: 1 });
    await gateway.wait('skipped', 2);
    expect(gateway.events('skipped')[1]).toMatchObject({ reason: 'expired', identifiers: 0, bytes: 0 });
    await hub.settle(true);
    expect(gateway.events('accepted')).toHaveLength(0);
    await verify(lane, 'user', block.height, block.height);
    expect(lane.receipts()).toHaveLength(2);
    await gateway.wait('completed');
  } finally {
    await s.close();
  }
}, 30_000);

test('a failed mixed HyperRPC batch releases only its own pending tickets', async () => {
  const s = await stand();
  const upstream = tlsUpstream(s.fixture);
  try {
    const gateway = await s.launch({
      NODE_EXTRA_CA_CERTS: upstream.cert,
      POC_HYPERRPC_ETHEREUM_RECEIPT_BATCH_CALLS: '2',
      POC_HYPERRPC_11155111_RPC: upstream.url + '/rpc',
    });
    const lane = s.lanes[0]!;
    const blocks = (await positions(lane)).slice(0, 2);
    const hub = lane.batch('hub').openRange!();
    await hub.batch.read([blocks[1]!]);
    upstream.state.fault = 'omit';
    const mm = createRpcReceiptBatch(lane.chain.rpc, 2, undefined, undefined, s.token('mm')).openRange!();
    await expect(mm.batch.read(blocks)).rejects.toThrow();
    expect(upstream.sent.map(item => item.heights)).toEqual([[blocks[1]!.height], [blocks[0]!.height]]);
    expect(gateway.events('cancel').at(-1)).toMatchObject({ role: 'mm', identifiers: 1 });
    await hub.settle(false);
    expect(gateway.events('cancel').at(-1)).toMatchObject({ role: 'hub', identifiers: 0, bytes: 0 });
    expect(gateway.events('accepted')).toHaveLength(0);
  } finally {
    upstream.close();
    await s.close();
  }
}, 40_000);
