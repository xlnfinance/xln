import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { dirname } from 'path';

import {
  resolveStorageWriterLockPath,
  STORAGE_WRITER_LOCK_TTL_MS,
  releaseRetainedStorageWriterLock,
  withRetainedStorageWriterLock,
  withStorageConsistentRead,
  withStorageWriterLock,
  type StorageWriterLockBoundary,
} from '../../../storage/runtime-dbs';
import type { RuntimeReplica } from '../../../runtime/types';
import { safeStringify } from '../../../protocol/serialization';

const waitForReadyWorkers = async (directory: string, count: number): Promise<void> => {
  const deadline = Date.now() + 10_000;
  while (readdirSync(directory).length < count) {
    if (Date.now() >= deadline) {
      throw new Error(`STORAGE_WRITER_LOCK_TEST_TIMEOUT: ready=${readdirSync(directory).length}/${count}`);
    }
    await Bun.sleep(10);
  }
};

const crashFixture = `${import.meta.dir}/../../fixtures/storage/storage-writer-lock-crash-child.ts`;
const retainedCrashFixture =
  `${import.meta.dir}/../../fixtures/storage/storage-writer-retained-crash-child.ts`;

test('live Runtime retains one durable namespace lease across frame writes', async () => {
  const namespace = `storage-writer-retained-${process.pid}-${Date.now()}`;
  const env = { dbNamespace: namespace, runtimeId: namespace, state: { height: 1 } } as RuntimeReplica;
  const lockPath = resolveStorageWriterLockPath(env);
  let calls = 0;
  try {
    await withRetainedStorageWriterLock(env, async () => { calls += 1; });
    expect(existsSync(lockPath)).toBe(true);
    env.state.height = 2;
    await withRetainedStorageWriterLock(env, async () => { calls += 1; });
    expect(calls).toBe(2);
    expect(existsSync(lockPath)).toBe(true);
    await releaseRetainedStorageWriterLock(env);
    expect(existsSync(lockPath)).toBe(false);
  } finally {
    await releaseRetainedStorageWriterLock(env);
    rmSync(lockPath, { force: true });
  }
});

test('same-process historical read queues behind an active retained writer', async () => {
  const namespace = `storage-reader-retained-${process.pid}-${Date.now()}`;
  const env = { dbNamespace: namespace, runtimeId: namespace, state: { height: 1 } } as RuntimeReplica;
  const lockPath = resolveStorageWriterLockPath(env);
  let releaseWriter!: () => void;
  let writerStarted!: () => void;
  const writerGate = new Promise<void>(resolve => { releaseWriter = resolve; });
  const started = new Promise<void>(resolve => { writerStarted = resolve; });
  const order: string[] = [];
  try {
    await withRetainedStorageWriterLock(env, async () => {});
    const writer = withRetainedStorageWriterLock(env, async () => {
      order.push('writer-start');
      writerStarted();
      await writerGate;
      order.push('writer-end');
    });
    await started;
    const reader = withStorageConsistentRead(env, async () => {
      order.push('reader');
    });
    await Bun.sleep(10);
    expect(order).toEqual(['writer-start']);
    releaseWriter();
    await Promise.all([writer, reader]);
    expect(order).toEqual(['writer-start', 'writer-end', 'reader']);
  } finally {
    releaseWriter?.();
    await releaseRetainedStorageWriterLock(env);
    rmSync(lockPath, { force: true });
  }
});

test('replacement process reclaims a retained lease immediately after SIGKILL', async () => {
  const namespace = `storage-writer-retained-kill-${process.pid}-${Date.now()}`;
  const env = { dbNamespace: namespace, runtimeId: namespace, state: { height: 2 } } as RuntimeReplica;
  const lockPath = resolveStorageWriterLockPath(env);
  const child = Bun.spawn({
    cmd: [process.execPath, retainedCrashFixture, namespace],
    cwd: process.cwd(),
    env: process.env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const exitCode = await child.exited;
  const stderr = await new Response(child.stderr).text();
  expect(exitCode, stderr).toBe(137);
  expect(child.signalCode, stderr).toBe('SIGKILL');
  try {
    await withStorageWriterLock(env, async () => {});
    expect(existsSync(lockPath)).toBe(false);
  } finally {
    rmSync(lockPath, { force: true });
  }
});

for (const boundary of [
  'after-candidate-sync',
  'after-canonical-link',
] satisfies StorageWriterLockBoundary[]) {
  test(`fresh process acquires immediately after SIGKILL ${boundary}`, async () => {
    const namespace = `storage-writer-kill-${boundary}-${process.pid}-${Date.now()}`;
    const env = { dbNamespace: namespace, runtimeId: namespace, state: { height: 2 } } as RuntimeReplica;
    const lockPath = resolveStorageWriterLockPath(env);
    const child = Bun.spawn({
      cmd: [process.execPath, crashFixture, namespace, boundary],
      cwd: process.cwd(),
      env: process.env,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const exitCode = await child.exited;
    const stderr = await new Response(child.stderr).text();
    expect(exitCode, stderr).toBe(137);
    expect(child.signalCode, stderr).toBe('SIGKILL');

    let acquired = false;
    try {
      await withStorageWriterLock(env, async () => { acquired = true; });
      expect(acquired).toBe(true);
      expect(existsSync(lockPath)).toBe(false);
      const directory = dirname(lockPath);
      const prefix = lockPath.slice(directory.length + 1);
      const residualLockArtifacts = readdirSync(directory)
        .filter((entry) => entry.startsWith(prefix))
        .sort();
      expect(residualLockArtifacts).toEqual([]);
    } finally {
      const directory = dirname(lockPath);
      const prefix = lockPath.slice(directory.length + 1);
      for (const name of readdirSync(directory).filter((entry) => entry.startsWith(prefix))) {
        rmSync(`${directory}/${name}`, { force: true });
      }
    }
  });
}

test('candidate recovery preserves a candidate owned by a live process', async () => {
  const namespace = `storage-writer-live-candidate-${process.pid}-${Date.now()}`;
  const env = { dbNamespace: namespace, runtimeId: namespace, state: { height: 3 } } as RuntimeReplica;
  const lockPath = resolveStorageWriterLockPath(env);
  // The parent process is alive and is not this process.
  const candidatePath = `${lockPath}.candidate-${process.ppid}-${Date.now()}-777`;
  mkdirSync(dirname(lockPath), { recursive: true });
  writeFileSync(candidatePath, `${JSON.stringify({
    owner: `live-owner-${process.ppid}`,
    pid: process.ppid,
    runtimeId: namespace,
    frameHeight: 2,
    acquiredAt: Date.now(),
    expiresAt: Date.now() + STORAGE_WRITER_LOCK_TTL_MS,
  })}\n`, 'utf8');

  try {
    await withStorageWriterLock(env, async () => {});
    expect(existsSync(candidatePath)).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
  } finally {
    rmSync(candidatePath, { force: true });
    rmSync(lockPath, { force: true });
  }
});

test('candidate recovery fails loud on an unparseable candidate owner', async () => {
  const namespace = `storage-writer-invalid-candidate-${process.pid}-${Date.now()}`;
  const env = { dbNamespace: namespace, runtimeId: namespace, state: { height: 4 } } as RuntimeReplica;
  const lockPath = resolveStorageWriterLockPath(env);
  const candidatePath = `${lockPath}.candidate-invalid-owner`;
  mkdirSync(dirname(lockPath), { recursive: true });
  writeFileSync(candidatePath, 'invalid candidate', 'utf8');

  try {
    await expect(withStorageWriterLock(env, async () => {})).rejects.toThrow(
      `STORAGE_WRITER_CANDIDATE_NAME_INVALID:${candidatePath}`,
    );
    expect(existsSync(candidatePath)).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
  } finally {
    rmSync(candidatePath, { force: true });
    rmSync(lockPath, { force: true });
  }
});

test('concurrent processes cannot both reclaim the same expired writer lock', async () => {
  const namespace = `storage-writer-race-${process.pid}-${Date.now()}`;
  const env = {
    dbNamespace: namespace,
    runtimeId: namespace,
    state: { height: 1 },
  } as RuntimeReplica;
  const lockPath = resolveStorageWriterLockPath(env);
  const controlPath = `${lockPath}.test-control`;
  const readyPath = `${controlPath}/ready`;
  const activePath = `${controlPath}/active`;
  const acquiredPath = `${controlPath}/acquired`;
  const goPath = `${controlPath}/go`;
  const violationPath = `${controlPath}/violation`;
  const workerCount = 20;

  rmSync(controlPath, { recursive: true, force: true });
  rmSync(lockPath, { force: true });
  mkdirSync(readyPath, { recursive: true });
  mkdirSync(activePath, { recursive: true });
  mkdirSync(acquiredPath, { recursive: true });
  writeFileSync(lockPath, `${JSON.stringify({
    owner: 'expired-dead-writer',
    pid: 999_999,
    runtimeId: namespace,
    frameHeight: 1,
    acquiredAt: Date.now() - STORAGE_WRITER_LOCK_TTL_MS - 1_000,
    expiresAt: Date.now() - 1_000,
  })}\n`, 'utf8');

  const workerSource = `
    import { existsSync, readdirSync, rmSync, writeFileSync } from 'fs';
    import { withStorageWriterLock } from './core/storage/runtime-dbs.ts';
    const env = ${JSON.stringify(env)};
    const readyPath = ${JSON.stringify(readyPath)};
    const activePath = ${JSON.stringify(activePath)};
    const acquiredPath = ${JSON.stringify(acquiredPath)};
    const goPath = ${JSON.stringify(goPath)};
    const violationPath = ${JSON.stringify(violationPath)};
    writeFileSync(readyPath + '/' + process.pid, 'ready');
    while (!existsSync(goPath)) await Bun.sleep(1);
    try {
      await withStorageWriterLock(env, async () => {
        const marker = activePath + '/' + process.pid;
        writeFileSync(acquiredPath + '/' + process.pid, 'acquired');
        writeFileSync(marker, 'active');
        if (readdirSync(activePath).length > 1) writeFileSync(violationPath, 'overlap');
        await Bun.sleep(200);
        rmSync(marker, { force: true });
      });
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('STORAGE_WRITER_LOCK_HELD')) throw error;
    }
  `;

  const workers = Array.from({ length: workerCount }, () => Bun.spawn({
    cmd: ['bun', '-e', workerSource],
    cwd: process.cwd(),
    env: process.env,
    stdout: 'pipe',
    stderr: 'pipe',
  }));

  try {
    await waitForReadyWorkers(readyPath, workerCount);
    writeFileSync(goPath, 'go', 'utf8');
    const exitCodes = await Promise.all(workers.map((worker) => worker.exited));
    const workerErrors = await Promise.all(workers.map((worker) => new Response(worker.stderr).text()));
    const failedWorkers = exitCodes.flatMap((code, index) => (
      code === 0 ? [] : [`worker=${index} exit=${code} stderr=${workerErrors[index]}`]
    ));
    if (failedWorkers.length > 0) {
      throw new Error(`STORAGE_WRITER_LOCK_WORKER_FAILURE:\n${failedWorkers.join('\n')}`);
    }
    expect(exitCodes).toEqual(Array(workerCount).fill(0));
    expect(readdirSync(acquiredPath)).toHaveLength(1);
    expect(existsSync(violationPath)).toBe(false);
  } finally {
    for (const worker of workers) worker.kill();
    rmSync(controlPath, { recursive: true, force: true });
    rmSync(lockPath, { force: true });
  }
});

test('a new writer reclaims expired writer and recovery locks after a crash', async () => {
  const namespace = `storage-writer-recovery-${process.pid}-${Date.now()}`;
  const env = { dbNamespace: namespace, runtimeId: namespace, state: { height: 7 } } as RuntimeReplica;
  const lockPath = resolveStorageWriterLockPath(env);
  const recoveryPath = `${lockPath}.recovery`;
  const expired = {
    pid: 999_997,
    runtimeId: namespace,
    frameHeight: 6,
    acquiredAt: Date.now() - STORAGE_WRITER_LOCK_TTL_MS - 1_000,
    expiresAt: Date.now() - 1_000,
  };

  mkdirSync(dirname(lockPath), { recursive: true });
  writeFileSync(lockPath, `${JSON.stringify({ ...expired, owner: 'expired-dead-writer' })}\n`, 'utf8');
  writeFileSync(recoveryPath, `${JSON.stringify({ ...expired, owner: 'expired-dead-recovery' })}\n`, 'utf8');

  let calls = 0;
  try {
    await withStorageWriterLock(env, async () => { calls += 1; });
    expect(calls).toBe(1);
    expect(existsSync(lockPath)).toBe(false);
    expect(existsSync(recoveryPath)).toBe(false);
  } finally {
    rmSync(lockPath, { force: true });
    rmSync(recoveryPath, { force: true });
  }
});

test('a new writer reclaims a non-expired lock immediately when the recorded pid is dead', async () => {
  const namespace = `storage-writer-dead-pid-${process.pid}-${Date.now()}`;
  const env = { dbNamespace: namespace, runtimeId: namespace, state: { height: 8 } } as RuntimeReplica;
  const lockPath = resolveStorageWriterLockPath(env);
  mkdirSync(dirname(lockPath), { recursive: true });
  writeFileSync(lockPath, `${JSON.stringify({
    owner: 'sigkill-orphan',
    pid: 999_996,
    runtimeId: namespace,
    frameHeight: 7,
    acquiredAt: Date.now(),
    expiresAt: Date.now() + STORAGE_WRITER_LOCK_TTL_MS,
  })}\n`, 'utf8');

  let calls = 0;
  try {
    await withStorageWriterLock(env, async () => { calls += 1; });
    expect(calls).toBe(1);
    expect(existsSync(lockPath)).toBe(false);
  } finally {
    rmSync(lockPath, { force: true });
  }
});

test('a writer restarted under its crashed predecessor\'s PID reclaims that lock', async () => {
  // Containers restart a crashed writer under the same PID. The leftover lock
  // and candidate then looked alive and refused startup until a manual delete.
  const namespace = `storage-writer-reused-pid-${process.pid}-${Date.now()}`;
  const env = { dbNamespace: namespace, runtimeId: namespace, state: { height: 9 } } as RuntimeReplica;
  const lockPath = resolveStorageWriterLockPath(env);
  const candidatePath = `${lockPath}.candidate-${process.pid}-${Date.now() - 1_000}-1`;
  mkdirSync(dirname(lockPath), { recursive: true });
  const previousIncarnation = {
    owner: `${process.pid}:previous-incarnation`,
    pid: process.pid,
    runtimeId: namespace,
    frameHeight: 8,
    acquiredAt: Date.now(),
    expiresAt: Date.now() + STORAGE_WRITER_LOCK_TTL_MS,
  };
  writeFileSync(lockPath, `${safeStringify(previousIncarnation)}\n`, 'utf8');
  writeFileSync(candidatePath, `${safeStringify(previousIncarnation)}\n`, 'utf8');

  let calls = 0;
  try {
    await withStorageWriterLock(env, async () => { calls += 1; });
    expect(calls).toBe(1);
    expect(existsSync(lockPath)).toBe(false);
    expect(existsSync(candidatePath)).toBe(false);
  } finally {
    rmSync(lockPath, { force: true });
    rmSync(candidatePath, { force: true });
  }
});

test('a malformed canonical lock cannot permanently fence the namespace', async () => {
  const namespace = `storage-writer-malformed-${process.pid}-${Date.now()}`;
  const env = { dbNamespace: namespace, runtimeId: namespace, state: { height: 9 } } as RuntimeReplica;
  const lockPath = resolveStorageWriterLockPath(env);
  mkdirSync(dirname(lockPath), { recursive: true });
  writeFileSync(lockPath, '', 'utf8');

  let calls = 0;
  try {
    await withStorageWriterLock(env, async () => { calls += 1; });
    expect(calls).toBe(1);
    expect(existsSync(lockPath)).toBe(false);
  } finally {
    rmSync(lockPath, { force: true });
  }
});

test('Hub frame commit waits for its own WAL inspection but never queues behind a second writer', async () => {
  const namespace = `storage-hub-inspection-${process.pid}-${Date.now()}`;
  const env = { dbNamespace: namespace, runtimeId: namespace, state: { height: 1 } } as RuntimeReplica;
  const order: string[] = [];
  let release!: () => void;
  const inspection = new Promise<void>(resolve => { release = resolve; });
  let opened!: () => void;
  const entered = new Promise<void>(resolve => { opened = resolve; });
  await withRetainedStorageWriterLock(env, async () => {});
  try {
    const reader = withStorageConsistentRead(env, async () => {
      opened();
      await inspection;
      order.push('read');
    });
    await entered;
    await expect(withRetainedStorageWriterLock({ ...env }, async () => {})).rejects.toThrow('STORAGE_WRITER_LOCK_HELD');
    const writer = withRetainedStorageWriterLock(env, async () => {
      order.push('write');
      await expect(withRetainedStorageWriterLock(env, async () => {})).rejects.toThrow('STORAGE_WRITER_LOCK_HELD');
    });
    release();
    await Promise.all([reader, writer]);
    expect(order).toEqual(['read', 'write']);
  } finally {
    release();
    await releaseRetainedStorageWriterLock(env);
  }
});
