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
  // Invalid walRef must not consume the rate-limit slot or sequence number.
  const afterBadWalRef = recorder.capture({
    schemaVersion: 12,
    engine: 'ts',
    errorCode: 'BAD_WAL_REF',
    errorMessage: 'valid retry',
    accountKey: 'k-bad-wal',
    peerId: 'p-bad-wal',
    preState: { ok: true },
    txs: [],
    contextVerdicts: {},
    expectedPreRoot: '0x1',
    nowMs: 1_700,
  });
  expect(afterBadWalRef).not.toBeNull();
  expect(afterBadWalRef?.replayable).toBe(true);
  expect(afterBadWalRef?.sequence).toBe(4);

  const plainMapCapsule = recorder.capture({
    schemaVersion: 12,
    engine: 'ts',
    errorCode: 'PLAIN_MAP',
    errorMessage: 'plain map',
    accountKey: 'k-plain-map',
    peerId: 'p-plain-map',
    preState: { entries: new Map([['k', 1]]) },
    txs: [],
    contextVerdicts: {},
    expectedPreRoot: '0x1',
    nowMs: 1_750,
  });
  expect(plainMapCapsule?.replayable).toBe(true);

  class Snapshot {
    revision: number;
    constructor(revision: number) { this.revision = revision; }
    *entries() { yield ['n', 1] as const; }
    [Symbol.iterator]() { return this.entries(); }
  }
  class Ledger extends Map<string, number> {
    revision = 7;
  }
  const sparseWithExpando: unknown[] = new Array(2);
  sparseWithExpando[0] = 1;
  Object.assign(sparseWithExpando, { extra: 7 });
  const mapWithSymbol = new Map([['k', 1]]);
  Reflect.set(mapWithSymbol, Symbol('meta'), 1);
  const setWithHidden = new Set([1]);
  Object.defineProperty(setWithHidden, 'hidden', { value: 1, enumerable: false });
  const objWithSymbol: Record<PropertyKey, unknown> = { ok: true };
  objWithSymbol[Symbol('tag')] = 1;
  const ownProtoObj: unknown = JSON.parse('{"__proto__":{"polluted":1},"ok":true}');

  for (const [errorCode, preState] of [
    ['CUSTOM_ITERABLE', new Snapshot(7)],
    ['MAP_SUBCLASS', new Ledger([['n', 1]])],
    ['URL_SEARCH_PARAMS', new URLSearchParams('a=1&a=2')],
    ['STANDALONE_DATE', new Date('2026-01-01T00:00:00Z')],
    ['LOSSY_UNDEFINED', { note: undefined }],
    ['LOSSY_NAN', { count: Number.NaN }],
    ['LOSSY_NEG_ZERO', { count: -0 }],
    ['ARRAY_EXPANDO', Object.assign([1], { revision: 7 })],
    ['ARRAY_SPARSE_EXPANDO', sparseWithExpando],
    ['MAP_SYMBOL_KEY', mapWithSymbol],
    ['SET_NON_ENUM_KEY', setWithHidden],
    ['OBJ_PROVIDER_KEY', { provider: { url: 'ok' } }],
    ['OBJ_SYMBOL_KEY', objWithSymbol],
    ['MAP_ENTRIES_OUTER_EXPANDO', { __mapEntries: Object.assign([['k', 1]], { revision: 7 }) }],
    ['MAP_ENTRIES_PAIR_EXPANDO', { __mapEntries: [Object.assign(['k', 1], { revision: 7 })] }],
    ['OBJ_OWN_PROTO', ownProtoObj],
    ['OBJ_SENTINEL_KEY', { __xlnType: 'BigInt', value: '1' }],
  ] as const) {
    const lossy = recorder.capture({
      schemaVersion: 12,
      engine: 'ts',
      errorCode,
      errorMessage: 'lossy',
      accountKey: `k-${errorCode}`,
      peerId: `p-${errorCode}`,
      preState,
      txs: [],
      contextVerdicts: {},
      expectedPreRoot: '0x1',
      nowMs: 1_760,
    });
    expect(lossy, errorCode).not.toBeNull();
    expect(lossy!.replayable, errorCode).toBe(false);
    if (errorCode === 'OBJ_OWN_PROTO') {
      expect(lossy!.preStateJson).not.toContain('polluted');
    }
  }

  const normalizedKeys = recorder.capture({
    schemaVersion: 12,
    engine: 'ts',
    errorCode: 'NORMALIZED_SECRETS',
    errorMessage: 'normalized keys',
    accountKey: 'k-norm',
    peerId: 'p-norm',
    preState: {
      rpc_url: 'https://secret-rpc.example/key123',
      master_key: 'canary-master-key',
      hubSigningKey: 'canary-hub-signing-key',
      signingKeyHex: 'canary-signing-key-hex',
    },
    txs: [],
    contextVerdicts: {},
    expectedPreRoot: '0x1',
    nowMs: 1_800,
  });
  expect(normalizedKeys?.replayable).toBe(false);
  for (const leaked of ['key123', 'canary-master-key', 'canary-hub-signing-key', 'canary-signing-key-hex']) {
    expect(normalizedKeys?.preStateJson).not.toContain(leaked);
  }

  const cyc: Record<string, unknown> = { ok: true };
  cyc['self'] = cyc;
  const cyclicCapsule = recorder.capture({
    schemaVersion: 12,
    engine: 'ts',
    errorCode: 'CYCLIC_STATE',
    errorMessage: 'cyclic',
    accountKey: 'k-cyc',
    peerId: 'p-cyc',
    preState: cyc,
    txs: [],
    contextVerdicts: {},
    expectedPreRoot: '0x1',
    nowMs: 1_900,
  });
  expect(cyclicCapsule?.replayable).toBe(false);
  expect(cyclicCapsule?.preStateJson).toContain('[circular]');

  const binaryAndNonPlain = recorder.capture({
    schemaVersion: 12,
    engine: 'ts',
    errorCode: 'BINARY_VIEWS',
    errorMessage: 'binary views',
    accountKey: 'k-bin',
    peerId: 'p-bin',
    preState: {
      words: new Uint32Array([0xdeadbeef, 0xcafebabe]),
      buf: new ArrayBuffer(16),
      view: new DataView(new ArrayBuffer(8)),
      when: new Date('2026-01-01T00:00:00Z'),
    },
    txs: [],
    contextVerdicts: {},
    expectedPreRoot: '0x1',
    nowMs: 1_950,
  });
  expect(binaryAndNonPlain?.replayable).toBe(false);
  expect(binaryAndNonPlain?.preStateJson).not.toContain('3735928559');
  expect(binaryAndNonPlain?.preStateJson).toContain('__redactedBytes');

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
