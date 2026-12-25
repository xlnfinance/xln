import { join } from 'node:path';
import { toQuantity } from 'ethers';
import { startReceiptCache } from '../../../../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/cache/supervisor';
import { expect, test } from 'bun:test';
import { readAuthenticatedReceiptRange } from '../../../../../jurisdiction/adapter/receipt-root';
import { createJAdapter } from '../../../../../jurisdiction/adapter';
import { readJHistoryAnchorStartFromStorage } from '../../../../../jurisdiction/adapter/rpc/state-anchor/rpc-proven-values-root';
import { buildJAnchorTx, applyJAnchor } from '../../../../../entity/tx/j-anchor/j-anchor-finality';
import { createJurisdictionConfig } from '../../../../../scenarios/harness/boot';
import { recordValidatorJHistory } from '../../../../../jurisdiction/machine/local-history';
import { createEntityProposalFixture } from '../../../../helpers/entity-proposal-fixture';
import { createTestJReplica } from '../../../../helpers/j-replica';
import { stand, positions, verify, trace, type Lane } from './stand';

const emptyScan = async ({ chain, direct }: Lane) => {
  const { chainId, contracts, rpc, name, entityProviderDeploymentBlock } = chain;
  const { env, replica } = createEntityProposalFixture('gateway-index', 1n, ['1']).createValidator('1');
  env.scenarioMode = true;
  const tip = await direct.getBlock('latest');
  if (!tip?.hash) throw new Error('TIP_MISSING');
  const watcher = createTestJReplica({ name, chainId, contracts, entityProviderDeploymentBlock });
  watcher.blockNumber = BigInt(tip.number);
  env.state.jReplicas.set(name, watcher);
  const jurisdiction = createJurisdictionConfig(name, contracts.depository, contracts.entityProvider, rpc, chainId);
  replica.state.config.jurisdiction = jurisdiction;
  const start = await readJHistoryAnchorStartFromStorage({
    send: (method, params) => direct.send(method, params),
    jurisdiction, entityId: replica.entityId, blockNumber: tip.number, authenticatedBlockHash: tip.hash,
  });
  if (start.kind !== 'anchor') throw new Error('INDEX_TEST_ANCHOR_MISSING');
  const tx = buildJAnchorTx(env, replica.state, replica.signerId, start.header, start.values);
  replica.state = applyJAnchor(replica.state, tx.data, env);
  const key = `${replica.entityId}:${replica.signerId}`;
  env.state.eReplicas.set(key, replica);
  await direct.send('anvil_mine', ['0x3']);
  const poll = async () => {
    const adapter = await createJAdapter({ mode: 'rpc', chainId, rpcUrl: rpc, watchOnly: true, fromReplica: watcher });
    try {
      adapter.startWatching(env);
      await adapter.pollNow!();
      expect(adapter.getWatcherScanProgress!().scannedThroughHeight).toBe(tip.number + 3);
    } finally { await adapter.close(); }
  };
  await poll();
  const carried = env.infrastructure!.carriedJScanTips!;
  const page = carried.get(key)!.data;
  expect(page.emptyRpcRanges).toHaveLength(1);
  replica.jHistory = recordValidatorJHistory(replica.jHistory, page, replica.state);
  carried.clear();
  return poll;
};

test('a different log index behind the same Gateway forces a fresh scan at the same tip', async () => {
  const s = await stand();
  const lane = s.lanes[0]!;
  const index = trace(s.fixture.rpcUpstreams.get('/rpc')!);
  try {
    await lane.direct.send('evm_setIntervalMining', [0]);
    let gateway = await s.launch();
    const poll = await emptyScan(lane);
    expect(lane.upstream.calls.some(c => c.method === 'eth_getLogs')).toBe(true);
    await gateway.stop();
    gateway = await s.launch();
    lane.upstream.calls.length = 0;
    await poll();
    expect(lane.upstream.calls.filter(c => c.method === 'eth_getLogs')).toHaveLength(0);
    await gateway.stop();
    gateway = await s.launch({ POC_LOG_INDEX_RPC_11155111: index.url });
    await poll();
    expect(index.calls.some(c => c.method === 'eth_getLogs')).toBe(true);
    await gateway.stop();
  } finally {
    index.stop();
    await s.close();
  }
}, 60_000);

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
