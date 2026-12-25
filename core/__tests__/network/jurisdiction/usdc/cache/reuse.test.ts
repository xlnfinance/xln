import { join } from 'node:path';
import { toQuantity } from 'ethers';
import { startReceiptCache } from '../../../../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/cache/supervisor';
import { expect, test } from 'bun:test';
import { readAuthenticatedReceiptRange } from '../../../../../jurisdiction/adapter/receipt-root';
import { stand, positions, verify } from './stand';

test('two Anvil networks reuse authenticated sets across roles and a Gateway restart', async () => {
  const s = await stand();
  try {
    let gateway = await s.launch();
    const samples = await Promise.all(
      s.lanes.map(async lane => {
        const blocks = await positions(lane);
        const from = blocks[0]!.height;
        const to = blocks.at(-1)!.height;
        const reference = await readAuthenticatedReceiptRange((m, p) => lane.direct.send(m, p), from, to, [
          lane.chain.tokens.USDC.address,
        ]);
        expect(reference.logs.length).toBeGreaterThan(1);
        return { lane, blocks, from, to, reference };
      }),
    );
    for (const role of ['user', 'hub', 'mm'] as const) {
      if (role === 'mm') {
        await gateway.stop();
        gateway = await s.launch();
      }
      for (const { lane, blocks, from, to, reference } of samples) {
        lane.upstream.calls.length = 0;
        const observed = await verify(lane, role, from, to);
        // Compare events and proofs with an independent, complete receipt read.
        expect(observed.logs).toEqual(reference.logs);
        expect(observed.anchor).toEqual(reference.anchor);
        expect(observed.tipStateRoot).toEqual(reference.tipStateRoot);
        const heights = new Set([from - 1, to, ...blocks.map(b => b.height)]);
        const headers = lane.headers().map(c => Number(c.params[0]));
        expect(headers).toHaveLength(2 * heights.size + 1);
        expect(new Set(headers)).toEqual(heights);
        expect(headers.filter(height => height === to)).toHaveLength(3);
        expect(lane.upstream.calls.filter(c => c.method === 'eth_getLogs')).toHaveLength(1);
        expect(lane.receipts()).toHaveLength(role === 'user' ? blocks.length : 0);
        console.log('REUSE', lane.chain.chainId, role, 'receipts', lane.receipts().length, 'headers', headers.length);
      }
      const sets = samples.reduce((count, sample) => count + sample.blocks.length, 0);
      if (role === 'user') await gateway.wait('completed', sets);
      else expect(gateway.events('lookup').filter(e => e.outcome === 'hit')).toHaveLength(sets);
    }
    await gateway.stop();
    console.log('CACHE_REOPEN', gateway.events('ready'), gateway.events('stopped'));
  } finally {
    await s.close();
  }
}, 60_000);

test('fresh headers authenticate even a matching, intact cache envelope with a damaged receipt trie', async () => {
  const s = await stand();
  try {
    const lane = s.lanes[1]!;
    const block = (await positions(lane))[0]!;
    const receipts = await lane.direct.send('eth_getBlockReceipts', [toQuantity(block.height)]);
    receipts[0].cumulativeGasUsed = '0x1';
    // Create an offline adversarial copy with valid row checksums.
    const cache = startReceiptCache(join(s.fixture.root, 'watcher-receipts', 'receipts.level'));
    try {
      expect(await cache.lookup(421614, block)).toBeNull();
      expect(await cache.put(421614, block, receipts)).toBeTrue();
    } finally {
      await cache.close();
    }
    const gateway = await s.launch();
    await expect(verify(lane, 'hub', block.height, block.height)).rejects.toThrow('J_RECEIPT_ROOT_MISMATCH');
    expect(gateway.events('lookup')[0]).toMatchObject({ outcome: 'hit' });
    expect(lane.receipts()).toHaveLength(0);
    expect(gateway.events('accepted')).toHaveLength(0);
  } finally {
    await s.close();
  }
}, 30_000);
