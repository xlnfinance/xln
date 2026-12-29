import { expect, test } from 'bun:test';
import { computeAddress, hexlify } from 'ethers';
import { getSignerPrivateKey } from '../../../account/crypto';
import { generateLazyEntityId } from '../../../entity/factory';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';
import { bootScenario } from '../../../scenarios/harness/boot';
import { commitRuntimeInput } from '../../../scenarios/harness/helpers';

test('BrowserVM delivers a new reserve event even while its import scan is reading earlier blocks', async () => {
  const seed = 'browservm-event-during-import';
  const { env, jadapter, jurisdiction } = await bootScenario({
    name: seed, seed, signerIds: ['1'], storageEnabled: false, mode: 'browservm',
  });
  try {
    env.quietRuntimeLogs = true;
    const signerId = computeAddress(hexlify(getSignerPrivateKey(env, '1'))).toLowerCase();
    const entityId = generateLazyEntityId([signerId], 1n).toLowerCase();
    const config = {
      mode: 'proposer-based' as const, threshold: 1n, validators: [signerId], shares: { [signerId]: 1n }, jurisdiction,
    };
    // Build real receipts before the wallet connects. The import must read these while the next mint runs.
    await jadapter.stopWatchingAndWait();
    await jadapter.debugFundReservesBatch(Array.from({ length: 24 }, () => ({ entityId, tokenId: 1, amount: 1n })));
    const before = Number(await jadapter.getCurrentBlockNumber?.());
    env.scenarioMode = false;
    jadapter.startWatching(env);
    await commitRuntimeInput(env, {
      runtimeTxs: [createTestEntityImportRuntimeTx(env, { entityId, signerId, data: { isProposer: true, config } })],
      entityInputs: [],
    });
    // The provider awaits its watchers. No manual poll, second event or timer should be needed here.
    const events = await jadapter.debugFundReserves(entityId, 1, 7n);
    const height = before + 1;
    expect(events).toContainEqual(expect.objectContaining({ name: 'ReserveUpdated', blockNumber: height }));
    expect(jadapter.getWatcherScanProgress?.().scannedThroughHeight).toBe(height);
    const updates = (env.runtimeMempool?.runtimeTxs ?? []).flatMap(tx =>
      tx.type === 'observeJRange' && tx.data.entityId === entityId
        ? tx.data.blocks.filter(block => block.jHeight === height).flatMap(block => block.events)
        : []);
    expect(updates.filter(event => event.type === 'ReserveUpdated')).toMatchObject([
      { data: { entity: entityId, tokenId: 1, newBalance: '31' } },
    ]);
  } finally {
    await jadapter.close();
  }
}, 30_000);

test('stopping BrowserVM invalidates a wake before it can publish its scan', async () => {
  const seed = 'browservm-stop-during-wake';
  const { env, jadapter } = await bootScenario({
    name: seed, seed, signerIds: ['1'], storageEnabled: false, mode: 'browservm',
  });
  try {
    env.scenarioMode = false;
    const before = jadapter.getWatcherScanProgress?.().scannedThroughHeight;
    const pending = env.runtimeMempool?.runtimeTxs.length ?? 0;
    jadapter.wakeWatcher();
    await jadapter.stopWatchingAndWait();
    expect(jadapter.getWatcherScanProgress?.().scannedThroughHeight).toBe(before);
    expect(env.runtimeMempool?.runtimeTxs.length ?? 0).toBe(pending);
  } finally {
    await jadapter.close();
  }
}, 30_000);
