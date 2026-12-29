import { afterEach, expect, test } from 'bun:test';
import type { ChildProcess } from 'node:child_process';
import { ethers } from 'ethers';
import { Depository__factory, EntityRegistry__factory } from '../../../../jurisdictions/typechain-types';
import { deriveSignerAddressSync, getSignerPrivateKey } from '../../../account/crypto';
import { generateLazyEntityId } from '../../../entity/factory';
import { createJAdapter, type JAdapter } from '../../../jurisdiction/adapter';
import { getJWatcherDrainStatus, isJWatcherDrainComplete } from '../../../jurisdiction/adapter/operations/backlog-drain-status';
import { createRpcWatcherController } from '../../../jurisdiction/adapter/rpc/watcher/rpc-watcher-controller';
import { isTransientRpcUnavailableError } from '../../../jurisdiction/adapter/rpc-public';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';
import { JURISDICTION, LIMITS } from '../../../config/constants';
import { createEmptyEnv, enqueueRuntimeInput, startRuntimeLoop, stopRuntimeLoopAndWait } from '../../../runtime';
import { attachLiveJAdapter } from '../../../runtime/j-submit/live-jadapters';
import type { RuntimeReplica } from '../../../runtime/types';
import { bootScenario, createJReplica, createJurisdictionConfig } from '../../../scenarios/harness/boot';
import { commitRuntimeInput, ensureSignerKeysFromSeed, setScenarioStorageEnabled } from '../../../scenarios/harness/helpers';
import { createTestJReplica } from '../../helpers/j-replica';
import { startLocalChain } from '../../helpers/jurisdiction/local-chain';

// The timer of the watcher does not come round within a test. Only a wake can start the next scan.
const NEVER_MS = 600_000;
const CHAIN_ID = 31_337;
const SEED = 'j-watcher-import-wake';

let env: RuntimeReplica | null = null;
let adapter: JAdapter | null = null;
let chain: ChildProcess | null = null;
afterEach(async () => {
  if (env) await stopRuntimeLoopAndWait(env, 5_000);
  await adapter?.stopWatchingAndWait();
  await adapter?.close();
  chain?.kill('SIGKILL');
  env = null;
  adapter = null;
  chain = null;
});

const until = async (done: () => boolean, label: string): Promise<void> => {
  for (let attempt = 0; !done(); attempt += 1) {
    if (attempt >= 150) throw new Error(`NOT_REACHED:${label}`);
    await Bun.sleep(20);
  }
};

test('an Entity imported after the first scan is caught up, page after page, without waiting for the timer', async () => {
  const local = await startLocalChain(CHAIN_ID);
  chain = local.process;
  const live = await createJAdapter({ mode: 'rpc', chainId: CHAIN_ID, rpcUrl: local.rpcUrl, watchPollMs: NEVER_MS });
  adapter = live;
  await live.deployStack();
  // More history than two scans read.
  await (live.provider as ethers.JsonRpcProvider).send('anvil_mine', [ethers.toQuantity(JURISDICTION.J_WATCHER_EVERY_BLOCK_MAX_BLOCKS_PER_POLL * 2 + 10)]);
  const runtime = createEmptyEnv(SEED);
  env = runtime;
  runtime.quietRuntimeLogs = true;
  setScenarioStorageEnabled(runtime, false);
  ensureSignerKeysFromSeed(runtime, ['2', '3'], SEED);
  const { depository, entityRegistry } = live.addresses;
  const replica = createJReplica(runtime, 'Late', depository);
  Object.assign(replica, { chainId: CHAIN_ID, watcherConfirmationDepth: 0, watcherReads: 'every-block', rpcs: [local.rpcUrl], contracts: { ...live.addresses } });
  attachLiveJAdapter(runtime, 'Late', live);
  startRuntimeLoop(runtime);

  const targetBlock = Number(await (live.provider as ethers.JsonRpcProvider).send('eth_blockNumber', []));
  const status = () => getJWatcherDrainStatus(runtime, { adapter: live, targetBlock });
  await until(() => isJWatcherDrainComplete(status()), 'first scan');
  await Bun.sleep(300); // A scan that advanced is followed by another at once. After that one the watcher sleeps.

  const jurisdiction = createJurisdictionConfig('Late', depository, entityRegistry, local.rpcUrl, CHAIN_ID);
  const importAndCatchUp = async (key: string): Promise<void> => {
    const signerId = deriveSignerAddressSync(SEED, key).toLowerCase();
    const signer = new ethers.Wallet(ethers.hexlify(getSignerPrivateKey(runtime, signerId))).address;
    const entityId = generateLazyEntityId([signer], 1n).toLowerCase();
    const config = { mode: 'proposer-based' as const, threshold: 1n, validators: [signerId], shares: { [signerId]: 1n }, jurisdiction };
    enqueueRuntimeInput(runtime, {
      runtimeTxs: [createTestEntityImportRuntimeTx(runtime, { entityId, signerId, data: { isProposer: true, config } })],
      entityInputs: [],
    });
    await until(() => runtime.state.eReplicas.has(`${entityId}:${signerId}`), `import ${key}`);
    await until(() => isJWatcherDrainComplete(status()), `catch-up of the imported Entity ${key}`);
  };
  await importAndCatchUp('2');
  await Bun.sleep(300);
  // The first one is at the head by now: the second starts behind what the watcher has read.
  await importAndCatchUp('3');
  expect(status().replicas).toHaveLength(2);
}, 30_000);

/** The real controller over a chain without a confirmed block: a poll ends at its first read, which the test holds. */
const startController = (mode: 'rpc' | 'tron') => {
  const runtime = createEmptyEnv(`${SEED}:${mode}`);
  const depositoryAddress = `0x${'aa'.repeat(20)}`;
  const entityRegistryAddress = `0x${'bb'.repeat(20)}`;
  const contracts = { depository: depositoryAddress, entityRegistry: entityRegistryAddress };
  const watcher = createTestJReplica({ name: 'wake', chainId: CHAIN_ID, entityRegistryDeploymentBlock: 1, contracts });
  runtime.state.jReplicas.set(watcher.name, watcher);
  const provider = new ethers.JsonRpcProvider('http://127.0.0.1:1', CHAIN_ID, { staticNetwork: true });
  const reads: { answer: () => void }[] = [];
  const controller = createRpcWatcherController({
    provider, mode, chainId: CHAIN_ID, watchPollMs: NEVER_MS, depositoryAddress, entityRegistryAddress,
    getDepository: () => Depository__factory.connect(depositoryAddress, provider),
    getEntityRegistry: () => EntityRegistry__factory.connect(entityRegistryAddress, provider),
    getLiveDepositoryAddress: async () => depositoryAddress,
    getLiveEntityRegistryAddress: async () => entityRegistryAddress,
    assertStackBindingVerified() {},
    readCurrentBlockNumber: () => new Promise(resolve => reads.push({ answer: () => resolve(0) })),
    readSafeBlockNumber: async () => 0,
    readSecretReveals: async () => { throw new Error('TEST_SECRET_READ_UNEXPECTED'); },
    readBlockHeaders: async () => [],
    sendAuthenticatedBatch: async () => [],
    logPageWidths: new Map(), resolveFinalityDepth: () => 0, isTransientRpcUnavailable: isTransientRpcUnavailableError,
  });
  controller.startWatching(runtime);
  const reaches = (count: number) => until(() => reads.length === count, `scan ${count}`);
  /** Every timer that is due has fired, and no scan came of it. */
  const staysAt = async (count: number) => {
    await Bun.sleep(100);
    expect(reads).toHaveLength(count);
  };
  return { controller, provider, reads, reaches, staysAt };
};

test.each(['rpc', 'tron'] as const)('%s: a wake ends the sleep, and wakes during a scan give one more scan', async mode => {
  const { controller, provider, reads, reaches, staysAt } = startController(mode);
  try {
    await reaches(1);
    controller.wakeWatcher();
    controller.wakeWatcher();
    await staysAt(1);
    reads[0]!.answer();
    await reaches(2);
    reads[1]!.answer();
    await staysAt(2);
    controller.wakeWatcher();
    await reaches(3);
    reads[2]!.answer();
    await staysAt(3);
    // A scan that a caller asked for runs beside the sleeping timer. A wake during it counts too.
    const explicit = controller.pollNow();
    await reaches(4);
    controller.wakeWatcher();
    await staysAt(4);
    reads[3]!.answer();
    await explicit;
    await reaches(5);
    reads[4]!.answer();
    await staysAt(5);
  } finally {
    controller.stopWatching();
    provider.destroy();
  }
});

test('a stop cancels a wake, during a scan and before the scan it asked for', async () => {
  const during = startController('rpc');
  const before = startController('rpc');
  try {
    await during.reaches(1);
    during.controller.wakeWatcher();
    during.controller.stopWatching();
    during.reads[0]!.answer();
    await during.staysAt(1);

    await before.reaches(1);
    before.reads[0]!.answer();
    await before.staysAt(1);
    before.controller.wakeWatcher();
    before.controller.stopWatching();
    before.controller.wakeWatcher();
    await before.staysAt(1);
  } finally {
    for (const { controller, provider } of [during, before]) {
      controller.stopWatching();
      provider.destroy();
    }
  }
});

/** An Entity on the in-process chain, imported but not yet scanned for: the caller decides what comes first. */
const prepareInProcess = async (seed: string) => {
  const booted = await bootScenario({ name: seed, seed, signerIds: ['1', '2'], storageEnabled: false, mode: 'browservm' });
  const { env: runtime, jadapter, jurisdiction } = booted;
  adapter = jadapter;
  runtime.quietRuntimeLogs = true;
  const signer = new ethers.Wallet(ethers.hexlify(getSignerPrivateKey(runtime, '1'))).address;
  const signerId = signer.toLowerCase();
  const entityId = generateLazyEntityId([signer], 1n).toLowerCase();
  const config = { mode: 'proposer-based' as const, threshold: 1n, validators: [signerId], shares: { [signerId]: 1n }, jurisdiction };
  const importTx = createTestEntityImportRuntimeTx(runtime, { entityId, signerId, data: { isProposer: true, config } });
  const commitImport = () => commitRuntimeInput(runtime, { runtimeTxs: [importTx], entityInputs: [] });
  /** Another Entity, of the second signer. */
  const commitSecondImport = () => {
    const other = new ethers.Wallet(ethers.hexlify(getSignerPrivateKey(runtime, '2'))).address;
    const otherId = other.toLowerCase();
    const tx = createTestEntityImportRuntimeTx(runtime, {
      entityId: generateLazyEntityId([other], 1n).toLowerCase(), signerId: otherId,
      data: { isProposer: true, config: { ...config, validators: [otherId], shares: { [otherId]: 1n } } },
    });
    return commitRuntimeInput(runtime, { runtimeTxs: [tx], entityInputs: [] });
  };
  const ranges = (): number => (runtime.runtimeMempool?.runtimeTxs ?? []).filter(tx => tx.type === 'observeJRange').length;
  /** Scans in the queue: each has one range with the headers of all its blocks. */
  const scans = (): number => (runtime.runtimeMempool?.runtimeTxs ?? []).filter(tx => tx.type === 'observeJRange' && (tx.data.headers?.length ?? 0) > 0).length;
  /** Blocks with events of the Entity that wait in the queue. */
  const eventBlocks = (height?: number): number => (runtime.runtimeMempool?.runtimeTxs ?? []).reduce((sum, tx) => {
    if (tx.type !== 'observeJRange' || tx.data.entityId !== entityId) return sum;
    return sum + tx.data.blocks.filter(block => height === undefined || block.jHeight === height).length;
  }, 0);
  const browserVM = jadapter.getBrowserVM();
  if (!browserVM) throw new Error('IN_PROCESS_CHAIN_MISSING');
  const head = (): number => Number(browserVM.getBlockNumber());
  const scanned = (): number => jadapter.getWatcherScanProgress?.()?.scannedThroughHeight ?? 0;
  const mine = () => jadapter.debugFundReserves(entityId, 1, 5n);
  return { runtime, jadapter, browserVM, commitImport, commitSecondImport, ranges, scans, eventBlocks, head, scanned, mine, importTx };
};

const importInProcess = async (seed: string) => {
  const fixture = await prepareInProcess(seed);
  const { runtime, browserVM, importTx } = fixture;
  // The real reads of the chain, counted, and held back while the test wants it.
  const read = browserVM.getAuthenticatedLogsForRange.bind(browserVM);
  const reads: number[] = [];
  let gate: Promise<void> = Promise.resolve();
  browserVM.getAuthenticatedLogsForRange = async (fromBlock, toBlock, addresses) => {
    reads.push(fromBlock);
    await gate;
    return read(fromBlock, toBlock, addresses);
  };
  const holdReads = (): (() => void) => {
    const held = Promise.withResolvers<void>();
    gate = held.promise;
    return held.resolve;
  };
  const fillQueue = (): (() => void) => {
    const queued = (runtime.runtimeMempool ??= { runtimeTxs: [], entityInputs: [] }).runtimeTxs;
    queued.push(...Array.from({ length: LIMITS.MAX_RUNTIME_MEMPOOL_RUNTIME_TXS - queued.length }, () => importTx));
    // What the watcher queued in the meantime stays.
    return () => { queued.splice(0, queued.length, ...queued.filter(tx => tx !== importTx)); };
  };
  return { ...fixture, reads, holdReads, fillQueue };
};

test('the in-process chain, which scans on its events alone, scans for an imported Entity too', async () => {
  const { runtime, commitImport, ranges } = await importInProcess(SEED);
  runtime.scenarioMode = false;
  await commitImport();
  await until(() => ranges() > 0, 'scan of the import');
}, 30_000);

test('the in-process chain hands nothing to a Runtime that stopped it during the scan, and reads it after a new start', async () => {
  const { runtime, jadapter, commitImport, ranges, reads, holdReads } = await importInProcess(`${SEED}-stop`);
  await commitImport();
  runtime.scenarioMode = false;
  const before = ranges();
  const release = holdReads();
  jadapter.wakeWatcher();
  await until(() => reads.length === 1, 'scan');
  jadapter.stopWatching();
  release();
  await jadapter.stopWatchingAndWait();
  expect(ranges()).toBe(before);
  jadapter.startWatching(runtime);
  await until(() => ranges() > before, 'scan after the new start');
}, 30_000);

test('a scan that is asked for while the watcher is stopped does not keep the next start from reading', async () => {
  const { runtime, jadapter, commitImport, mine, scanned, head } = await importInProcess(`${SEED}-asked-stopped`);
  await commitImport();
  await jadapter.stopWatchingAndWait();
  await jadapter.pollNow!();
  await mine();
  runtime.scenarioMode = false;
  jadapter.startWatching(runtime);
  await until(() => scanned() === head(), 'scan after the start');
}, 30_000);

test('a scan of an ended session gives nothing to the next session of the same Runtime', async () => {
  const { runtime, jadapter, commitImport, scans, scanned, head, reads, holdReads } = await importInProcess(`${SEED}-restart`);
  await commitImport();
  runtime.scenarioMode = false;
  const release = holdReads();
  jadapter.wakeWatcher();
  await until(() => reads.length === 1, 'scan');
  const before = scans();
  jadapter.stopWatching();
  jadapter.startWatching(runtime);
  expect(scanned()).toBe(0);
  release();
  await until(() => scanned() === head(), 'scan of the new session');
  expect(reads.length).toBeGreaterThan(1);
  expect(scans()).toBe(before + 1);
}, 30_000);

test('the in-process chain hands nothing to a Runtime that began to save its state during the scan', async () => {
  const { runtime, jadapter, commitImport, scans, reads, holdReads, head, scanned } = await importInProcess(`${SEED}-quiesce`);
  await commitImport();
  runtime.scenarioMode = false;
  const idleHead = head();
  const before = scans();
  const release = holdReads();
  const scan = jadapter.pollNow!();
  await until(() => reads.length === 1, 'scan');
  (runtime.infrastructure ??= {}).persistenceQuiescing = true;
  release();
  await scan;
  expect(scans()).toBe(before);
  runtime.infrastructure.persistenceQuiescing = false;
  await until(() => scans() > before, 'automatic delivery after the Runtime finished saving');
  expect(head()).toBe(idleHead);
  expect(scanned()).toBe(idleHead);
  expect(scans()).toBe(before + 1);
}, 30_000);

test('the in-process chain reads a block that was mined during a scan', async () => {
  const { runtime, jadapter, commitImport, head, scanned, mine, reads, holdReads } = await importInProcess(`${SEED}-event`);
  await commitImport();
  runtime.scenarioMode = false;
  const release = holdReads();
  jadapter.wakeWatcher();
  await until(() => reads.length === 1, 'scan');
  const before = head();
  const mined = mine();
  await until(() => head() > before, 'block');
  await Bun.sleep(50); // Its event has reached the watcher.
  release();
  await mined;
  await until(() => scanned() === head(), 'scan of the new block');
}, 30_000);

test('the in-process chain starts with the first block of an Entity imported during a scan', async () => {
  const { runtime, commitImport, commitSecondImport, mine, scans, reads, holdReads } = await importInProcess(`${SEED}-behind`);
  await commitImport();
  await mine();
  await commitRuntimeInput(runtime, { runtimeTxs: [], entityInputs: [] }); // The first Entity has read this block.
  const first = reads.length;
  const release = holdReads();
  const mined = mine();
  await until(() => reads.length === first + 1, 'scan');
  await commitSecondImport().finally(release);
  await mined;
  const queued = (runtime.runtimeMempool?.runtimeTxs ?? []).flatMap(tx => (tx.type === 'observeJRange' ? tx.data.headers ?? [] : [])).map(({ jHeight }) => jHeight);
  expect(Math.min(...queued)).toBe(reads[first + 1]!);
  expect(scans()).toBe(1); // The range read ahead of the second Entity was dropped, not queued beside the new one.
  expect(reads).toHaveLength(first + 2);
  expect(reads[first + 1]!).toBeLessThan(reads[first]!);
}, 30_000);

test('the in-process chain delivers events again to an Entity whose import committed after their scan', async () => {
  const { runtime, commitImport, mine, eventBlocks } = await importInProcess(`${SEED}-seen`);
  await mine(); // Read for nobody: the Entity is in a frame that has not committed.
  runtime.scenarioMode = false;
  const scanned = runtime.runtimeMempool?.runtimeTxs.splice(0) ?? [];
  await commitImport();
  runtime.runtimeMempool?.runtimeTxs.push(...scanned);
  await until(() => eventBlocks() > 0, 'its reserve');
}, 30_000);

test('a scenario that imports an Entity after its events were read gets them with its next scan', async () => {
  const { runtime, jadapter, commitImport, mine, eventBlocks } = await importInProcess(`${SEED}-scenario`);
  await mine();
  const scanned = runtime.runtimeMempool?.runtimeTxs.splice(0) ?? [];
  await commitImport();
  runtime.runtimeMempool?.runtimeTxs.push(...scanned);
  expect(eventBlocks()).toBe(0);
  await jadapter.pollNow!();
  expect(eventBlocks()).toBeGreaterThan(0);
}, 30_000);

for (const [trigger, pollBeforeRetry] of [
  ['startup', false], ['wake', false],
  ['startup', true], ['wake', true],
] as const) {
  const title = pollBeforeRetry
    ? `BrowserVM keeps the ${trigger} retry when pollNow fails before the timer fires`
    : `BrowserVM retries a failed ${trigger} scan after the jurisdiction returns without another block`;
  test(title, async () => {
    const seed = `${SEED}-retry-${trigger}${pollBeforeRetry ? '-poll' : ''}`;
    const { runtime, jadapter, commitImport, mine, head, scanned, eventBlocks } = await prepareInProcess(seed);
    await commitImport();
    await jadapter.stopWatchingAndWait();
    await mine();
    const idleHead = head();
    // A scenario starts without reading, so a wake can be tested in isolation.
    if (trigger === 'wake') jadapter.startWatching(runtime);
    runtime.scenarioMode = false;
    const jurisdictions = runtime.state.jReplicas;
    runtime.state.jReplicas = new Map();
    try {
      if (trigger === 'startup') jadapter.startWatching(runtime);
      else jadapter.wakeWatcher();
      await Bun.sleep(0); // Let the deferred startup and the failed scan settle.
      if (pollBeforeRetry) {
        await expect(jadapter.pollNow!()).rejects.toThrow('BROWSERVM_WATCHER_JURISDICTION_MISSING');
      }
      expect(scanned()).toBe(0);
      expect(eventBlocks()).toBe(0);
    } finally {
      runtime.state.jReplicas = jurisdictions;
    }
    await until(() => scanned() === idleHead, 'automatic retry on the idle chain');
    expect(head()).toBe(idleHead);
    // The initial scan can include earlier registration blocks. Count the funded block itself.
    expect(eventBlocks(idleHead)).toBe(1);
  }, 30_000);
}

test('BrowserVM retries a mined block when the event callback reports a failed scan', async () => {
  const { runtime, jadapter, commitImport, mine, head, scanned, eventBlocks } = await prepareInProcess(`${SEED}-event-retry`);
  await commitImport();
  runtime.scenarioMode = false;
  const start = head();
  const jurisdictions = runtime.state.jReplicas;
  runtime.state.jReplicas = new Map();
  try {
    await expect(mine()).rejects.toThrow('BROWSERVM_WATCHER_JURISDICTION_MISSING');
  } finally {
    runtime.state.jReplicas = jurisdictions;
  }
  const mined = head();
  expect(mined).toBeGreaterThan(start);
  expect(eventBlocks(mined)).toBe(0);
  await until(() => scanned() === mined, 'event scan retry on the idle chain');
  expect(head()).toBe(mined);
  expect(eventBlocks(mined)).toBe(1);
  await jadapter.stopWatchingAndWait();
}, 30_000);

test('stopping an idle BrowserVM reports a failed background read that no caller observed', async () => {
  const { runtime, jadapter, commitImport, mine, head, scanned, eventBlocks } = await prepareInProcess(`${SEED}-idle-error`);
  await commitImport();
  await jadapter.stopWatchingAndWait();
  await mine();
  const idleHead = head();
  runtime.scenarioMode = false;
  const jurisdictions = runtime.state.jReplicas;
  runtime.state.jReplicas = new Map();
  try {
    jadapter.startWatching(runtime);
    await Bun.sleep(0);
    await expect(jadapter.stopWatchingAndWait()).rejects.toThrow('BROWSERVM_WATCHER_JURISDICTION_MISSING');
  } finally {
    runtime.state.jReplicas = jurisdictions;
  }
  await Bun.sleep(250); // An outstanding startup retry would have fired by now.
  expect(scanned()).toBe(0);
  expect(eventBlocks(idleHead)).toBe(0);
  await jadapter.stopWatchingAndWait();
}, 30_000);

test('stopping BrowserVM reports the read error of its current session', async () => {
  const { runtime, jadapter, commitImport } = await prepareInProcess(`${SEED}-own-error`);
  await commitImport();
  runtime.scenarioMode = false;
  const jurisdictions = runtime.state.jReplicas;
  runtime.state.jReplicas = new Map();
  try {
    // Capture the failing read before it settles and clears the session slot.
    const read = jadapter.pollNow!();
    const stop = jadapter.stopWatchingAndWait();
    const results = await Promise.allSettled([read, stop]);
    for (const result of results) {
      expect(result.status).toBe('rejected');
      if (result.status === 'rejected') {
        expect(result.reason).toBeInstanceOf(Error);
        expect(result.reason.message).toContain('BROWSERVM_WATCHER_JURISDICTION_MISSING');
      }
    }
  } finally {
    runtime.state.jReplicas = jurisdictions;
  }
}, 30_000);

test('a read that fails after its session ended costs the next session nothing', async () => {
  const { runtime, jadapter, commitImport, scanned, head } = await importInProcess(`${SEED}-fault`);
  await commitImport();
  runtime.scenarioMode = false;
  const browserVM = jadapter.getBrowserVM()!;
  const read = browserVM.getAuthenticatedLogsForRange;
  const held = Promise.withResolvers<never>();
  browserVM.getAuthenticatedLogsForRange = () => held.promise;
  const scan = jadapter.pollNow!();
  jadapter.stopWatching();
  browserVM.getAuthenticatedLogsForRange = read;
  // Only its own caller hears of the fault. Neither the start nor a caller of the new session does.
  jadapter.startWatching(runtime);
  const next = jadapter.pollNow!();
  held.reject(new Error('TEST_READ_FAILED'));
  await expect(scan).rejects.toThrow('TEST_READ_FAILED');
  await next;
  await until(() => scanned() === head(), 'scan of the new session');
}, 30_000);

test('a stop waits for every read under way and fails only with the fault of its own session', async () => {
  const { runtime, jadapter, commitImport } = await importInProcess(`${SEED}-stops`);
  await commitImport();
  runtime.scenarioMode = false;
  const browserVM = jadapter.getBrowserVM()!;
  const read = browserVM.getAuthenticatedLogsForRange;
  const [ended, current] = [Promise.withResolvers<never>(), Promise.withResolvers<[]>()];
  browserVM.getAuthenticatedLogsForRange = () => ended.promise;
  const scan = jadapter.pollNow!();
  jadapter.stopWatching();
  const started = Promise.withResolvers<void>();
  browserVM.getAuthenticatedLogsForRange = () => {
    started.resolve();
    return current.promise;
  };
  jadapter.startWatching(runtime);
  await started.promise;
  let stopped = false;
  const stop = jadapter.stopWatchingAndWait().then(() => { stopped = true; });
  ended.reject(new Error('TEST_READ_FAILED'));
  await expect(scan).rejects.toThrow('TEST_READ_FAILED');
  await Bun.sleep(20);
  expect(stopped).toBe(false);
  current.resolve([]);
  await stop;
  browserVM.getAuthenticatedLogsForRange = read;
}, 30_000);

test('two callers of one failing scan both hear of it, and no scan follows that nobody asked for', async () => {
  const { runtime, jadapter, commitImport } = await importInProcess(`${SEED}-shared`);
  await commitImport();
  runtime.scenarioMode = false;
  const browserVM = jadapter.getBrowserVM()!;
  const read = browserVM.getAuthenticatedLogsForRange;
  let reads = 0;
  browserVM.getAuthenticatedLogsForRange = async () => { reads += 1; await Bun.sleep(5); throw new Error('TEST_READ_FAILED'); };
  const results = await Promise.allSettled([jadapter.pollNow!(), jadapter.pollNow!()]);
  expect(results.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
  await Bun.sleep(250);
  expect(reads).toBe(1);
  browserVM.getAuthenticatedLogsForRange = read;
}, 30_000);

test('a wake during a scan that fails for its caller is answered by a scan of its own', async () => {
  const { runtime, jadapter, commitImport, scanned, head } = await importInProcess(`${SEED}-joined`);
  await commitImport();
  runtime.scenarioMode = false;
  const browserVM = jadapter.getBrowserVM()!;
  const read = browserVM.getAuthenticatedLogsForRange;
  const held = Promise.withResolvers<never>();
  browserVM.getAuthenticatedLogsForRange = () => held.promise;
  const scan = jadapter.pollNow!();
  jadapter.wakeWatcher();
  browserVM.getAuthenticatedLogsForRange = read;
  held.reject(new Error('TEST_READ_FAILED'));
  await expect(scan).rejects.toThrow('TEST_READ_FAILED');
  await until(() => scanned() === head(), 'scan of the wake');
}, 30_000);

test('the in-process chain delivers events again to a Runtime that starts after another one read them', async () => {
  const first = await importInProcess(`${SEED}-swap`);
  await first.commitImport();
  await first.mine();
  expect(first.eventBlocks()).toBeGreaterThan(0);
  await first.jadapter.stopWatchingAndWait();
  // The first Runtime ends with its queue. The second is as it was before the block.
  const { runtime } = first;
  runtime.runtimeMempool!.runtimeTxs.length = 0;
  runtime.infrastructure?.carriedJScanTips?.clear();
  for (const replica of runtime.state.jReplicas.values()) replica.blockNumber = 0n;
  runtime.scenarioMode = false;
  first.jadapter.startWatching(runtime);
  await until(() => first.eventBlocks() > 0, 'the events of the block');
}, 30_000);

test('a full Runtime fails no transaction of the in-process chain, which is read again when there is room', async () => {
  const { runtime, commitImport, ranges, head, scanned, mine, reads, fillQueue } = await importInProcess(`${SEED}-full`);
  await commitImport();
  runtime.scenarioMode = false;
  const makeRoom = fillQueue();
  await mine();
  await until(() => reads.length >= 3, 'refused scans, each followed by another');
  expect(ranges()).toBe(0);
  makeRoom();
  await until(() => ranges() > 0, 'scan after the queue had room');
  expect(scanned()).toBe(head());
}, 30_000);

test('BrowserVM retries when the page fits but its watcher cursor needs one more slot', async () => {
  const { runtime, importTx, commitImport, head, scanned, mine } = await importInProcess(`${SEED}-cursor-slot`);
  const drain = () => commitRuntimeInput(runtime, { runtimeTxs: [], entityInputs: [] });
  await commitImport();
  await mine();
  await drain(); // Clear deployment and import history before measuring one normal block.

  const queued = () => runtime.runtimeMempool!.runtimeTxs;
  expect(queued()).toHaveLength(0);
  await mine();
  const normal = queued().map(tx => tx.type);
  expect(normal.at(-1)).toBe('advanceJWatcherCursor');
  expect(normal.slice(0, -1)).toContain('observeJRange');
  await drain();
  expect(queued()).toHaveLength(0);

  runtime.scenarioMode = false;
  const free = normal.length - 1;
  const padding = LIMITS.MAX_RUNTIME_MEMPOOL_RUNTIME_TXS - free;
  enqueueRuntimeInput(runtime, {
    runtimeTxs: Array.from({ length: padding }, () => importTx),
    entityInputs: [],
  });
  expect(queued()).toHaveLength(padding);
  const before = head();
  await mine();
  expect(head()).toBeGreaterThan(before);
  queued().splice(0, padding); // Free only the filler, keeping any observation that the watcher admitted.
  await until(() => scanned() === head(), 'scan including the cursor after room became available');
  expect(queued().map(tx => tx.type)).toEqual(normal);
  expect(queued().at(-1)).toMatchObject({ type: 'advanceJWatcherCursor', data: { blockNumber: head() } });
}, 30_000);
