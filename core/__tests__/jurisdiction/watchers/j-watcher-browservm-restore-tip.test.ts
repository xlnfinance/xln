import { expect, test } from 'bun:test';
import { computeAddress, hexlify } from 'ethers';
import { getSignerPrivateKey } from '../../../account/crypto';
import { createJAdapter } from '../../../jurisdiction/adapter';
import { getJWatcherDrainStatus, isJWatcherDrainComplete } from '../../../jurisdiction/adapter/operations/backlog-drain-status';
import {
  buildCanonicalEntityReplicaSnapshot, buildDurableRuntimeMachineSnapshot, restoreDurableRuntimeSnapshot,
} from '../../../node/storage/wal/snapshot';
import { createEmptyEnv } from '../../../runtime';
import { attachLiveJAdapter } from '../../../runtime/j-submit/live-jadapters';
import { bootScenario, fundEntities, registerEntities } from '../../../scenarios/harness/boot';

test.each([false, true])('BrowserVM resumes an idle wallet at its saved block (different tip %s)', async different => {
  const seed = 'browservm-restore-idle-tip';
  const { env, jadapter, jurisdiction } = await bootScenario({
    name: seed, seed, signerIds: ['1'], storageEnabled: false, mode: 'browservm',
  });
  try {
    env.quietRuntimeLogs = true;
    const signer = computeAddress(hexlify(getSignerPrivateKey(env, '1'))).toLowerCase();
    const [owner] = await registerEntities(env, jadapter, [
      { name: 'Saved wallet', signer, position: { x: 0, y: 0, z: 0 } },
    ], jurisdiction);
    if (!owner) throw new Error('BROWSERVM_OWNER_MISSING');
    const previous = await jadapter.dumpState();
    await fundEntities(env, jadapter, [{ id: owner.id, tokenId: 1, amount: 9n }]);
    await jadapter.stopWatchingAndWait();
    const head = Number(await jadapter.getCurrentBlockNumber?.());
    const key = `${owner.id}:${owner.signer}`;
    const replica = env.state.eReplicas.get(key)!;
    expect(replica.state.lastFinalizedJHeight).toBe(head);
    expect(env.state.jReplicas.get(jurisdiction.name)?.blockNumber).toBe(BigInt(head));
    const saved = different ? previous : await jadapter.dumpState();
    if (typeof saved === 'string') throw new Error('BROWSERVM_STATE_EXPECTED');
    const restored = createEmptyEnv(seed);
    restored.state.eReplicas.set(key, buildCanonicalEntityReplicaSnapshot(replica));
    restoreDurableRuntimeSnapshot(restored, { ...buildDurableRuntimeMachineSnapshot(env), browserVMState: saved });
    const adapter = await createJAdapter({ mode: 'browservm', chainId: jadapter.chainId, browserVMState: saved });
    try {
      // The alternative VM has a genuine different block at the same height.
      if (different) expect(await adapter.getBrowserVM()!.mineEmptyBlock()).toBe(head);
      attachLiveJAdapter(restored, jurisdiction.name, adapter);
      adapter.startWatching(restored);
      const status = () => getJWatcherDrainStatus(restored, { adapter, targetBlock: head });
      expect(status().authenticatedThrough).toBe(0);
      if (different) {
        await expect(adapter.pollNow!()).rejects.toThrow('BROWSERVM_WATCHER_TIP_CONFLICT');
        expect(status().authenticatedThrough).toBe(0);
      } else {
        await adapter.pollNow!();
        expect(status().authenticatedThrough).toBe(head);
        expect(isJWatcherDrainComplete(status())).toBe(true);
      }
      expect(restored.runtimeMempool?.runtimeTxs).toHaveLength(0);
      expect(restored.state.eReplicas.get(key)?.state.reserves.get(1)).toBe(9n);
    } finally {
      await adapter.close();
    }
  } finally {
    await jadapter.close();
  }
}, 30_000);
