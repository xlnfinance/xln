import { expect, test } from 'bun:test';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Level } from 'level';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../account/crypto';
import { generateLazyEntityId } from '../../../entity/factory';
import {
  listArchivedWalEpochs,
  readStorageHead,
} from '../../../node/storage';
import { encodeBuffer, writeBatch } from '../../../node/storage/codec/codec';
import { KEY_HEAD, keyFrame } from '../../../node/storage/keys';
import {
  resolveStorageRestoreCleanupMarkerPath,
  withStorageConsistentRead,
  writeStorageRestoreCleanupMarker,
} from '../../../node/storage/runtime-dbs';
import { resolveDbPath } from '../../../node/storage/runtime-db-path';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';
import {
  buildPersistedRuntimeRecording,
  closeInfraDb,
  closeRuntimeDb,
  createEmptyEnv,
  enqueueRuntimeInput,
  getRuntimeStorageDb,
  getRuntimeWalDb,
  processRuntime,
  readPersistedStorageFrameRecord,
  saveEnvToDB,
} from '../../../runtime';
import { dbRootPath } from '../../../runtime/replica/platform';
import type { RuntimeReplica } from '../../../runtime/types';

const cleanup = async (namespace: string): Promise<void> => {
  const base = join(dbRootPath, namespace);
  for (const suffix of [
    '',
    '-storage-current',
    '-storage-previous',
    '-wal',
    '-history-views',
    '-infra',
    '-storage-rotation.json',
    '-storage-restore-cleanup.json',
  ]) {
    rmSync(`${base}${suffix}`, { recursive: true, force: true });
  }
  const fs = await import('node:fs/promises');
  try {
    for (const name of await fs.readdir(dbRootPath)) {
      if (name.startsWith(`${namespace}-wal-epoch-`)) {
        rmSync(join(dbRootPath, name), { recursive: true, force: true });
      }
    }
  } catch {
    // ignore missing root
  }
};

const forceEpochFull = async (env: RuntimeReplica): Promise<void> => {
  const walDb = getRuntimeWalDb(env);
  const currentDb = getRuntimeStorageDb(env);
  const walHead = await readStorageHead(walDb);
  if (!walHead) throw new Error('WAL_HEAD_MISSING');
  const fullHead = { ...walHead, epochReplayBytes: walHead.epochMaxBytes };
  const wb = walDb.batch();
  wb.put(KEY_HEAD, encodeBuffer(fullHead));
  await writeBatch(wb, { sync: true });
  const cb = currentDb.batch();
  cb.put(KEY_HEAD, encodeBuffer(fullHead));
  await writeBatch(cb, { sync: true });
};

const attachTestJurisdiction = (env: RuntimeReplica, name: string) => {
  const jurisdiction = {
    name,
    address: `browservm://${name}`,
    chainId: 31_337,
    depositoryAddress: '0x000000000000000000000000000000000000dEaD',
    entityRegistryAddress: '0x000000000000000000000000000000000000bEEF',
  };
  env.activeJurisdiction = jurisdiction.name;
  env.state.jReplicas.set(jurisdiction.name, {
    ...jurisdiction,
    blockNumber: 0n,
    stateRoot: new Uint8Array(32),
    mempool: [],
    blockDelayMs: 0,
    lastBlockTimestamp: 0,
    position: { x: 0, y: 0, z: 0 },
    contracts: {
      depository: jurisdiction.depositoryAddress,
      entityRegistry: jurisdiction.entityRegistryAddress,
      account: '0x000000000000000000000000000000000000ac01',
      clauseEvaluator: '0x000000000000000000000000000000000000de17',
    },
  } as never);
  return jurisdiction;
};

const importSingleEntity = async (
  env: RuntimeReplica,
  entityId: string,
  signer: string,
  jurisdiction: ReturnType<typeof attachTestJurisdiction>,
): Promise<void> => {
  enqueueRuntimeInput(env, {
    runtimeTxs: [createTestEntityImportRuntimeTx(env, {
      entityId,
      signerId: signer,
      data: {
        isProposer: true,
        config: {
          mode: 'proposer-based',
          threshold: 1n,
          validators: [signer],
          shares: { [signer]: 1n },
          jurisdiction,
        },
      },
    })],
    entityInputs: [],
  });
  await processRuntime(env, []);
};

const submitProfile = async (
  env: RuntimeReplica,
  entityId: string,
  signer: string,
  name: string,
): Promise<void> => {
  enqueueRuntimeInput(env, {
    runtimeTxs: [],
    entityInputs: [{
      entityId,
      signerId: signer,
      entityTxs: [{ type: 'profile-update', data: { profile: { entityId, name } } }],
    }],
  });
  await processRuntime(env, []);
};

const setupOneEpoch = async (seed: string) => {
  const signer = deriveSignerAddressSync(seed, '1').toLowerCase();
  const entityId = generateLazyEntityId([signer], 1n).toLowerCase();
  const namespace = signer;
  await cleanup(namespace);
  const env = createEmptyEnv(seed);
  env.runtimeId = signer;
  env.dbNamespace = namespace;
  env.quietRuntimeLogs = true;
  env.runtimeConfig = {
    ...(env.runtimeConfig || {}),
    storage: { snapshotPeriodFrames: 1_000, materializePeriodFrames: 1, retainSnapshots: 2, epochMaxBytes: 1_048_576 },
  };
  registerSignerKey(env, signer, deriveSignerKeySync(seed, '1'));
  const jurisdiction = attachTestJurisdiction(env, 'r4-epoch-j');
  await importSingleEntity(env, entityId, signer, jurisdiction);
  await submitProfile(env, entityId, signer, 'r4-init');
  await forceEpochFull(env);
  await submitProfile(env, entityId, signer, 'r4-rotate');
  return { env, namespace, entityId, signer, jurisdiction };
};

test('2-phase restore cleanup marker keeps archives before WAL swap and drops them after swap', async () => {
  const seed = 'wave k2b r4 two phase restore cleanup marker test';
  const { env, namespace } = await setupOneEpoch(seed);
  try {
    const epochsBefore = await listArchivedWalEpochs(env);
    expect(epochsBefore.length).toBe(1);
    const tipHeight = env.state.height;
    const tipFrame = await readPersistedStorageFrameRecord(env, tipHeight);
    if (!tipFrame) throw new Error('TIP_FRAME_MISSING');
    await closeRuntimeDb(env);
    await closeInfraDb(env);

    // Case A: crash after marker write, BEFORE authoritative WAL swap.
    const preSwapEnv = createEmptyEnv(seed);
    preSwapEnv.runtimeId = namespace;
    preSwapEnv.dbNamespace = namespace;
    preSwapEnv.quietRuntimeLogs = true;
    await writeStorageRestoreCleanupMarker(preSwapEnv, {
      version: 1,
      height: tipHeight + 5,
      postStateHash: '0xdeadbeef',
    });
    const markerPath = resolveStorageRestoreCleanupMarkerPath(preSwapEnv);
    expect(existsSync(markerPath)).toBe(true);
    await withStorageConsistentRead(preSwapEnv, 'r4-preswap-recover', async () => {});
    expect(existsSync(markerPath)).toBe(false);
    expect((await listArchivedWalEpochs(preSwapEnv)).length).toBe(1);
    await closeRuntimeDb(preSwapEnv);
    await closeInfraDb(preSwapEnv);

    // Case B: crash after authoritative WAL swap, BEFORE archive cleanup.
    const postSwapEnv = createEmptyEnv(seed);
    postSwapEnv.runtimeId = namespace;
    postSwapEnv.dbNamespace = namespace;
    postSwapEnv.quietRuntimeLogs = true;
    await writeStorageRestoreCleanupMarker(postSwapEnv, {
      version: 1,
      height: tipHeight,
      postStateHash: tipFrame.postStateHash,
    });
    expect(existsSync(markerPath)).toBe(true);
    await withStorageConsistentRead(postSwapEnv, 'r4-postswap-recover', async () => {});
    expect(existsSync(markerPath)).toBe(false);
    expect((await listArchivedWalEpochs(postSwapEnv)).length).toBe(0);
    await closeRuntimeDb(postSwapEnv);
    await closeInfraDb(postSwapEnv);
  } finally {
    await closeRuntimeDb(env);
    await closeInfraDb(env);
    await cleanup(namespace);
  }
});

test('suppressEpochRotation skips byte-threshold snapshots and preserves imported tail frames', async () => {
  const seed = 'wave k2b r4 suppress epoch rotation byte budget test';
  const signer = deriveSignerAddressSync(seed, '1').toLowerCase();
  const entityId = generateLazyEntityId([signer], 1n).toLowerCase();
  const namespace = signer;
  await cleanup(namespace);
  const env = createEmptyEnv(seed);
  env.runtimeId = signer;
  env.dbNamespace = namespace;
  env.quietRuntimeLogs = true;
  env.runtimeConfig = {
    ...(env.runtimeConfig || {}),
    storage: { snapshotPeriodFrames: 1_000, materializePeriodFrames: 1, retainSnapshots: 1, epochMaxBytes: 1_048_576 },
  };
  try {
    registerSignerKey(env, signer, deriveSignerKeySync(seed, '1'));
    const jurisdiction = attachTestJurisdiction(env, 'r4-suppress-j');
    await importSingleEntity(env, entityId, signer, jurisdiction);
    const snapBefore = (await readStorageHead(getRuntimeWalDb(env)))?.latestSnapshotHeight ?? 0;
    await forceEpochFull(env);
    env.state.height += 1;
    env.state.timestamp += 1_000;
    await saveEnvToDB(env, { runtimeTxs: [], entityInputs: [] }, [], new Map(), {
      forceMaterialize: true,
      suppressEpochRotation: true,
    });
    const headAfter = await readStorageHead(getRuntimeWalDb(env));
    expect(headAfter?.latestSnapshotHeight).toBe(snapBefore);
    expect(await listArchivedWalEpochs(env)).toEqual([]);
    expect((await getRuntimeWalDb(env).get(keyFrame(1)))?.byteLength ?? 0).toBeGreaterThan(0);
  } finally {
    await closeRuntimeDb(env);
    await closeInfraDb(env);
    await cleanup(namespace);
  }
});

test('buildPersistedRuntimeRecording skips earlier archived checkpoints across a pruned frame gap', async () => {
  const seed = 'wave k2b r4 recording gap skips stale archived checkpoint';
  const signer = deriveSignerAddressSync(seed, '1').toLowerCase();
  const entityId = generateLazyEntityId([signer], 1n).toLowerCase();
  const namespace = signer;
  await cleanup(namespace);
  const env = createEmptyEnv(seed);
  env.runtimeId = signer;
  env.dbNamespace = namespace;
  env.quietRuntimeLogs = true;
  env.runtimeConfig = {
    ...(env.runtimeConfig || {}),
    storage: { snapshotPeriodFrames: 1, materializePeriodFrames: 1, retainSnapshots: 2, epochMaxBytes: 1_048_576 },
  };
  try {
    registerSignerKey(env, signer, deriveSignerKeySync(seed, '1'));
    const jurisdiction = attachTestJurisdiction(env, 'r4-gap-j');
    await importSingleEntity(env, entityId, signer, jurisdiction);
    await submitProfile(env, entityId, signer, 'gap-init');
    await forceEpochFull(env);
    for (let step = 0; step < 5; step += 1) {
      await submitProfile(env, entityId, signer, `gap-${step}`);
    }
    const walDb = getRuntimeWalDb(env);
    const delBatch = walDb.batch();
    delBatch.del(keyFrame(3));
    await writeBatch(delBatch, { sync: true });

    const recording = await buildPersistedRuntimeRecording(env, {
      signers: [{
        index: 0,
        derivationIndex: 0,
        address: signer,
        name: 'Signer 1',
        entityId,
        jurisdiction: jurisdiction.name,
      }],
    });
    const baseBundle = recording.bundles[0];
    expect(baseBundle?.runtimeHeight).toBeGreaterThanOrEqual(4);
    expect(recording.bundles.at(-1)?.runtimeHeight ?? baseBundle?.runtimeHeight).toBe(env.state.height);
  } finally {
    await closeRuntimeDb(env);
    await closeInfraDb(env);
    await cleanup(namespace);
  }
});

test('withStorageConsistentRead waits for an active rotation instead of failing with STORAGE_WRITER_LOCK_HELD', async () => {
  const seed = 'wave k2b r4 concurrent consistent read during rotation';
  const { env, namespace } = await setupOneEpoch(seed);
  try {
    let releaseRotation: (() => void) | undefined;
    const gate = new Promise<void>(resolve => {
      releaseRotation = resolve;
    });
    const state = env.infrastructure;
    if (!state) throw new Error('INFRA_MISSING');
    state.storageEpochRotatePromise = gate;
    let readerDone = false;
    const readerPromise = withStorageConsistentRead(env, 'r4-wait-rotation', async () => {
      readerDone = true;
      return 'ok';
    });
    await Promise.resolve();
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(readerDone).toBe(false);
    state.storageEpochRotatePromise = null;
    releaseRotation?.();
    expect(await readerPromise).toBe('ok');
  } finally {
    await closeRuntimeDb(env);
    await closeInfraDb(env);
    await cleanup(namespace);
  }
});

test('cold saveEnvToDB deduplicates recovery across Promise.all opens with restore-cleanup marker', async () => {
  const seed = 'wave k2b r5 cold save deduplicates restore cleanup marker';
  const { env, namespace, entityId, signer } = await setupOneEpoch(seed);
  try {
    const tipHeight = env.state.height;
    const tipFrame = await readPersistedStorageFrameRecord(env, tipHeight);
    if (!tipFrame) throw new Error('TIP_FRAME_MISSING');
    await closeRuntimeDb(env);
    await closeInfraDb(env);

    // Cold reopen: write a committed restore-cleanup marker, then run saveEnvToDB
    // which opens storage-current and runtime-wal concurrently via Promise.all.
    const coldEnv = createEmptyEnv(seed);
    coldEnv.runtimeId = namespace;
    coldEnv.dbNamespace = namespace;
    coldEnv.quietRuntimeLogs = true;
    registerSignerKey(coldEnv, signer, deriveSignerKeySync(seed, '1'));
    coldEnv.state = env.state;
    await writeStorageRestoreCleanupMarker(coldEnv, {
      version: 1,
      height: tipHeight,
      postStateHash: tipFrame.postStateHash,
    });
    coldEnv.state.height += 1;
    coldEnv.state.timestamp += 1_000;
    await saveEnvToDB(coldEnv, { runtimeTxs: [], entityInputs: [] }, [], new Map(), {
      forceMaterialize: true,
    });
    expect(existsSync(resolveStorageRestoreCleanupMarkerPath(coldEnv))).toBe(false);
    expect((await listArchivedWalEpochs(coldEnv)).length).toBe(0);
    await closeRuntimeDb(coldEnv);
    await closeInfraDb(coldEnv);
  } finally {
    await closeRuntimeDb(env);
    await closeInfraDb(env);
    await cleanup(namespace);
  }
});

test('concurrent archive readers never recreate a ghost epoch directory during cutoff', async () => {
  const seed = 'wave k2b r5 concurrent archive readers no ghost dir';
  const { env, namespace } = await setupOneEpoch(seed);
  try {
    const { cutOffRuntimeHistoryUnlocked, withArchivedWalEpochDb } = await import(
      '../../../node/storage/database/epoch-archive'
    );
    const epochs = await listArchivedWalEpochs(env);
    expect(epochs.length).toBe(1);
    const target = epochs[0];
    if (!target) throw new Error('EPOCH_MISSING');

    const results = await Promise.allSettled([
      cutOffRuntimeHistoryUnlocked(env, { retainArchivedEpochs: 0 }),
      withArchivedWalEpochDb(target.path, async db => db.get(KEY_HEAD)),
      withArchivedWalEpochDb(target.path, async db => db.get(KEY_HEAD)),
    ]);
    expect(results[0]?.status).toBe('fulfilled');
    expect(existsSync(target.path)).toBe(false);
    // Deterministically attempt to open the stale archive path AFTER cutoff completes.
    await expect(withArchivedWalEpochDb(target.path, async db => db.get(KEY_HEAD))).rejects.toThrow(
      'STORAGE_EPOCH_ARCHIVE_MISSING',
    );
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(existsSync(target.path)).toBe(false);
    expect((await listArchivedWalEpochs(env)).length).toBe(0);
  } finally {
    await closeRuntimeDb(env);
    await closeInfraDb(env);
    await cleanup(namespace);
  }
});

test('a cutoff measures an archive while readers open it and LevelDB replaces its files', async () => {
  const { cutOffRuntimeHistoryUnlocked, formatArchivedWalEpochPath, withArchivedWalEpochDb } = await import(
    '../../../node/storage/database/epoch-archive'
  );
  // One round in five hit a file that was gone, before the measurement allowed for it.
  for (let round = 0; round < 60; round += 1) {
    const env = createEmptyEnv(`archive-measured-while-read-${process.pid}-${round}`);
    const path = formatArchivedWalEpochPath(`${resolveDbPath(env, 'core')}-wal`, 1, 5);
    try {
      const db = new Level<Buffer, Buffer>(path, { valueEncoding: 'buffer', keyEncoding: 'binary' });
      await db.open();
      await db.put(KEY_HEAD, Buffer.from('head'));
      await db.close();
      const read = () => withArchivedWalEpochDb(path, async archived => archived.get(KEY_HEAD));
      const [cut] = await Promise.allSettled([cutOffRuntimeHistoryUnlocked(env, { retainArchivedEpochs: 0 }), read(), read()]);
      if (cut.status === 'rejected') throw cut.reason;
      expect(cut.value.deletedEpochs).toHaveLength(1);
      expect(existsSync(path)).toBe(false);
    } finally {
      rmSync(path, { recursive: true, force: true });
    }
  }
}, 30_000);
