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
import { LIMITS } from '../../../config/constants';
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

test('an Entity imported after the first scan is caught up without waiting for the timer', async () => {
  const local = await startLocalChain(CHAIN_ID);
  chain = local.process;
  const live = await createJAdapter({ mode: 'rpc', chainId: CHAIN_ID, rpcUrl: local.rpcUrl, watchPollMs: NEVER_MS });
  adapter = live;
  await live.deployStack();
  const runtime = createEmptyEnv(SEED);
  env = runtime;
  runtime.quietRuntimeLogs = true;
  setScenarioStorageEnabled(runtime, false);
  ensureSignerKeysFromSeed(runtime, ['2'], SEED);
  const { depository, entityRegistry } = live.addresses;
  const replica = createJReplica(runtime, 'Late', depository);
  Object.assign(replica, { chainId: CHAIN_ID, watcherConfirmationDepth: 0, rpcs: [local.rpcUrl], contracts: { ...live.addresses } });
  attachLiveJAdapter(runtime, 'Late', live);
  startRuntimeLoop(runtime);

  const targetBlock = Number(await (live.provider as ethers.JsonRpcProvider).send('eth_blockNumber', []));
  const status = () => getJWatcherDrainStatus(runtime, { adapter: live, targetBlock });
  await until(() => isJWatcherDrainComplete(status()), 'first scan');
  await Bun.sleep(300); // A scan that advanced is followed by another at once. After that one the watcher sleeps.

  const signerId = deriveSignerAddressSync(SEED, '2').toLowerCase();
  const signer = new ethers.Wallet(ethers.hexlify(getSignerPrivateKey(runtime, signerId))).address;
  const entityId = generateLazyEntityId([signer], 1n).toLowerCase();
  const jurisdiction = createJurisdictionConfig('Late', depository, entityRegistry, local.rpcUrl, CHAIN_ID);
  const config = { mode: 'proposer-based' as const, threshold: 1n, validators: [signerId], shares: { [signerId]: 1n }, jurisdiction };
  enqueueRuntimeInput(runtime, {
    runtimeTxs: [createTestEntityImportRuntimeTx(runtime, { entityId, signerId, data: { isProposer: true, config } })],
    entityInputs: [],
  });
  await until(() => runtime.state.eReplicas.has(`${entityId}:${signerId}`), 'import');
  await until(() => isJWatcherDrainComplete(status()), 'catch-up of the imported Entity');
  expect(status().replicas).toHaveLength(1);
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
const importInProcess = async (seed: string) => {
  const booted = await bootScenario({ name: seed, seed, signerIds: ['1'], storageEnabled: false, mode: 'browservm' });
  const { env: runtime, jadapter, jurisdiction } = booted;
  adapter = jadapter;
  runtime.quietRuntimeLogs = true;
  const signer = new ethers.Wallet(ethers.hexlify(getSignerPrivateKey(runtime, '1'))).address;
  const signerId = signer.toLowerCase();
  const entityId = generateLazyEntityId([signer], 1n).toLowerCase();
  const config = { mode: 'proposer-based' as const, threshold: 1n, validators: [signerId], shares: { [signerId]: 1n }, jurisdiction };
  const importTx = createTestEntityImportRuntimeTx(runtime, { entityId, signerId, data: { isProposer: true, config } });
  const commitImport = () => commitRuntimeInput(runtime, { runtimeTxs: [importTx], entityInputs: [] });
  const ranges = (): number => (runtime.runtimeMempool?.runtimeTxs ?? []).filter(tx => tx.type === 'observeJRange').length;
  return { runtime, jadapter, importTx, commitImport, ranges };
};

test('the in-process chain, which scans on its events alone, scans for an imported Entity too', async () => {
  const { runtime, commitImport, ranges } = await importInProcess(SEED);
  runtime.scenarioMode = false;
  await commitImport();
  await until(() => ranges() > 0, 'scan of the import');
}, 30_000);

test('the in-process chain hands nothing to a Runtime that stopped it during the scan', async () => {
  const { runtime, jadapter, commitImport, ranges } = await importInProcess(`${SEED}-stop`);
  await commitImport();
  runtime.scenarioMode = false;
  const before = ranges();
  jadapter.wakeWatcher();
  await jadapter.stopWatchingAndWait();
  await Bun.sleep(50);
  expect(ranges()).toBe(before);
}, 30_000);

test('the in-process chain reads again after the Runtime was full', async () => {
  const { runtime, jadapter, importTx, commitImport, ranges } = await importInProcess(`${SEED}-full`);
  await commitImport();
  runtime.scenarioMode = false;
  const queued = (runtime.runtimeMempool ??= { runtimeTxs: [], entityInputs: [] }).runtimeTxs;
  queued.push(...Array.from({ length: LIMITS.MAX_RUNTIME_MEMPOOL_RUNTIME_TXS - queued.length }, () => importTx));
  const before = ranges();
  jadapter.wakeWatcher();
  await Bun.sleep(50);
  expect(ranges()).toBe(before);
  queued.length = 0;
  await until(() => ranges() > 0, 'scan after the queue had room');
}, 30_000);
