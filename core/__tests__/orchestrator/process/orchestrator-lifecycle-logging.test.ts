import { expect, spyOn, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { scheduler } from 'node:timers/promises';

import { createHttpDrainTracker, stopServerGracefully } from '../../../node/orchestrator/graceful-server';
import { SHUTDOWN_HARD_DEADLINE_MS, startParentLivenessWatch } from '../../../support/process/parent-watch';
import { writePrefixedLogChunk, type PrefixLogState } from '../../../node/orchestrator/process/child-log-buffer';

const withSuppressedStructuredLogs = async <T>(fn: () => T | Promise<T>): Promise<T> => {
  const previousScopes = process.env['XLN_LOG_SCOPES'];
  process.env['XLN_LOG_SCOPES'] = 'test-suppressed';
  try {
    return await fn();
  } finally {
    if (previousScopes === undefined) delete process.env['XLN_LOG_SCOPES'];
    else process.env['XLN_LOG_SCOPES'] = previousScopes;
  }
};

test('HTTP drain timeout still force-closes active connections', async () => {
  await withSuppressedStructuredLogs(async () => {
    const tracker = createHttpDrainTracker();
    const release = tracker.begin();
    const stopCalls: Array<boolean | undefined> = [];
    const idle = await stopServerGracefully({ stop: (force) => stopCalls.push(force) }, tracker, 'test-http', 1);

    release();
    expect(idle).toBe(false);
    expect(stopCalls).toEqual([false, true]);
  });
});

test('parent watch still fails closed on missing parent pid', async () => {
  await withSuppressedStructuredLogs(async () => {
    const previousAllow = process.env['XLN_ALLOW_ORPHAN_RUNTIME'];
    const exit = spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      delete process.env['XLN_ALLOW_ORPHAN_RUNTIME'];
      let lost = 0;
      const stop = startParentLivenessWatch('test-runtime', undefined, () => {
        lost += 1;
      }, 1, 20);

      await scheduler.wait(0);
      stop();
      expect(lost).toBe(1);
      // The lost parent also set the hard deadline: the process ends even if that callback never finishes.
      await scheduler.wait(100);
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      exit.mockRestore();
      if (previousAllow === undefined) delete process.env['XLN_ALLOW_ORPHAN_RUNTIME'];
      else process.env['XLN_ALLOW_ORPHAN_RUNTIME'] = previousAllow;
    }
  });
});

test('managed custody children terminate when their spawning process is replaced', () => {
  const bootstrap = readFileSync(join(process.cwd(), 'core/node/orchestrator/bootstrap/custody-bootstrap.ts'), 'utf8');
  const daemon = readFileSync(join(process.cwd(), 'core/node/api/server/index.ts'), 'utf8');
  const custody = readFileSync(join(process.cwd(), 'custody/server.ts'), 'utf8');

  expect(bootstrap).toContain("XLN_MANAGED_PARENT_PID: String(process.pid)");
  expect(daemon).toMatch(/startParentLivenessWatch\(\s*'runtime-server'/);
  expect(daemon).toContain("if (process.env['XLN_MANAGED_PARENT_PID']) exitWhenRuntimeHalts(env);");
  expect(custody).toMatch(/startParentLivenessWatch\(\s*'custody-service'/);
});

test('a managed daemon whose Runtime halts reports the cause and ends, so that it can be started again', async () => {
  const code = [
    "import { createEmptyEnv } from './core/runtime.ts';",
    "import { haltRuntimeRequiresOperator } from './core/runtime/replica/lifecycle.ts';",
    "import { exitWhenRuntimeHalts } from './core/node/api/server/exit-on-halt.ts';",
    "const env = createEmptyEnv('managed-daemon-halt');",
    'exitWhenRuntimeHalts(env);',
    'setInterval(() => {}, 1_000);',
    "haltRuntimeRequiresOperator(env, new Error('TEST_STORAGE_HALT'));",
    "console.error('REPORT_AFTER_HALT');",
  ].join('');
  const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  const exitCode = await new Promise<number | null>(resolve => child.once('close', resolve));
  expect(exitCode).toBe(1);
  expect(stderr).toContain('TEST_STORAGE_HALT');
  expect(stderr).toContain('REPORT_AFTER_HALT');
});

/** Starts the fixture and resolves with the pid its child printed. */
const fixtureChildPid = (proc: ReturnType<typeof spawn>): Promise<number> => new Promise<number>((resolvePid, reject) => {
  let stdout = '';
  const timeout = setTimeout(() => reject(new Error('PARENT_WATCH_CHILD_READY_TIMEOUT')), 5_000);
  proc.stdout!.on('data', (chunk) => {
    stdout += String(chunk);
    const match = stdout.match(/CHILD_READY:(\d+)/);
    if (!match) return;
    clearTimeout(timeout);
    resolvePid(Number(match[1]));
  });
  proc.once('exit', (code, signal) => {
    clearTimeout(timeout);
    reject(new Error(`PARENT_WATCH_PARENT_EXITED_EARLY:${String(code)}:${String(signal)}`));
  });
});

const goneWithin = async (pid: number, timeoutMs: number): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await scheduler.wait(25);
  }
  return false;
};

const killQuietly = (pid: number): void => {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already exited as required.
  }
};

const parentWatchFixture = join(process.cwd(), 'core/__tests__/fixtures/process/parent-watch-process.ts');

test('managed child survives with its parent and exits after the exact parent is killed', async () => {
  const parent = spawn('bun', [parentWatchFixture, 'parent'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let childPid = 0;
  try {
    childPid = await fixtureChildPid(parent);
    expect(() => process.kill(childPid, 0)).not.toThrow();
    parent.kill('SIGKILL');
    expect(await goneWithin(childPid, 5_000)).toBe(true);
  } finally {
    if (parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL');
    if (childPid > 1) killQuietly(childPid);
  }
});

test('I3: a child whose graceful shutdown never ends is gone within the hard deadline after its parent is killed', async () => {
  const parent = spawn('bun', [parentWatchFixture, 'hung-parent'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let childPid = 0;
  try {
    childPid = await fixtureChildPid(parent);
    // It outlives its 300 ms deadline while the parent lives: only a started shutdown arms the deadline.
    await scheduler.wait(600);
    expect(() => process.kill(childPid, 0)).not.toThrow();
    parent.kill('SIGKILL');
    expect(await goneWithin(childPid, 3_000)).toBe(true);
  } finally {
    if (parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL');
    if (childPid > 1) killQuietly(childPid);
  }
});

test('I3: a child whose graceful shutdown never ends is gone within the hard deadline after SIGTERM', async () => {
  const child = spawn('bun', [parentWatchFixture, 'hung-child'], {
    env: { ...process.env, TEST_PARENT_PID: String(process.pid) }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise<number | null>(resolveExit => child.once('exit', code => resolveExit(code)));
  try {
    const childPid = await fixtureChildPid(child);
    child.kill('SIGTERM');
    expect(await goneWithin(childPid, 3_000)).toBe(true);
    // Its own deadline ended it, not the signal's default action and not a finished shutdown.
    expect(await exited).toBe(1);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});

test('every managed child that handles a stop signal sets the hard deadline there, and the waits outside are longer', () => {
  const read = (file: string): string => readFileSync(join(process.cwd(), file), 'utf8');
  for (const file of [
    'core/node/orchestrator/hub-node.ts',
    'core/node/orchestrator/market-maker/node/mm-node-run.ts',
    'core/scripts/operations/hlt/lanes/sovereign-runtime-host.ts',
    'custody/server.ts',
  ]) {
    const source = read(file);
    expect({ file, watches: source.includes('startParentLivenessWatch('), arms: source.includes('armShutdownDeadline(') })
      .toEqual({ file, watches: true, arms: true });
  }
  // A child is gone at most one watch interval plus the deadline after its parent died.
  const childGoneSeconds = (5_000 + SHUTDOWN_HARD_DEADLINE_MS) / 1000;
  const rolloutWait = Number(/end_production_stack (\d+)$/m.exec(read('scripts/deployment/deploy-platform.sh'))![1]);
  const startWait = Number(/xln_wait_ports_released start-server (\d+) /.exec(read('scripts/operations/start-server.sh'))![1]);
  expect(rolloutWait).toBeGreaterThan(childGoneSeconds);
  expect(startWait).toBeGreaterThan(childGoneSeconds);
});

test('a child that never writes a newline cannot grow the prefixed log buffer without bound', () => {
  const written: string[] = [];
  const stream = {
    write: (text: string): boolean => {
      written.push(text);
      return true;
    },
  } as unknown as NodeJS.WritableStream;
  const state: PrefixLogState = { pending: '' };
  const chunk = 'x'.repeat(16 * 1024);
  for (let index = 0; index < 64; index += 1) writePrefixedLogChunk(stream, '[H1]', state, chunk);

  expect(state.pending.length).toBeLessThanOrEqual(64 * 1024);
  const forwarded = written.map(line => line.slice('[H1] '.length, -1)).join('');
  expect(forwarded.length + state.pending.length).toBe(64 * chunk.length);
});
