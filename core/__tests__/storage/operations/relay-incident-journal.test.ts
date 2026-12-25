import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { openRelayIncidentJournal } from '../../../node/network/relay/incident-journal';
import {
  createRelayStore,
  pushDebugEvent,
  setDebugIncidentState,
} from '../../../node/network/relay/store';
import {
  createStructuredLogger,
  registerLogSinkFailureHandler,
  registerStructuredLogSink,
} from '../../../support/logger';

const roots: string[] = [];

afterEach(() => {
  setSystemTime();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const journalPath = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'xln-debug-incidents-'));
  roots.push(root);
  return join(root, 'incidents.jsonl');
};

const storeFromJournal = (path: string) => {
  const journal = openRelayIncidentJournal(path);
  return {
    journal,
    store: createRelayStore('relay-test', { incidentJournal: journal }),
  };
};

test('incident journal restores grouped state and monotonic cursors after restart', () => {
  const path = journalPath();
  const first = storeFromJournal(path);
  pushDebugEvent(first.store, {
    event: 'error',
    runtimeId: 'runtime-a',
    reason: 'STORAGE_NOT_OPEN',
    status: 'fatal',
  });
  pushDebugEvent(first.store, {
    event: 'error',
    runtimeId: 'runtime-a',
    reason: 'STORAGE_NOT_OPEN',
    status: 'fatal',
  });
  const fingerprint = Array.from(first.store.debugIncidents.keys())[0]!;
  setDebugIncidentState(first.store, fingerprint, 'acknowledged');
  const beforeRestartId = first.store.debugId;

  const restarted = storeFromJournal(path);
  expect(restarted.store.debugId).toBeGreaterThan(beforeRestartId);
  expect(restarted.store.debugIncidents.get(fingerprint)).toMatchObject({
    state: 'acknowledged',
    count: 2,
    firstEventId: 1,
    lastEventId: 2,
  });

  pushDebugEvent(restarted.store, {
    event: 'error',
    runtimeId: 'runtime-a',
    reason: 'STORAGE_NOT_OPEN',
    status: 'fatal',
  });
  expect(restarted.store.debugId).toBeGreaterThan(beforeRestartId);
  expect(restarted.store.debugIncidents.get(fingerprint)).toMatchObject({
    state: 'unread',
    count: 3,
    lastEventId: restarted.store.debugId,
  });
});

test('root incident survives 100,000 lower-priority events and restart', () => {
  const path = journalPath();
  const first = storeFromJournal(path);
  const root = pushDebugEvent(first.store, {
    event: 'error',
    runtimeId: 'runtime-a',
    reason: 'RUNTIME_STORAGE_FATAL',
    status: 'fatal',
  });
  expect(root).not.toBeNull();

  for (let index = 0; index < 100_000; index += 1) {
    pushDebugEvent(first.store, {
      event: 'gossip',
      runtimeId: 'runtime-noise',
      status: 'info',
      reason: `GOSSIP_NOISE_${index % 10}`,
    });
  }

  expect(first.store.debugEvents).toHaveLength(5_000);
  expect(first.store.debugIncidents.get(root!.fingerprint)).toMatchObject({
    state: 'unread',
    count: 1,
  });
  const restarted = storeFromJournal(path);
  expect(restarted.store.debugIncidents.get(root!.fingerprint)).toMatchObject({
    state: 'unread',
    code: 'RUNTIME_STORAGE_FATAL',
    count: 1,
  });
  expect(restarted.store.debugId).toBeGreaterThan(100_001);
});

test('incident journal discards only a torn final append and remains writable', () => {
  const path = journalPath();
  const first = storeFromJournal(path);
  pushDebugEvent(first.store, { event: 'error', reason: 'FIRST_FATAL_é_銀行_💥', status: 'fatal' });
  appendFileSync(path, '{"schema":"xln-debug-incident-v1","incident":');

  const completeBytes = readFileSync(path).subarray(0, readFileSync(path).lastIndexOf(0x0a) + 1);
  const recovered = storeFromJournal(path);
  expect(readFileSync(path)).toEqual(completeBytes);
  expect(recovered.store.debugIncidents.size).toBe(1);
  pushDebugEvent(recovered.store, { event: 'error', reason: 'SECOND_FATAL', status: 'fatal' });

  const restarted = storeFromJournal(path);
  expect(restarted.store.debugIncidents.size).toBe(2);
  expect(restarted.store.debugId).toBeGreaterThan(2);
});

test('incident journal fails fast on complete corruption and persists no secrets', () => {
  const path = journalPath();
  const first = storeFromJournal(path);
  pushDebugEvent(first.store, {
    event: 'browser_error',
    reason: 'WAL_FATAL',
    status: 'fatal',
    details: {
      source: 'browser',
      severity: 'fatal',
      message: 'Authorization=Bearer secret-token',
      seed: 'mnemonic secret words',
    },
  });
  const persisted = readFileSync(path, 'utf8');
  expect(persisted).not.toContain('secret-token');
  expect(persisted).not.toContain('mnemonic secret words');

  writeFileSync(path, '{"schema":"wrong"}\n');
  expect(() => openRelayIncidentJournal(path)).toThrow('DEBUG_INCIDENT_JOURNAL_CORRUPT:line=1');
});

test('a crafted debug event never writes a journal line that blocks restart', () => {
  // The incident text is truncated, then redacted again on write; redaction
  // can lengthen a cut marker ("seed=[RED" -> "seed=[REDACTED]") past the
  // restore limit, so the next start threw DEBUG_INCIDENT_JOURNAL_CORRUPT.
  const path = journalPath();
  const first = storeFromJournal(path);
  pushDebugEvent(first.store, {
    event: 'error',
    status: 'fatal',
    reason: `${'a'.repeat(1_990)} seed=${'x'.repeat(20)}`,
    runtimeId: `${'r'.repeat(195)} seed=${'y'.repeat(20)}`,
  });
  pushDebugEvent(first.store, {
    event: 'error',
    status: 'fatal',
    reason: 'LONG_SOURCE',
    details: { source: 's'.repeat(79), message: `${'m'.repeat(1_995)} seed=${'z'.repeat(20)}` },
  });

  const restored = openRelayIncidentJournal(path);
  expect(restored.incidents.length).toBeGreaterThan(0);
  for (const incident of restored.incidents) {
    expect(incident.message.length).toBeLessThanOrEqual(2_000);
    expect(incident.source.length).toBeLessThanOrEqual(80);
    expect(incident.runtimeId?.length ?? 0).toBeLessThanOrEqual(200);
    expect(readFileSync(path, 'utf8')).not.toContain('x'.repeat(20));
  }
});

test('a journal that cannot be written stops no caller and saves what it missed once it can', () => {
  const path = journalPath();
  const { journal, store } = storeFromJournal(path);
  const report = (reason: string) => pushDebugEvent(store, { event: 'error', reason, status: 'fatal' });
  report('BEFORE_FAILURE');
  expect(journal.health).toEqual({ ok: true, failedWrites: 0, lastError: null });

  // A directory in place of the file refuses each write, also for root.
  renameSync(path, `${path}.aside`);
  mkdirSync(path);
  expect(report('DURING_FAILURE')?.code).toBe('DURING_FAILURE');
  expect(journal.health).toMatchObject({ ok: false, failedWrites: 1 });
  expect(journal.health.lastError).toContain('EISDIR');
  for (let index = 0; index < 100; index += 1) report('DURING_FAILURE');
  // One attempt per pause: a relay under load does not spend its time on a disk that is full.
  expect(journal.health.failedWrites).toBe(1);

  rmdirSync(path);
  renameSync(`${path}.aside`, path);
  setSystemTime(new Date(Date.now() + 11_000));
  report('AFTER_FAILURE');
  expect(journal.health).toMatchObject({ ok: true, failedWrites: 1 });

  const restored = openRelayIncidentJournal(path);
  expect(restored.incidents.map(({ code, count }) => [code, count]).sort()).toEqual([
    ['AFTER_FAILURE', 1], ['BEFORE_FAILURE', 1], ['DURING_FAILURE', 101],
  ]);
  expect(restored.debugId).toBeGreaterThanOrEqual(store.debugId);
});

test('an ordinary event saves an incident that the disk refused, without a second incident', () => {
  const path = journalPath();
  const { journal, store } = storeFromJournal(path);
  pushDebugEvent(store, { event: 'gossip' });
  renameSync(path, `${path}.aside`);
  mkdirSync(path);
  pushDebugEvent(store, { event: 'error', reason: 'DURING_FAILURE', status: 'fatal' });
  expect(journal.health).toMatchObject({ ok: false, failedWrites: 1 });
  for (let index = 0; index < 100; index += 1) pushDebugEvent(store, { event: 'gossip' });
  expect(journal.health.failedWrites).toBe(1);

  rmdirSync(path);
  renameSync(`${path}.aside`, path);
  setSystemTime(new Date(Date.now() + 11_000));
  pushDebugEvent(store, { event: 'gossip' });
  expect(journal.health).toMatchObject({ ok: true, failedWrites: 1 });
  const restored = openRelayIncidentJournal(path);
  expect(restored.incidents.map(({ code }) => code)).toEqual(['DURING_FAILURE']);
  expect(restored.debugId).toBeGreaterThan(store.debugId);
});

test('an event id that could not be reserved on disk is reserved once the disk takes it', () => {
  const path = journalPath();
  const { journal, store } = storeFromJournal(path);
  mkdirSync(path);
  pushDebugEvent(store, { event: 'gossip' });
  expect(journal.health.ok).toBe(false);

  rmdirSync(path);
  setSystemTime(new Date(Date.now() + 11_000));
  pushDebugEvent(store, { event: 'gossip' });
  expect(journal.health.ok).toBe(true);
  expect(openRelayIncidentJournal(path).debugId).toBeGreaterThan(store.debugId);
});

test('an error line reaches the console before a sink can fail', () => {
  const lines: string[] = [];
  const { error } = console;
  console.error = (line: string) => { lines.push(line); };
  const unregister = registerStructuredLogSink(() => {
    throw new Error('SINK_FAILED');
  });
  let failures = 0;
  registerLogSinkFailureHandler(() => { failures += 1; });
  try {
    expect(() => createStructuredLogger('disk.test').error('original.failure')).not.toThrow();
    expect(failures).toBe(1);
  } finally {
    registerLogSinkFailureHandler(null);
    unregister();
    console.error = error;
  }
  expect(lines).toEqual(['[ERROR][disk.test] original.failure']);
});
