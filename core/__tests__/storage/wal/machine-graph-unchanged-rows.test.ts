import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Level } from 'level';

import { createEmptyEnv } from '../../../runtime';
import { getPerfMs } from '../../../support/time';
import { readStorageHead, recoverStorageDbFromWal, saveRuntimeFrameToStorage } from '../../../node/storage';
import { resolveStorageRuntimeConfig } from '../../../node/storage/database/config';
import { verifyStorageTailIntegrity } from '../../../node/storage/read/verify';
import { iterateRuntimeMachineGraphPhysicalKeys, prepareRuntimeMachineGraphRows } from '../../../node/storage/wal/runtime-machine-graph';
import { buildStorageRuntimeMachineSnapshot } from '../../../node/storage/wal/snapshot';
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
  root = mkdtempSync(join(tmpdir(), 'xln-machine-rows-'));
  [wal, current] = await Promise.all([open(join(root, 'wal')), open(join(root, 'current'))]);
});

afterEach(async () => {
  await Promise.all([wal.close(), current.close()]);
  rmSync(root, { recursive: true, force: true });
});

const machineRows = async (db: RuntimeDbLike): Promise<Map<string, string>> => {
  const rows = new Map<string, string>();
  for await (const key of iterateRuntimeMachineGraphPhysicalKeys(db)) {
    rows.set(key.toString('hex'), (await db.get(key))!.toString('hex'));
  }
  return rows;
};

test('a checkpoint writes only the machine rows that changed and leaves the same graph as a full rewrite', async () => {
  const env = createEmptyEnv('machine-graph-unchanged-rows', 1);
  env.quietRuntimeLogs = true;
  env.runtimeConfig = { ...env.runtimeConfig, storage: { materializePeriodFrames: 1, snapshotPeriodFrames: 1_000 } };
  let puts: string[] = [];
  const save = async (height: number, boundary?: string) => {
    puts = [];
    env.state.height = height;
    env.state.timestamp = height * 1_000;
    await saveRuntimeFrameToStorage({
      entityContexts: new Map(), env,
      tryOpenDb: async () => true, getRuntimeDb: () => current,
      tryOpenRuntimeWalDb: async () => true,
      getRuntimeWalDb: () => ({
        get: key => wal.get(key),
        keys: options => wal.keys(options ?? {}),
        batch: () => {
          const batch = wal.batch();
          return {
            put: (key, value) => { puts.push(key.toString('hex')); return batch.put(key, value); },
            del: key => batch.del(key),
            write: options => batch.write(options as never),
          };
        },
      }),
      getPerfMs, formatPerfMs: value => value.toFixed(2),
      onPersistenceBoundary: reached => { if (reached === boundary) throw new Error('TEST_CRASH'); },
    });
  };
  const fullRewrite = () => new Map(prepareRuntimeMachineGraphRows(buildStorageRuntimeMachineSnapshot(env)).rows
    .map(row => [row.key.toString('hex'), row.value.toString('hex')] as const));

  await save(1);
  for (const [height, boundary] of [[2, undefined], [3, 'after-authoritative-commit']] as const) {
    const before = await machineRows(wal);
    const headBefore = await readStorageHead(wal);
    if (boundary) {
      env.infrastructure = {
        ...env.infrastructure,
        entityEncryptionSeeds: new Map([[`0x${'12'.repeat(32)}`, `0x${'34'.repeat(64)}`]]),
      };
      await expect(save(height, boundary)).rejects.toThrow('TEST_CRASH');
      await Promise.all([wal.close(), current.close()]);
      [wal, current] = await Promise.all([open(join(root, 'wal')), open(join(root, 'current'))]);
      await recoverStorageDbFromWal({ db: current, walDb: wal, config: resolveStorageRuntimeConfig(env) });
    } else {
      await save(height);
    }
    const after = await machineRows(wal);
    expect(before.size).toBeGreaterThan(3);
    expect(after).toEqual(fullRewrite());
    const changed = [...after].filter(([key, value]) => before.get(key) !== value).map(([key]) => key);
    expect(changed.length).toBeLessThan(after.size);
    expect(puts.filter(key => after.has(key)).sort()).toEqual(changed.sort());
    // The counters behind snapshots and rotation still measure whole checkpoints.
    const graphBytes = [...after].reduce((sum, [key, value]) => sum + (key.length + value.length) / 2, 0);
    const headAfter = await readStorageHead(wal);
    expect(headAfter!.epochReplayBytes - headBefore!.epochReplayBytes).toBeGreaterThan(graphBytes);
    expect(await verifyStorageTailIntegrity(wal)).toMatchObject({ latestHeight: height });
  }
});
