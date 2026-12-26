/**
 * Bounded Account-level Flight Recorder (Quorum Item 3).
 *
 * Invariants (Opus 5.6 + Astra 6.3 High approved guardrails):
 * - Observe-only: never alters consensus state, hashes, WAL, or masks original errors.
 * - Strict dual-artifact separation:
 *   1. `AccountReproCapsule` — exact local capsule (mode 0600, allowlist fields only,
 *      NEVER stores runtimeSeed, private keys, entityEncPrivKey, auth tokens, or RPC URLs).
 *   2. `RedactedDiagnosticSummary` — safe shareable summary explicitly tagged `replayable: false`.
 * - Hard caps: <= 2 MiB encoded bytes and <= 32 entries per process, plus per-(peer, code) rate limit.
 * - Zero live Patricia references retained in the ring buffer.
 */
import { chmodSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { safeStringify } from '../../protocol/serialization';
import {
  getTelemetryArrayChildKey,
  isTelemetrySensitiveKey,
  redactTelemetryValue,
} from '../telemetry-redaction';

export const FLIGHT_RECORDER_MAX_BYTES = 2 * 1024 * 1024;
const FLIGHT_RECORDER_MAX_ENTRIES = 32;
const FLIGHT_RECORDER_RATE_LIMIT_MS = 60_000;
const FLIGHT_RECORDER_CAPSULE_VERSION = 1;

export type FlightRecorderWalRef = Readonly<{
  walHeight: number;
  entityId: string;
}>;

export type AccountReproCapsule = Readonly<{
  version: typeof FLIGHT_RECORDER_CAPSULE_VERSION;
  kind: 'account_local_capsule';
  replayable: boolean;
  sequence: number;
  recordedAtMs: number;
  schemaVersion: number;
  engine: 'ts' | 'rscore';
  errorCode: string;
  errorMessage: string;
  accountKey: string;
  peerId: string;
  preStateJson: string;
  txsJson: string;
  contextVerdictsJson: string;
  expectedPreRoot: string;
  expectedPostRoot: string | null;
  walRef?: FlightRecorderWalRef;
}>;

export type RedactedDiagnosticSummary = Readonly<{
  version: typeof FLIGHT_RECORDER_CAPSULE_VERSION;
  kind: 'account_redacted_summary';
  replayable: false;
  sequence: number;
  recordedAtMs: number;
  schemaVersion: number;
  engine: 'ts' | 'rscore';
  errorCode: string;
  errorMessage: string;
  accountKey: string;
  expectedPreRoot: string;
  expectedPostRoot: string | null;
  contextSummary: unknown;
}>;

export type CaptureAccountFailureInput = Readonly<{
  schemaVersion: number;
  engine: 'ts' | 'rscore';
  errorCode: string;
  errorMessage: string;
  accountKey: string;
  peerId: string;
  preState: unknown;
  txs: unknown;
  contextVerdicts: unknown;
  expectedPreRoot: string;
  expectedPostRoot?: string | null;
  walRef?: FlightRecorderWalRef;
  nowMs?: number;
}>;

type RingEntry = Readonly<{
  bytes: number;
  capsule: AccountReproCapsule;
  encoded: string;
}>;

type ScrubState = { redacted: boolean };

const EXTRA_SENSITIVE_KEY = /rpcurl|entityencprivkey|masterkey|paymentsecret|fullsecret|runtimeseed|watchseed|xlnra1/i;
const isCapsuleSensitiveKey = (key: string): boolean =>
  isTelemetrySensitiveKey(key) || EXTRA_SENSITIVE_KEY.test(key);

const isIterableValue = (value: unknown): value is Iterable<unknown> =>
  typeof value === 'object' && value !== null && Symbol.iterator in value;

const scrubStringValue = (value: string, key: string, state: ScrubState): string => {
  const scrubbed = String(redactTelemetryValue(value, key));
  if (scrubbed !== value) state.redacted = true;
  return scrubbed;
};

const stripMapEntryPairs = (entries: Iterable<unknown>, seen: Set<object>, state: ScrubState): unknown[] => {
  const pairs: unknown[] = [];
  for (const item of entries) {
    if (Array.isArray(item) && item.length === 2) {
      if (typeof item[0] === 'string' && isCapsuleSensitiveKey(item[0])) {
        state.redacted = true;
        continue;
      }
      const keyName = typeof item[0] === 'string' ? item[0] : '';
      pairs.push([scrubValue(item[0], '', seen, state), scrubValue(item[1], keyName, seen, state)]);
    } else {
      pairs.push(scrubValue(item, '', seen, state));
    }
  }
  return pairs;
};

const parseWalRef = (raw: unknown): FlightRecorderWalRef => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('FLIGHT_RECORDER_CAPSULE_WAL_REF_INVALID');
  }
  const fields: Record<string, unknown> = Object.fromEntries(Object.entries(raw));
  const walHeight = fields['walHeight'];
  const entityId = fields['entityId'];
  if (
    typeof walHeight !== 'number' ||
    !Number.isSafeInteger(walHeight) ||
    walHeight < 0 ||
    typeof entityId !== 'string' ||
    entityId.trim().length === 0
  ) {
    throw new Error('FLIGHT_RECORDER_CAPSULE_WAL_REF_INVALID');
  }
  return { walHeight, entityId };
};

const scrubValue = (value: unknown, key: string, seen: Set<object>, state: ScrubState): unknown => {
  if (typeof value === 'string') return scrubStringValue(value, key, state);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const childKey = getTelemetryArrayChildKey(key);
      return value.map(item => scrubValue(item, childKey, seen, state));
    }
    if (value instanceof Uint8Array) {
      state.redacted = true;
      return { __redactedBytes: value.byteLength };
    }
    if (value instanceof Map) {
      return { __mapEntries: stripMapEntryPairs(value.entries(), seen, state) };
    }
    if (value instanceof Set) {
      return { __setValues: [...value.values()].map(v => scrubValue(v, '', seen, state)) };
    }
    if (Symbol.iterator in value && 'entries' in value && typeof value.entries === 'function') {
      const entries: unknown = value.entries();
      if (isIterableValue(entries)) {
        return { __mapEntries: stripMapEntryPairs(entries, seen, state) };
      }
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (isCapsuleSensitiveKey(k)) {
        state.redacted = true;
        continue;
      }
      out[k] = k === '__mapEntries' && Array.isArray(v)
        ? stripMapEntryPairs(v, seen, state)
        : scrubValue(v, k, seen, state);
    }
    return out;
  } finally {
    seen.delete(value);
  }
};

const safeEncode = (value: unknown, state: ScrubState): string =>
  safeStringify(scrubValue(value, '', new Set<object>(), state));

export const buildRedactedDiagnosticSummary = (capsule: AccountReproCapsule): RedactedDiagnosticSummary => {
  let parsedContext: unknown = {};
  try {
    parsedContext = JSON.parse(capsule.contextVerdictsJson);
  } catch {
    parsedContext = { unparseable: true };
  }
  const summaryState: ScrubState = { redacted: false };
  return {
    version: FLIGHT_RECORDER_CAPSULE_VERSION,
    kind: 'account_redacted_summary',
    replayable: false,
    sequence: capsule.sequence,
    recordedAtMs: capsule.recordedAtMs,
    schemaVersion: capsule.schemaVersion,
    engine: capsule.engine,
    errorCode: capsule.errorCode,
    errorMessage: String(redactTelemetryValue(capsule.errorMessage)),
    accountKey: capsule.accountKey,
    expectedPreRoot: capsule.expectedPreRoot,
    expectedPostRoot: capsule.expectedPostRoot,
    contextSummary: redactTelemetryValue(scrubValue(parsedContext, '', new Set<object>(), summaryState)),
  };
};

export const decodeAccountReproCapsule = (raw: string): AccountReproCapsule => {
  const byteLen = Buffer.byteLength(raw, 'utf8');
  if (byteLen > FLIGHT_RECORDER_MAX_BYTES) {
    throw new Error(`FLIGHT_RECORDER_CAPSULE_TOO_LARGE:${byteLen}`);
  }
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('FLIGHT_RECORDER_CAPSULE_INVALID');
  }
  const rec: Record<string, unknown> = Object.fromEntries(Object.entries(parsed));
  if (
    rec['kind'] !== 'account_local_capsule' ||
    rec['version'] !== FLIGHT_RECORDER_CAPSULE_VERSION ||
    typeof rec['replayable'] !== 'boolean'
  ) {
    throw new Error('FLIGHT_RECORDER_CAPSULE_SCHEMA_INVALID');
  }
  const sequence = rec['sequence'];
  const recordedAtMs = rec['recordedAtMs'];
  const schemaVersion = rec['schemaVersion'];
  const engine = rec['engine'];
  const errorCode = rec['errorCode'];
  const errorMessage = rec['errorMessage'];
  const accountKey = rec['accountKey'];
  const peerId = rec['peerId'];
  const preStateJson = rec['preStateJson'];
  const txsJson = rec['txsJson'];
  const contextVerdictsJson = rec['contextVerdictsJson'];
  const expectedPreRoot = rec['expectedPreRoot'];
  const expectedPostRoot = rec['expectedPostRoot'];
  const replayable = rec['replayable'];
  const rawWalRef = rec['walRef'];
  const walRef = rawWalRef === undefined ? undefined : parseWalRef(rawWalRef);
  if (
    typeof sequence !== 'number' ||
    typeof recordedAtMs !== 'number' ||
    typeof schemaVersion !== 'number' ||
    (engine !== 'ts' && engine !== 'rscore') ||
    typeof errorCode !== 'string' ||
    typeof errorMessage !== 'string' ||
    typeof accountKey !== 'string' ||
    typeof peerId !== 'string' ||
    typeof preStateJson !== 'string' ||
    typeof txsJson !== 'string' ||
    typeof contextVerdictsJson !== 'string' ||
    typeof expectedPreRoot !== 'string' ||
    (expectedPostRoot !== null && typeof expectedPostRoot !== 'string')
  ) {
    throw new Error('FLIGHT_RECORDER_CAPSULE_FIELDS_INVALID');
  }
  try {
    JSON.parse(preStateJson);
    const parsedTxs: unknown = JSON.parse(txsJson);
    JSON.parse(contextVerdictsJson);
    if (!Array.isArray(parsedTxs)) {
      throw new Error('FLIGHT_RECORDER_CAPSULE_PAYLOAD_INVALID:txs_not_array');
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('FLIGHT_RECORDER_CAPSULE_PAYLOAD_INVALID')) {
      throw error;
    }
    throw new Error('FLIGHT_RECORDER_CAPSULE_PAYLOAD_INVALID:json_parse_failed');
  }
  return {
    version: FLIGHT_RECORDER_CAPSULE_VERSION,
    kind: 'account_local_capsule',
    replayable,
    sequence,
    recordedAtMs,
    schemaVersion,
    engine,
    errorCode,
    errorMessage,
    accountKey,
    peerId,
    preStateJson,
    txsJson,
    contextVerdictsJson,
    expectedPreRoot,
    expectedPostRoot,
    ...(walRef ? { walRef } : {}),
  };
};

export const writeLocalCapsuleFile = (filePath: string, capsule: AccountReproCapsule): void => {
  const encoded = safeStringify(capsule);
  if (Buffer.byteLength(encoded, 'utf8') > FLIGHT_RECORDER_MAX_BYTES) {
    throw new Error('FLIGHT_RECORDER_CAPSULE_TOO_LARGE');
  }
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}`;
  try {
    writeFileSync(tmpPath, encoded, { mode: 0o600, encoding: 'utf8', flag: 'wx' });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, filePath);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
};

export class AccountFlightRecorder {
  #entries: RingEntry[] = [];
  #totalBytes = 0;
  #seq = 0;
  #lastSeenByKey = new Map<string, number>();

  constructor(
    readonly maxBytes = FLIGHT_RECORDER_MAX_BYTES,
    readonly maxEntries = FLIGHT_RECORDER_MAX_ENTRIES,
    readonly rateLimitMs = FLIGHT_RECORDER_RATE_LIMIT_MS,
  ) {}

  get size(): number { return this.#entries.length; }
  get totalBytes(): number { return this.#totalBytes; }
  get rateLimitTableSize(): number { return this.#lastSeenByKey.size; }

  #pruneRateLimitTable(nowMs: number): void {
    for (const [key, ts] of this.#lastSeenByKey) {
      if (nowMs - ts >= this.rateLimitMs) this.#lastSeenByKey.delete(key);
    }
    const maxRateEntries = Math.max(64, this.maxEntries * 8);
    while (this.#lastSeenByKey.size >= maxRateEntries) {
      const oldestKey = this.#lastSeenByKey.keys().next().value;
      if (oldestKey === undefined) break;
      this.#lastSeenByKey.delete(oldestKey);
    }
  }

  capture(input: CaptureAccountFailureInput): AccountReproCapsule | null {
    try {
      const nowMs = input.nowMs ?? Date.now();
      const rateKey = `${input.peerId}:${input.errorCode}`;
      const prevAt = this.#lastSeenByKey.get(rateKey);
      if (prevAt !== undefined && nowMs - prevAt < this.rateLimitMs) return null;
      this.#pruneRateLimitTable(nowMs);
      this.#lastSeenByKey.set(rateKey, nowMs);

      this.#seq += 1;
      const scrubState: ScrubState = { redacted: false };
      let walRef: FlightRecorderWalRef | undefined;
      if (input.walRef !== undefined) {
        const parsed = parseWalRef(input.walRef);
        walRef = {
          walHeight: parsed.walHeight,
          entityId: scrubStringValue(parsed.entityId, 'entityId', scrubState),
        };
      }
      const preStateJson = safeEncode(input.preState, scrubState);
      const txsJson = safeEncode(input.txs, scrubState);
      const contextVerdictsJson = safeEncode(input.contextVerdicts, scrubState);
      const capsule: AccountReproCapsule = {
        version: FLIGHT_RECORDER_CAPSULE_VERSION,
        kind: 'account_local_capsule',
        // Honest replayability: any scrubbed secret/binary prevents exact standalone replay.
        replayable: !scrubState.redacted,
        sequence: this.#seq,
        recordedAtMs: nowMs,
        schemaVersion: input.schemaVersion,
        engine: input.engine,
        errorCode: input.errorCode,
        errorMessage: String(redactTelemetryValue(input.errorMessage)),
        accountKey: input.accountKey,
        peerId: input.peerId,
        preStateJson,
        txsJson,
        contextVerdictsJson,
        expectedPreRoot: input.expectedPreRoot,
        expectedPostRoot: input.expectedPostRoot ?? null,
        ...(walRef ? { walRef } : {}),
      };
      const encoded = safeStringify(capsule);
      const bytes = Buffer.byteLength(encoded, 'utf8');
      if (bytes > this.maxBytes) return null;

      while (this.#entries.length >= this.maxEntries || this.#totalBytes + bytes > this.maxBytes) {
        const dropped = this.#entries.shift();
        if (!dropped) break;
        this.#totalBytes -= dropped.bytes;
      }
      this.#entries.push({ bytes, capsule, encoded });
      this.#totalBytes += bytes;
      return capsule;
    } catch {
      // Observe-only: diagnostic errors must never replace or mask the original failure.
      return null;
    }
  }

  list(): readonly AccountReproCapsule[] {
    return this.#entries.map(entry => entry.capsule);
  }

  exportLatestRedacted(): RedactedDiagnosticSummary | null {
    const latest = this.#entries.at(-1);
    return latest ? buildRedactedDiagnosticSummary(latest.capsule) : null;
  }

  clear(): void {
    this.#entries = [];
    this.#totalBytes = 0;
    this.#lastSeenByKey.clear();
  }
}
