import { expect, test } from 'bun:test';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Level } from 'level';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../account/crypto';
import { generateLazyEntityId } from '../../../entity/factory';
import {
  listArchivedWalEpochs,
  readStorageHead,
  seedFreshWalEpoch,
  verifyStorageTailIntegrity,
} from '../../../node/storage';
import { cutOffRuntimeHistory } from '../../../node/storage/runtime-dbs';
import { encodeBuffer, writeBatch } from '../../../node/storage/codec/codec';
import { prepareBoundedStorageValueRows } from '../../../node/storage/codec/bounded-value';
import { KEY_HEAD, keyLiveEntity, keySnapshotGraph, keySnapshotManifest, keyFrame } from '../../../node/storage/keys';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';
import { safeStringify } from '../../../protocol/serialization';
import { withStorageConsistentRead } from '../../../node/storage/runtime-dbs';
import {
  closeInfraDb,
  closeRuntimeDb,
  createEmptyEnv,
  enqueueRuntimeInput,
  getRuntimeStorageDb,
  getRuntimeWalDb,
  loadEntityStateFromStorageDb,
  loadEnvFromDB,
  processRuntime,
  readPersistedStorageFrameRecord,
} from '../../../runtime';
import { dbRootPath } from '../../../runtime/replica/platform';
import type { RuntimeReplica } from '../../../runtime/types';

const cleanup = async (namespace: string): Promise<void> => {
  const base = join(dbRootPath, namespace);
  for (const suffix of ['', '-storage-current', '-storage-previous', '-wal', '-history-views', '-infra', '-storage-rotation.json']) {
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

const forceRotationOnNextFrame = async (env: RuntimeReplica): Promise<void> => {
  const walDb = getRuntimeWalDb(env);
  const currentDb = getRuntimeStorageDb(env);
  const walHead = await readStorageHead(walDb);
  if (!walHead) throw new Error('WAL_HEAD_MISSING');
  const forced = { ...walHead, epochReplayBytes: walHead.epochMaxBytes };
  const wb = walDb.batch();
  wb.put(KEY_HEAD, encodeBuffer(forced));
  await writeBatch(wb, { sync: true });
  const cb = currentDb.batch();
  cb.put(KEY_HEAD, encodeBuffer(forced));
  await writeBatch(cb, { sync: true });
};

test('3 real WAL epoch rollovers archive immutably, keep heads equal, verify independently, and cutOffRuntimeHistory works down to 0', async () => {
  const seed = 'wal epoch rollover torture three epochs alpha beta';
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
    storage: {
      snapshotPeriodFrames: 1_000,
      retainSnapshots: 10,
      epochMaxBytes: 1_000_000,
    },
  };
  registerSignerKey(env, signer, deriveSignerKeySync(seed, '1'));

  const jurisdiction = {
    name: 'epoch-torture-j',
    address: 'browservm://epoch-torture-j',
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

  const submitProfile = async (name: string): Promise<void> => {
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

  try {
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
    await submitProfile('epoch-1-a');
    await forceRotationOnNextFrame(env);
    await submitProfile('epoch-1-rotate');

    await submitProfile('epoch-2-a');
    await forceRotationOnNextFrame(env);
    await submitProfile('epoch-2-rotate');

    await submitProfile('epoch-3-a');
    await forceRotationOnNextFrame(env);
    await submitProfile('epoch-3-rotate');

    const walHead = await readStorageHead(getRuntimeWalDb(env));
    const currentHead = await readStorageHead(getRuntimeStorageDb(env));
    expect(walHead).not.toBeNull();
    expect(currentHead).toEqual(walHead);
    expect(walHead?.epochReplayBytes).toBe(0);
    expect(walHead?.retainedWalBytes ?? 0).toBeGreaterThan(0);
    expect(existsSync(join(dbRootPath, `${namespace}-storage-previous`))).toBe(false);

    const epochs = await listArchivedWalEpochs(env);
    expect(epochs.length).toBe(3);
    expect(epochs[0]!.startHeight).toBe(1);
    expect(epochs[1]!.startHeight).toBe(epochs[0]!.endHeight);
    expect(epochs[2]!.startHeight).toBe(epochs[1]!.endHeight);
    expect(epochs[2]!.endHeight).toBe(walHead!.latestHeight);

    // Every archived epoch must be independently verifiable via verifyStorageTailIntegrity.
    for (const epoch of epochs) {
      const archiveDb = new Level<Buffer, Buffer>(epoch.path, {
        valueEncoding: 'buffer',
        keyEncoding: 'binary',
      });
      await archiveDb.open();
      try {
        const tail = await verifyStorageTailIntegrity(archiveDb);
        expect(tail.latestHeight).toBe(epoch.endHeight);
      } finally {
        await archiveDb.close();
      }
    }

    // Active WAL accepts post-rotation writes cleanly.
    await submitProfile('epoch-4-live');
    expect((await readStorageHead(getRuntimeWalDb(env)))?.latestHeight).toBe(walHead!.latestHeight + 1);

    // Pre-rotation frame and historical Entity state stay readable through mounted archived epochs,
    // including concurrent reads against the same archive directory (shared ref-counted handle).
    const [preFrame, preFrame2, preEntity] = await Promise.all([
      readPersistedStorageFrameRecord(env, 2),
      readPersistedStorageFrameRecord(env, 2),
      loadEntityStateFromStorageDb(env, entityId, 2),
    ]);
    expect(preFrame?.height).toBe(2);
    expect(preFrame2?.height).toBe(2);
    expect(preEntity).not.toBeNull();
    expect(preEntity?.profile?.name).toBe('epoch-1-a');

    // `cutOffRuntimeHistory` refuses while a rotation marker exists on disk.
    const base = join(dbRootPath, namespace);
    const markerPath = `${base}-storage-rotation.json`;
    writeFileSync(
      markerPath,
      safeStringify({
        version: 2,
        snapshotHeight: 999,
        epochStartHeight: 1,
        walPath: `${base}-wal`,
        walArchivePath: `${base}-wal-epoch-1-999`,
        nextWalPath: `${base}-wal-next-999`,
        currentPath: `${base}-storage-current`,
        nextCurrentPath: `${base}-storage-current-next-999`,
        createdAt: Date.now(),
      }),
    );
    await expect(cutOffRuntimeHistory(env, { retainArchivedEpochs: 1 })).rejects.toThrow(
      'STORAGE_CUTOFF_ROTATION_MARKER_PRESENT',
    );
    rmSync(markerPath, { force: true });

    // `beforeHeight` boundary: deletes `endHeight <= beforeHeight`, keeps `endHeight > beforeHeight`.
    const cutBoundary = await cutOffRuntimeHistory(env, { beforeHeight: epochs[0]!.endHeight });
    expect(cutBoundary.deletedEpochs.map(e => e.endHeight)).toEqual([epochs[0]!.endHeight]);
    expect(cutBoundary.retainedEpochs.length).toBe(2);

    // Cut off history to retain only 1 archived epoch, then 0 archived epochs.
    const cut1 = await cutOffRuntimeHistory(env, { retainArchivedEpochs: 1 });
    expect(cut1.deletedEpochs.length).toBe(1);
    expect(cut1.retainedEpochs.length).toBe(1);
    expect(cut1.retainedEpochs[0]!.endHeight).toBe(epochs[2]!.endHeight);
    expect(cut1.freedBytes).toBeGreaterThan(0);

    const cut0 = await cutOffRuntimeHistory(env, { retainArchivedEpochs: 0 });
    expect(cut0.deletedEpochs.length).toBe(1);
    expect(cut0.retainedEpochs.length).toBe(0);
    expect(await listArchivedWalEpochs(env)).toEqual([]);

    // After explicit cutoff to 0, historical pre-rotation frame and Entity state are gone.
    expect(await readPersistedStorageFrameRecord(env, 2)).toBeNull();
    expect(await loadEntityStateFromStorageDb(env, entityId, 2)).toBeNull();

    // Active WAL remains healthy and cold-restorable even after cutting off all archived epochs.
    await closeRuntimeDb(env);
    await closeInfraDb(env);
    const restored = await loadEnvFromDB(signer, seed);
    expect(restored?.state.height).toBe(walHead!.latestHeight + 1);
    if (restored) {
      await closeRuntimeDb(restored);
      await closeInfraDb(restored);
    }

    // Exercise crash-recovery branches and fail-stop states.
    const fs = await import('node:fs/promises');
    const writeMarker = (snapshotHeight: number, epochStartHeight = 1): void => {
      writeFileSync(
        markerPath,
        safeStringify({
          version: 2,
          snapshotHeight,
          epochStartHeight,
          walPath: `${base}-wal`,
          walArchivePath: `${base}-wal-epoch-${epochStartHeight}-${snapshotHeight}`,
          nextWalPath: `${base}-wal-next-${snapshotHeight}`,
          currentPath: `${base}-storage-current`,
          nextCurrentPath: `${base}-storage-current-next-${snapshotHeight}`,
          createdAt: Date.now(),
        }),
      );
    };

    // 1. recover_remove_stale_next_wal + recover_remove_stale_next_current (also via withStorageConsistentRead!)
    const staleNextWal = `${base}-wal-next-999`;
    const staleNextCurrent = `${base}-storage-current-next-999`;
    await fs.mkdir(staleNextWal, { recursive: true });
    await fs.mkdir(staleNextCurrent, { recursive: true });
    writeMarker(999);
    const consistentRec = await withStorageConsistentRead(env, 'torture-recovery', async () =>
      readPersistedStorageFrameRecord(env, walHead!.latestHeight + 1),
    );
    expect(consistentRec?.height).toBe(walHead!.latestHeight + 1);
    expect(existsSync(staleNextWal)).toBe(false);
    expect(existsSync(staleNextCurrent)).toBe(false);
    expect(existsSync(markerPath)).toBe(false);
    await closeRuntimeDb(env);
    await closeInfraDb(env);
    let rec = await loadEnvFromDB(signer, seed);
    expect(rec?.state.height).toBe(walHead!.latestHeight + 1);
    if (rec) {
      await closeRuntimeDb(rec);
      await closeInfraDb(rec);
    }

    // 2. recover_complete_wal + recover_complete_current
    const walPath = `${base}-wal`;
    const currentPath = `${base}-storage-current`;
    const archive998 = `${base}-wal-epoch-1-998`;
    const nextWal998 = `${base}-wal-next-998`;
    const nextCurrent998 = `${base}-storage-current-next-998`;
    await fs.rename(walPath, nextWal998);
    await fs.rename(currentPath, nextCurrent998);
    await fs.mkdir(archive998, { recursive: true });
    writeMarker(998);
    rec = await loadEnvFromDB(signer, seed);
    expect(rec?.state.height).toBe(walHead!.latestHeight + 1);
    expect(existsSync(walPath)).toBe(true);
    expect(existsSync(currentPath)).toBe(true);
    expect(existsSync(nextWal998)).toBe(false);
    expect(existsSync(nextCurrent998)).toBe(false);
    expect(existsSync(markerPath)).toBe(false);
    if (rec) {
      await closeRuntimeDb(rec);
      await closeInfraDb(rec);
    }
    rmSync(archive998, { recursive: true, force: true });

    // 3. recover_rollback_wal
    const archive997 = `${base}-wal-epoch-1-997`;
    await fs.rename(walPath, archive997);
    writeMarker(997);
    rec = await loadEnvFromDB(signer, seed);
    expect(rec?.state.height).toBe(walHead!.latestHeight + 1);
    expect(existsSync(walPath)).toBe(true);
    expect(existsSync(archive997)).toBe(false);
    expect(existsSync(markerPath)).toBe(false);
    if (rec) {
      await closeRuntimeDb(rec);
      await closeInfraDb(rec);
    }

    // 4. recover_replace_stale_current (wal + archive exist, nextCurrent replaces current)
    const archive996 = `${base}-wal-epoch-1-996`;
    const nextCurrent996 = `${base}-storage-current-next-996`;
    await fs.cp(currentPath, nextCurrent996, { recursive: true });
    await fs.mkdir(archive996, { recursive: true });
    writeMarker(996);
    rec = await loadEnvFromDB(signer, seed);
    expect(rec?.state.height).toBe(walHead!.latestHeight + 1);
    expect(existsSync(nextCurrent996)).toBe(false);
    expect(existsSync(markerPath)).toBe(false);
    if (rec) {
      await closeRuntimeDb(rec);
      await closeInfraDb(rec);
    }
    rmSync(archive996, { recursive: true, force: true });

    // 5. Fail-stop: all 3 WAL paths missing must throw and preserve marker.
    const backupWal = `${base}-wal-backup-test`;
    await fs.rename(walPath, backupWal);
    writeMarker(995);
    await expect(loadEnvFromDB(signer, seed)).rejects.toThrow('STORAGE_EPOCH_RECOVERY_WAL_MISSING');
    expect(existsSync(markerPath)).toBe(true);
    rmSync(markerPath, { force: true });
    await fs.rename(backupWal, walPath);

    // 6. Fail-stop: impossible state (wal + archive + nextWal all exist) must throw and preserve marker.
    const archive994 = `${base}-wal-epoch-1-994`;
    const nextWal994 = `${base}-wal-next-994`;
    await fs.mkdir(archive994, { recursive: true });
    await fs.mkdir(nextWal994, { recursive: true });
    writeMarker(994);
    await expect(loadEnvFromDB(signer, seed)).rejects.toThrow('STORAGE_EPOCH_RECOVERY_STATE_INVALID');
    expect(existsSync(markerPath)).toBe(true);
    rmSync(markerPath, { force: true });
    rmSync(archive994, { recursive: true, force: true });
    rmSync(nextWal994, { recursive: true, force: true });
  } finally {
    await closeRuntimeDb(env);
    await closeInfraDb(env);
    await cleanup(namespace);
  }
}, 60_000);

test('seedFreshWalEpoch copies >=30KB chunked runtimeMachine snapshot rows verbatim without STORAGE_EPOCH_SEED_CHUNK_MISSING', async () => {
  const sourcePath = join(dbRootPath, `chunk-seed-src-${Date.now()}`);
  const targetPath = join(dbRootPath, `chunk-seed-dst-${Date.now()}`);
  const src = new Level<Buffer, Buffer>(sourcePath, { valueEncoding: 'buffer', keyEncoding: 'binary' });
  const dst = new Level<Buffer, Buffer>(targetPath, { valueEncoding: 'buffer', keyEncoding: 'binary' });
  await src.open();
  await dst.open();
  try {
    const height = 5;
    const head = {
      schemaVersion: 12,
      latestHeight: height,
      latestMaterializedHeight: height,
      latestSnapshotHeight: height,
      snapshotPeriodFrames: 10_000,
      retainSnapshots: Number.MAX_SAFE_INTEGER,
      epochMaxBytes: 100 * 1024 * 1024,
      accountMerkleRadix: 16 as const,
      epochReplayBytes: 50_000,
      retainedWalBytes: 50_000,
    };
    const bigPayload = encodeBuffer({ blob: 'x'.repeat(30_000) });
    const liveLeafKey = Buffer.concat([Buffer.from([0x16]), Buffer.from('big-runtime-machine-leaf')]);
    const liveRows = prepareBoundedStorageValueRows(liveLeafKey, bigPayload);
    expect(liveRows.length).toBeGreaterThan(2);

    const b = src.batch();
    b.put(KEY_HEAD, encodeBuffer(head));
    b.put(keySnapshotManifest(height), encodeBuffer({ height, createdAt: 1, docCount: liveRows.length }));
    b.put(keyFrame(height), encodeBuffer({ height }));
    b.put(keyLiveEntity(`0x${'11'.repeat(32)}`), encodeBuffer({ ok: true }));
    for (const row of liveRows) {
      b.put(row.key, row.value);
      b.put(keySnapshotGraph(height, row.key), row.value);
    }
    await b.write();

    const stages: string[] = [];
    const seeded = await seedFreshWalEpoch({
      sourceWalDb: src,
      targetWalDb: dst,
      snapshotHeight: height,
      onProgress: stage => stages.push(stage),
    });
    expect(seeded.head.epochReplayBytes).toBe(0);
    expect(stages.filter(stage => !stage.endsWith('-heartbeat'))).toEqual(['wal-live', 'wal-snapshot', 'wal-frame']);
    expect(stages).toContain('wal-copy-heartbeat');
    // Every snapshot chunk row must be copied verbatim.
    for (const row of liveRows) {
      const snapKey = keySnapshotGraph(height, row.key);
      const copied = await dst.get(snapKey);
      expect(copied.equals(row.value)).toBe(true);
    }
  } finally {
    await src.close();
    await dst.close();
    rmSync(sourcePath, { recursive: true, force: true });
    rmSync(targetPath, { recursive: true, force: true });
  }
});
