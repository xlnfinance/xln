import { expect, test } from 'bun:test';
import { JsonRpcProvider, VoidSigner, ZeroAddress, ZeroHash, toQuantity } from 'ethers';
import { createEmptyEnv } from '../../../../../runtime';
import { createTestJReplica } from '../../../../helpers/j-replica';
import { emptyDisputeReferences } from '../../../../../jurisdiction/adapter/events/dispute/reference-state';
import { readAuthenticatedReceiptRange } from '../../../../../jurisdiction/adapter/receipt-root';
import { createRpcChainIo } from '../../../../../jurisdiction/adapter/rpc/rpc-chain-io';
import { readPollIngress } from '../../../../../jurisdiction/adapter/rpc/watcher/rpc-watcher-read-scope';
import { rebuildWatcherDisputeReferences } from '../../../../../jurisdiction/adapter/rpc/watcher/rpc-watcher-reference-recovery';
import { stand, type Lane } from './stand';

// Keep the real deposit and its proof, but replace its empty descendants.
// This avoids any new transfer and leaves both header passes individually valid.
const fork = async (lane: Lane, tip: number) => {
  const { direct } = lane;
  const before = await direct.getBlockNumber();
  expect(tip).toBeGreaterThan(before);
  const snapshot = await direct.send('evm_snapshot', []);
  await direct.send('anvil_mine', [toQuantity(tip - before)]);
  const original = await direct.getBlock(tip);
  if (!original?.hash) throw new Error('FORK_TIP_MISSING');
  return async () => {
    expect(await direct.send('evm_revert', [snapshot])).toBe(true);
    await direct.send('evm_setNextBlockTimestamp', [original.timestamp + 100]);
    await direct.send('evm_mine', []);
    if (tip > before + 1) await direct.send('anvil_mine', [toQuantity(tip - before - 1)]);
    const replacement = await direct.getBlock(tip);
    if (!replacement?.hash) throw new Error('REPLACEMENT_TIP_MISSING');
    expect(replacement.hash).not.toBe(original.hash);
    return replacement.hash;
  };
};

const reads = (lane: Lane, fromBlock: number) => {
  const { chainId, rpc: rpcUrl, contracts } = lane.chain;
  const provider = new JsonRpcProvider(rpcUrl, chainId, { staticNetwork: true, cacheTimeout: -1 });
  const config = { mode: 'rpc' as const, chainId, rpcUrl };
  const { sendAuthenticatedBatch } = createRpcChainIo(config, provider, new VoidSigner(ZeroAddress, provider));
  const addresses = [contracts.depository];
  const poll = (toBlock: number, wrongParent?: boolean, cancelAfterFence = false) => {
    const abort = new AbortController();
    const before = lane.headers().length;
    return readPollIngress(
      {
        fromBlock,
        toBlock,
        services: { ...config, provider, sendAuthenticatedBatch, receiptBatch: lane.batch('user', abort.signal) },
        ...(wrongParent === undefined ? {} : { expectedParentHash: ZeroHash }),
        expectedParentFinalized: wrongParent === true,
        isPaused: () => false,
        isCancelled: () => {
          if (cancelAfterFence && lane.headers().length - before === 5) abort.abort();
          return abort.signal.aborted;
        },
      },
      addresses,
      createTestJReplica({ name: lane.chain.name, chainId, contracts }),
      { checkpoints: [] },
    );
  };
  return { poll, provider, addresses, sendAuthenticatedBatch };
};

const rejectPolls = async (lane: Lane, from: number, poll: ReturnType<typeof reads>['poll']) => {
  const { state } = lane.upstream;
  state.damage = true;
  await expect(poll(from)).rejects.toThrow('J_RECEIPT_ROOT_MISMATCH');
  state.damage = false;
  await expect(poll(from, false)).rejects.toThrow('J_RECEIPT_RANGE_REORG');
  await expect(poll(from, true)).rejects.toThrow('J_RECEIPT_FINALIZED_PARENT_REORG');
  expect(await poll(from, undefined, true)).toBeNull();

  const tip = (await lane.direct.getBlockNumber()) + 1;
  const replace = await fork(lane, tip);
  state.delay = async () => {
    await replace();
  };
  await expect(poll(tip)).rejects.toThrow('J_RECEIPT_RANGE_REORG');
  delete state.delay;
};

const rejectRecovery = async (lane: Lane, fromBlock: number, client: ReturnType<typeof reads>) => {
  const toBlock = fromBlock + 256;
  const replace = await fork(lane, toBlock);
  const { name, chainId, contracts } = lane.chain;
  const env = createEmptyEnv('receipt-page-link');
  const watcherReplica = createTestJReplica({ name, chainId, contracts });
  env.state.jReplicas.set(name, watcherReplica);
  const recover = async (changePage: boolean, targetFinalized: boolean) => {
    const request = {
      env,
      watcherReplica,
      fromBlock,
      toBlock,
      tipBlockHash: ZeroHash,
      targetFinalized,
      references: emptyDisputeReferences(),
      receiptBatch: lane.batch('hub'),
    };
    return rebuildWatcherDisputeReferences({
      ...request,
      readRange: async (start, end, receiptBatch) => {
        if (!receiptBatch) throw new Error('UNSCOPED_PAGE');
        const range = await readAuthenticatedReceiptRange(
          (m, p) => client.provider.send(m, p),
          start,
          end,
          client.addresses,
          { chainId, indexedEvents: { checkpoints: [] }, receiptBatch, headerBatchCalls: 32 },
          client.sendAuthenticatedBatch,
        );
        if (start === fromBlock) {
          expect(range.logs.length).toBeGreaterThan(0);
          if (changePage) await replace();
        }
        return range;
      },
    });
  };
  await expect(recover(true, true)).rejects.toThrow(`J_RECEIPT_RANGE_REORG:height=${toBlock - 1}`);
  await expect(recover(false, false)).rejects.toThrow(`J_RECEIPT_RANGE_REORG:${toBlock}`);
  await expect(recover(false, true)).rejects.toThrow(`J_DISPUTE_REFERENCE_ANCHOR_MISMATCH:${toBlock}`);
  expect(watcherReplica.blockNumber).toBe(0n);
  expect(env.runtimeMempool?.runtimeTxs ?? []).toEqual([]);
};

test('unverified or cancelled ranges leave no disk hits on either chain after reopening', async () => {
  const session = await stand();
  try {
    const gateway = await session.launch();
    const deposits: number[] = [];
    for (const lane of session.lanes) {
      await lane.direct.send('evm_setIntervalMining', [0]);
      const logs = await lane.direct.getLogs({ address: lane.chain.contracts.depository, fromBlock: 1 });
      const from = logs.at(-1)!.blockNumber;
      deposits.push(from);
      const client = reads(lane, from);
      try {
        await rejectPolls(lane, from, client.poll);
        await rejectRecovery(lane, from, client);
        expect(lane.receipts()).toHaveLength(8);
      } finally {
        client.provider.destroy();
      }
    }
    await gateway.stop();
    expect(gateway.events('retained')).toHaveLength(16);
    expect(gateway.events('cancel')).toHaveLength(16);
    expect(gateway.events('accepted')).toHaveLength(0);
    expect(gateway.events('put')).toHaveLength(0);
    const reopened = await session.launch();
    for (const [index, lane] of session.lanes.entries()) {
      const from = deposits[index]!;
      const client = reads(lane, from);
      try {
        const ingress = await client.poll(from);
        expect(ingress?.logs[0]?.receiptProof).toBeDefined();
        expect(lane.receipts()).toHaveLength(9);
      } finally {
        client.provider.destroy();
      }
    }
    await reopened.wait('completed', 2);
    for (const lane of session.lanes) {
      const first = (await lane.direct.getBlockNumber()) + 1;
      const gap = 4_700;
      await lane.direct.send('anvil_mine', [toQuantity(gap)]);
      const tip = first + gap - 1;
      const client = reads(lane, first);
      const start = lane.upstream.calls.length;
      try {
        expect((await client.poll(tip))?.logs).toEqual([]);
        const calls = lane.upstream.calls.slice(start);
        const logs = calls.filter(c => c.method === 'eth_getLogs');
        expect(logs).toHaveLength(1);
        expect(logs[0]?.params[0]).toMatchObject({ fromBlock: toQuantity(first), toBlock: toQuantity(tip) });
        expect(calls.filter(c => c.method === 'eth_getBlockByNumber').map(c => Number(c.params[0])))
          .toEqual([first - 1, tip, tip, first - 1, tip]);
        expect(calls.filter(c => c.method === 'eth_getBlockReceipts')).toHaveLength(0);
      } finally {
        client.provider.destroy();
      }
    }
    expect(reopened.events('lookup').map(record => record.outcome)).toEqual(['miss', 'miss']);
  } finally {
    await session.close();
  }
}, 90_000);
