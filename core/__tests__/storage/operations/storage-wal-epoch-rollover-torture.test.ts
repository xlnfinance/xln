import { expect, test } from 'bun:test';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Level } from 'level';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../account/crypto';
import { generateLazyEntityId } from '../../../entity/factory';
import {
  cutOffRuntimeHistory,
  listArchivedWalEpochs,
  readStorageHead,
  verifyStorageTailIntegrity,
} from '../../../node/storage';
import { encodeBuffer, writeBatch } from '../../../node/storage/codec/codec';
import { KEY_HEAD } from '../../../node/storage/keys';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';
import { safeStringify } from '../../../protocol/serialization';
import {
  closeInfraDb,
  closeRuntimeDb,
  createEmptyEnv,
  enqueueRuntimeInput,
  getRuntimeStorageDb,
  getRuntimeWalDb,
  loadEnvFromDB,
  processRuntime,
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

    // Cut off history to retain only 1 archived epoch, then 0 archived epochs.
    const cut1 = await cutOffRuntimeHistory(env, { retainArchivedEpochs: 1 });
    expect(cut1.deletedEpochs.length).toBe(2);
    expect(cut1.retainedEpochs.length).toBe(1);
    expect(cut1.retainedEpochs[0]!.endHeight).toBe(epochs[2]!.endHeight);
    expect(cut1.freedBytes).toBeGreaterThan(0);

    const cut0 = await cutOffRuntimeHistory(env, { retainArchivedEpochs: 0 });
    expect(cut0.deletedEpochs.length).toBe(1);
    expect(cut0.retainedEpochs.length).toBe(0);
    expect(await listArchivedWalEpochs(env)).toEqual([]);

    // Active WAL remains healthy and cold-restorable even after cutting off all archived epochs.
    await closeRuntimeDb(env);
    await closeInfraDb(env);
    const restored = await loadEnvFromDB(signer, seed);
    expect(restored?.state.height).toBe(walHead!.latestHeight + 1);
    if (restored) {
      await closeRuntimeDb(restored);
      await closeInfraDb(restored);
    }

    // Crash-recovery marker smoke: stale next-wal dir is removed on open.
    const base = join(dbRootPath, namespace);
    const staleNextWal = `${base}-wal-next-999`;
    const staleNextCurrent = `${base}-storage-current-next-999`;
    const fs = await import('node:fs/promises');
    await fs.mkdir(staleNextWal, { recursive: true });
    await fs.mkdir(staleNextCurrent, { recursive: true });
    writeFileSync(
      `${base}-storage-rotation.json`,
      safeStringify({
        version: 2,
        snapshotHeight: 999,
        epochStartHeight: 1,
        walPath: `${base}-wal`,
        walArchivePath: `${base}-wal-epoch-1-999`,
        nextWalPath: staleNextWal,
        currentPath: `${base}-storage-current`,
        nextCurrentPath: staleNextCurrent,
        createdAt: Date.now(),
      }),
    );
    const recovered = await loadEnvFromDB(signer, seed);
    expect(recovered?.state.height).toBe(walHead!.latestHeight + 1);
    expect(existsSync(staleNextWal)).toBe(false);
    expect(existsSync(staleNextCurrent)).toBe(false);
    expect(existsSync(`${base}-storage-rotation.json`)).toBe(false);
    if (recovered) {
      await closeRuntimeDb(recovered);
      await closeInfraDb(recovered);
    }
  } finally {
    await closeRuntimeDb(env);
    await closeInfraDb(env);
    await cleanup(namespace);
  }
}, 60_000);
