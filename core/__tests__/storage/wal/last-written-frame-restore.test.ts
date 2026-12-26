import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Level } from 'level';

import { createEmptyEnv } from '../../../runtime';
import { getPerfMs } from '../../../support/time';
import { readStorageFrameRecord, saveRuntimeFrameToStorage } from '../../../node/storage';
import {
  clearRuntimeMachineGraphCache,
  getLastWrittenFrame,
  rememberLastWrittenFrame,
} from '../../../node/storage/wal/runtime-machine-graph';
import { buildStorageRuntimeMachineSnapshot } from '../../../node/storage/wal/snapshot';
import { replaceRestoredStorageBase } from '../../../node/storage/database/restore-import';
import { resolveStorageRuntimeConfig } from '../../../node/storage/database/config';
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

test('clearRuntimeMachineGraphCache invalidates lastWrittenFrame so H+1 chains off the restored base hash', async () => {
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

  // Simulate replacing the authoritative WAL base at the SAME height 1 with a
  // different frame hash (the exact sequence performed by restore-import.ts:249).
  const cfg = resolveStorageRuntimeConfig(env);
  const staleHash = originalBase!.frameHash;
  const restoredHeight = 1;
  const restoredTimestamp = 2_000;
  env.state.height = restoredHeight;
  env.state.timestamp = restoredTimestamp;
  await replaceRestoredStorageBase({
    walDb,
    currentDb: current,
    height: restoredHeight,
    timestamp: restoredTimestamp,
    docs: [],
    replicaMetas: [],
    headConfig: {
      snapshotPeriodFrames: cfg.snapshotPeriodFrames,
      retainSnapshots: cfg.retainSnapshots,
      epochMaxBytes: cfg.epochMaxBytes,
      accountMerkleRadix: cfg.accountMerkleRadix,
    },
    canonicalEntityHashes: [],
    canonicalStateHash: originalBase!.canonicalStateHash,
    runtimeMachine: buildStorageRuntimeMachineSnapshot(env),
    runtimeOutputs: [],
    certifiedBoardNodes: [],
  });

  // In-place base swap must have cleared the remembered frame hash.
  expect(getLastWrittenFrame(walDb)).toBeUndefined();

  const restoredBase = await readStorageFrameRecord(walDb, 1);
  expect(restoredBase).not.toBeNull();
  expect(restoredBase!.frameHash).not.toBe(staleHash);

  // Appending frame 2 must link to the restored frame's hash, never staleHash.
  await saveFrame(2, 3_000);
  const frame2 = await readStorageFrameRecord(walDb, 2);
  expect(frame2?.prevFrameHash).toBe(restoredBase!.frameHash);
  expect(frame2?.prevFrameHash).not.toBe(staleHash);

  // Direct clear helper also drops explicit remembered entries.
  rememberLastWrittenFrame(walDb, {
    height: 99,
    hash: staleHash,
    outputIndex: originalBase!.outputIndex,
  });
  expect(getLastWrittenFrame(walDb)?.height).toBe(99);
  clearRuntimeMachineGraphCache(walDb);
  expect(getLastWrittenFrame(walDb)).toBeUndefined();
});
