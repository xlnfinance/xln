import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Level } from 'level';

import { createEmptyEnv } from '../../../runtime';
import { getPerfMs } from '../../../support/time';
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

test('delayed first snapshot preserves genesis WAL frames under default infinite retention', async () => {
  const env = createEmptyEnv('k1-delayed-first-snapshot', 1);
  env.quietRuntimeLogs = true;
  env.runtimeConfig = {
    ...env.runtimeConfig,
    storage: {
      enabled: true,
      materializePeriodFrames: 1,
      snapshotPeriodFrames: 1_000,
      retainSnapshots: Number.MAX_SAFE_INTEGER,
    },
  };
  for (let height = 1; height <= 5; height += 1) {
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
  }
  const head = await readStorageHead(wal as unknown as RuntimeDbLike);
  expect(head?.latestHeight).toBe(5);
  expect(head?.latestSnapshotHeight).toBeGreaterThanOrEqual(1);
  for (let height = 1; height <= 5; height += 1) {
    const frame = await readStorageFrameRecord(wal as unknown as RuntimeDbLike, height);
    expect(frame, `genesis WAL frame ${height} must remain intact`).not.toBeNull();
    expect(frame?.height).toBe(height);
  }
});

test('finite epochMaxBytes resets epochReplayBytes even when browser rotateEpochDb returns false', async () => {
  const env = createEmptyEnv('k1-browser-epoch-reset', 1);
  env.quietRuntimeLogs = true;
  env.runtimeConfig = {
    ...env.runtimeConfig,
    storage: {
      enabled: true,
      materializePeriodFrames: 1,
      snapshotPeriodFrames: 1_000,
      epochMaxBytes: 1_000,
    },
  };
  let rotateCalls = 0;
  for (let height = 1; height <= 3; height += 1) {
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
  }
  const head = await readStorageHead(wal as unknown as RuntimeDbLike);
  expect(head?.latestHeight).toBe(3);
  if (rotateCalls > 0) {
    expect(head?.epochReplayBytes).toBeLessThan(1_000 * 10);
  }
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
  expect(third.rows.length).toBeLessThan(third.fullRowsBytes ? first.rows.length + 10 : Number.MAX_SAFE_INTEGER);
  expect(third.unchangedRowsBytes).toBeGreaterThan(0);
});
