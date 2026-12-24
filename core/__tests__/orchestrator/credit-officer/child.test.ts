import { expect, jest, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createCreditOfficerChild } from '../../../node/orchestrator/credit-officer/child';
import type { HubChild } from '../../../node/orchestrator/orchestrator-types';

function hub(): HubChild {
  return {
    name: 'H1',
    region: 'test',
    seed: 'test',
    authSeed: 'credit-officer-child-test-auth-seed',
    signerLabel: 'test',
    apiPort: 1,
    publicPort: 2,
    dbPath: '',
    deployTokens: false,
    engine: 'typescript',
    proc: null,
    startedAt: null,
    exitedAt: null,
    exitCode: null,
    exitSignal: null,
    restartTimer: null,
    restartCount: 0,
    recoveryInProgress: false,
    failureCounts: {},
    lastHealth: null,
    recentStdout: [],
    recentStderr: [],
    lastInfo: {
      runtimeId: `0x${'11'.repeat(20)}`,
      hubEntities: Array.from({ length: 1100 }, () => ({ entityId: `0x${'22'.repeat(32)}` })),
    },
  };
}

test('secret delivery failure is isolated, cleans up officer, and approvals return 503', async () => {
  const previous = process.env['XLN_CREDIT_OFFICER_TESTNET'];
  process.env['XLN_CREDIT_OFFICER_TESTNET'] = '1';
  const dir = mkdtempSync(join(tmpdir(), 'xln-credit-child-'));
  const officer = createCreditOfficerChild(dir, 1);
  const hubProcess = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await new Promise<void>(resolve => hubProcess.once('spawn', resolve));
  const activeHub = { ...hub(), proc: hubProcess };
  try {
    await expect(officer.start([activeHub])).resolves.toBeUndefined();
    const response = await officer.proxy(
      new Request('http://localhost/api/credit-officer/approve', { method: 'POST' }),
    );
    expect(response?.status).toBe(503);
    expect(await response?.json()).toMatchObject({ error: 'CREDIT_OFFICER_UNAVAILABLE' });
    expect(hubProcess.exitCode).toBeNull();
    expect(hubProcess.signalCode).toBeNull();
    expect(process.kill(hubProcess.pid!, 0)).toBe(true);
    expect(await officer.proxy(new Request('http://localhost/api/health'))).toBeNull();
    const unready = hub();
    unready.lastInfo = null;
    await expect(officer.start([unready])).resolves.toBeUndefined();
    expect((await officer.proxy(new Request('http://localhost/api/credit-officer/approve')))?.status).toBe(503);
    const previousPath = process.env['PATH'];
    try {
      // Real spawn failure has no PID and never emits an exit event.
      process.env['PATH'] = dir;
      const readyHub = hub();
      readyHub.lastInfo = { runtimeId: `0x${'11'.repeat(20)}`, hubEntities: [{ entityId: `0x${'22'.repeat(32)}` }] };
      await expect(officer.start([readyHub])).resolves.toBeUndefined();
      expect((await officer.proxy(new Request('http://localhost/api/credit-officer/approve')))?.status).toBe(503);
      expect(process.kill(hubProcess.pid!, 0)).toBe(true);
    } finally {
      if (previousPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = previousPath;
    }
  } finally {
    await officer.stop();
    const exited = new Promise<void>(resolve => hubProcess.once('exit', () => resolve()));
    hubProcess.kill('SIGKILL');
    await exited;
    if (previous === undefined) delete process.env['XLN_CREDIT_OFFICER_TESTNET'];
    else process.env['XLN_CREDIT_OFFICER_TESTNET'] = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test('a dead officer starts again and a living one is replaced before its token ends', async () => {
  const previous = { enabled: process.env['XLN_CREDIT_OFFICER_TESTNET'], path: process.env['PATH'] };
  const dir = mkdtempSync(join(tmpdir(), 'xln-credit-restart-'));
  // A real process in the place of the officer: it keeps what it was handed under its own pid and stays alive.
  const program = [
    '#!/bin/sh',
    '/bin/cat > "$XLN_CREDIT_OFFICER_DB.part"',
    '/bin/mv "$XLN_CREDIT_OFFICER_DB.part" "$XLN_CREDIT_OFFICER_DB.$$"',
    'exec /bin/sleep 600',
  ];
  writeFileSync(join(dir, 'bun'), `${program.join('\n')}\n`, { mode: 0o755 });
  process.env['XLN_CREDIT_OFFICER_TESTNET'] = '1';
  const officer = createCreditOfficerChild(dir, 1);
  const served = hub();
  served.lastInfo = { runtimeId: `0x${'11'.repeat(20)}`, hubEntities: [{ entityId: `0x${'22'.repeat(32)}` }] };
  const seen = new Set<string>();
  const newFile = () => readdirSync(dir).find(name => /\.sqlite\.\d+$/.test(name) && !seen.has(name));
  /** Waits for the next process. The clock moves on by `stepMs` between two looks. */
  const nextOfficer = async (stepMs: number): Promise<{ pid: number; token: string }> => {
    for (let look = 0; look < 200; look++) {
      const file = newFile();
      if (file) {
        seen.add(file);
        const secrets = JSON.parse(readFileSync(join(dir, file), 'utf8')) as { connections: string };
        const [connection] = JSON.parse(secrets.connections) as Array<{ authKey: string }>;
        if (!connection) throw new Error('TEST_CONNECTION_MISSING');
        return { pid: Number(file.split('.').at(-1)), token: connection.authKey };
      }
      jest.advanceTimersByTime(stepMs);
      await Bun.spawn(['/bin/sleep', '0.05']).exited;
    }
    throw new Error('TEST_OFFICER_NOT_STARTED');
  };
  jest.useFakeTimers();
  try {
    process.env['PATH'] = dir;
    await officer.start([served]);
    const first = await nextOfficer(0);
    process.kill(first.pid, 'SIGKILL');
    const second = await nextOfficer(1_000);
    expect(second.token).not.toBe(first.token);
    jest.advanceTimersByTime(23 * 3_600_000);
    const third = await nextOfficer(0);
    expect(third.token).not.toBe(second.token);
    expect(() => process.kill(second.pid, 0)).toThrow();
    await officer.stop();
    jest.advanceTimersByTime(24 * 3_600_000);
    await Bun.spawn(['/bin/sleep', '0.5']).exited;
    expect(newFile()).toBeUndefined();
  } finally {
    await officer.stop();
    jest.useRealTimers();
    if (previous.path === undefined) delete process.env['PATH'];
    else process.env['PATH'] = previous.path;
    if (previous.enabled === undefined) delete process.env['XLN_CREDIT_OFFICER_TESTNET'];
    else process.env['XLN_CREDIT_OFFICER_TESTNET'] = previous.enabled;
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
