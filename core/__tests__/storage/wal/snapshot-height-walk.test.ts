import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Level } from 'level';

import { createEmptyEnv } from '../../../runtime';
import { getPerfMs } from '../../../support/time';
import { inspectStorage, readStorageHead, saveRuntimeFrameToStorage } from '../../../node/storage';
import { encodeBuffer, writeBatch } from '../../../node/storage/codec/codec';
import { createSnapshot, listSnapshotHeights } from '../../../node/storage/database/lifecycle';
import { countKeys } from '../../../node/storage/database/level';
import {
  KEY_HEAD, KEY_SNAPSHOT_ACCOUNT, KEY_SNAPSHOT_ENTITY, KEY_SNAPSHOT_GRAPH, KEY_SNAPSHOT_REPLICA_META,
  STORAGE_SCHEMA_VERSION, encodeHeight, keySnapshotEntityPrefix, keySnapshotManifest,
} from '../../../node/storage/keys';
import type { RuntimeDbLike, StorageHead } from '../../../node/storage/types';

const HEIGHTS = 200;
const ROWS = 20;
const FAMILIES = [[KEY_SNAPSHOT_ENTITY, 32], [KEY_SNAPSHOT_ACCOUNT, 64], [KEY_SNAPSHOT_REPLICA_META, 64]] as const;

const bodyKey = (tag: number, height: number, bytes: number, row: number): Buffer =>
  Buffer.concat([Buffer.from([tag]), encodeHeight(height), Buffer.alloc(bytes, row + 1)]);

let dir: string;
let level: Level<Buffer, Buffer>;
let visitedBodyKeys: number;
let db: RuntimeDbLike;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'xln-snapshot-walk-'));
  level = new Level<Buffer, Buffer>(dir, { keyEncoding: 'buffer', valueEncoding: 'buffer' });
  await level.open();
  visitedBodyKeys = 0;
  db = {
    get: key => level.get(key),
    batch: () => level.batch(),
    async *keys(options) {
      for await (const key of level.keys(options ?? {})) {
        if (key[0]! >= KEY_SNAPSHOT_ENTITY && key[0]! <= KEY_SNAPSHOT_GRAPH) visitedBodyKeys += 1;
        yield key;
      }
    },
  };
});

afterEach(async () => {
  await level.close();
  rmSync(dir, { recursive: true, force: true });
});

const putSnapshots = async (withoutManifest?: number): Promise<void> => {
  const batch = level.batch();
  for (let height = 1; height <= HEIGHTS; height += 1) {
    for (const [tag, bytes] of FAMILIES) {
      for (let row = 0; row < ROWS; row += 1) batch.put(bodyKey(tag, height, bytes, row), Buffer.from([1]));
    }
    if (height !== withoutManifest) {
      batch.put(keySnapshotManifest(height), encodeBuffer({ height, createdAt: 1, docCount: ROWS * FAMILIES.length }));
    }
  }
  await writeBatch(batch);
};

const putHead = (): Promise<void> => level.put(KEY_HEAD, encodeBuffer({
  schemaVersion: STORAGE_SCHEMA_VERSION,
  latestHeight: HEIGHTS + 1,
  latestMaterializedHeight: HEIGHTS + 1,
  latestSnapshotHeight: HEIGHTS,
  snapshotPeriodFrames: 1,
  retainSnapshots: Number.MAX_SAFE_INTEGER,
  epochMaxBytes: Number.MAX_SAFE_INTEGER,
  accountMerkleRadix: 16,
  epochReplayBytes: 0,
  retainedWalBytes: 0,
} satisfies StorageHead));

const inspect = () => inspectStorage({
  env: createEmptyEnv('snapshot-walk-inspect', 1), tryOpenDb: async () => true, getRuntimeDb: () => db,
});

test('a new snapshot visits the heights of the older ones, not their rows, and still removes an orphan body', async () => {
  const orphan = 77;
  await putSnapshots(orphan);
  await putHead();
  await createSnapshot(db, db, HEIGHTS + 1);

  // One key per height and family, and the rows of the orphan that go.
  expect(visitedBodyKeys).toBeLessThanOrEqual((HEIGHTS + ROWS) * FAMILIES.length);
  expect(await countKeys(db, { prefix: keySnapshotEntityPrefix(orphan) })).toBe(0);
  expect(await countKeys(db, { prefix: Buffer.from([KEY_SNAPSHOT_ENTITY]) })).toBe((HEIGHTS - 1) * ROWS);
  expect(await listSnapshotHeights(db)).toHaveLength(HEIGHTS);
});

test('a malformed first key of a height stops the snapshot, any other one is found by the inspection', async () => {
  await putSnapshots();
  await putHead();
  expect((await inspect())?.snapshotHeights).toHaveLength(HEIGHTS);
  const inner = bodyKey(KEY_SNAPSHOT_ACCOUNT, 50, 63, 5);
  await level.put(inner, Buffer.from([1]));
  await expect(inspect()).rejects.toThrow('STORAGE_SNAPSHOT_BODY_KEY_INVALID: family=account bytes=72');
  await level.del(inner);
  await level.put(bodyKey(KEY_SNAPSHOT_ACCOUNT, 50, 63, -1), Buffer.from([1]));
  await expect(createSnapshot(db, db, HEIGHTS + 1))
    .rejects.toThrow('STORAGE_SNAPSHOT_BODY_KEY_INVALID: family=account bytes=72');
});

test('the scans around a snapshot report progress to the write deadline', async () => {
  const currentDir = mkdtempSync(join(tmpdir(), 'xln-snapshot-walk-current-'));
  const current = new Level<Buffer, Buffer>(currentDir, { keyEncoding: 'buffer', valueEncoding: 'buffer' });
  await current.open();
  try {
    const env = createEmptyEnv('snapshot-walk-progress', 1);
    env.quietRuntimeLogs = true;
    env.runtimeConfig = { ...env.runtimeConfig, storage: { snapshotPeriodFrames: 1, materializePeriodFrames: 1 } };
    const steps: string[] = [];
    const save = async (height: number) => {
      env.state.height = height;
      env.state.timestamp = height * 1_000;
      await saveRuntimeFrameToStorage({
        entityContexts: new Map(), env,
        tryOpenDb: async () => true, getRuntimeDb: () => current,
        tryOpenRuntimeWalDb: async () => true, getRuntimeWalDb: () => db,
        getPerfMs, formatPerfMs: value => value.toFixed(2),
        onPersistenceProgress: step => { steps.push(step); },
      });
    };
    for (let height = 1; height <= 60; height += 1) {
      steps.length = 0;
      await save(height);
    }
    expect((await readStorageHead(db))?.latestSnapshotHeight).toBe(60);
    const lifecycle = steps.slice(steps.indexOf('snapshot-start'), steps.indexOf('snapshot-done'));
    expect(lifecycle).toContain('snapshot-read');
  } finally {
    await current.close();
    rmSync(currentDir, { recursive: true, force: true });
  }
});
