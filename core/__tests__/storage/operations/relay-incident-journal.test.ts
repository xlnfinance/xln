import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'bun:test';
import { openRelayIncidentJournal } from '../../../node/network/relay/incident-journal';
import {
  createRelayStore,
  pushDebugEvent,
  setDebugIncidentState,
} from '../../../node/network/relay/store';

const roots: string[] = [];

afterEach(() => {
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
    store: createRelayStore('relay-test', {
      initialDebugId: journal.debugId,
      initialIncidents: journal.incidents,
      debugIdAllocator: () => journal.allocateDebugId(),
      incidentSink: incident => journal.record(incident),
    }),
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
