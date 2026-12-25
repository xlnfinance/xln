import { expect, test } from 'bun:test';
import { isJWatcherDrainComplete } from '../../../jurisdiction/adapter/operations/backlog-drain-status';
import { recordValidatorJHistory } from '../../../jurisdiction/machine/local-history';
import { createEntityProposalFixture } from '../../helpers/entity-proposal-fixture';
import { block42, reserveEventBlock, setup } from '../../helpers/jurisdiction/recovery-controller-fixture';

const restart = async (f: ReturnType<typeof setup>) => {
  await f.controller.stopWatchingAndWait();
  f.env.infrastructure!.carriedJScanTips!.clear();
  f.heights.length = 0;
  f.reads.length = 0;
  f.controller.startWatching(f.env);
  await f.controller.pollNow();
};

test('a crash loses carried coverage even if the same header was already durable', async () => {
  const f = setup(41);
  try {
    f.chain.replacement = block42.hash;
    f.controller.startWatching(f.env);
    await f.controller.pollNow();
    expect(f.env.infrastructure?.carriedJScanTips?.get(f.key)?.data.emptyRpcRanges).toHaveLength(1);
    expect(f.replica.jHistory?.emptyRpcRanges).toBeUndefined();
    await restart(f);
    expect(f.heights).toEqual([41, 42, 42, 41, 42]);
    expect(f.watcher.blockNumber).toBe(41n);
  } finally { await f.controller.stopWatchingAndWait(); await f.provider.destroy(); }
});

test('both current signers need durable coverage and the lagging signer bounds the next read', async () => {
  const f = setup(41);
  try {
    const { replica } = createEntityProposalFixture('lagging', 1n, ['2']).createValidator('2');
    replica.state.config.jurisdiction = f.replica.state.config.jurisdiction!;
    replica.state.jHistoryFinality = { ...f.replica.state.jHistoryFinality!, proposerSignerId: replica.signerId };
    replica.state.lastFinalizedJHeight = 41;
    const key = `${replica.entityId}:${replica.signerId}`;
    f.env.state.eReplicas.set(key, replica);
    f.chain.replacement = block42.hash;
    f.controller.startWatching(f.env);
    await f.controller.pollNow();
    const carried = f.env.infrastructure!.carriedJScanTips!;
    f.replica.jHistory = recordValidatorJHistory(f.replica.jHistory, carried.get(f.key)!.data, f.replica.state);
    await restart(f);
    expect(f.heights).toEqual([41, 42, 42, 41, 42]);
    replica.jHistory = recordValidatorJHistory(undefined, carried.get(key)!.data, replica.state);
    await restart(f);
    expect(f.heights).toEqual([]);
    const progress = f.controller.getWatcherScanProgress();
    expect(progress.replicaScannedThrough).toEqual({ [f.key]: 42, [key]: 42 });
    const status = {
      chainId: 31337, depositoryAddress: f.services.depositoryAddress,
      targetBlock: 42, authenticatedThrough: progress.scannedThroughHeight, committedCursor: Number(f.watcher.blockNumber),
      replicas: Object.entries(progress.replicaScannedThrough).map(([key, authenticatedThrough]) => ({
        key, authenticatedThrough, localScannedThrough: 42, entityFinalizedThrough: 41, pendingDueFinality: false,
      })),
    };
    expect(isJWatcherDrainComplete(status)).toBe(true);
    expect(isJWatcherDrainComplete({ ...status, hostedAnchorRequired: true })).toBe(false);
    expect(isJWatcherDrainComplete({ ...status, replicas: status.replicas.map(r => ({ ...r, pendingDueFinality: true })) })).toBe(false);
    expect(isJWatcherDrainComplete({ ...status, replicas: status.replicas.map(r => ({ ...r, entityFinalizedThrough: 42 })) })).toBe(false);
  } finally { await f.controller.stopWatchingAndWait(); await f.provider.destroy(); }
});

test('a local event after a covered page requires reauthentication from certification', async () => {
  const f = setup(41);
  try {
    f.chain.replacement = block42.hash;
    f.controller.startWatching(f.env);
    await f.controller.pollNow();
    f.chain.next = await reserveEventBlock(f.replica.entityId);
    f.chain.head = 43;
    await f.controller.pollNow();
    const inputs = f.env.runtimeMempool!.runtimeTxs;
    for (const tx of inputs) {
      if (tx.type === 'observeJRange') {
        f.replica.jHistory = recordValidatorJHistory(f.replica.jHistory, tx.data, f.replica.state);
      }
    }
    expect(f.replica.jHistory?.eventBlocks.has(43)).toBe(true);
    expect(f.replica.jHistory?.emptyRpcRanges).toMatchObject([{ from: 42, to: 42 }]);
    inputs.length = 0;
    await restart(f);
    expect(f.heights).toEqual([41, 43, 43, 41, 43]);
    expect(f.watcher.blockNumber).toBe(41n);
  } finally { await f.controller.stopWatchingAndWait(); await f.provider.destroy(); }
});

test('a registry change during receipt authentication invalidates the recovered boundary before admission', async () => {
  const f = setup(41);
  try {
    f.chain.replacement = block42.hash;
    f.controller.startWatching(f.env);
    await f.controller.pollNow();
    const carried = f.env.infrastructure!.carriedJScanTips!.get(f.key)!;
    f.replica.jHistory = recordValidatorJHistory(f.replica.jHistory, carried.data, f.replica.state);
    f.chain.next = await reserveEventBlock(f.replica.entityId);
    f.chain.head = 43;
    const batch = f.services.sendAuthenticatedBatch;
    f.services.sendAuthenticatedBatch = async calls => {
      const result = await batch(calls);
      if (f.heights.length === 5) f.chain.listed = true;
      return result;
    };
    await restart(f);
    expect(f.heights).toEqual([42, 43, 43, 42, 43]);
    expect(f.controller.getWatcherScanProgress().scannedThroughHeight).toBe(0);
    expect(f.env.runtimeMempool?.runtimeTxs ?? []).toEqual([]);
    await f.controller.pollNow();
    expect(f.heights.slice(5)).toEqual([41, 43, 43, 41, 43]);
    expect(f.controller.getWatcherScanProgress().scannedThroughHeight).toBe(43);
  } finally { await f.controller.stopWatchingAndWait(); await f.provider.destroy(); }
});
