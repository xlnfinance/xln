import { expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
  secret: 'canary-plain-secret',
  fullSecret: 'canary-full-secret',
  seed: 'canary-seed-phrase',
  preimage: 'canary-htlc-preimage',
  jwt: 'canary-jwt-header.payload.sig',
  adminToken: 'canary-admin-token',
  funderKey: 'canary-funder-key',
  authKey: 'canary-auth-key',
  sessionToken: 'canary-session-token',
  encryptedPayload: 'canary-encrypted-payload',
};

test('flight recorder strips forbidden secrets, preserves DAG/Map, bounds rate-limit map, and writes 0600 capsule', () => {
  const recorder = new AccountFlightRecorder(64 * 1024, 2, 10_000);
  const shared = { id: 'shared-tx' };
  const first = recorder.capture({
    schemaVersion: 12,
    engine: 'ts',
    errorCode: 'ACCOUNT_STATE_ROOT_MISMATCH',
    errorMessage: 'RPC failed: https://eth.example/v1/SECRET_API_KEY_1234567890',
    accountKey: '0xaa:0xbb',
    peerId: '0xbb',
    preState: {
      height: 7,
      deltas: new Map([[1, 10n]]),
      note: 'Bearer canary-bearer-value xlnra1.canary-radapter-token https://user:canarypass@rpc.example/v1/abc',
      rawBytes: new Uint8Array([1, 2, 3, 4]),
      ...CANARIES,
    },
    txs: [shared, shared],
    contextVerdicts: new Map([['authToken', 'canary-map-secret'], ['safeKey', 'ok']]),
    expectedPreRoot: '0x1111',
    expectedPostRoot: '0x2222',
    walRef: { walHeight: 42, entityId: '0xaa' },
    nowMs: 1_000,
  });
  expect(first).not.toBeNull();
  expect(first!.replayable).toBe(false);
  expect(first!.walRef).toEqual({ walHeight: 42, entityId: '0xaa' });
  const serialized = safeStringify(first);
  for (const secret of Object.values(CANARIES)) {
    expect(serialized.includes(secret), `leaked canary: ${secret}`).toBe(false);
  }
  expect(serialized).not.toContain('canary-bearer-value');
  expect(serialized).not.toContain('canary-radapter-token');
  expect(serialized).not.toContain('canarypass');
  expect(serialized).toContain('__redactedBytes');
  expect(serialized.includes('canary-map-secret')).toBe(false);
  expect(first!.contextVerdictsJson).toContain('safeKey');
  expect(first!.errorMessage.includes('SECRET_API_KEY')).toBe(false);
  expect(first!.txsJson).toBe('[{"id":"shared-tx"},{"id":"shared-tx"}]');
  expect(first!.preStateJson).toContain('__mapEntries');

  const leftEntity = `0x${'1'.repeat(64)}`;
  const rightEntity = `0x${'2'.repeat(64)}`;
  const prevFrameHash = `0x${'3'.repeat(64)}`;
  const accountStateRoot = `0x${'4'.repeat(64)}`;
  const stateHash = `0x${'5'.repeat(64)}`;
  const cleanCapsule = recorder.capture({
    schemaVersion: 12,
    engine: 'ts',
    errorCode: 'CLEAN_FAILURE',
    errorMessage: 'clean mismatch',
    accountKey: `${leftEntity}:${rightEntity}`,
    peerId: rightEntity,
    preState: {
      height: 9,
      leftEntity,
      rightEntity,
      prevFrameHash,
      accountStateRoot,
      stateHash,
    },
    txs: [{ type: 'direct_payment', data: { route: [leftEntity, rightEntity] } }],
    contextVerdicts: { safeKey: 'ok' },
    expectedPreRoot: prevFrameHash,
    nowMs: 1_500,
  });
  expect(cleanCapsule?.replayable).toBe(true);
  expect(cleanCapsule?.preStateJson).toContain(leftEntity);
  expect(cleanCapsule?.preStateJson).toContain(rightEntity);
  expect(cleanCapsule?.preStateJson).toContain(prevFrameHash);
  expect(cleanCapsule?.preStateJson).toContain(accountStateRoot);
  expect(cleanCapsule?.preStateJson).toContain(stateHash);
  expect(cleanCapsule?.txsJson).toContain(leftEntity);
  expect(cleanCapsule?.txsJson).toContain(rightEntity);

  const watchSeedCanary = `0x${'9'.repeat(64)}`;
  const watchSeedCapsule = recorder.capture({
    schemaVersion: 12,
    engine: 'ts',
    errorCode: 'WATCH_SEED_STRIP',
    errorMessage: 'strip watchSeed',
    accountKey: `${leftEntity}:${rightEntity}`,
    peerId: '0xdd',
    preState: { height: 10, watchSeed: watchSeedCanary },
    txs: [],
    contextVerdicts: {},
    expectedPreRoot: prevFrameHash,
    nowMs: 1_600,
  });
  expect(watchSeedCapsule?.replayable).toBe(false);
  expect(watchSeedCapsule?.preStateJson).not.toContain(watchSeedCanary);
  expect(watchSeedCapsule?.preStateJson).not.toContain('watchSeed');

  expect(recorder.capture({
    schemaVersion: 12,
    engine: 'ts',
    errorCode: 'BAD_WAL_REF',
    errorMessage: 'bad walRef',
    accountKey: 'k-bad-wal',
    peerId: 'p-bad-wal',
    preState: {},
    txs: [],
    contextVerdicts: {},
    expectedPreRoot: '0x1',
    walRef: { walHeight: -1, entityId: '0xaa' },
    nowMs: 1_700,
  })).toBeNull();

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

  // Entry cap evicts oldest cleanly and rate-limit map stays bounded WITHOUT evicting an active key on its own repeat.
  const rateCheck = new AccountFlightRecorder(64 * 1024, 2, 10_000);
  expect(rateCheck.capture({ schemaVersion: 12, engine: 'ts', errorCode: 'E0', errorMessage: 'e0', accountKey: 'k0', peerId: 'p0', preState: {}, txs: [], contextVerdicts: {}, expectedPreRoot: '0x1', nowMs: 1_000 })).not.toBeNull();
  for (let i = 1; i < 64; i += 1) {
    rateCheck.capture({ schemaVersion: 12, engine: 'ts', errorCode: `E${i}`, errorMessage: `e${i}`, accountKey: `k${i}`, peerId: `p${i}`, preState: {}, txs: [], contextVerdicts: {}, expectedPreRoot: '0x1', nowMs: 1_000 });
  }
  expect(rateCheck.rateLimitTableSize).toBe(64);
  expect(rateCheck.capture({ schemaVersion: 12, engine: 'ts', errorCode: 'E0', errorMessage: 'repeat', accountKey: 'k0', peerId: 'p0', preState: {}, txs: [], contextVerdicts: {}, expectedPreRoot: '0x1', nowMs: 2_000 })).toBeNull();
  for (let i = 64; i < 80; i += 1) {
    rateCheck.capture({ schemaVersion: 12, engine: 'ts', errorCode: `E${i}`, errorMessage: `e${i}`, accountKey: `k${i}`, peerId: `p${i}`, preState: {}, txs: [], contextVerdicts: {}, expectedPreRoot: '0x1', nowMs: 1_000 });
  }
  expect(rateCheck.size).toBe(2);
  expect(rateCheck.rateLimitTableSize).toBeLessThanOrEqual(64);

  // Redacted summary is explicitly non-replayable and omits Map-keyed secrets too.
  const summary = buildRedactedDiagnosticSummary(first!);
  expect(summary.replayable).toBe(false);
  expect(summary.kind).toBe('account_redacted_summary');
  expect(safeStringify(summary).includes('canary-map-secret')).toBe(false);

  // Pre-serialized __mapEntries secrets are stripped both at capture and in summary export.
  const serializedMapCapsule = rateCheck.capture({
    schemaVersion: 12,
    engine: 'ts',
    errorCode: 'SER_MAP',
    errorMessage: 'ser-map',
    accountKey: 'k-ser',
    peerId: 'p-ser',
    preState: {},
    txs: [],
    contextVerdicts: { __mapEntries: [['authToken', 'canary-serialized-map'], ['safeKey', 'ok']] },
    expectedPreRoot: '0x1',
    nowMs: 5_000,
  });
  expect(serializedMapCapsule).not.toBeNull();
  expect(serializedMapCapsule!.contextVerdictsJson).not.toContain('canary-serialized-map');
  expect(serializedMapCapsule!.contextVerdictsJson).toContain('safeKey');
  const fromDiskSummary = buildRedactedDiagnosticSummary({
    ...serializedMapCapsule!,
    contextVerdictsJson: '{"__mapEntries":[["authToken","canary-summary-map"],["safeKey","ok"]]}',
  });
  expect(safeStringify(fromDiskSummary)).not.toContain('canary-summary-map');
  expect(safeStringify(fromDiskSummary)).toContain('safeKey');

  // Local capsule writes atomically to a fresh 0600 inode (replacing any pre-existing 0644 file) with no leftover .tmp files.
  const dir = mkdtempSync(join(tmpdir(), 'xln-repro-'));
  try {
    const file = join(dir, 'capsule.json');
    writeFileSync(file, 'old', { mode: 0o644 });
    chmodSync(file, 0o644);
    const oldIno = statSync(file).ino;
    writeLocalCapsuleFile(file, first!);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(file).ino).not.toBe(oldIno);
    expect(readdirSync(dir)).toEqual(['capsule.json']);
    const decoded = decodeAccountReproCapsule(readFileSync(file, 'utf8'));
    expect(decoded.errorCode).toBe('ACCOUNT_STATE_ROOT_MISMATCH');
    expect(decoded.expectedPreRoot).toBe('0x1111');
    expect(decoded.replayable).toBe(false);
    expect(decoded.walRef).toEqual({ walHeight: 42, entityId: '0xaa' });
    expect(() => decodeAccountReproCapsule(safeStringify({ ...first!, walRef: { walHeight: -1, entityId: '0xaa' } }))).toThrow('FLIGHT_RECORDER_CAPSULE_WAL_REF_INVALID');
    expect(() => decodeAccountReproCapsule(safeStringify({ ...first!, walRef: { walHeight: 1, entityId: '   ' } }))).toThrow('FLIGHT_RECORDER_CAPSULE_WAL_REF_INVALID');
    expect(() => decodeAccountReproCapsule(safeStringify({ ...first!, txsJson: '{}' }))).toThrow('FLIGHT_RECORDER_CAPSULE_PAYLOAD_INVALID');
    expect(() => decodeAccountReproCapsule(safeStringify({ ...first!, preStateJson: '{bad' }))).toThrow('FLIGHT_RECORDER_CAPSULE_PAYLOAD_INVALID');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
