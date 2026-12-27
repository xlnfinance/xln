import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Level } from 'level';

import {
  createEmptyEnv,
  enqueueRuntimeInput,
  processRuntime,
} from '../../../runtime';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../account/crypto';
import { generateLazyEntityId } from '../../../entity/factory';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';
import { createTestJReplica } from '../../helpers/j-replica';
import { getPerfMs } from '../../../support/time';
import { encodeBuffer, writeBatch } from '../../../node/storage/codec/codec';
import { KEY_HEAD } from '../../../node/storage/keys';
import {
  readStorageFrameRecord,
  readStorageHead,
  saveRuntimeFrameToStorage,
} from '../../../node/storage';
import {
  assertRecoveryBundlePlaintextSize,
  MAX_RECOVERY_BUNDLE_PLAINTEXT_BYTES,
} from '../../../node/storage/recovery/bundle/crypto';
import {
  clearRuntimeMachineGraphCache,
  prepareRuntimeMachineGraphWrite,
} from '../../../node/storage/wal/runtime-machine-graph';
import { buildStorageRuntimeMachineSnapshot } from '../../../node/storage/wal/snapshot';
import type { RuntimeDbLike } from '../../../node/storage/types';
import type { EntityTx } from '../../../types/entity-tx';

const openDb = async (dir: string): Promise<Level<Buffer, Buffer>> => {
  const level = new Level<Buffer, Buffer>(dir, { keyEncoding: 'buffer', valueEncoding: 'buffer' });
  await level.open();
  return level;
};

let root: string;
let wal: Level<Buffer, Buffer>;
let current: Level<Buffer, Buffer>;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'xln-k1-zero-loss-'));
  [wal, current] = await Promise.all([openDb(join(root, 'wal')), openDb(join(root, 'current'))]);
});

afterEach(async () => {
  clearRuntimeMachineGraphCache(wal as unknown as RuntimeDbLike);
  await Promise.all([wal.close(), current.close()]);
  rmSync(root, { recursive: true, force: true });
});

async function createEnvWithEntity(seed: string, storage: Record<string, unknown>) {
  const env = createEmptyEnv(seed, 1);
  env.quietRuntimeLogs = true;
  env.runtimeConfig = {
    ...env.runtimeConfig,
    storage: { enabled: false },
  };
  const signer = deriveSignerAddressSync(seed, '1');
  registerSignerKey(env, signer, deriveSignerKeySync(seed, '1'));
  const entityId = generateLazyEntityId([signer], 1n).toLowerCase();
  const jurisdiction = {
    name: 'k1-zero-loss-j',
    address: 'browservm://k1-zero-loss-j',
    depositoryAddress: '0x000000000000000000000000000000000000dead',
    entityRegistryAddress: '0x000000000000000000000000000000000000beef',
    chainId: 31337,
  };
  env.activeJurisdiction = jurisdiction.name;
  env.state.jReplicas.set(
    jurisdiction.name,
    createTestJReplica({
      name: jurisdiction.name,
      chainId: jurisdiction.chainId,
      contracts: {
        depository: jurisdiction.depositoryAddress,
        entityRegistry: jurisdiction.entityRegistryAddress,
      },
    }),
  );
  enqueueRuntimeInput(env, {
    runtimeTxs: [
      createTestEntityImportRuntimeTx(env, {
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
      }),
    ],
    entityInputs: [],
  });
  await processRuntime(env, []);
  env.runtimeConfig = {
    ...env.runtimeConfig,
    storage,
  };
  const replica = [...env.state.eReplicas.values()][0];
  if (!replica) throw new Error('TEST_ENTITY_REPLICA_MISSING');
  return { env, entityId, replica };
}

test('delayed first snapshot preserves genesis WAL frames under default infinite retention', async () => {
  const { env, entityId, replica } = await createEnvWithEntity('k1-delayed-first-snapshot', {
    enabled: true,
    materializePeriodFrames: 1,
    snapshotPeriodFrames: 1_000,
    retainSnapshots: Number.MAX_SAFE_INTEGER,
  });
  const pendingTx: EntityTx = {
    type: 'profile-update',
    data: { profile: { entityId, name: 'pending-before-snapshot' } },
  };
  replica.mempool = [pendingTx];

  const save = async (height: number) => {
    env.state.height = height;
    env.state.timestamp = height * 1_000;
    await saveRuntimeFrameToStorage({
      entityContexts: new Map(),
      env,
      tryOpenDb: async () => true,
      getRuntimeDb: () => current as unknown as RuntimeDbLike,
      tryOpenRuntimeWalDb: async () => true,
      getRuntimeWalDb: () => wal as unknown as RuntimeDbLike,
      getPerfMs,
      formatPerfMs: value => value.toFixed(2),
    });
  };

  for (let height = 1; height <= 4; height += 1) {
    await save(height);
  }
  const headBeforeSnapshot = await readStorageHead(wal as unknown as RuntimeDbLike);
  expect(headBeforeSnapshot?.latestHeight).toBe(4);
  expect(headBeforeSnapshot?.latestSnapshotHeight).toBe(0);

  replica.mempool = [];
  await save(5);
  const headAfterSnapshot = await readStorageHead(wal as unknown as RuntimeDbLike);
  expect(headAfterSnapshot?.latestHeight).toBe(5);
  expect(headAfterSnapshot?.latestSnapshotHeight).toBe(5);
  for (let height = 1; height <= 5; height += 1) {
    const frame = await readStorageFrameRecord(wal as unknown as RuntimeDbLike, height);
    expect(frame, `genesis WAL frame ${height} must remain intact`).not.toBeNull();
    expect(frame?.height).toBe(height);
  }
});

test('finite epochMaxBytes resets epochReplayBytes even when browser rotateEpochDb returns false', async () => {
  const env = createEmptyEnv('k1-browser-epoch-reset', 1);
  env.quietRuntimeLogs = true;
  const epochMaxBytes = 1_000_000;
  env.runtimeConfig = {
    ...env.runtimeConfig,
    storage: {
      enabled: true,
      materializePeriodFrames: 1,
      snapshotPeriodFrames: 1_000,
      epochMaxBytes,
    },
  };
  let rotateCalls = 0;
  const save = async (height: number) => {
    env.state.height = height;
    env.state.timestamp = height * 1_000;
    await saveRuntimeFrameToStorage({
      entityContexts: new Map(),
      env,
      tryOpenDb: async () => true,
      getRuntimeDb: () => current as unknown as RuntimeDbLike,
      tryOpenRuntimeWalDb: async () => true,
      getRuntimeWalDb: () => wal as unknown as RuntimeDbLike,
      rotateEpochDb: async () => {
        rotateCalls += 1;
        return false;
      },
      getPerfMs,
      formatPerfMs: value => value.toFixed(2),
      currentFrameInput: {
        runtimeTxs: [],
        entityInputs: [],
      },
    });
  };

  await save(1);
  expect(rotateCalls).toBe(0);
  const initialHead = await readStorageHead(wal as unknown as RuntimeDbLike);
  if (!initialHead) throw new Error('INITIAL_HEAD_MISSING');
  expect(initialHead.latestSnapshotHeight).toBe(1);

  const forcedHead = { ...initialHead, epochReplayBytes: epochMaxBytes };
  const walForce = wal.batch();
  walForce.put(KEY_HEAD, encodeBuffer(forcedHead));
  await writeBatch(walForce);
  const currentForce = current.batch();
  currentForce.put(KEY_HEAD, encodeBuffer(forcedHead));
  await writeBatch(currentForce);

  await save(2);
  expect(rotateCalls).toBe(1);
  const headAfter2 = await readStorageHead(wal as unknown as RuntimeDbLike);
  expect(headAfter2?.latestSnapshotHeight).toBe(2);
  expect(headAfter2?.epochReplayBytes).toBe(0);
  const currentHeadAfter2 = await readStorageHead(current as unknown as RuntimeDbLike);
  expect(currentHeadAfter2?.epochReplayBytes).toBe(0);

  await save(3);
  expect(rotateCalls).toBe(1);
  const headAfter3 = await readStorageHead(wal as unknown as RuntimeDbLike);
  expect(headAfter3?.latestSnapshotHeight).toBe(2);

  // Node rotation closes currentDb and returns true; saveRuntimeFrameToStorage must not write to closed currentDb.
  const forcedNodeHead = { ...headAfter3!, epochReplayBytes: epochMaxBytes };
  const walNodeForce = wal.batch();
  walNodeForce.put(KEY_HEAD, encodeBuffer(forcedNodeHead));
  await writeBatch(walNodeForce);
  const curNodeForce = current.batch();
  curNodeForce.put(KEY_HEAD, encodeBuffer(forcedNodeHead));
  await writeBatch(curNodeForce);
  let nodeRotateCalls = 0;
  env.state.height = 4;
  env.state.timestamp = 4_000;
  await saveRuntimeFrameToStorage({
    entityContexts: new Map(),
    env,
    tryOpenDb: async () => true,
    getRuntimeDb: () => current as unknown as RuntimeDbLike,
    tryOpenRuntimeWalDb: async () => true,
    getRuntimeWalDb: () => wal as unknown as RuntimeDbLike,
    rotateEpochDb: async () => {
      nodeRotateCalls += 1;
      await current.close();
      return true;
    },
    getPerfMs,
    formatPerfMs: value => value.toFixed(2),
    currentFrameInput: {
      runtimeTxs: [],
      entityInputs: [],
    },
  });
  expect(nodeRotateCalls).toBe(1);
  expect((await readStorageHead(wal as unknown as RuntimeDbLike))?.epochReplayBytes).toBe(0);
  await current.open();
});

test('recovery bundle plaintext cap is enforced before encryption', () => {
  expect(() => assertRecoveryBundlePlaintextSize(MAX_RECOVERY_BUNDLE_PLAINTEXT_BYTES)).not.toThrow();
  expect(() => assertRecoveryBundlePlaintextSize(MAX_RECOVERY_BUNDLE_PLAINTEXT_BYTES + 1))
    .toThrow(`RECOVERY_BUNDLE_PLAINTEXT_TOO_LARGE:${MAX_RECOVERY_BUNDLE_PLAINTEXT_BYTES + 1}:${MAX_RECOVERY_BUNDLE_PLAINTEXT_BYTES}`);
});

test('prepareRuntimeMachineGraphWrite uses digest-only cache to skip unchanged rows and detect edits', async () => {
  const env = createEmptyEnv('k1-digest-cache', 1);
  env.quietRuntimeLogs = true;
  const walLike = wal as unknown as RuntimeDbLike;
  const first = await prepareRuntimeMachineGraphWrite(walLike, buildStorageRuntimeMachineSnapshot(env));
  expect(first.rows.length).toBeGreaterThan(0);
  first.commitCache?.();

  const second = await prepareRuntimeMachineGraphWrite(walLike, buildStorageRuntimeMachineSnapshot(env));
  expect(second.rows).toHaveLength(0);
  expect(second.dels).toHaveLength(0);
  expect(second.unchangedRowsBytes).toBe(second.fullRowsBytes);

  env.infrastructure = {
    ...env.infrastructure,
    entityEncryptionSeeds: new Map([[`0x${'aa'.repeat(32)}`, `0x${'bb'.repeat(64)}`]]),
  };
  const third = await prepareRuntimeMachineGraphWrite(walLike, buildStorageRuntimeMachineSnapshot(env));
  expect(third.rows.length).toBeGreaterThan(0);
  expect(third.rows.length).toBeLessThan(first.rows.length);
  expect(third.unchangedRowsBytes).toBeGreaterThan(0);
  third.commitCache?.();

  env.infrastructure = {
    ...env.infrastructure,
    entityEncryptionSeeds: new Map(),
  };
  const fourth = await prepareRuntimeMachineGraphWrite(walLike, buildStorageRuntimeMachineSnapshot(env));
  expect(fourth.dels.length).toBeGreaterThan(0);
});
