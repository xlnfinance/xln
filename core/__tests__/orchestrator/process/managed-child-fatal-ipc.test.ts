import { afterEach, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  attachManagedChildFatalIpc,
  parseManagedChildFatalReport,
} from '../../../node/orchestrator/process/managed-child-fatal-ipc';
import { openRelayIncidentJournal } from '../../../node/network/relay/incident-journal';
import { createRelayStore, pushDebugEvent } from '../../../node/network/relay/store';
import type { MarketMakerChild } from '../../../node/orchestrator/orchestrator-types';
import { createChildFailureRecords } from '../../../node/orchestrator/process/supervisor/child-failure-records';
import { safeStringify } from '../../../protocol/serialization';
import { RuntimeEntityInputApplyError } from '../../../runtime/admit/entity-input-contract';

const fixture = join(import.meta.dir, '../../fixtures/process/managed-child-fatal-ipc-child.ts');
const tempPaths: string[] = [];

afterEach(() => {
  for (const path of tempPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

const failureRecords = (relayStore: ReturnType<typeof createRelayStore>) => {
  const marketMakerChild: MarketMakerChild = {
    name: 'MM', seed: '', authSeed: '', signerLabel: 'mm-1', apiPort: 0, publicPort: 0, dbPath: '',
    proc: null, startedAt: null, exitedAt: null, exitCode: null, exitSignal: null, restartTimer: null,
    restartCount: 0, failureCounts: {}, lastStartupPhase: null,
    lastHealth: { runtimeId: 'runtime-1' }, lastInfo: null, recentStdout: [], recentStderr: [],
  };
  const records = createChildFailureRecords({
    relayStore, marketMakerChild, managedChildFatalRoot: new Map(), persistedRuntimeHaltFingerprints: new Set(),
    childDiagnosticsDir: '', orchestratorCodeFingerprint: null,
    resetState: { inProgress: false, lastError: null, startedAt: null, completedAt: null, failedAt: null },
  });
  return { marketMakerChild, records };
};

const captureRuntimeLog = (relayStore: ReturnType<typeof createRelayStore>) => {
  const { marketMakerChild, records } = failureRecords(relayStore);
  return (payload: object) => records.captureManagedChildErrorLine(
    marketMakerChild, `[ERROR][runtime] apply_input.failed ${safeStringify(payload)}`,
  );
};

test('a fatal report that only memory holds is never acknowledged as saved', () => {
  const root = mkdtempSync(join(tmpdir(), 'xln-child-fatal-'));
  tempPaths.push(root);
  const path = join(root, 'incidents.jsonl');
  const store = createRelayStore('child-fatal', { incidentJournal: openRelayIncidentJournal(path) });
  mkdirSync(path);
  const { marketMakerChild, records } = failureRecords(store);
  expect(() => records.persistManagedChildFatalReport(marketMakerChild, {
    type: 'xln:managed-child-fatal', reportId: 'report-1', runtimeId: 'runtime-1',
    code: 'RUNTIME_LOOP_ERROR', message: 'boom', height: 7, timestamp: 1,
  })).toThrow('MANAGED_CHILD_FATAL_INCIDENT_NOT_SAVED');
  expect([...store.debugIncidents.values()].map(incident => incident.code)).toEqual(['RUNTIME_LOOP_ERROR']);
});

test('truncated runtime errors retain only an exact leading code', () => {
  const store = createRelayStore('bounded-child-log');
  const capture = captureRuntimeLog(store);
  const stack = 'x'.repeat(9_000);
  const code = 'RUNTIME_ENTITY_INPUT_APPLY_FAILED';
  capture({ error: `${code}:private-detail`, stack });
  capture({ error: 'CROSS_J_PULL_CLOSE_PROPOSAL_FAILED:private-detail', stack });
  capture({ error: 'RUNTIME_CROSS_J_ATOMIC_ACCOUNT_INPUT_COUNT_INVALID:private-detail', stack });
  capture({ error: `${code}_PRIVATE:private-detail`, stack });
  capture({ payload: { error: code }, stack });
  capture({ before: stack, error: code });
  expect(store.debugEvents.map(event => event.reason)).toEqual([
    code, 'CROSS_J_PULL_CLOSE_PROPOSAL_FAILED', 'RUNTIME_CROSS_J_ATOMIC_ACCOUNT_INPUT_COUNT_INVALID',
    'APPLY_INPUT_FAILED', 'APPLY_INPUT_FAILED', 'APPLY_INPUT_FAILED',
  ]);
  expect(safeStringify(store.debugEvents)).not.toContain('private-detail');
});

test('the supervisor journals a long apply failure under the same relay incident as a short one', () => {
  const root = mkdtempSync(join(tmpdir(), 'xln-child-log-'));
  tempPaths.push(root);
  const path = join(root, 'incidents.jsonl');
  const journal = openRelayIncidentJournal(path);
  const store = createRelayStore('child-log', { incidentJournal: journal });
  const capture = captureRuntimeLog(store);
  const error = new RuntimeEntityInputApplyError(
    { entityId: `0x${'11'.repeat(32)}`, signerId: `0x${'22'.repeat(20)}` },
    false, new Error('CROSS_J_PULL_CLOSE_PROPOSAL_FAILED: Cross-j source deadline exceeded'),
  );
  capture({ error: error.message });
  capture({ error: error.message, stack: 'x'.repeat(9_000) });
  expect(store.debugEvents.map(event => event.details)).toMatchObject([
    { truncated: false, message: error.message },
    { truncated: true, message: 'RUNTIME_ENTITY_INPUT_APPLY_FAILED' },
  ]);
  const { incidents } = openRelayIncidentJournal(path);
  expect(incidents).toHaveLength(1);
  expect(incidents[0]).toMatchObject({
    code: 'RUNTIME_ENTITY_INPUT_APPLY_FAILED', count: 2, runtimeId: 'runtime-1',
    message: 'RUNTIME_ENTITY_INPUT_APPLY_FAILED',
  });
});

test('fatal report parser accepts only bounded allowlisted metadata', () => {
  expect(parseManagedChildFatalReport({
    type: 'xln:managed-child-fatal',
    reportId: 'report-1',
    runtimeId: 'runtime-1',
    code: 'RUNTIME_LOOP_ERROR',
    message: 'boom',
    height: 7.8,
    timestamp: -1,
    rawInput: { secret: 'must-not-cross-ipc' },
  })).toEqual({
    type: 'xln:managed-child-fatal',
    reportId: 'report-1',
    runtimeId: 'runtime-1',
    code: 'RUNTIME_LOOP_ERROR',
    message: 'boom',
    height: 7,
    timestamp: 0,
  });
  expect(parseManagedChildFatalReport({ type: 'xln:managed-child-fatal' })).toBeNull();
});

test('runtime fatal awaits parent fsync acknowledgement and isolates its loop while the host stays live', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xln-managed-child-fatal-'));
  tempPaths.push(root);
  const journalPath = join(root, 'incidents.jsonl');
  const journal = openRelayIncidentJournal(journalPath);
  const store = createRelayStore('fatal-ipc-test', { incidentJournal: journal });
  const child = spawn('bun', [fixture], {
    cwd: join(import.meta.dir, '..', '..', '..', '..'),
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  child.stdout?.on('data', chunk => stdoutChunks.push(Buffer.from(chunk)));
  child.stderr?.on('data', chunk => stderrChunks.push(Buffer.from(chunk)));
  attachManagedChildFatalIpc(child, report => {
    const incident = pushDebugEvent(store, {
      event: 'error',
      runtimeId: report.runtimeId,
      status: 'fatal',
      reason: report.code,
      details: {
        source: 'runtime',
        severity: 'fatal',
        message: report.message,
        height: report.height,
        timestamp: report.timestamp,
        transport: 'local-ipc',
      },
    });
    if (!incident) throw new Error('TEST_FATAL_INCIDENT_NOT_CLASSIFIED');
    return incident.fingerprint;
  });

  const exitCode = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => resolve(code));
  });
  const stdout = Buffer.concat(stdoutChunks).toString('utf8');
  const stderr = Buffer.concat(stderrChunks).toString('utf8');
  const output = `${stdout}\n${stderr}`;
  const restored = openRelayIncidentJournal(journalPath);

  expect(exitCode, output).toBe(0);
  expect(output).toContain('MANAGED_CHILD_FATAL_IPC_ACK:runtime_tx_unknown-');
  expect(output).toContain('RUNTIME_LOOP_HALTED');
  expect(output).toContain('MANAGED_CHILD_FATAL_IPC_ISOLATION_CONFIRMED');
  expect(output).not.toContain('MANAGED_CHILD_FATAL_IPC_FIXTURE_TIMEOUT');
  expect(restored.incidents).toHaveLength(1);
  expect(restored.incidents[0]).toMatchObject({
    state: 'unread',
    code: 'RUNTIME_TX_UNKNOWN',
    source: 'runtime',
  });
}, 10_000);

test('consequences retain the original fatal root fingerprint', () => {
  const store = createRelayStore('root-fingerprint-test');
  const root = pushDebugEvent(store, {
    event: 'error',
    runtimeId: 'runtime-1',
    status: 'fatal',
    reason: 'RUNTIME_LOOP_ERROR',
    details: { source: 'runtime', severity: 'fatal', message: 'boom' },
  });
  expect(root).not.toBeNull();
  const consequence = pushDebugEvent(store, {
    event: 'error',
    rootFingerprint: root!.fingerprint,
    runtimeId: 'runtime-1',
    status: 'fatal',
    reason: 'CHILD_EXITED',
    details: { source: 'orchestrator', severity: 'fatal', message: 'exit 1' },
  });

  expect(consequence?.fingerprint).toBe(root?.fingerprint);
  expect(store.debugIncidents).toHaveLength(1);
  expect(store.debugIncidents.get(root!.fingerprint)?.count).toBe(2);
});

test('an answer to a child that is gone does not end the orchestrator', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1_000)'], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const errors: Error[] = [];
  child.on('error', error => errors.push(error));
  let saved = 0;
  attachManagedChildFatalIpc(child, () => { saved += 1; return 'fingerprint'; });
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGKILL');
  await exited;
  if (child.connected) child.disconnect();
  child.emit('message', { type: 'xln:managed-child-fatal', reportId: 'late', code: 'RUNTIME_LOOP_ERROR', message: 'boom' });
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(saved).toBe(1);
  // With no listener each of these would be an uncaught exception.
  expect(errors).toEqual([]);
});
