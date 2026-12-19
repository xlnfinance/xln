import { afterEach, describe, expect, test } from 'bun:test';
import { rmSync } from 'fs';
import { join } from 'path';

import { generateLazyEntityId } from '../../../entity/factory';
import { LIMITS } from '../../../config/constants';
import { enqueueJHistoryRange } from '../../../jurisdiction/adapter/events/history-ingress';
import { markLocalRuntimeAdapterCommandTx } from '../../../runtime/command/frontier-auth';
import { runtimeAdapterCommandLaneId } from '../../../runtime/command/frontier';
import { initCrontab } from '../../../entity/scheduler';
import { computeEntityAccountValueHash } from '../../../entity/consensus/state-root';
import { PersistentEntityAccountMap } from '../../../entity/state/persistent-account-map';
import { isPersistentEntityCollectionMap } from '../../../entity/state/persistent-collection-map';
import { dbRootPath } from '../../../runtime/replica/platform';
import { safeStringify } from '../../../protocol/serialization';
import { registerStructuredLogSink } from '../../../support/logger';
import {
  closeInfraDb,
  closeRuntimeDb,
  applyRuntimeInput,
  createEmptyEnv,
  enqueueRuntimeInput,
  getRuntimeWalDb,
  getRuntimeStorageDb,
  handleInboundP2PEntityInput,
  processRuntime,
  registerRuntimeFrameCommitCallback,
} from '../../../runtime';
import { decodeBuffer, encodeBuffer } from '../../../node/storage/codec/codec';
import { KEY_HEAD } from '../../../node/storage/keys';
import { importEntity } from '../../../runtime/registration/entity-creation';
import { readStorageHead } from '../../../node/storage';
import {
  buildCanonicalEntityReplicaSnapshot,
  buildDurableRuntimeMachineSnapshot,
  restoreDurableRuntimeSnapshot,
} from '../../../node/storage/wal/snapshot';
import type { ConsensusConfig, EntityInput, EntityReplica, EntityState, JurisdictionConfig } from '../../../entity/types';
import type { RuntimeReplica, RoutedEntityInput, RuntimeInput, RuntimeTx } from '../../../runtime/types';
import { enableStrictScenario } from '../../../scenarios/harness/helpers';
import { markLocalJAuthorityRuntimeTx } from '../../../jurisdiction/machine/registration-evidence';
import { readStorageFrameRecord } from '../../../node/storage/read/read';
import { createTestJReplica } from '../../helpers/j-replica';

const TEST_RUN_ID = `${process.pid}-${Date.now()}`;
const cleanupNamespaces: string[] = [];

const address = (byte: string): string => `0x${byte.repeat(20)}`;
const hash = (byte: string): string => `0x${byte.repeat(32)}`;

const cleanupRuntimeStorage = (namespace: string): void => {
  const base = join(dbRootPath, namespace);
  for (const suffix of ['', '-storage-current', '-storage-previous', '-wal', '-events', '-infra']) {
    rmSync(`${base}${suffix}`, { recursive: true, force: true });
  }
};

afterEach(() => {
  // Reject policy is read once per frame by the Runtime loop; tests that pin
  // the production branch must not leak it into the fail-fast default.
  delete process.env['XLN_REJECT_FAIL_FAST'];
  while (cleanupNamespaces.length > 0) cleanupRuntimeStorage(cleanupNamespaces.pop()!);
});

const jurisdiction: JurisdictionConfig = {
  name: 'AtomicityTestnet',
  address: 'rpc://atomicity-testnet',
  chainId: 31_337,
  depositoryAddress: address('d1'),
  entityRegistryAddress: address('e1'),
};

const makeAliasedBoardRuntimeInput = (): {
  boards: ConsensusConfig[];
  runtimeInput: RuntimeInput;
} => {
  const sharedJurisdiction = { ...jurisdiction };
  const makeBoard = (validators: string[]): ConsensusConfig => ({
    mode: 'proposer-based',
    threshold: 1n,
    validators,
    shares: Object.fromEntries(validators.map(validator => [validator, 1n])),
    jurisdiction: sharedJurisdiction,
  });
  const boards = [
    makeBoard(['1', '2', '3', '4']),
    makeBoard(['6', '7', '8', '9']),
    makeBoard(['5']),
  ];
  return {
    boards,
    runtimeInput: {
      runtimeTxs: boards.flatMap(config => config.validators.map((signerId, index) => importEntity({
        entityId: hash(signerId.padStart(2, '0').slice(-2)),
        signerId,
        entitySeed: `runtime-frame-atomicity:${signerId}`,
        data: {
          config,
          isProposer: index === 0,
          position: { x: index, y: 0, z: 0 },
        },
      }))),
      entityInputs: [],
    },
  };
};

const installJurisdiction = (env: RuntimeReplica): void => {
  env.activeJurisdiction = jurisdiction.name;
  env.state.jReplicas.set(jurisdiction.name, createTestJReplica({
    name: jurisdiction.name,
    rpcs: [jurisdiction.address!],
    chainId: jurisdiction.chainId,
    contracts: {
      account: address('a1'),
      depository: jurisdiction.depositoryAddress,
      entityRegistry: jurisdiction.entityRegistryAddress,
      clauseEvaluator: address('f1'),
    },
  }));
};

const board = (leader: string, validator: string): ConsensusConfig => ({
  mode: 'proposer-based',
  threshold: 2n,
  validators: [leader, validator],
  shares: { [leader]: 1n, [validator]: 1n },
  jurisdiction,
});

const makeEntityState = (entityId: string, config: ConsensusConfig): EntityState => ({
  entityId,
  entityEncryptionPublicKey: `0x${'44'.repeat(32)}`,
  height: 0,
  timestamp: 1_000,
  nonces: new Map(),
  proposals: new Map(),
  config,
  reserves: new Map(),
  accounts: PersistentEntityAccountMap.empty(entityId, computeEntityAccountValueHash),
  deferredAccountProposals: new Map(),
  lastFinalizedJHeight: 0,
  profile: {
    name: 'Atomicity entity',
    isHub: false,
    avatar: '',
    bio: '',
    website: '',
  },
  paybook: { entries: new Map(), feesEarned: 0n },
  crontabState: initCrontab(),
  swapTradingPairs: [],
  crossJurisdictionBookAdmissions: new Map(),
});

const installValidatorReplica = (
  env: RuntimeReplica,
  leader: string,
  validator: string,
): EntityReplica => {
  const config = board(leader, validator);
  const entityId = generateLazyEntityId(config.validators, config.threshold).toLowerCase();
  const replica: EntityReplica = {
    entityId,
    signerId: validator,
    entityEncPubKey: '',
    mempool: [],
    isProposer: false,
    state: makeEntityState(entityId, config),
  };
  env.state.eReplicas.set(`${entityId}:${validator}`, replica);
  return replica;
};

const importReplicaTx = (slot: string) => {
  const leader = address(`${slot}1`);
  const validator = address(`${slot}2`);
  const config = board(leader, validator);
  return importEntity({
    entityId: generateLazyEntityId(config.validators, config.threshold).toLowerCase(),
    signerId: validator,
    entitySeed: `runtime-frame-atomicity:${slot}`,
    data: {
      config,
      isProposer: false,
      profileName: `Imported ${slot}`,
    },
  });
};

const localImportReplicaTx = (env: RuntimeReplica, slot: string) => {
  const signerId = env.runtimeId!;
  const coValidatorId = address(`${slot}f`);
  const config: ConsensusConfig = {
    mode: 'proposer-based',
    threshold: 2n,
    validators: [signerId, coValidatorId],
    shares: { [signerId]: 1n, [coValidatorId]: 1n },
    jurisdiction,
  };
  return importEntity({
    entityId: generateLazyEntityId(config.validators, config.threshold).toLowerCase(),
    signerId,
    entitySeed: `runtime-frame-atomicity:local:${slot}`,
    data: {
      config,
      isProposer: true,
      profileName: `Local ${slot}`,
    },
  });
};

const exactQueuedInput = (env: RuntimeReplica): RuntimeInput => ({
  runtimeTxs: env.runtimeMempool?.runtimeTxs ?? [],
  entityInputs: env.runtimeMempool?.entityInputs ?? [],
  ...(env.runtimeMempool?.jInputs?.length ? { jInputs: env.runtimeMempool.jInputs } : {}),
});

const corruptCurrentHeadAhead = async (env: RuntimeReplica): Promise<void> => {
  const currentDb = getRuntimeStorageDb(env);
  const head = await readStorageHead(currentDb);
  if (!head) throw new Error('TEST_STORAGE_CURRENT_HEAD_MISSING');
  const batch = currentDb.batch();
  batch.put(KEY_HEAD, encodeBuffer({ ...head, latestHeight: head.latestHeight + 1 }));
  await batch.write({ sync: true });
  // A live Runtime reconciles inherited disk once, when the namespace opens.
  // This helper sabotages current after that decision, so the next persist
  // must re-read heads the way a freshly opened process would.
  if (env.infrastructure) env.infrastructure.storageWalRecovered = false;
};

const closeTestEnv = async (env: RuntimeReplica): Promise<void> => {
  await closeRuntimeDb(env);
  await closeInfraDb(env);
};

describe('runtime frame atomicity', () => {
  test.each([false, true])(
    'full RuntimeTx capacity defers addressed Entity work until its carried J tip fits (quiesce=%s)',
    async quiescing => {
      const env = createEmptyEnv(`carried scan capacity ${TEST_RUN_ID}`);
      env.scenarioMode = true;
      env.quietRuntimeLogs = true;
      env.runtimeConfig = { ...env.runtimeConfig, storage: { ...env.runtimeConfig?.storage, enabled: true } };
      installJurisdiction(env);
      cleanupNamespaces.push(env.dbNamespace!);
      const baseline = localImportReplicaTx(env, 'a');
      const key = `${baseline.entityId}:${baseline.signerId}`;
      const committed: RuntimeInput[] = [];
      const unsubscribe = registerRuntimeFrameCommitCallback(env, ({ runtimeInput }) => committed.push(runtimeInput));
      try {
        enqueueRuntimeInput(env, { runtimeTxs: [baseline], entityInputs: [] });
        await processRuntime(env);
        committed.length = 0;
        const headers = Array.from({ length: 90 }, (_, i) => ({
          jHeight: i + 1,
          jBlockHash: `0x${(i + 1).toString(16).padStart(64, '0')}`,
        }));
        enqueueJHistoryRange(
          env,
          [],
          90,
          headers[89]!.jBlockHash,
          jurisdiction.depositoryAddress,
          headers,
          jurisdiction.chainId,
        );
        expect(env.state.eReplicas.get(key)?.jHistory).toBeUndefined();
        expect(env.infrastructure?.carriedJScanTips?.get(key)?.data.scannedThroughHeight).toBe(90);
        const sibling = localImportReplicaTx(env, 'b');
        enqueueRuntimeInput(env, { runtimeTxs: [sibling], entityInputs: [] });
        await processRuntime(env);
        committed.length = 0;
        const laneId = runtimeAdapterCommandLaneId('capacity', 'accepted-order');
        const runtimeTxs = Array.from({ length: LIMITS.MAX_RUNTIME_INPUT_RUNTIME_TXS }, (_, i) =>
          markLocalRuntimeAdapterCommandTx({
            type: 'recordRuntimeAdapterCommand' as const,
            data: {
              laneId,
              sequence: i + 1,
              commandId: `capacity-command:${i + 1}`,
              inputHash: hash('42'),
              expiresAtMs: null,
            },
          }),
        );
        const addressed: EntityInput = { entityId: baseline.entityId, signerId: baseline.signerId, entityTxs: [] };
        enqueueRuntimeInput(env, { runtimeTxs, entityInputs: [addressed] });
        await processRuntime(env);
        expect(committed).toHaveLength(1);
        expect(committed[0]?.runtimeTxs).toEqual(runtimeTxs);
        // The pre-fix frame executed this input against stale history while its
        // required 90-block carry was silently left outside the full WAL input.
        expect(committed[0]?.entityInputs).toEqual([]);
        expect(env.runtimeMempool?.entityInputs).toEqual([addressed]);
        expect(env.infrastructure?.runtimeAdapterCommandFrontiers?.get(laneId)?.lastContiguousSequence).toBe(
          LIMITS.MAX_RUNTIME_INPUT_RUNTIME_TXS,
        );
        expect(env.infrastructure?.carriedJScanTips?.get(key)?.data.scannedThroughHeight).toBe(90);
        const fullRecord = await readStorageFrameRecord(getRuntimeWalDb(env), env.state.height);
        expect(fullRecord?.runtimeInput.runtimeTxs).toHaveLength(LIMITS.MAX_RUNTIME_INPUT_RUNTIME_TXS);
        expect(fullRecord?.runtimeInput.entityInputs).toEqual([]);
        const newer: EntityInput = { entityId: sibling.entityId, signerId: sibling.signerId, entityTxs: [] };
        enqueueRuntimeInput(env, { runtimeTxs: [], entityInputs: [newer] });
        if (quiescing) {
          env.scenarioMode = false;
          env.infrastructure!.persistenceQuiescing = true;
          expect(() => enqueueRuntimeInput(env, { runtimeTxs: [], entityInputs: [newer] })).toThrow(
            'RUNTIME_INPUT_INGRESS_AFTER_PERSISTENCE_PAUSE',
          );
        }
        await processRuntime(env);
        expect(committed).toHaveLength(2);
        expect(committed[1]?.runtimeTxs.map(tx => tx.type)).toEqual(['observeJRange']);
        expect(committed[1]?.entityInputs).toEqual([addressed, newer]);
        expect(env.state.eReplicas.get(key)?.jHistory?.contiguousThroughHeight).toBe(90);
        expect(env.infrastructure?.carriedJScanTips?.size).toBe(0);
        expect(env.runtimeMempool?.entityInputs).toEqual([]);
        const nextRecord = await readStorageFrameRecord(getRuntimeWalDb(env), env.state.height);
        expect(nextRecord?.runtimeInput.runtimeTxs.map(tx => tx.type)).toEqual(['observeJRange']);
        expect(nextRecord?.runtimeInput.entityInputs).toHaveLength(2);
      } finally {
        unsubscribe();
        await closeTestEnv(env);
      }
    },
    60_000,
  );

  test('frame stepping stops before draining input or advancing committed state and WAL', async () => {
    const env = createEmptyEnv(`frame stepping ${TEST_RUN_ID}`);
    env.runtimeConfig = { ...env.runtimeConfig, storage: { ...env.runtimeConfig?.storage, enabled: true } };
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    installJurisdiction(env);
    cleanupNamespaces.push(env.dbNamespace!);
    try {
      enqueueRuntimeInput(env, { runtimeTxs: [localImportReplicaTx(env, 'a')], entityInputs: [] });
      await processRuntime(env);
      const before = encodeBuffer(buildDurableRuntimeMachineSnapshot(env));
      const head = await readStorageHead(getRuntimeWalDb(env));
      expect(head).not.toBeNull();
      env.stopAtFrame = env.state.height;
      enqueueRuntimeInput(env, { runtimeTxs: [importReplicaTx('b')], entityInputs: [] });
      const queued = safeStringify(exactQueuedInput(env));

      await expect(processRuntime(env)).rejects.toThrow(`FRAME_STEP: Stopped at frame ${env.stopAtFrame}`);

      expect(encodeBuffer(buildDurableRuntimeMachineSnapshot(env))).toEqual(before);
      expect(safeStringify(exactQueuedInput(env))).toBe(queued);
      expect(await readStorageHead(getRuntimeWalDb(env))).toEqual(head);
    } finally {
      await closeTestEnv(env);
    }
  });

  test('conflicting remote precommits cannot halt adjacent honest Runtime work', async () => {
    process.env['XLN_REJECT_FAIL_FAST'] = '0';
    const env = createEmptyEnv(`precommit conflict ${TEST_RUN_ID}`);
    env.runtimeConfig = { ...env.runtimeConfig, storage: { ...env.runtimeConfig?.storage, enabled: true } };
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    installJurisdiction(env);
    cleanupNamespaces.push(env.dbNamespace!);
    const baseline = localImportReplicaTx(env, 'c');
    enqueueRuntimeInput(env, { runtimeTxs: [baseline], entityInputs: [] });
    await processRuntime(env);
    const honest = importReplicaTx('d');
    const precommit = (byte: string): RoutedEntityInput => ({
      entityId: baseline.entityId,
      signerId: baseline.signerId,
      from: address('91'),
      hashPrecommitFrame: { height: 1, frameHash: hash('92') },
      hashPrecommits: new Map([[address('cf'), [`0x${byte.repeat(65)}`]]]),
    });
    try {
      enqueueRuntimeInput(env, {
        runtimeTxs: [honest],
        entityInputs: [precommit('93'), precommit('94')],
      });
      await processRuntime(env);
      expect(env.infrastructure?.halted).not.toBe(true);
      expect(env.state.eReplicas.has(`${honest.entityId}:${honest.signerId}`)).toBe(true);
      enqueueRuntimeInput(env, { runtimeTxs: [importReplicaTx('e')], entityInputs: [] });
      await processRuntime(env);
      expect(env.infrastructure?.halted).not.toBe(true);
    } finally {
      await closeTestEnv(env);
    }
  });

  test('imported Entity collections are storage-ready persistent radix maps', async () => {
    const env = createEmptyEnv(`runtime import persistent collections ${TEST_RUN_ID}`);
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    installJurisdiction(env);
    const imported = importReplicaTx('d');

    await applyRuntimeInput(env, { runtimeTxs: [imported], entityInputs: [] });

    const replica = env.state.eReplicas.get(`${imported.entityId}:${imported.signerId}`);
    expect(replica).toBeDefined();
    expect(isPersistentEntityCollectionMap(replica!.state.deferredAccountProposals)).toBe(true);
  });

  test('a caller waiting for the writer lock cannot resume after Runtime halts', async () => {
    const env = createEmptyEnv(`runtime sticky halt waiter ${TEST_RUN_ID}`);
    env.quietRuntimeLogs = true;
    let releaseWriter!: () => void;
    env.infrastructure!.processingPromise = new Promise<void>(resolve => {
      releaseWriter = resolve;
    });
    const heightBefore = env.state.height;
    const waitingProcess = processRuntime(env);

    env.infrastructure!.lifecyclePhase = 'halted';
    env.infrastructure!.halted = true;
    // Match the real writer release order: clear ownership before waking the
    // queued caller. Leaving a resolved Promise installed makes any correct
    // `while (processingPromise)` lock implementation spin forever.
    env.infrastructure!.processingPromise = null;
    releaseWriter();

    await expect(waitingProcess).rejects.toThrow('RUNTIME_PROCESS_HALTED');
    expect(env.state.height).toBe(heightBefore);
    expect(env.infrastructure?.processingPromise).toBeNull();
  });

  test('restore always starts with an empty Runtime mempool, even given a snapshot carrying the retired runtimeInput key', () => {
    const { runtimeInput } = makeAliasedBoardRuntimeInput();
    const restored = createEmptyEnv(`runtime-input-clone-restore-${TEST_RUN_ID}`);

    // Exercises the internal projector directly with a retired-shape snapshot
    // object. The public storage schema separately rejects this shape loudly;
    // here we confirm the projector itself never repopulates runtimeMempool
    // from any snapshot field, regardless of what that field contains.
    const snapshot = buildDurableRuntimeMachineSnapshot(restored);
    enqueueRuntimeInput(restored, runtimeInput);
    expect(restored.runtimeMempool.runtimeTxs.length).toBeGreaterThan(0);
    restoreDurableRuntimeSnapshot(restored, { ...snapshot, runtimeInput });

    expect(restored.runtimeMempool).toEqual({ runtimeTxs: [], entityInputs: [] });
  });

  test('machine snapshot bytes are identical for identical committed Runtime state regardless of ephemeral mempool contents', () => {
    const env = createEmptyEnv(`runtime machine snapshot mempool invariance ${TEST_RUN_ID}`);
    installJurisdiction(env);

    const emptyBytes = encodeBuffer(buildDurableRuntimeMachineSnapshot(env));

    enqueueRuntimeInput(env, {
      runtimeTxs: [importReplicaTx('e')],
      entityInputs: [{ entityId: hash('e1'), signerId: address('e2'), entityTxs: [] }],
    });

    const nonemptyBytes = encodeBuffer(buildDurableRuntimeMachineSnapshot(env));
    expect(nonemptyBytes).toEqual(emptyBytes);
  });

  test('binary storage decode preserves repeated board config values', () => {
    const { runtimeInput } = makeAliasedBoardRuntimeInput();
    const decoded = decodeBuffer(encodeBuffer({ runtimeInput })) as { runtimeInput: RuntimeInput };
    const imports = decoded.runtimeInput.runtimeTxs.filter(tx => tx.type === 'importReplica');

    expect(imports.slice(4, 8).map(tx => tx.data.config.validators)).toEqual(
      Array.from({ length: 4 }, () => ['6', '7', '8', '9']),
    );
  });

  test('strict scenarios preserve the original runtime failure instead of replacing its stack', async () => {
    const env = createEmptyEnv(`strict scenario original failure ${TEST_RUN_ID}`);
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    const restoreStrictScenario = enableStrictScenario(env, 'original failure regression');

    try {
      const failure = await applyRuntimeInput(env, {
        runtimeTxs: [{ type: 'deliberatelyInvalidRuntimeTx' } as unknown as RuntimeTx],
        entityInputs: [],
      }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toBe('RUNTIME_TX_UNKNOWN: deliberatelyInvalidRuntimeTx');
      expect((failure as Error).stack).toContain('core/runtime/tx/tx-handlers.ts');
      expect((failure as Error).stack).not.toContain('console.error:');
    } finally {
      restoreStrictScenario();
    }
  });

  test('detached entity inputs remain visible until the runtime frame settles', async () => {
    const env = createEmptyEnv(`runtime in-flight entity signal ${TEST_RUN_ID}`);
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    env.runtimeConfig = {
      ...env.runtimeConfig,
      storage: { ...env.runtimeConfig?.storage, enabled: true },
    };
    installJurisdiction(env);
    cleanupNamespaces.push(env.dbNamespace!);
    const baselineImport = localImportReplicaTx(env, 'b');
    enqueueRuntimeInput(env, { runtimeTxs: [baselineImport], entityInputs: [] });
    await processRuntime(env);
    enqueueRuntimeInput(env, {
      runtimeTxs: [],
      entityInputs: [{
        entityId: baselineImport.entityId,
        signerId: baselineImport.signerId,
        entityTxs: [],
      }],
    });

    const processPromise = processRuntime(env);
    let observedDetachedEntityInput = false;
    let maximumInFlightEntityInputs = 0;
    for (let attempt = 0; attempt < 1_000; attempt += 1) {
      maximumInFlightEntityInputs = Math.max(
        maximumInFlightEntityInputs,
        Number(env.infrastructure?.inFlightEntityInputs || 0),
      );
      if (
        env.infrastructure?.processingPromise &&
        Number(env.infrastructure.inFlightEntityInputs || 0) > 0 &&
        env.runtimeMempool?.entityInputs.length === 0
      ) {
        observedDetachedEntityInput = true;
        break;
      }
      await Promise.resolve();
    }

    try {
      expect({ observedDetachedEntityInput, maximumInFlightEntityInputs })
        .toEqual({ observedDetachedEntityInput: true, maximumInFlightEntityInputs: 1 });
      await processPromise;
      expect(env.infrastructure?.inFlightEntityInputs).toBe(0);

      await corruptCurrentHeadAhead(env);
      enqueueRuntimeInput(env, {
        runtimeTxs: [importReplicaTx('c')],
        entityInputs: [{
          entityId: baselineImport.entityId,
          signerId: baselineImport.signerId,
          entityTxs: [],
        }],
      });
      await expect(processRuntime(env)).rejects.toThrow('STORAGE_CURRENT_AHEAD_OF_WAL');
      expect(env.infrastructure?.inFlightEntityInputs).toBe(0);
    } finally {
      await closeTestEnv(env);
    }
  });

  test('persists replayable runtime commands without process-local authorization symbols', async () => {
    const env = createEmptyEnv(`runtime local command persistence ${TEST_RUN_ID}`);
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    env.runtimeConfig = {
      ...env.runtimeConfig,
      storage: { ...env.runtimeConfig?.storage, enabled: true },
    };
    installJurisdiction(env);
    cleanupNamespaces.push(env.dbNamespace!);

    const cursorTx = markLocalJAuthorityRuntimeTx({
      type: 'advanceJWatcherCursor' as const,
      data: {
        depositoryAddress: jurisdiction.depositoryAddress!,
        chainId: jurisdiction.chainId,
        blockNumber: 1,
      },
    });
    expect(Object.getOwnPropertySymbols(cursorTx)).toHaveLength(1);

    enqueueRuntimeInput(env, { runtimeTxs: [cursorTx], entityInputs: [] });
    await processRuntime(env);

    const persisted = await readStorageFrameRecord(getRuntimeWalDb(env), env.state.height);
    expect(persisted?.runtimeInput.runtimeTxs).toEqual([{
      type: 'advanceJWatcherCursor',
      data: {
        depositoryAddress: jurisdiction.depositoryAddress,
        chainId: jurisdiction.chainId,
        blockNumber: 1,
      },
    }]);
    expect(Object.getOwnPropertySymbols(persisted!.runtimeInput.runtimeTxs[0]!)).toHaveLength(0);
  });

  test('the single Runtime mempool remains lossless beyond former ingress thresholds', () => {
    const env = createEmptyEnv(`runtime ingress load ${TEST_RUN_ID}`);
    env.quietRuntimeLogs = true;
    installJurisdiction(env);
    const replica = installValidatorReplica(env, address('c1'), env.runtimeId!);
    const sourceRuntimeId = address('c3');
    const input = {
      entityId: replica.entityId,
      signerId: replica.signerId,
      entityTxs: [],
      padding: 'x'.repeat(4 * 1024 * 1024 + 1),
    } as RoutedEntityInput & { padding: string };

    expect(handleInboundP2PEntityInput(env, sourceRuntimeId, input, env.state.timestamp))
      .toEqual({ kind: 'queued' });
    input.padding = '';
    for (let index = 0; index < 1_024; index += 1) {
      expect(handleInboundP2PEntityInput(env, sourceRuntimeId, input, env.state.timestamp))
        .toEqual({ kind: 'queued' });
    }
    expect(env.runtimeMempool?.entityInputs).toHaveLength(1_025);
  });

  test('each Runtime owns one active mempool while a detached frame executes', async () => {
    const activeEnv = createEmptyEnv(`runtime ingress owner ${TEST_RUN_ID}`);
    activeEnv.scenarioMode = true;
    activeEnv.quietRuntimeLogs = true;
    activeEnv.runtimeConfig = {
      ...activeEnv.runtimeConfig,
      storage: { ...activeEnv.runtimeConfig?.storage, enabled: true },
    };
    installJurisdiction(activeEnv);
    cleanupNamespaces.push(activeEnv.dbNamespace!);

    const baselineImport = localImportReplicaTx(activeEnv, '5');
    enqueueRuntimeInput(activeEnv, { runtimeTxs: [baselineImport], entityInputs: [] });
    await processRuntime(activeEnv);
    enqueueRuntimeInput(activeEnv, { runtimeTxs: [importReplicaTx('6')], entityInputs: [] });
    const processPromise = processRuntime(activeEnv);

    let observedDetachedIngressTail = false;
    for (let attempt = 0; attempt < 1_000; attempt += 1) {
      if ((activeEnv.runtimeMempool?.runtimeTxs.length ?? -1) === 0) {
        observedDetachedIngressTail = true;
        break;
      }
      await Bun.sleep(0);
    }
    expect(observedDetachedIngressTail).toBe(true);
    const durableWhileActive = buildDurableRuntimeMachineSnapshot(activeEnv);
    expect(() => restoreDurableRuntimeSnapshot(activeEnv, durableWhileActive))
      .toThrow('RUNTIME_SNAPSHOT_RESTORE_DURING_ACTIVE_FRAME');

    const otherEnv = createEmptyEnv(`runtime ingress other ${TEST_RUN_ID}`);
    otherEnv.scenarioMode = true;
    otherEnv.quietRuntimeLogs = true;
    installJurisdiction(otherEnv);
    const otherReplica = installValidatorReplica(otherEnv, address('51'), otherEnv.runtimeId!);
    const otherInput: RoutedEntityInput = {
      entityId: otherReplica.entityId,
      signerId: otherReplica.signerId,
      entityTxs: [],
    };
    expect(handleInboundP2PEntityInput(otherEnv, address('53'), otherInput, otherEnv.state.timestamp))
      .toEqual({ kind: 'queued' });
    expect(otherEnv.runtimeMempool?.entityInputs).toEqual([{ ...otherInput, from: address('53') }]);
    expect(activeEnv.runtimeMempool?.entityInputs).toHaveLength(0);

    try {
      await processPromise;

      const postFrameInput: RoutedEntityInput = {
        entityId: baselineImport.entityId,
        signerId: baselineImport.signerId,
        entityTxs: [],
      };
      expect(handleInboundP2PEntityInput(
        activeEnv,
        address('54'),
        postFrameInput,
        activeEnv.state.timestamp,
      )).toEqual({ kind: 'queued' });
      expect(activeEnv.runtimeMempool?.entityInputs)
        .toEqual([{ ...postFrameInput, from: address('54') }]);
    } finally {
      await closeTestEnv(activeEnv);
    }
  });

  test('an unknown second Entity is rejected before the first mutation: fail-fast surfaces it with the exact input retained, the production policy drops only that lane and keeps serving', async () => {
    const env = createEmptyEnv(`runtime apply atomicity ${TEST_RUN_ID}`);
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    env.state.timestamp = 1_000;
    installJurisdiction(env);

    const leader = address('11');
    const validator = address('12');
    const replica = installValidatorReplica(env, leader, validator);
    env.infrastructure!.entityRuntimeHints = new Map([
      [hash('21'), { runtimeId: address('22'), seenAt: env.state.timestamp }],
    ]);

    const remoteEntityId = hash('31');
    const remoteRuntimeId = address('32');
    const imported = importReplicaTx('4');
    const first: EntityInput = {
      from: remoteRuntimeId,
      entityId: replica.entityId,
      signerId: validator,
      entityTxs: [{
        type: 'accountInput',
        data: {
          kind: 'dispute',
          fromEntityId: remoteEntityId,
          toEntityId: replica.entityId,
          domain: {
            chainId: 31_337,
            depositoryAddress: `0x${'dd'.repeat(20)}`,
          },
          disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
          disputeHanko: {
            hanko: '0x01',
            hash: hash('41'),
            proofBodyHash: hash('42'),
            proofNonce: 1,
            proposerIsLeft: true,
          },
        },
      }],
    };
    const second: EntityInput = {
      entityId: hash('ff'),
      signerId: validator,
      entityTxs: [],
    };
    const ingress: RuntimeInput = {
      runtimeTxs: [imported],
      entityInputs: [first, second],
      timestamp: env.state.timestamp,
    };
    const ingressBytes = safeStringify({
      runtimeTxs: ingress.runtimeTxs,
      entityInputs: ingress.entityInputs,
    });

    // Prove the first item would mutate several Runtime-owned structures.
    // The mixed batch below must reject before any of those writes begin.
    const control = createEmptyEnv(`runtime apply atomicity control ${TEST_RUN_ID}`);
    control.scenarioMode = true;
    control.quietRuntimeLogs = true;
    control.state.timestamp = env.state.timestamp;
    installJurisdiction(control);
    const controlReplica = installValidatorReplica(control, leader, validator);
    control.infrastructure!.entityRuntimeHints = new Map([
      [hash('21'), { runtimeId: address('22'), seenAt: control.state.timestamp }],
      [controlReplica.entityId, { runtimeId: address('23'), seenAt: control.state.timestamp }],
    ]);
    await applyRuntimeInput(control, {
      runtimeTxs: [structuredClone(imported)],
      entityInputs: [structuredClone(first)],
      timestamp: control.state.timestamp,
    });
    expect(control.state.eReplicas.get(`${controlReplica.entityId}:${validator}`)?.mempool).toHaveLength(1);
    // An unverified accountInput never binds its claimed sender Entity to the
    // sending Runtime; only a committed Account frame does.
    expect(control.infrastructure?.entityRuntimeHints?.has(remoteEntityId)).toBe(false);
    // Import creates the local replica; a 2-of-2 board cannot certify an
    // Entity frame before collecting both signatures.
    const controlImported = control.state.eReplicas.get(`${imported.entityId}:${imported.signerId}`);
    expect(controlImported).toBeDefined();
    expect(controlImported!.state.config).toEqual(imported.data.config);

    const replicaBefore = safeStringify(buildCanonicalEntityReplicaSnapshot(replica));
    const hintsBefore = safeStringify(env.infrastructure!.entityRuntimeHints);
    enqueueRuntimeInput(env, ingress);

    // Default reject policy is fail-fast (tests/dev/CI): the typed rejection
    // recorded by the transition reaches the caller of the Runtime loop, and
    // the exact attempted input stays queued for the operator. The audit line
    // is emitted before the policy is read, so it exists in both modes.
    const failFastEvidence: string[] = [];
    const unregisterFailFastSink = registerStructuredLogSink(event => {
      if (event.level === 'error' && event.message === 'entity_input.discarded') {
        failFastEvidence.push(String(event['cause'] ?? ''));
      }
    });
    try {
      await expect(processRuntime(env)).rejects.toThrow('RUNTIME_ENTITY_INPUT_UNKNOWN_TARGET');
    } finally {
      unregisterFailFastSink();
    }
    expect(failFastEvidence.some(cause => cause.includes('RUNTIME_ENTITY_INPUT_UNKNOWN_TARGET')))
      .toBe(true);

    const restored = env.state.eReplicas.get(`${replica.entityId}:${validator}`);
    expect(restored).toBeDefined();
    expect(safeStringify(buildCanonicalEntityReplicaSnapshot(restored!))).toBe(replicaBefore);
    expect(restored?.mempool).toEqual([]);
    expect(restored?.proposal).toBeUndefined();
    expect(restored?.lockedFrame).toBeUndefined();
    expect(restored?.lastConsensusProgressAt).toBeUndefined();
    expect(env.state.eReplicas.has(`${imported.entityId}:${imported.signerId}`)).toBe(false);
    expect([...env.state.eReplicas.values()].some(candidate => candidate.certifiedFrameAnchor)).toBe(false);
    expect([...env.state.eReplicas.values()].some(candidate => candidate.certifiedFrameHead)).toBe(false);
    expect(safeStringify(env.infrastructure!.entityRuntimeHints)).toBe(hintsBefore);
    expect(env.infrastructure!.entityRuntimeHints?.has(remoteEntityId)).toBe(false);
    expect(safeStringify(exactQueuedInput(env))).toBe(ingressBytes);
    expect(env.runtimeMempool?.queuedAt).toBe(1_000);
    expect(env.state.height).toBe(0);
    expect(env.state.timestamp).toBe(1_000);

    // Production policy (owner canon: a sender can never take a Runtime down):
    // the same typed rejection is recorded, the frame drops only the rejected
    // lane, and the Runtime keeps serving. Validation still precedes every
    // mutation, so the replica is byte-identical here too.
    process.env['XLN_REJECT_FAIL_FAST'] = '0';
    const dropEvidence: string[] = [];
    const unregisterDropSink = registerStructuredLogSink(event => {
      if (event.level === 'error' && event.message === 'entity_input.discarded') {
        dropEvidence.push(String(event['cause'] ?? ''));
      }
    });
    try {
      await expect(processRuntime(env)).resolves.toBe(env);
    } finally {
      unregisterDropSink();
    }
    expect(dropEvidence.some(cause => cause.includes('RUNTIME_ENTITY_INPUT_UNKNOWN_TARGET')))
      .toBe(true);
    expect(safeStringify(buildCanonicalEntityReplicaSnapshot(
      env.state.eReplicas.get(`${replica.entityId}:${validator}`)!,
    ))).toBe(replicaBefore);
    expect(env.state.eReplicas.has(`${imported.entityId}:${imported.signerId}`)).toBe(false);
    expect(safeStringify(env.infrastructure!.entityRuntimeHints)).toBe(hintsBefore);
    expect(env.state.height).toBe(0);
    expect(safeStringify(exactQueuedInput(env))).toBe(safeStringify({
      runtimeTxs: ingress.runtimeTxs,
      entityInputs: [first],
    }));
  });

  test('post-mutation LevelDB failure halts unreadable RAM and retains exact input', async () => {
    const seed = `runtime storage rollback ${TEST_RUN_ID}`;
    const env = createEmptyEnv(seed);
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    env.runtimeConfig = {
      ...env.runtimeConfig,
      storage: { ...env.runtimeConfig?.storage, enabled: true },
    };
    installJurisdiction(env);
    cleanupNamespaces.push(env.dbNamespace!);

    const baselineImport = importReplicaTx('5');
    enqueueRuntimeInput(env, { runtimeTxs: [baselineImport], entityInputs: [] });
    await processRuntime(env);

    const baselineReplica = env.state.eReplicas.get(`${baselineImport.entityId}:${baselineImport.signerId}`);
    if (!baselineReplica) throw new Error('TEST_BASELINE_REPLICA_MISSING');
    const heightBefore = env.state.height;
    const timestampBefore = env.state.timestamp;
    const committedInputs: RuntimeInput[] = [];
    const stopObservingCommits = registerRuntimeFrameCommitCallback(env, ({ runtimeInput }) => {
      committedInputs.push(runtimeInput);
    });

    await corruptCurrentHeadAhead(env);

    const attemptedImport = importReplicaTx('6');
    const ingress: RuntimeInput = {
      runtimeTxs: [attemptedImport],
      entityInputs: [],
      timestamp: timestampBefore,
    };
    const ingressBytes = safeStringify({
      runtimeTxs: ingress.runtimeTxs,
      entityInputs: ingress.entityInputs,
    });
    enqueueRuntimeInput(env, ingress);

    try {
      await expect(processRuntime(env)).rejects.toThrow('STORAGE_CURRENT_AHEAD_OF_WAL');

      // Runtime owns its State and no longer pays O(total state) for a working
      // clone. Once mutation starts, RAM is deliberately unreadable: only the
      // durable WAL head below is authoritative until operator recovery.
      expect(env.infrastructure?.halted).toBe(true);
      expect(env.infrastructure?.fatalDebugPayload?.message)
        .toContain('RUNTIME_MUTATION_FAILED_RELOAD_REQUIRED');
      expect(safeStringify(exactQueuedInput(env))).toBe(ingressBytes);
      expect(env.runtimeMempool?.queuedAt).toBe(timestampBefore);
      const walHead = await readStorageHead(getRuntimeWalDb(env));
      expect(walHead?.latestHeight).toBe(heightBefore);
      expect(committedInputs).toEqual([]);
      await expect(processRuntime(env)).rejects.toThrow('RUNTIME_PROCESS_HALTED');
    } finally {
      stopObservingCommits();
      await closeTestEnv(env);
    }
  });

  test('later ingress survives a post-mutation Runtime halt', async () => {
    const seed = `runtime later ingress rollback ${TEST_RUN_ID}`;
    const env = createEmptyEnv(seed);
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    env.runtimeConfig = {
      ...env.runtimeConfig,
      storage: { ...env.runtimeConfig?.storage, enabled: true },
    };
    installJurisdiction(env);
    cleanupNamespaces.push(env.dbNamespace!);

    const baselineImport = localImportReplicaTx(env, '7');
    enqueueRuntimeInput(env, { runtimeTxs: [baselineImport], entityInputs: [] });
    await processRuntime(env);
    const heightBefore = env.state.height;
    const timestampBefore = env.state.timestamp;
    await corruptCurrentHeadAhead(env);

    const attemptedImport = importReplicaTx('8');
    const frameA: RuntimeInput = {
      runtimeTxs: [attemptedImport],
      entityInputs: [],
      timestamp: timestampBefore,
    };
    enqueueRuntimeInput(env, frameA);

    const frameB: RoutedEntityInput = {
      runtimeId: env.runtimeId!,
      entityId: baselineImport.entityId,
      signerId: baselineImport.signerId,
      hashPrecommitFrame: { height: 1, frameHash: hash('91') },
      hashPrecommits: new Map([[address('92'), [`0x${'93'.repeat(65)}`]]]),
    };
    const sourceRuntimeId = address('94');
    const currentDb = getRuntimeStorageDb(env);
    const originalGet = currentDb.get.bind(currentDb);
    let observedDetachedIngressTail = false;
    let queuedFrameB: ReturnType<typeof handleInboundP2PEntityInput> | undefined;
    currentDb.get = (async (...args: Parameters<typeof originalGet>) => {
      if (!observedDetachedIngressTail) {
        observedDetachedIngressTail = Boolean(
          env.infrastructure?.processingPromise &&
          (env.runtimeMempool?.runtimeTxs.length ?? -1) === 0,
        );
        if (observedDetachedIngressTail) {
          queuedFrameB = handleInboundP2PEntityInput(env, sourceRuntimeId, frameB, env.state.timestamp);
        }
      }
      return originalGet(...args);
    }) as typeof currentDb.get;
    try {
      await expect(processRuntime(env)).rejects.toThrow('STORAGE_CURRENT_AHEAD_OF_WAL');
      expect(observedDetachedIngressTail).toBe(true);
      expect(queuedFrameB).toEqual({ kind: 'queued' });

      expect(env.infrastructure?.halted).toBe(true);
      expect(env.infrastructure?.fatalDebugPayload?.message)
        .toContain('RUNTIME_MUTATION_FAILED_RELOAD_REQUIRED');
      expect(env.runtimeMempool?.runtimeTxs).toEqual(frameA.runtimeTxs);
      expect(env.runtimeMempool?.entityInputs.filter(input => input.hashPrecommitFrame))
        .toEqual([{ ...frameB, from: sourceRuntimeId }]);
      const walHead = await readStorageHead(getRuntimeWalDb(env));
      expect(walHead?.latestHeight).toBe(heightBefore);
    } finally {
      currentDb.get = originalGet;
      await closeTestEnv(env);
    }
  });

  test('pre-quiesce ingress is replayed against the committed frame state', async () => {
    const seed = `runtime later ingress commit ${TEST_RUN_ID}`;
    const env = createEmptyEnv(seed);
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    env.runtimeConfig = {
      ...env.runtimeConfig,
      storage: { ...env.runtimeConfig?.storage, enabled: true },
    };
    installJurisdiction(env);
    cleanupNamespaces.push(env.dbNamespace!);

    const baselineImport = localImportReplicaTx(env, '9');
    enqueueRuntimeInput(env, { runtimeTxs: [baselineImport], entityInputs: [] });
    await processRuntime(env);
    const heightBefore = env.state.height;

    const frameA = importReplicaTx('a');
    enqueueRuntimeInput(env, { runtimeTxs: [frameA], entityInputs: [] });
    const processPromise = processRuntime(env);
    expect(env.infrastructure?.processingPromise).toBeTruthy();
    let observedDetachedIngressTail = false;
    for (let attempt = 0; attempt < 1_000; attempt += 1) {
      if ((env.runtimeMempool?.runtimeTxs.length ?? -1) === 0) {
        observedDetachedIngressTail = true;
        break;
      }
      await Bun.sleep(0);
    }
    expect(observedDetachedIngressTail).toBe(true);

    const frameB: RoutedEntityInput = {
      runtimeId: env.runtimeId!,
      entityId: baselineImport.entityId,
      signerId: baselineImport.signerId,
      hashPrecommitFrame: { height: 1, frameHash: hash('a1') },
      hashPrecommits: new Map([[address('a2'), [`0x${'a3'.repeat(65)}`]]]),
    };
    const sourceRuntimeId = address('a4');
    try {
      expect(handleInboundP2PEntityInput(env, sourceRuntimeId, frameB, env.state.timestamp))
        .toEqual({ kind: 'queued' });
      // The transport accepted frameB while this R-frame was running. It belongs
      // to the next frame even if persistence quiesces before this frame commits.
      env.scenarioMode = false;
      env.infrastructure!.persistenceQuiescing = true;
      env.infrastructure!.persistencePaused = true;
      await processPromise;

      expect(env.state.height).toBe(heightBefore + 1);
      expect(env.state.eReplicas.has(`${frameA.entityId}:${frameA.signerId}`)).toBe(true);
      expect(env.runtimeMempool?.entityInputs).toEqual([{ ...frameB, from: sourceRuntimeId }]);
    } finally {
      env.scenarioMode = true;
      await closeTestEnv(env);
    }
  });
});
