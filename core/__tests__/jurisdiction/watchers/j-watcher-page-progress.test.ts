import { expect, test } from 'bun:test';
import { ethers } from 'ethers';
import { deriveSignerAddressSync } from '../../../account/crypto';
import { JURISDICTION } from '../../../config/constants';
import { generateLazyEntityId } from '../../../entity/factory';
import { createJAdapter, type JAdapter } from '../../../jurisdiction/adapter';
import { getJWatcherDrainStatus, isJWatcherDrainComplete } from '../../../jurisdiction/adapter/operations/backlog-drain-status';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';
import {
  createEmptyEnv,
  enqueueRuntimeInput,
  registerRuntimeFrameCommitCallback,
  startRuntimeLoop,
  stopRuntimeLoopAndWait,
} from '../../../runtime';
import { bindScenarioJReplica, createJReplica, createJurisdictionConfig } from '../../../scenarios/harness/boot';
import { ensureSignerKeysFromSeed, setScenarioStorageEnabled } from '../../../scenarios/harness/helpers';
import { startLocalChain } from '../../helpers/jurisdiction/local-chain';

test('an RPC watcher at head commits multiple history pages for a second Entity without a timer tick', async () => {
  const chainId = 31_337;
  const seed = 'j-watcher-pages';
  const local = await startLocalChain(chainId);
  const runtime = createEmptyEnv(seed);
  let adapter: JAdapter | undefined;
  let unsubscribe: (() => void) | undefined;
  try {
    const live = await createJAdapter({
      mode: 'rpc', chainId, rpcUrl: local.rpcUrl, confirmationDepth: 0, watchPollMs: 600_000,
    });
    adapter = live;
    await live.deployStack();
    const provider = live.provider as ethers.JsonRpcProvider;
    // The final page also crosses a checkpoint, so all three pages have a Runtime observation.
    const blocks = 2 * JURISDICTION.J_WATCHER_EVERY_BLOCK_MAX_BLOCKS_PER_POLL + JURISDICTION.JBLOCK_LIVENESS_INTERVAL + 10;
    await provider.send('anvil_mine', [ethers.toQuantity(blocks)]);
    const targetBlock = Number(await provider.send('eth_blockNumber', []));
    runtime.quietRuntimeLogs = true;
    setScenarioStorageEnabled(runtime, false);
    ensureSignerKeysFromSeed(runtime, ['2', '3'], seed);
    const { depository, entityRegistry } = live.addresses;
    const watcher = createJReplica(runtime, 'Pages', depository);
    watcher.watcherReads = 'every-block';
    watcher.rpcs = [local.rpcUrl];
    await bindScenarioJReplica(runtime, watcher, live);
    const jurisdiction = createJurisdictionConfig('Pages', depository, entityRegistry, local.rpcUrl, chainId);
    const status = () => getJWatcherDrainStatus(runtime, { adapter: live, targetBlock });
    const importAndCatchUp = async (signerId: string) => {
      const entityId = generateLazyEntityId([signerId], 1n).toLowerCase();
      const config = {
        mode: 'proposer-based' as const, threshold: 1n, validators: [signerId], shares: { [signerId]: 1n }, jurisdiction,
      };
      enqueueRuntimeInput(runtime, {
        runtimeTxs: [createTestEntityImportRuntimeTx(runtime, { entityId, signerId, data: { isProposer: true, config } })],
        entityInputs: [],
      });
      for (let attempt = 0; attempt < 500; attempt++) {
        const progress = status();
        if (progress.replicas.some(seat => seat.key === `${entityId}:${signerId}`) && isJWatcherDrainComplete(progress)) return;
        await Bun.sleep(20);
      }
      throw new Error(`J_IMPORT_PAGE_TIMEOUT:${signerId}`);
    };

    startRuntimeLoop(runtime);
    // One seat already has history. The second import cannot use the fresh-stack j_anchor shortcut.
    await importAndCatchUp(deriveSignerAddressSync(seed, '2').toLowerCase());
    expect(status().replicas).toHaveLength(1);
    const second = deriveSignerAddressSync(seed, '3').toLowerCase();
    const pages = new Set<number>();
    unsubscribe = registerRuntimeFrameCommitCallback(runtime, ({ runtimeInput }) => {
      for (const tx of runtimeInput.runtimeTxs) {
        if (tx.type === 'observeJRange' && tx.data.signerId === second && tx.data.coveredFrom !== undefined) {
          pages.add(tx.data.scannedThroughHeight);
        }
      }
    });
    await importAndCatchUp(second);
    expect(status().replicas).toHaveLength(2);
    expect(pages.size).toBeGreaterThanOrEqual(3);
  } finally {
    unsubscribe?.();
    await stopRuntimeLoopAndWait(runtime, 5_000);
    await adapter?.stopWatchingAndWait();
    await adapter?.close();
    local.process.kill('SIGKILL');
  }
}, 30_000);
