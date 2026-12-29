import { expect, spyOn, test } from 'bun:test';
import { ethers } from 'ethers';
import { sealedHeader } from '../../helpers/jurisdiction/sealed-header';
import { Depository__factory, EntityRegistry__factory } from '../../../../jurisdictions/typechain-types';
import { readAuthenticatedReceiptRange } from '../../../jurisdiction/adapter/receipt-root';
import { createRpcWatcherController } from '../../../jurisdiction/adapter/rpc/watcher/rpc-watcher-controller';
import { startWatcherFromStorageAnchor } from '../../../jurisdiction/adapter/rpc/watcher/rpc-watcher-anchor-start';
import { runWatcherPoll } from '../../../jurisdiction/adapter/rpc/watcher/rpc-watcher-poll';
import type { RpcWatcherServices, RpcWatcherSession } from '../../../jurisdiction/adapter/rpc/watcher/rpc-watcher-types';
import { isTransientRpcUnavailableError } from '../../../jurisdiction/adapter/rpc-public';
import type { JAdapter } from '../../../jurisdiction/adapter/types';
import { getMinimumScannedSignerJHeight } from '../../../jurisdiction/adapter/watcher';
import { rewindValidatorJHistory } from '../../../jurisdiction/machine/local-history';
import { readStalledChains } from '../../../node/orchestrator/mesh/mesh-common';
import { RpcAnswerError } from '../../../protocol/errors/j-adapter-failure';
import { ensureRuntimeInfrastructure } from '../../../runtime/envelope/replica-envelope';
import { createEntityProposalFixture } from '../../helpers/entity-proposal-fixture';
import { createTestJReplica } from '../../helpers/j-replica';
import { createJurisdictionConfig } from '../../../scenarios/harness/boot';
import { safeStringify } from '../../../protocol/serialization';

const hash = (n: number) => ethers.zeroPadValue(ethers.toBeHex(n), 32);
const depositoryAddress = `0x${'aa'.repeat(20)}`;
const entityRegistryAddress = `0x${'bb'.repeat(20)}`;
const block41 = sealedHeader({ number: 41, parentHash: hash(40), stateRoot: hash(0) });
const block42 = sealedHeader({ number: 42, parentHash: block41.hash, stateRoot: hash(0) });
const fork42 = sealedHeader({ number: 42, parentHash: block41.hash, stateRoot: hash(0), extraData: '0xbb' });
const block43 = sealedHeader({ number: 43, parentHash: block42.hash, stateRoot: hash(0) });
const localHash = (height: number) => height === 41 ? block41.hash : height === 42 ? block42.hash : hash(height);

const setup = (certified: number, durable = 41) => {
  const { env, replica } = createEntityProposalFixture('recovery-controller', 1n, ['1']).createValidator('1');
  env.scenarioMode = true;
  const watcher = createTestJReplica({ name: 'recovery', chainId: 31337, blockNumber: BigInt(durable),
    entityRegistryDeploymentBlock: 1, contracts: { depository: depositoryAddress, entityRegistry: entityRegistryAddress } });
  env.state.jReplicas.set(watcher.name, watcher);
  replica.state.config.jurisdiction = createJurisdictionConfig(watcher.name, depositoryAddress,
    entityRegistryAddress, 'http://127.0.0.1:1', 31337);
  const jurisdictionRef = `stack:31337:${depositoryAddress}`;
  replica.state.lastFinalizedJHeight = certified;
  replica.state.jHistoryFinality = { jurisdictionRef, baseHeight: 0, finalizedThroughHeight: certified,
    tipBlockHash: localHash(certified), eventHistoryRoot: hash(0),
    proposerSignerId: replica.signerId, proposerSignature: '0x', entityHeight: 1 };
  replica.jHistory = { jurisdictionRef, scannedThroughHeight: 42, contiguousThroughHeight: 42,
    tipBlockHash: localHash(42), eventBlocks: new Map(), blockHashes: new Map([[41, localHash(41)], [42, localHash(42)]]) };
  const key = `${replica.entityId}:${replica.signerId}`;
  env.state.eReplicas.set(key, replica);
  const reads: string[] = [];
  class FixtureProvider extends ethers.JsonRpcProvider {
    override async send(method: string, params: unknown[]): Promise<unknown> {
      reads.push(method);
      if (method === 'eth_chainId') return '0x7a69';
      if (method === 'eth_call') return hash(1);
      if (method === 'eth_getLogs' && chain.refusesLogs) throw new RpcAnswerError('limit exceeded');
      if (method === 'eth_getLogs') return [];
      if (method === 'eth_getBlockByNumber') {
        const height = Number(params[0]);
        if (height === 41) return block41;
        if (height === 42) return chain.replacement === block42.hash ? block42 : fork42;
        if (height === 43) return block43;
      }
      throw new Error(`UNEXPECTED_RECOVERY_READ:${method}`);
    }
  }
  const provider = new FixtureProvider(undefined, 31337, { staticNetwork: true });
  const depository = Depository__factory.connect(depositoryAddress, provider);
  const entityRegistry = EntityRegistry__factory.connect(entityRegistryAddress, provider);
  const chain = { head: 42, replacement: fork42.hash, refusesLogs: false };
  const services: RpcWatcherServices = {
    provider, mode: 'browservm', chainId: 31337, depositoryAddress, entityRegistryAddress,
    getDepository: () => depository, getEntityRegistry: () => entityRegistry,
    getLiveDepositoryAddress: async () => depositoryAddress,
    getLiveEntityRegistryAddress: async () => entityRegistryAddress,
    assertStackBindingVerified() {}, readCurrentBlockNumber: async () => chain.head,
    readSafeBlockNumber: async () => chain.head,
    readSecretReveals: async () => { throw new Error('TEST_SECRET_READ_UNEXPECTED'); },
    readBlockHeaders: async heights => {
      reads.push('canonical');
      return heights.map(jHeight => ({ jHeight, jBlockHash: jHeight === 42 ? chain.replacement : localHash(jHeight) }));
    },
    sendAuthenticatedBatch: calls => Promise.all(calls.map(call => provider.send(call.method, call.params))),
    logPageWidths: new Map(),
    resolveFinalityDepth: () => 0, isTransientRpcUnavailable: isTransientRpcUnavailableError,
  };
  return { env, replica, watcher, key, reads, chain, services, controller: createRpcWatcherController(services), provider };
};

test('controller restart reconciles 41/42 A-to-B, waits for rewind, then recovers without publishing 42', async () => {
  const f = setup(41);
  const exit = spyOn(process, 'exit').mockImplementation(() => { throw new Error('FATAL_EXIT'); });
  try {
    f.controller.startWatching(f.env);
    await f.controller.pollNow();
    expect(exit).not.toHaveBeenCalled();
    expect(f.reads).toEqual(['canonical']);
    expect(f.env.runtimeMempool?.runtimeTxs.map(tx => tx.type)).toEqual(['rewindJHistory']);
    await f.controller.pollNow();
    expect(f.reads).toEqual(['canonical', 'canonical']);
    expect(f.env.runtimeMempool?.runtimeTxs).toHaveLength(1);
    f.replica.jHistory = rewindValidatorJHistory(f.replica.state, f.replica.jHistory);
    f.chain.head = 41;
    await f.controller.pollNow();
    expect(exit).not.toHaveBeenCalled();
    expect(f.controller.isWatching()).toBe(true);
    expect(f.watcher.blockNumber).toBe(41n);
    expect(f.controller.getFinalizedHistoryConflictHeight()).toBeNull();
    expect(f.env.runtimeMempool?.runtimeTxs.some(tx => tx.type === 'advanceJWatcherCursor')).toBe(false);
  } finally {
    await f.controller.stopWatchingAndWait();
    exit.mockRestore();
    await f.provider.destroy();
  }
});

test('controller restart rejects a changed certified 42 before any recovery or cursor publication', async () => {
  const f = setup(42);
  const exit = spyOn(process, 'exit').mockImplementation(() => { throw new Error('FATAL_EXIT'); });
  try {
    f.controller.startWatching(f.env);
    await expect(f.controller.pollNow()).rejects.toThrow('FATAL_EXIT');
    expect(exit).toHaveBeenCalledTimes(1);
    expect(f.reads).toEqual(['canonical']);
    expect(f.controller.isWatching()).toBe(false);
    expect(f.controller.getFinalizedHistoryConflictHeight()).toBe(42);
    expect(f.env.runtimeMempool?.runtimeTxs ?? []).toEqual([]);
  } finally {
    await f.controller.stopWatchingAndWait();
    exit.mockRestore();
    await f.provider.destroy();
  }
});

test('controller restart at a fresh certified anchor with no dispute starts reads no receipt history', async () => {
  const f = setup(42, 0);
  f.chain.replacement = block42.hash;
  const exit = spyOn(process, 'exit').mockImplementation(() => { throw new Error('FATAL_EXIT'); });
  try {
    f.controller.startWatching(f.env);
    await f.controller.pollNow();
    expect(exit).not.toHaveBeenCalled();
    expect(f.reads).toEqual(['canonical']);
    const cursor = f.env.runtimeMempool?.runtimeTxs.find(tx => tx.type === 'advanceJWatcherCursor');
    expect(cursor?.data.blockNumber).toBe(42);
  } finally {
    await f.controller.stopWatchingAndWait();
    exit.mockRestore();
    await f.provider.destroy();
  }
});

test('ten minutes without a newly read block are reported, also when the endpoint announces one', async () => {
  const f = setup(42, 0);
  f.chain.replacement = block42.hash;
  f.chain.refusesLogs = true;
  const adapter = { ...f.controller, chainId: 31337 } as unknown as JAdapter;
  ensureRuntimeInfrastructure(f.env).liveJAdapters = new Map([[f.watcher.name, adapter]]);
  const clock = spyOn(Date, 'now');
  const pollAt = async (nowMs: number, head: number): Promise<number | null> => {
    clock.mockReturnValue(nowMs);
    f.chain.head = head;
    await f.controller.pollNow();
    return f.controller.getHeadMovedAtMs();
  };
  try {
    // A chain that nobody watches is never reported.
    expect(readStalledChains(f.env, 9_000_000)).toEqual([]);
    clock.mockReturnValue(500);
    f.controller.startWatching(f.env);
    // An endpoint that never answers is counted from here.
    expect(f.controller.getHeadMovedAtMs()).toBe(500);
    expect(await pollAt(1_000, 42)).toBe(1_000);
    expect(await pollAt(2_000, 42)).toBe(1_000);
    // The endpoint announces block 43 and shows its header, but refuses its logs.
    expect(await pollAt(600_000, 43)).toBe(1_000);
    expect(f.reads.at(-1)).toBe('eth_getLogs');
    // Ten quiet minutes are not an alarm yet.
    expect(readStalledChains(f.env, 601_000)).toEqual([]);
    expect(readStalledChains(f.env, 601_001)).toEqual([31337]);
  } finally {
    clock.mockRestore();
    await f.controller.stopWatchingAndWait();
    await f.provider.destroy();
  }
});

const anchorSession = (env: RpcWatcherSession['env'], replicaKeys: string[]): RpcWatcherSession => ({
  env, generation: 1, interval: null, manualPolling: true, wakePending: false, advanced: false,
  confirmationDepth: 0, pollMs: 1,
  lastSyncedBlock: 0, scanProgress: { scannedThroughHeight: 0 },
  pendingHistoryRange: null, pendingHistoryWaitKey: '',
  pendingAnchor: { height: 42, replicaKeys }, pendingRewindReplicaKeys: [],
  lastAuthorityAuditKey: '', boardAnchorAudits: new Map(), reserveAnchorAudits: new Map(),
  actionNonceAudits: new Map(), debtAnchorAudits: new Map(), debtProvenanceAudits: new Set(),
  provenValues: new Map(), lastObservedHead: -1, readHead: { height: 0, movedAtMs: 0 }, lastCanonicalAuditAtMs: 0,
  transientFailures: 0, unfitPolls: 0, lastTransientLogAtMs: 0,
  rpcCooldown: { backoffMs: 0, untilMs: 0, releaseWait: null }, maxBlocksPerPoll: 256,
  txCounter: { value: 0, _seenLogs: { set: new Set(), order: [] } }, readWatchedErc20Tokens: async () => [],
});

test('anchor-commit poll retains only cache through its anchor and performs no authenticated history read', async () => {
  const f = setup(42, 0);
  f.chain.replacement = block42.hash;
  f.watcher.disputeReferences = { bodies: {}, arguments: {}, startBlocks: { retained: 41, future: 99 } };
  const session = anchorSession(f.env, [f.key]);
  try {
    await runWatcherPoll({ session, services: f.services, trace: { step: '', fromBlock: null, toBlock: null },
      isCancelled: () => false, emitDebug() {} });
    expect(session.pendingAnchor).toBeNull();
    expect(session.disputeReferences).toEqual({ bodies: {}, arguments: {}, startBlocks: { retained: 41 } });
    expect(f.reads).toEqual(['canonical']);
  } finally { await f.provider.destroy(); }
});

test('a j_anchor that one Entity committed and another dropped resumes full history from the lower one', async () => {
  const f = setup(42, 0);
  // The second Entity stays at its base with no 'j_anchor' queued: its proposer dropped it.
  const refused = createEntityProposalFixture('recovery-controller-refused', 1n, ['1']).createValidator('1').replica;
  refused.state.config.jurisdiction = createJurisdictionConfig(f.watcher.name, depositoryAddress,
    entityRegistryAddress, 'http://127.0.0.1:1', 31337);
  const refusedKey = `${refused.entityId}:${refused.signerId}`;
  f.env.state.eReplicas.set(refusedKey, refused);
  const session = anchorSession(f.env, [f.key, refusedKey]);
  const events: Array<Record<string, unknown>> = [];
  try {
    const waiting = await startWatcherFromStorageAnchor({ session, services: f.services, watcherReplica: f.watcher,
      safeToBlock: 42, isCancelled: () => false, isPaused: () => false,
      emitDebug: payload => { events.push(payload); } });
    expect(waiting).toBe(false);
    expect(session.pendingAnchor).toBeNull();
    expect(events).toEqual([{ event: 'j_watch_anchor_refused', height: 42, replicas: [refusedKey] }]);
    expect(session.lastSyncedBlock).toBe(0);
    expect(getMinimumScannedSignerJHeight(f.env, f.watcher)).toBe(0);
  } finally { await f.provider.destroy(); }
});

test('the watcher of a held seat reads the history, because the seat commits no j_anchor', async () => {
  const f = setup(42, 0);
  const seat = createEntityProposalFixture('recovery-controller-held', 1n, ['1']).createValidator('1').replica;
  seat.state.config.jurisdiction = createJurisdictionConfig(f.watcher.name, depositoryAddress,
    entityRegistryAddress, 'http://127.0.0.1:1', 31337);
  const key = `${seat.entityId}:${seat.signerId}`;
  f.env.state.eReplicas = new Map([[key, { ...seat, memberSync: { signsFrom: seat.state.height, answers: new Map() } }]]);
  const asked: number[][] = [];
  const start = () => startWatcherFromStorageAnchor({ session: { ...anchorSession(f.env, []), pendingAnchor: null },
    services: { ...f.services, mode: 'rpc', readBlockHeaders: async heights => { asked.push([...heights]); return []; } },
    watcherReplica: f.watcher, safeToBlock: 42, isCancelled: () => false, isPaused: () => false, emitDebug() {} });
  try {
    expect(await start()).toBe(false);
    expect(asked).toEqual([]);
    // The same seat without the hold starts from the anchor.
    f.env.state.eReplicas.set(key, seat);
    await expect(start()).rejects.toThrow('J_ANCHOR_START_HEADER_MISSING:42');
  } finally { await f.provider.destroy(); }
});

test('a malformed or stale single-node index retries the same range before accepting an empty page', async () => {
  const f = setup(41);
  f.chain.replacement = block42.hash;
  const read = (tip: string, logs: unknown) => readAuthenticatedReceiptRange(
    (method, params) => f.provider.send(method, params), 42, 42, [depositoryAddress],
    { chainId: 31337, indexedEvents: { checkpoints: () => [], widths: new Map() } },
    async calls => {
      if (!calls.some(call => call.method === 'eth_getLogs')) {
        return Promise.all(calls.map(call => f.provider.send(call.method, call.params)));
      }
      expect(calls.map(call => call.method)).toEqual(['eth_chainId', 'eth_getBlockByNumber', 'eth_getLogs']);
      return ['0x7a69', { number: '0x2a', hash: tip }, logs];
    },
  );
  try {
    for (const result of [() => read(fork42.hash, []), () => read(block42.hash, [null])]) {
      const failure = await result().then(() => undefined, error => error);
      expect(isTransientRpcUnavailableError(failure)).toBe(true);
    }
    expect((await read(block42.hash, [])).logs).toEqual([]);
  } finally { await f.provider.destroy(); }
});

test('canonical unfinalized suffix is reauthenticated before its lost cache can advance the cursor', async () => {
  const f = setup(41);
  f.chain.replacement = block42.hash;
  try {
    f.controller.startWatching(f.env);
    await f.controller.pollNow();
    expect(f.reads).toContain('eth_getBlockByNumber');
    expect(f.reads).toContain('eth_getLogs');
    expect(f.controller.isWatching()).toBe(true);
    expect(f.watcher.blockNumber).toBe(41n);
    expect(f.env.runtimeMempool?.runtimeTxs.some(tx => tx.type === 'advanceJWatcherCursor') ?? false).toBe(false);
  } finally { await f.controller.stopWatchingAndWait(); await f.provider.destroy(); }
});

test('S4-3: rpc watcher debug payloads strip credentials, path, and query tokens from rpcUrl', async () => {
  const f = setup(41);
  const events: Array<Record<string, unknown>> = [];
  f.env.infrastructure = {
    ...f.env.infrastructure,
    p2p: {
      sendDebugEvent: payload => events.push(payload),
    } as never,
  };
  const controller = createRpcWatcherController({
    ...f.services,
    rpcUrl: 'https://user:secret-pass@rpc.example.com:8545/rpc/api-key-123?token=abc',
    readCurrentBlockNumber: async () => { throw new Error('ECONNREFUSED'); },
    isTransientRpcUnavailable: () => true,
  });
  try {
    controller.startWatching(f.env);
    await controller.pollNow();
    const transient = events.find(event => event['event'] === 'j_watch_transient_rpc_unavailable');
    expect(transient).toBeDefined();
    expect(transient?.['rpcUrl']).toBe('https://rpc.example.com:8545');
    expect(safeStringify(events)).not.toContain('secret-pass');
    expect(safeStringify(events)).not.toContain('api-key-123');
    expect(safeStringify(events)).not.toContain('token=abc');
  } finally {
    await controller.stopWatchingAndWait();
    await f.provider.destroy();
  }
});

test('startWatching on a fatal-halted watcher refuses to install a zombie session', async () => {
  const f = setup(42);
  const events: Array<Record<string, unknown>> = [];
  f.env.infrastructure = {
    ...f.env.infrastructure,
    p2p: { sendDebugEvent: payload => events.push(payload) } as never,
  };
  let depositoryListenerClears = 0;
  let registryListenerClears = 0;
  const depository = f.services.getDepository();
  const entityRegistry = f.services.getEntityRegistry();
  const origDepClear = depository.removeAllListeners.bind(depository);
  const origRegClear = entityRegistry.removeAllListeners.bind(entityRegistry);
  depository.removeAllListeners = (...args) => { depositoryListenerClears += 1; return origDepClear(...args); };
  entityRegistry.removeAllListeners = (...args) => { registryListenerClears += 1; return origRegClear(...args); };
  const exit = spyOn(process, 'exit').mockImplementation(() => { throw new Error('FATAL_EXIT'); });
  try {
    f.controller.startWatching(f.env);
    await expect(f.controller.pollNow()).rejects.toThrow('FATAL_EXIT');
    expect(f.controller.isWatching()).toBe(false);
    expect(f.controller.getHeadMovedAtMs()).toBeNull();
    const haltedProgress = f.controller.getWatcherScanProgress();
    const readsBeforeRestart = f.reads.length;
    const clearsBeforeRestart = [depositoryListenerClears, registryListenerClears];

    // Calling startWatching repeatedly must not reinstall a session, clear listeners, or reset progress.
    f.controller.startWatching(f.env);
    f.controller.startWatching(f.env);
    expect(f.controller.isWatching()).toBe(false);
    expect(f.controller.getHeadMovedAtMs()).toBeNull();
    expect(f.controller.getWatcherScanProgress()).toBe(haltedProgress);
    expect([depositoryListenerClears, registryListenerClears]).toEqual(clearsBeforeRestart);
    const alreadyHalted = events.filter(event => event['event'] === 'j_watch_fatal_already_halted');
    expect(alreadyHalted).toHaveLength(2);
    expect(alreadyHalted[0]).toMatchObject({ lastSyncedBlock: 42 });
    await f.controller.pollNow();
    expect(f.reads).toHaveLength(readsBeforeRestart);
    expect(exit).toHaveBeenCalledTimes(1);
  } finally {
    await f.controller.stopWatchingAndWait();
    exit.mockRestore();
    await f.provider.destroy();
  }
});
