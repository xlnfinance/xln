import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { safeStringify } from '../../protocol/serialization';
import {
  AccountFlightRecorder,
  buildRedactedDiagnosticSummary,
  decodeAccountReproCapsule,
  writeLocalCapsuleFile,
} from '../../support/diagnostics/flight-recorder';

const CANARIES = {
  runtimeSeed: 'canary-seed-never-export',
  privateKey: '0xdeadbeefcanaryprivatekey',
  entityEncPrivKey: '0xfeedfacecanaryencprivkey',
  rpcUrl: 'https://secret-rpc.example/key123',
  authToken: 'bearer-canary-token',
};

test('flight recorder strips forbidden secrets, enforces caps/rate limit, and writes 0600 capsule', () => {
  const recorder = new AccountFlightRecorder(64 * 1024, 2, 10_000);
  const first = recorder.capture({
    schemaVersion: 12,
    engine: 'ts',
    errorCode: 'ACCOUNT_STATE_ROOT_MISMATCH',
    errorMessage: 'mismatch on token 1',
    accountKey: '0xaa:0xbb',
    peerId: '0xbb',
    preState: { height: 7, ...CANARIES },
    txs: [{ type: 'direct_payment', amount: '100' }],
    contextVerdicts: { hankoValid: true, ...CANARIES },
    expectedPreRoot: '0x1111',
    expectedPostRoot: '0x2222',
    nowMs: 1_000,
  });
  expect(first).not.toBeNull();
  const serialized = safeStringify(first);
  for (const secret of Object.values(CANARIES)) {
    expect(serialized.includes(secret)).toBe(false);
  }

  // Rate limit suppresses duplicate (peerId, errorCode) inside window.
  expect(recorder.capture({
    schemaVersion: 12,
    engine: 'ts',
    errorCode: 'ACCOUNT_STATE_ROOT_MISMATCH',
    errorMessage: 'duplicate',
    accountKey: '0xaa:0xbb',
    peerId: '0xbb',
    preState: { height: 8 },
    txs: [],
    contextVerdicts: {},
    expectedPreRoot: '0x1111',
    nowMs: 2_000,
  })).toBeNull();

  // Entry cap evicts oldest cleanly.
  recorder.capture({ schemaVersion: 12, engine: 'ts', errorCode: 'E1', errorMessage: 'e1', accountKey: 'k1', peerId: 'p1', preState: {}, txs: [], contextVerdicts: {}, expectedPreRoot: '0x1', nowMs: 1_000 });
  recorder.capture({ schemaVersion: 12, engine: 'ts', errorCode: 'E2', errorMessage: 'e2', accountKey: 'k2', peerId: 'p2', preState: {}, txs: [], contextVerdicts: {}, expectedPreRoot: '0x2', nowMs: 1_000 });
  expect(recorder.size).toBe(2);

  // Redacted summary is explicitly non-replayable.
  const summary = buildRedactedDiagnosticSummary(first!);
  expect(summary.replayable).toBe(false);
  expect(summary.kind).toBe('account_redacted_summary');

  // Local capsule writes 0600 and decodes strictly.
  const dir = mkdtempSync(join(tmpdir(), 'xln-repro-'));
  try {
    const file = join(dir, 'capsule.json');
    writeLocalCapsuleFile(file, first!);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const decoded = decodeAccountReproCapsule(readFileSync(file, 'utf8'));
    expect(decoded.errorCode).toBe('ACCOUNT_STATE_ROOT_MISMATCH');
    expect(decoded.expectedPreRoot).toBe('0x1111');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
