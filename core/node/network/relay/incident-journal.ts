import { existsSync, readFileSync, statSync, truncateSync } from 'node:fs';
import { safeStringify } from '../../../protocol/serialization';
import {
  appendDurableFileSync,
  fsyncFileSync,
  writeDurableFileSync,
} from '../../../support/durable-file-sync';
import { errorMessage } from '../../../support/boundary-guards';
import { createStructuredLogger } from '../../../support/logger';
import { redactTelemetryValue } from '../../../support/telemetry-redaction';
import {
  compareIncidentRetention,
  isRelayDebugIncidentState,
  type RelayDebugIncident,
} from './store';

const JOURNAL_SCHEMA = 'xln-debug-incident-v1';
const MAX_RESTORED_INCIDENTS = 1_000;
const COMPACT_AFTER_BYTES = 16 * 1024 * 1024;
const DEBUG_ID_RESERVATION_SIZE = 1_000_000;
const WRITE_RETRY_PAUSE_MS = 10_000;

const journalLog = createStructuredLogger('relay.incident_journal');

type PersistedIncident = Omit<RelayDebugIncident, 'sample'>;

type IncidentJournalRecord = {
  schema: typeof JOURNAL_SCHEMA;
  debugId: number;
  incident: PersistedIncident;
};

type IncidentCursorRecord = {
  schema: typeof JOURNAL_SCHEMA;
  debugId: number;
  kind: 'cursor';
};

export type IncidentJournalHealth = {
  /** False while the file lacks something that this process still holds in memory. */
  ok: boolean;
  failedWrites: number;
  lastError: string | null;
};

export type RelayIncidentJournal = {
  path: string;
  readonly health: IncidentJournalHealth;
  debugId: number;
  incidents: RelayDebugIncident[];
  allocateDebugId(): number;
  record(incident: RelayDebugIncident): void;
};

const PERSISTED_TEXT_LIMITS = {
  fingerprint: 300,
  source: 80,
  code: 200,
  message: 2_000,
  runtimeId: 200,
} as const;

const finiteInteger = (value: unknown, label: string): number => {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`DEBUG_INCIDENT_JOURNAL_${label}_INVALID:${String(value)}`);
  }
  return parsed;
};

const requiredText = (value: unknown, field: keyof typeof PERSISTED_TEXT_LIMITS): string => {
  if (typeof value !== 'string' || value.length === 0 || value.length > PERSISTED_TEXT_LIMITS[field]) {
    throw new Error(`DEBUG_INCIDENT_JOURNAL_${field === 'runtimeId' ? 'RUNTIME_ID' : field.toUpperCase()}_INVALID`);
  }
  return value;
};

const validatePersistedIncident = (value: unknown): PersistedIncident => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('DEBUG_INCIDENT_JOURNAL_INCIDENT_INVALID');
  }
  const input = value as Record<string, unknown>;
  const state = input['state'];
  if (!isRelayDebugIncidentState(state)) throw new Error('DEBUG_INCIDENT_JOURNAL_STATE_INVALID');
  const firstSeen = finiteInteger(input['firstSeen'], 'FIRST_SEEN');
  const lastSeen = finiteInteger(input['lastSeen'], 'LAST_SEEN');
  const firstEventId = finiteInteger(input['firstEventId'], 'FIRST_EVENT_ID');
  const lastEventId = finiteInteger(input['lastEventId'], 'LAST_EVENT_ID');
  const count = finiteInteger(input['count'], 'COUNT');
  if (lastSeen < firstSeen || lastEventId < firstEventId || count < 1) {
    throw new Error('DEBUG_INCIDENT_JOURNAL_ORDER_INVALID');
  }
  const runtimeId = typeof input['runtimeId'] === 'string' && input['runtimeId'].length > 0
    ? requiredText(input['runtimeId'], 'runtimeId')
    : undefined;
  return {
    fingerprint: requiredText(input['fingerprint'], 'fingerprint'),
    state,
    source: requiredText(input['source'], 'source'),
    code: requiredText(input['code'], 'code'),
    message: requiredText(input['message'], 'message'),
    ...(runtimeId ? { runtimeId } : {}),
    firstSeen,
    lastSeen,
    count,
    firstEventId,
    lastEventId,
  };
};

const validateRecord = (value: unknown): IncidentJournalRecord | IncidentCursorRecord => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('DEBUG_INCIDENT_JOURNAL_RECORD_INVALID');
  }
  const input = value as Record<string, unknown>;
  if (input['schema'] !== JOURNAL_SCHEMA) {
    throw new Error(`DEBUG_INCIDENT_JOURNAL_SCHEMA_INVALID:${String(input['schema'])}`);
  }
  const debugId = finiteInteger(input['debugId'], 'DEBUG_ID');
  if (input['kind'] === 'cursor' && input['incident'] === undefined) {
    return { schema: JOURNAL_SCHEMA, debugId, kind: 'cursor' };
  }
  return { schema: JOURNAL_SCHEMA, debugId, incident: validatePersistedIncident(input['incident']) };
};

/**
 * Redaction can lengthen text bounded upstream ("seed=[RED" becomes
 * "seed=[REDACTED]"), and restore rejects an over-limit line, so one crafted
 * debug event blocked the next start. Bound after the final redaction and
 * validate with the restore rules before writing.
 */
const withoutSample = (incident: RelayDebugIncident): PersistedIncident => {
  const { sample: _sample, ...persisted } = incident;
  const redacted = redactTelemetryValue(persisted) as Record<string, unknown>;
  for (const [field, maxLength] of Object.entries(PERSISTED_TEXT_LIMITS)) {
    const value = redacted[field];
    if (typeof value === 'string' && value.length > maxLength) redacted[field] = value.slice(0, maxLength);
  }
  return validatePersistedIncident(redacted);
};

const restoreIncident = (incident: PersistedIncident): RelayDebugIncident => ({
  ...incident,
  sample: {
    id: incident.lastEventId,
    ts: incident.lastSeen,
    event: 'restored_incident',
    runtimeId: incident.runtimeId,
    status: incident.state,
    reason: incident.code,
  },
});

const selectRetained = (incidents: Iterable<PersistedIncident>): PersistedIncident[] =>
  Array.from(incidents).sort(compareIncidentRetention).slice(0, MAX_RESTORED_INCIDENTS);

const readJournal = (path: string): { debugId: number; incidents: PersistedIncident[] } => {
  if (!existsSync(path)) return { debugId: 0, incidents: [] };
  const raw = readFileSync(path);
  const finalNewline = raw.lastIndexOf(0x0a);
  if (finalNewline < raw.length - 1) {
    truncateSync(path, Math.max(0, finalNewline + 1));
    fsyncFileSync(path);
  }
  const latest = new Map<string, PersistedIncident>();
  let debugId = 0;
  const complete = raw.subarray(0, Math.max(0, finalNewline)).toString('utf8');
  for (const [index, line] of complete.split('\n').entries()) {
    if (!line) continue;
    try {
      const record = validateRecord(JSON.parse(line));
      debugId = Math.max(
        debugId,
        record.debugId,
        'incident' in record ? record.incident.lastEventId : 0,
      );
      if ('incident' in record) latest.set(record.incident.fingerprint, record.incident);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`DEBUG_INCIDENT_JOURNAL_CORRUPT:line=${index + 1}:${message}`);
    }
  }
  return { debugId, incidents: selectRetained(latest.values()) };
};

const journalLine = (record: IncidentJournalRecord | IncidentCursorRecord): string => `${safeStringify(record)}\n`;

/**
 * A disk that refuses the journal never stops its caller: these calls run in error handlers of the relay.
 * The incidents stay in memory, `health` says so, and the next write that succeeds saves all of them.
 */
export const openRelayIncidentJournal = (path: string): RelayIncidentJournal => {
  const restored = readJournal(path);
  let debugId = restored.debugId;
  let nextDebugId = debugId + 1;
  let reservedThrough = debugId;
  const latest = new Map(restored.incidents.map(incident => [incident.fingerprint, incident]));
  const compact = (): void => {
    const retained = selectRetained(latest.values());
    latest.clear();
    for (const incident of retained) latest.set(incident.fingerprint, incident);
    writeDurableFileSync(path, [
      journalLine({ schema: JOURNAL_SCHEMA, debugId, kind: 'cursor' }),
      ...retained.map(incident => journalLine({ schema: JOURNAL_SCHEMA, debugId, incident })),
    ].join(''));
  };
  let health: IncidentJournalHealth = { ok: true, failedWrites: 0, lastError: null };
  let retryAt = 0;
  /** `debugId` and `latest` already hold the record, so a rewrite of the file saves it too. */
  const save = (record: IncidentJournalRecord | IncidentCursorRecord): void => {
    if (!health.ok && Date.now() < retryAt) return;
    try {
      if (health.ok) appendDurableFileSync(path, journalLine(record));
      if (!health.ok || statSync(path).size > COMPACT_AFTER_BYTES) compact();
      health = { ...health, ok: true };
    } catch (error) {
      const lastError = errorMessage(error);
      // A warning goes to the console alone; an error line would come back here.
      if (health.ok) journalLog.warn('write_failed', { path, error: lastError });
      health = { ok: false, failedWrites: health.failedWrites + 1, lastError };
      retryAt = Date.now() + WRITE_RETRY_PAUSE_MS;
    }
  };
  return {
    path,
    get debugId() {
      return debugId;
    },
    get health() {
      return health;
    },
    incidents: restored.incidents.map(restoreIncident),
    allocateDebugId(): number {
      if (nextDebugId > reservedThrough) {
        debugId = nextDebugId + DEBUG_ID_RESERVATION_SIZE - 1;
        save({ schema: JOURNAL_SCHEMA, debugId, kind: 'cursor' });
        if (health.ok) reservedThrough = debugId;
      } else if (!health.ok) {
        // The next incident may be days away. Any event saves what the disk refused, at most once per pause.
        save({ schema: JOURNAL_SCHEMA, debugId, kind: 'cursor' });
      }
      return nextDebugId++;
    },
    record(incident: RelayDebugIncident): void {
      const persisted = withoutSample(incident);
      debugId = Math.max(debugId, persisted.lastEventId);
      latest.set(persisted.fingerprint, persisted);
      save({ schema: JOURNAL_SCHEMA, debugId, incident: persisted });
    },
  };
};
