import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Level } from 'level';

import { createEmptyEnv } from '../../../runtime';
import { getPerfMs } from '../../../support/time';
import { readStorageFrameRecord, saveRuntimeFrameToStorage } from '../../../node/storage';
import { computeCanonicalRuntimeStateHash } from '../../../node/storage/hashes';
import { verifyStorageTailIntegrity } from '../../../node/storage/read/verify';
import {
  clearRuntimeMachineGraphCache,
  getLastWrittenFrame,
  rememberLastWrittenFrame,
} from '../../../node/storage/wal/runtime-machine-graph';
import { buildStorageRuntimeMachineSnapshot } from '../../../node/storage/wal/snapshot';
import { replaceRestoredStorageBase } from '../../../node/storage/database/restore-import';
import { resolveStorageRuntimeConfig } from '../../../node/storage/database/config';
import { STORAGE_SCHEMA_VERSION } from '../../../node/storage/keys';
import type { RuntimeDbLike } from '../../../node/storage/types';

const open = async (dir: string): Promise<Level<Buffer, Buffer>> => {
  const level = new Level<Buffer, Buffer>(dir, { keyEncoding: 'buffer', valueEncoding: 'buffer' });
  await level.open();
  return level;
};

let root: string;
let wal: Level<Buffer, Buffer>;
let current: Level<Buffer, Buffer>;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'xln-last-frame-restore-'));
  [wal, current] = await Promise.all([open(join(root, 'wal')), open(join(root, 'current'))]);
});

afterEach(async () => {
  await Promise.all([wal.close(), current.close()]);
  rmSync(root, { recursive: true, force: true });
});

test('clearRuntimeMachineGraphCache invalidates lastWrittenFrame on in-place WAL base replacement', async () => {
  const env = createEmptyEnv('last-written-frame-restore', 1);
  env.quietRuntimeLogs = true;
  env.runtimeConfig = { ...env.runtimeConfig, storage: { materializePeriodFrames: 1, snapshotPeriodFrames: 1_000 } };
  const walDb: RuntimeDbLike = wal;

  const saveFrame = async (height: number, timestamp: number) => {
    env.state.height = height;
    env.state.timestamp = timestamp;
    await saveRuntimeFrameToStorage({
      entityContexts: new Map(),
      env,
      tryOpenDb: async () => true,
      getRuntimeDb: () => current,
      tryOpenRuntimeWalDb: async () => true,
      getRuntimeWalDb: () => walDb,
      getPerfMs,
      formatPerfMs: value => value.toFixed(2),
    });
  };

  // Write frame 1 on the original base and verify the append cache is populated.
  await saveFrame(1, 1_000);
  const originalBase = await readStorageFrameRecord(walDb, 1);
  expect(originalBase).not.toBeNull();
  expect(getLastWrittenFrame(walDb)).toMatchObject({ height: 1, hash: originalBase!.frameHash });

  // Replace the authoritative WAL base in place at height 2 (decideExistingWal
  // replaces when verified.latestHeight < options.height and rejects conflicting
  // same-height restores).
  const cfg = resolveStorageRuntimeConfig(env);
  env.state.height = 2;
  env.state.timestamp = 2_000;
  await replaceRestoredStorageBase({
    walDb,
    currentDb: current,
    height: 2,
    timestamp: 2_000,
    docs: [],
    replicaMetas: [],
    headConfig: {
      schemaVersion: STORAGE_SCHEMA_VERSION,
      snapshotPeriodFrames: cfg.snapshotPeriodFrames,
      retainSnapshots: cfg.retainSnapshots,
      epochMaxBytes: cfg.epochMaxBytes,
      accountMerkleRadix: cfg.accountMerkleRadix,
    },
    canonicalEntityHashes: [],
    canonicalStateHash: computeCanonicalRuntimeStateHash(2, 2_000, []),
    runtimeMachine: buildStorageRuntimeMachineSnapshot(env),
    runtimeOutputs: [],
    certifiedBoardNodes: [],
  });

  // In-place base swap must clear the remembered frame immediately.
  expect(getLastWrittenFrame(walDb)).toBeUndefined();

  const restoredBase2 = await readStorageFrameRecord(walDb, 2);
  expect(restoredBase2).not.toBeNull();

  // Appending frame 3 must chain off the restored height-2 frame hash.
  await saveFrame(3, 3_000);
  const frame3 = await readStorageFrameRecord(walDb, 3);
  expect(frame3?.prevFrameHash).toBe(restoredBase2!.frameHash);
  expect(await verifyStorageTailIntegrity(walDb)).toMatchObject({ latestHeight: 3 });

  // Direct clear helper also drops explicit remembered entries.
  rememberLastWrittenFrame(walDb, {
    height: 99,
    hash: originalBase!.frameHash,
    outputIndex: originalBase!.outputIndex,
  });
  expect(getLastWrittenFrame(walDb)?.height).toBe(99);
  clearRuntimeMachineGraphCache(walDb);
  expect(getLastWrittenFrame(walDb)).toBeUndefined();
});
