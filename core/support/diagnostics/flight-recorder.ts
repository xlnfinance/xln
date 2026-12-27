/**
 * Minimal WAL-pointer helper for offline Account failure inspection.
 * Observe-only: never alters consensus state, hashes, or WAL, and never embeds
 * secrets, private keys, or live snapshots. Replay runs from `(entityId, walHeight)`.
 */
import { chmodSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { safeStringify } from '../../protocol/serialization';
import { redactTelemetryValue } from '../telemetry-redaction';

export const FLIGHT_RECORDER_MAX_BYTES = 2 * 1024 * 1024;
const WAL_POINTER_VERSION = 1;

export type AccountWalReproPointer = Readonly<{
  version: typeof WAL_POINTER_VERSION;
  kind: 'account_wal_pointer';
  walHeight: number;
  entityId: string;
  accountKey: string;
  errorCode: string;
  errorMessage: string;
  expectedPreRoot: string;
  expectedPostRoot: string | null;
  recordedAtMs: number;
}>;

export type BuildAccountWalReproPointerInput = Readonly<{
  walHeight: number;
  entityId: string;
  accountKey: string;
  errorCode: string;
  errorMessage: string;
  expectedPreRoot: string;
  expectedPostRoot?: string | null;
  recordedAtMs?: number;
}>;

const requireText = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`FLIGHT_RECORDER_POINTER_FIELD_INVALID:${field}`);
  }
  return value;
};

const requireHeight = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error('FLIGHT_RECORDER_POINTER_FIELD_INVALID:walHeight');
  }
  return value;
};

export const buildAccountWalReproPointer = (input: BuildAccountWalReproPointerInput): AccountWalReproPointer => {
  const recordedAtMs = input.recordedAtMs ?? Date.now();
  if (typeof recordedAtMs !== 'number' || !Number.isSafeInteger(recordedAtMs) || recordedAtMs < 0) {
    throw new Error('FLIGHT_RECORDER_POINTER_FIELD_INVALID:recordedAtMs');
  }
  return {
    version: WAL_POINTER_VERSION,
    kind: 'account_wal_pointer',
    walHeight: requireHeight(input.walHeight),
    entityId: String(redactTelemetryValue(requireText(input.entityId, 'entityId'), 'entityId')),
    accountKey: requireText(input.accountKey, 'accountKey'),
    errorCode: requireText(input.errorCode, 'errorCode'),
    errorMessage: String(redactTelemetryValue(input.errorMessage)),
    expectedPreRoot: requireText(input.expectedPreRoot, 'expectedPreRoot'),
    expectedPostRoot: input.expectedPostRoot ?? null,
    recordedAtMs,
  };
};

export const decodeAccountWalReproPointer = (raw: string): AccountWalReproPointer => {
  const byteLen = Buffer.byteLength(raw, 'utf8');
  if (byteLen > FLIGHT_RECORDER_MAX_BYTES) throw new Error(`FLIGHT_RECORDER_POINTER_TOO_LARGE:${byteLen}`);
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('FLIGHT_RECORDER_POINTER_INVALID');
  const rec = parsed as Record<string, unknown>;
  if (rec['version'] !== WAL_POINTER_VERSION || rec['kind'] !== 'account_wal_pointer') {
    throw new Error('FLIGHT_RECORDER_POINTER_SCHEMA_INVALID');
  }
  if (rec['expectedPostRoot'] !== null && typeof rec['expectedPostRoot'] !== 'string') {
    throw new Error('FLIGHT_RECORDER_POINTER_FIELD_INVALID:expectedPostRoot');
  }
  if (typeof rec['errorMessage'] !== 'string') {
    throw new Error('FLIGHT_RECORDER_POINTER_FIELD_INVALID:errorMessage');
  }
  if (typeof rec['recordedAtMs'] !== 'number' || !Number.isSafeInteger(rec['recordedAtMs']) || rec['recordedAtMs'] < 0) {
    throw new Error('FLIGHT_RECORDER_POINTER_FIELD_INVALID:recordedAtMs');
  }
  return buildAccountWalReproPointer({
    walHeight: requireHeight(rec['walHeight']),
    entityId: requireText(rec['entityId'], 'entityId'),
    accountKey: requireText(rec['accountKey'], 'accountKey'),
    errorCode: requireText(rec['errorCode'], 'errorCode'),
    errorMessage: rec['errorMessage'],
    expectedPreRoot: requireText(rec['expectedPreRoot'], 'expectedPreRoot'),
    expectedPostRoot: rec['expectedPostRoot'],
    recordedAtMs: rec['recordedAtMs'],
  });
};

export const writeLocalReproPointerFile = (filePath: string, pointer: AccountWalReproPointer): void => {
  const encoded = safeStringify(pointer);
  if (Buffer.byteLength(encoded, 'utf8') > FLIGHT_RECORDER_MAX_BYTES) throw new Error('FLIGHT_RECORDER_POINTER_TOO_LARGE');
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
