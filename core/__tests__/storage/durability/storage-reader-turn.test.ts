import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { dirname } from 'path';

import {
  releaseRetainedStorageWriterLock,
  resolveStorageWriterLockPath,
  withRetainedStorageWriterLock,
  withStorageConsistentRead,
  withStorageWriterLock,
} from '../../../node/storage/runtime-dbs';
import { iterateKeys } from '../../../node/storage/database/level';
import {
  closeInfraDb,
  closeRuntimeDb,
  createEmptyEnv,
  enqueueRuntimeInput,
  getRuntimeWalDb,
  loadEntityStateFromStorageDb,
  processRuntime,
  readPersistedCheckpointSnapshot,
  verifyLiveRuntimeStorage,
} from '../../../runtime.ts';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../account/crypto';
import { generateLazyEntityId } from '../../../entity/factory';
import { safeStringify } from '../../../protocol/serialization';
import type { JurisdictionConfig } from '../../../entity/types';
import type { JReplica } from '../../../types/jurisdiction-runtime';
import type { RuntimeReplica } from '../../../runtime/types';

let namespace = '';
let env: RuntimeReplica;
beforeEach(() => {
  namespace = `storage-reader-turn-${process.pid}-${crypto.randomUUID()}`;
  env = { dbNamespace: namespace, runtimeId: namespace, state: { height: 1 } } as RuntimeReplica;
});
afterEach(async () => {
  await releaseRetainedStorageWriterLock(env);
  rmSync(resolveStorageWriterLockPath(env), { force: true });
});

const gate = () => {
  let open!: () => void;
  const passed = new Promise<void>(resolve => { open = resolve; });
  return { open, passed };
};

test('a frame waits for a slow read and then commits', async () => {
  await withRetainedStorageWriterLock(env, async () => {});
  const order: string[] = [];
  const slow = gate();
  const read = withStorageConsistentRead(env, 'slow', async () => {
    order.push('read-start');
    await slow.passed;
    order.push('read-end');
  });
  await Bun.sleep(5);
  const commit = withRetainedStorageWriterLock(env, async () => { order.push('commit'); });
  await Bun.sleep(5);
  expect(order).toEqual(['read-start']);
  slow.open();
  await Promise.all([read, commit]);
  expect(order).toEqual(['read-start', 'read-end', 'commit']);
});

test('a read that throws gives its turn to the waiting frame', async () => {
  const slow = gate();
  const read = withStorageConsistentRead(env, 'slow', async () => {
    await slow.passed;
    throw new Error('READ_FAILED');
  });
  await Bun.sleep(5);
  let committed = false;
  const commit = withRetainedStorageWriterLock(env, async () => { committed = true; });
  slow.open();
  await expect(read).rejects.toThrow('READ_FAILED');
  await commit;
  expect(committed).toBe(true);
});

test('a flood of reads delays a frame by one read only, and every read gets its turn', async () => {
  const order: string[] = [];
  const slow = gate();
  const reads = Array.from({ length: 50 }, (_, index) =>
    withStorageConsistentRead(env, 'flood', async () => {
      if (index === 0) await slow.passed;
      order.push(`read-${index}`);
    }),
  );
  await Bun.sleep(20);
  const commit = withRetainedStorageWriterLock(env, async () => { order.push('commit'); });
  slow.open();
  await Promise.all([commit, ...reads]);
  expect(order.slice(0, 3)).toEqual(['read-0', 'commit', 'read-1']);
  expect(order).toHaveLength(51);
});

test('two writers of one process stay a loud fault, running or waiting', async () => {
  const slow = gate();
  const writer = withRetainedStorageWriterLock(env, () => slow.passed);
  await expect(withRetainedStorageWriterLock(env, async () => {})).rejects.toThrow('STORAGE_WRITER_LOCK_HELD');
  slow.open();
  await writer;
  const slowRead = gate();
  const read = withStorageConsistentRead(env, 'slow', () => slowRead.passed);
  const waiting = withRetainedStorageWriterLock(env, async () => {});
  await expect(withRetainedStorageWriterLock(env, async () => {})).rejects.toThrow('STORAGE_WRITER_LOCK_HELD');
  slowRead.open();
  await Promise.all([read, waiting]);
});

for (const owned of [true, false]) {
  test(`a read that never returns is given up by name and the frame commits, store lock ${owned ? 'kept by the Runtime' : 'taken by the read'}`, async () => {
    if (owned) await withRetainedStorageWriterLock(env, async () => {});
    const stuck = gate();
    const read = withStorageConsistentRead(env, 'broken-disk', async () => {
      await stuck.passed;
      return 'late';
    });
    const failure = read.then(() => 'returned', error => String(error));
    await Bun.sleep(20);
    const slow = gate();
    let running = 0;
    const commit = withRetainedStorageWriterLock(env, async () => {
      running += 1;
      await slow.passed;
      running -= 1;
    }, { readGraceMs: 30 });
    expect(await failure).toBe('Error: STORAGE_READ_STUCK:broken-disk');
    await Bun.sleep(20);
    expect(running).toBe(1);
    expect(existsSync(resolveStorageWriterLockPath(env))).toBe(true);
    // The late end of the read must not take the turn or the lock away from the running commit.
    stuck.open();
    await Bun.sleep(20);
    const next = withStorageConsistentRead(env, 'next', async () => running);
    await Bun.sleep(10);
    expect(existsSync(resolveStorageWriterLockPath(env))).toBe(true);
    slow.open();
    await commit;
    expect(await next).toBe(0);
  });
}

test('an import that takes over the lock of a read that was given up releases it at its end', async () => {
  const stuck = gate();
  const read = withStorageConsistentRead(env, 'stuck', () => stuck.passed);
  const failure = read.catch(error => String(error));
  await Bun.sleep(20);
  let locked = false;
  await withStorageWriterLock(env, async () => {
    locked = existsSync(resolveStorageWriterLockPath(env));
  }, { readGraceMs: 30 });
  expect(await failure).toContain('STORAGE_READ_STUCK:stuck');
  expect(locked).toBe(true);
  expect(existsSync(resolveStorageWriterLockPath(env))).toBe(false);
  stuck.open();
  await Bun.sleep(20);
  await withStorageWriterLock(env, async () => {});
  expect(existsSync(resolveStorageWriterLockPath(env))).toBe(false);
});

test('every waiter counts from its own limit, also one that came before the read had started its work', async () => {
  const stuck = gate();
  const start = Date.now();
  // No pause: the read holds the turn and still takes the durable lock when the commit joins the line.
  const read = withStorageConsistentRead(env, 'early', () => stuck.passed);
  const failure = read.catch(error => String(error));
  const slow = gate();
  const commit = withRetainedStorageWriterLock(env, () => slow.passed, { readGraceMs: 40 });
  const patient = withStorageConsistentRead(env, 'patient', async () => 'read', { readWaitMs: 5_000 });
  expect(await failure).toContain('STORAGE_READ_STUCK:early');
  expect(Date.now() - start).toBeLessThan(2_000);
  const hasty = withStorageConsistentRead(env, 'hasty', async () => {}, { readWaitMs: 40 });
  await expect(hasty).rejects.toThrow('STORAGE_READ_WAIT_TIMEOUT:hasty:behind=commit:ms=40');
  slow.open();
  await commit;
  expect(await patient).toBe('read');
  stuck.open();
});

test('a commit inside a read ends with the error of the read, not in an eternal wait', async () => {
  let committed = false;
  const read = withStorageConsistentRead(env, 'commits-inside', () =>
    withRetainedStorageWriterLock(env, async () => { committed = true; }, { readGraceMs: 30 }),
  );
  await expect(read).rejects.toThrow('STORAGE_READ_STUCK:commits-inside');
  await withStorageConsistentRead(env, 'after', async () => {});
  expect(committed).toBe(true);
});

test('a read inside a commit fails by name and the commit goes on', async () => {
  let failure = '';
  await withRetainedStorageWriterLock(env, async () => {
    await withStorageConsistentRead(env, 'reads-inside', async () => {}, { readWaitMs: 30 })
      .catch(error => { failure = String(error); });
  });
  expect(failure).toContain('STORAGE_READ_WAIT_TIMEOUT:reads-inside:behind=commit');
  await withRetainedStorageWriterLock(env, async () => {});
});

test('closing waits for a running read, and the store can be taken again afterwards', async () => {
  await withRetainedStorageWriterLock(env, async () => {});
  const slow = gate();
  let readEnded = false;
  const read = withStorageConsistentRead(env, 'slow', async () => {
    await slow.passed;
    readEnded = true;
  });
  await Bun.sleep(5);
  const closed = releaseRetainedStorageWriterLock(env).then(() => {
    expect(readEnded).toBe(true);
    expect(existsSync(resolveStorageWriterLockPath(env))).toBe(false);
  });
  slow.open();
  await Promise.all([read, closed]);
  let calls = 0;
  await withRetainedStorageWriterLock(env, async () => { calls += 1; });
  expect(calls).toBe(1);
});

test('the lock of another living process still stops a read and a commit at once', async () => {
  const lockPath = resolveStorageWriterLockPath(env);
  mkdirSync(dirname(lockPath), { recursive: true });
  const now = Date.now();
  writeFileSync(
    lockPath,
    safeStringify({ owner: 'other', pid: process.ppid, acquiredAt: now, expiresAt: now + 60_000 }),
  );
  await expect(withStorageConsistentRead(env, 'read', async () => {})).rejects.toThrow('STORAGE_WRITER_LOCK_HELD');
  await expect(withRetainedStorageWriterLock(env, async () => {})).rejects.toThrow('STORAGE_WRITER_LOCK_HELD');
  expect(existsSync(lockPath)).toBe(true);
});

const installTestJurisdiction = (env: RuntimeReplica, jurisdiction: JurisdictionConfig): void => {
  env.activeJurisdiction = jurisdiction.name;
  env.state.jReplicas.set(jurisdiction.name, {
    name: jurisdiction.name,
    blockNumber: 0n,
    stateRoot: new Uint8Array(32),
    mempool: [],
    blockDelayMs: 0,
    lastBlockTimestamp: 0,
    rpcs: [jurisdiction.address || `jreplica://${jurisdiction.name}`],
    chainId: jurisdiction.chainId,
    position: { x: 0, y: 0, z: 0 },
    contracts: {
      depository: jurisdiction.depositoryAddress,
      entityRegistry: jurisdiction.entityRegistryAddress,
      account: '0x000000000000000000000000000000000000ac01',
      clauseEvaluator: '0x000000000000000000000000000000000000de17',
    },
  } as JReplica);
};

/** Twelve frames of one Runtime at fixed times. Returns a digest of every key and value of its journal. */
const runFrames = async (seed: string, readDuring: boolean) => {
  const runtimeId = deriveSignerAddressSync(seed, '1').toLowerCase();
  const root = process.env['XLN_DB_PATH'] || 'db-tmp/runtime';
  const clean = () => {
    for (const suffix of ['', '-storage-current', '-storage-previous', '-wal', '-infra', '-history-views', '-writer.lock'])
      rmSync(`${root}/${runtimeId}${suffix}`, { recursive: true, force: true });
  };
  clean();
  const live = createEmptyEnv(seed);
  live.runtimeId = runtimeId;
  live.dbNamespace = runtimeId;
  live.quietRuntimeLogs = true;
  live.scenarioMode = true;
  live.state.timestamp = 1_700_000_000_000;
  live.runtimeConfig = {
    ...(live.runtimeConfig || {}),
    storage: { ...(live.runtimeConfig?.storage || {}), snapshotPeriodFrames: 3, retainSnapshots: 2 },
  };
  const signer = deriveSignerAddressSync(seed, '1');
  registerSignerKey(live, signer, deriveSignerKeySync(seed, '1'));
  const entityId = generateLazyEntityId([signer], 1n).toLowerCase();
  const jurisdiction = {
    name: 'storage-reader-turn',
    address: 'browservm://storage-reader-turn',
    depositoryAddress: '0x000000000000000000000000000000000000dead',
    entityRegistryAddress: '0x000000000000000000000000000000000000beef',
    chainId: 31337,
  };
  installTestJurisdiction(live, jurisdiction);
  const config = {
    mode: 'proposer-based' as const, threshold: 1n, validators: [signer], shares: { [signer]: 1n }, jurisdiction,
  };
  const data = { isProposer: true, config };
  const heights: number[] = [];
  const counts = { reads: 0, met: 0 };
  let done = false;
  let committing = false;
  const step = async (input: Parameters<typeof enqueueRuntimeInput>[1]) => {
    enqueueRuntimeInput(live, input);
    live.state.timestamp += 1_000;
    committing = true;
    await processRuntime(live, []);
    committing = false;
    heights.push(live.state.height);
  };
  await step({
    runtimeTxs: [createTestEntityImportRuntimeTx(live, { entityId, signerId: signer, data })],
    entityInputs: [],
  });
  const reads = [
    () => loadEntityStateFromStorageDb(live, entityId),
    () => readPersistedCheckpointSnapshot(live, 1),
    () => verifyLiveRuntimeStorage(live),
  ];
  const flood = readDuring
    ? reads.map(async read => {
        while (!done) {
          await read();
          counts.reads += 1;
          if (committing) counts.met += 1;
        }
      })
    : [];
  for (let index = 0; index < 11; index += 1) {
    await step({
      runtimeTxs: [],
      entityInputs: [{
        entityId,
        signerId: signer,
        entityTxs: [{ type: 'profile-update', data: { profile: { entityId, name: `name ${index}` } } }],
      }],
    });
  }
  done = true;
  await Promise.all(flood);
  const digest = createHash('sha256');
  let keys = 0;
  const wal = getRuntimeWalDb(live);
  for await (const key of iterateKeys(wal, {})) {
    digest.update(key).update(await wal.get(key));
    keys += 1;
  }
  const name = (await loadEntityStateFromStorageDb(live, entityId))?.profile.name;
  await closeRuntimeDb(live);
  await closeInfraDb(live);
  clean();
  return { heights, keys, name, digest: digest.digest('hex'), counts };
};

test('real frames meet real reads: all commit in order and the stored bytes are those of a run without reads', async () => {
  const seed = `storage-reader-turn ${process.pid} alpha beta gamma`;
  const quiet = await runFrames(seed, false);
  const flooded = await runFrames(seed, true);
  expect(flooded.heights).toEqual(quiet.heights);
  expect(flooded.heights).toEqual(flooded.heights.map((_, index) => flooded.heights[0]! + index));
  expect(flooded.counts.met).toBeGreaterThan(5);
  expect(flooded.name).toBe('name 10');
  expect({ keys: flooded.keys, digest: flooded.digest }).toEqual({ keys: quiet.keys, digest: quiet.digest });
}, 60_000);
