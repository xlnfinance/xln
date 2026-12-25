import { readAuthenticatedReceiptRange } from '../../../jurisdiction/adapter/receipt-root';
import { isTransientRpcUnavailableError } from '../../../jurisdiction/adapter/rpc-public';
import { expect, spyOn, test } from 'bun:test';
import { applyEntityInput } from '../../../entity/consensus';
import { runWatcherPoll } from '../../../jurisdiction/adapter/rpc/watcher/rpc-watcher-poll';
import type { RpcWatcherSession } from '../../../jurisdiction/adapter/rpc/watcher/rpc-watcher-types';
import { recordValidatorJHistory, rewindValidatorJHistory } from '../../../jurisdiction/machine/local-history';
import { createEntityProposalFixture } from '../../helpers/entity-proposal-fixture';
import { block42, fork42, reserveEventBlock, setup } from '../../helpers/jurisdiction/recovery-controller-fixture';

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
    const rewound = rewindValidatorJHistory(f.replica.state, f.replica.jHistory);
    if (!rewound) throw new Error('EXPECTED_REWOUND_HISTORY');
    f.replica.jHistory = rewound;
    f.chain.head = 41;
    await f.controller.pollNow();
    expect(exit).not.toHaveBeenCalled();
    expect(f.controller.isWatching()).toBe(true);
    expect(f.watcher.blockNumber).toBe(41n);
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


test('anchor-commit poll retains only cache through its anchor and performs no authenticated history read', async () => {
  const f = setup(42, 0);
  f.chain.replacement = block42.hash;
  f.watcher.disputeReferences = { bodies: {}, arguments: {}, startBlocks: { retained: 41, future: 99 } };
  const session: RpcWatcherSession = {
    env: f.env, generation: 1, interval: null, manualPolling: true, confirmationDepth: 0, pollMs: 1,
    lastSyncedBlock: 0, scanProgress: { scannedThroughHeight: 0, replicaScannedThrough: {} },
    pendingBlocks: new Map(), pendingHistoryRange: null, pendingHistoryWaitKey: '',
    pendingAnchor: { height: 42, replicaKeys: [f.key] }, pendingRewindReplicaKeys: [],
    lastAuthorityAuditKey: '', boardAnchorAudits: new Map(), reserveAnchorAudits: new Map(),
    actionNonceAudits: new Map(), debtAnchorAudits: new Map(), debtProvenanceAudits: new Set(),
    provenValues: new Map(), lastObservedHead: -1, lastCanonicalAuditAtMs: 0,
    transientFailures: 0, lastTransientLogAtMs: 0,
    rpcCooldown: { backoffMs: 0, untilMs: 0, releaseWait: null }, maxBlocksPerPoll: 256,
    txCounter: { value: 0, _seenLogs: { set: new Set(), order: [] } }, readWatchedErc20Tokens: async () => [],
  };
  try {
    await runWatcherPoll({ session, services: f.services, trace: { step: '', fromBlock: null, toBlock: null },
      isCancelled: () => false, emitDebug() {} });
    expect(session.pendingAnchor).toBeNull();
    expect(session.disputeReferences).toEqual({ bodies: {}, arguments: {}, startBlocks: { retained: 41 } });
    expect(f.reads).toEqual(['canonical']);
  } finally { await f.provider.destroy(); }
});


test('a malformed or stale single-node index retries the same range before accepting an empty page', async () => {
  const f = setup(41);
  f.chain.replacement = block42.hash;
  const read = (tip: string, logs: unknown) => readAuthenticatedReceiptRange(
    (method, params) => f.provider.send(method, params), 42, 42, [f.services.depositoryAddress],
    { chainId: 31337, indexedEvents: { checkpoints: [] } },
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

const restartAfterEmptyRead = async (f: ReturnType<typeof setup>) => {
  f.chain.replacement = block42.hash;
  f.controller.startWatching(f.env);
  await f.controller.pollNow();
  await f.controller.stopWatchingAndWait();
  expect(f.reads).toContain('eth_getBlockByNumber');
  const carried = f.env.infrastructure?.carriedJScanTips?.get(f.key);
  if (!carried) throw new Error('EXPECTED_AUTHENTICATED_EMPTY_PAGE');
  expect(carried.data.emptyRpcRanges).toMatchObject([{ from: 42, to: 42 }]);
  f.replica.jHistory = recordValidatorJHistory(f.replica.jHistory, carried.data, f.replica.state);
  f.env.infrastructure!.carriedJScanTips!.clear();
  f.reads.length = 0;
  f.heights.length = 0;
  f.controller.startWatching(f.env);
};

test('a reauthenticated empty suffix at the safe head restores only scan progress', async () => {
  const f = setup(41);
  try {
    await restartAfterEmptyRead(f);
    await f.controller.pollNow();
    expect(f.reads).toEqual(['canonical', 'eth_call']);
    expect(f.controller.getWatcherScanProgress()).toEqual({
      scannedThroughHeight: 42, replicaScannedThrough: { [f.key]: 42 },
    });
    expect(f.watcher.blockNumber).toBe(41n);
    expect(f.replica.state.lastFinalizedJHeight).toBe(41);
    expect(f.env.runtimeMempool?.runtimeTxs ?? []).toEqual([]);
  } finally { await f.controller.stopWatchingAndWait(); await f.provider.destroy(); }
});

test('restart authenticates the first new receipt once with both fences bound to the proven tip', async () => {
  const f = setup(41);
  try {
    await restartAfterEmptyRead(f);
    f.chain.next = await reserveEventBlock(f.replica.entityId);
    f.chain.head = 43;
    await f.controller.pollNow();
    expect(f.heights).toEqual([42, 43, 43, 42, 43]);
    expect(f.reads.filter(r => r === 'eth_getBlockReceipts')).toHaveLength(1);
    const blocks = f.env.runtimeMempool?.runtimeTxs.flatMap(tx => tx.type === 'observeJRange' ? tx.data.blocks : []);
    expect(blocks).toMatchObject([{ jHeight: 43, events: [{ type: 'ReserveUpdated' }] }]);
    expect(f.watcher.blockNumber).toBe(41n);
    expect(f.replica.state.lastFinalizedJHeight).toBe(41);
  } finally { await f.controller.stopWatchingAndWait(); await f.provider.destroy(); }
});

test('a wallet added since authentication forces fresh log discovery over the old suffix', async () => {
  const f = setup(41);
  try {
    await restartAfterEmptyRead(f);
    f.env.infrastructure!.externalWalletWatchOwners = new Map([
      [f.replica.entityId, new Map([[`0x${'66'.repeat(20)}`, 41]])],
    ]);
    await f.controller.pollNow();
    expect(f.heights).toEqual([41, 42, 42, 41, 42]);
    expect(f.watcher.blockNumber).toBe(41n);
  } finally { await f.controller.stopWatchingAndWait(); await f.provider.destroy(); }
});

test('a signer imported during the safe-head audit reads its own missing height', async () => {
  const f = setup(41);
  try {
    await restartAfterEmptyRead(f);
    const { replica } = createEntityProposalFixture('lagging', 1n, ['2']).createValidator('2');
    replica.state.config.jurisdiction = f.replica.state.config.jurisdiction!;
    replica.state.jHistoryFinality = { ...f.replica.state.jHistoryFinality!, proposerSignerId: replica.signerId };
    replica.state.lastFinalizedJHeight = 41;
    const key = `${replica.entityId}:${replica.signerId}`;
    const audit = f.services.readBlockHeaders;
    f.services.readBlockHeaders = async heights => {
      const headers = await audit(heights);
      f.env.state.eReplicas.set(key, replica);
      return headers;
    };
    await f.controller.pollNow();
    expect(f.heights).toEqual([41, 42, 42, 41, 42]);
    expect(f.env.infrastructure?.carriedJScanTips?.get(key)?.data).toMatchObject({
      coveredFrom: 42, scannedThroughHeight: 42, tipBlockHash: block42.hash,
    });
    expect(f.controller.getWatcherScanProgress().replicaScannedThrough[key]).toBe(42);
    expect(f.watcher.blockNumber).toBe(41n);
  } finally { await f.controller.stopWatchingAndWait(); await f.provider.destroy(); }
});

test('shutdown during the canonical audit cannot report a recovered scan', async () => {
  const f = setup(41);
  try {
    await restartAfterEmptyRead(f);
    const audit = f.services.readBlockHeaders;
    f.services.readBlockHeaders = heights => {
      f.controller.stopWatching();
      return audit(heights);
    };
    await f.controller.pollNow();
    expect(f.reads).toEqual(['canonical']);
    expect(f.controller.getWatcherScanProgress().scannedThroughHeight).toBe(0);
    expect(f.watcher.blockNumber).toBe(41n);
  } finally { await f.controller.stopWatchingAndWait(); await f.provider.destroy(); }
});

test('a newly listed token invalidates saved empty coverage even with no tracked wallet', async () => {
  const f = setup(41);
  try {
    await restartAfterEmptyRead(f);
    f.chain.listed = true;
    await f.controller.pollNow();
    expect(f.heights).toEqual([41, 42, 42, 41, 42]);
    const replacement = f.env.infrastructure?.carriedJScanTips?.get(f.key);
    expect(replacement?.data.emptyRpcRanges?.[0]?.from).toBe(42);
    expect(replacement?.data.emptyRpcRanges).not.toEqual(f.replica.jHistory!.emptyRpcRanges);
  } finally { await f.controller.stopWatchingAndWait(); await f.provider.destroy(); }
});

test('a changed covered tip triggers a targeted rewind before loading the filter', async () => {
  const f = setup(41);
  try {
    await restartAfterEmptyRead(f);
    f.chain.replacement = fork42.hash;
    await f.controller.pollNow();
    expect(f.reads).toEqual(['canonical']);
    expect(f.env.runtimeMempool?.runtimeTxs.map(tx => tx.type)).toEqual(['rewindJHistory']);
    expect(f.controller.getWatcherScanProgress().scannedThroughHeight).toBe(0);
  } finally { await f.controller.stopWatchingAndWait(); await f.provider.destroy(); }
});

test('a second-pass fork after the restored boundary publishes no receipt or scan', async () => {
  const f = setup(41);
  try {
    await restartAfterEmptyRead(f);
    f.chain.next = await reserveEventBlock(f.replica.entityId);
    f.chain.head = 43;
    f.chain.changeFence = true;
    await f.controller.pollNow();
    expect(f.heights).toEqual([42, 43, 43, 42, 43]);
    expect(f.controller.getWatcherScanProgress().scannedThroughHeight).toBe(0);
    expect(f.env.runtimeMempool?.runtimeTxs ?? []).toEqual([]);
    expect(f.controller.isWatching()).toBe(true);
    expect(f.watcher.blockNumber).toBe(41n);
  } finally { await f.controller.stopWatchingAndWait(); await f.provider.destroy(); }
});

test('a pending prefix round forces recovery and remains reserved for its signer', async () => {
  const f = setup(41);
  try {
    await restartAfterEmptyRead(f);
    const round = { targetEntityHeight: 1, parentFrameHash: block42.parentHash,
      jurisdictionRef: f.replica.jHistory!.jurisdictionRef, baseHeight: 41, attestations: new Map() };
    f.replica.jPrefixRound = round;
    await f.controller.pollNow();
    expect(f.heights).toEqual([41, 42, 42, 41, 42]);
    expect(f.replica.jPrefixRound).toBe(round);
    expect(round.attestations.size).toBe(0);
    expect(f.env.runtimeMempool?.runtimeTxs ?? []).toEqual([]);
    expect(f.env.runtimeMempool?.entityInputs ?? []).toEqual([]);
  } finally { await f.controller.stopWatchingAndWait(); await f.provider.destroy(); }
});

test('only the next committed Entity input certifies the resumed scan', async () => {
  const f = setup(41);
  try {
    f.replica.state.config.jurisdiction!.registrationBlock = 41;
    await restartAfterEmptyRead(f);
    await f.controller.pollNow();
    expect(f.heights).toEqual([]);
    expect(f.replica.state.lastFinalizedJHeight).toBe(41);
    expect(f.replica.state.reserves.size).toBe(0);
    const { workingReplica, outcome } = await applyEntityInput(f.env, f.replica, {
      entityId: f.replica.entityId, signerId: f.replica.signerId,
      entityTxs: [{ type: 'setHubConfig', data: { routingFeePPM: 888, baseFee: 123n } }],
    });
    expect(outcome).toEqual({ kind: 'committed' });
    expect(workingReplica.state.lastFinalizedJHeight).toBe(42);
    const prefix = workingReplica.certifiedFrameHead?.frame.jPrefixCertificate;
    expect(prefix?.attestations.has(f.replica.signerId)).toBe(true);
    expect(prefix?.selected.blocks).toEqual([]);
    expect(workingReplica.jHistory?.emptyRpcRanges).toBeUndefined();
    expect(f.watcher.blockNumber).toBe(41n);
  } finally { await f.controller.stopWatchingAndWait(); await f.provider.destroy(); }
});
