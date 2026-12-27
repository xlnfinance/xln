import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { safeStringify } from '../../protocol/serialization';
import {
  FLIGHT_RECORDER_MAX_BYTES,
  buildAccountWalReproPointer,
  decodeAccountWalReproPointer,
  writeLocalReproPointerFile,
} from '../../support/diagnostics/flight-recorder';

test('WAL repro pointer redacts secrets in errorMessage and round-trips through a 0600 file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'xln-wal-pointer-'));
  try {
    const pointer = buildAccountWalReproPointer({
      walHeight: 42,
      entityId: `0x${'1'.repeat(64)}`,
      accountKey: `0x${'1'.repeat(64)}:0x${'2'.repeat(64)}`,
      errorCode: 'ACCOUNT_STATE_ROOT_MISMATCH',
      errorMessage: 'RPC failed: https://user:canarypass@rpc.example/v1/SECRET_KEY Bearer canary-bearer',
      expectedPreRoot: `0x${'3'.repeat(64)}`,
      expectedPostRoot: `0x${'4'.repeat(64)}`,
      recordedAtMs: 1_000,
    });
    expect(pointer.errorMessage).not.toContain('canarypass');
    expect(pointer.errorMessage).not.toContain('canary-bearer');
    expect(pointer.walHeight).toBe(42);

    const filePath = join(dir, 'pointer.json');
    writeLocalReproPointerFile(filePath, pointer);
    const mode = statSync(filePath).mode & 0o777;
    expect(mode).toBe(0o600);

    const decoded = decodeAccountWalReproPointer(readFileSync(filePath, 'utf8'));
    expect(decoded).toEqual(pointer);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WAL repro pointer enforces strict size cap and field validation', () => {
  expect(() =>
    buildAccountWalReproPointer({
      walHeight: -1,
      entityId: '0xaa',
      accountKey: '0xaa:0xbb',
      errorCode: 'ERR',
      errorMessage: 'bad height',
      expectedPreRoot: '0x11',
    }),
  ).toThrow('FLIGHT_RECORDER_POINTER_FIELD_INVALID:walHeight');

  expect(() =>
    buildAccountWalReproPointer({
      walHeight: 1,
      entityId: '   ',
      accountKey: '0xaa:0xbb',
      errorCode: 'ERR',
      errorMessage: 'blank entity',
      expectedPreRoot: '0x11',
    }),
  ).toThrow('FLIGHT_RECORDER_POINTER_FIELD_INVALID:entityId');

  expect(() => decodeAccountWalReproPointer('x'.repeat(FLIGHT_RECORDER_MAX_BYTES + 1))).toThrow(
    'FLIGHT_RECORDER_POINTER_TOO_LARGE',
  );
  expect(() => decodeAccountWalReproPointer(safeStringify({ version: 2, kind: 'account_wal_pointer' }))).toThrow(
    'FLIGHT_RECORDER_POINTER_SCHEMA_INVALID',
  );
  expect(() => decodeAccountWalReproPointer('[]')).toThrow('FLIGHT_RECORDER_POINTER_INVALID');
  expect(() =>
    decodeAccountWalReproPointer(safeStringify({
      version: 1, kind: 'account_wal_pointer', walHeight: 1, entityId: '0xaa',
      accountKey: '0xaa:0xbb', errorCode: 'ERR', expectedPreRoot: '0x11',
      expectedPostRoot: null, recordedAtMs: 1_000,
    })),
  ).toThrow('FLIGHT_RECORDER_POINTER_FIELD_INVALID:errorMessage');
  expect(() =>
    buildAccountWalReproPointer({
      walHeight: 1, entityId: '0xaa', accountKey: '0xaa:0xbb',
      errorCode: 'ERR', errorMessage: 'bad time', expectedPreRoot: '0x11',
      recordedAtMs: -1,
    }),
  ).toThrow('FLIGHT_RECORDER_POINTER_FIELD_INVALID:recordedAtMs');
});
