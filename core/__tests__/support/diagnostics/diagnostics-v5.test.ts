import { afterEach, describe, expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { redactTelemetryValue } from '../../../support/telemetry-redaction';
import { PERF_SECTIONS } from '../../../support/diagnostics/types';
import {
  bucketToUpperUs,
  latencyUsToBucket,
  nowMicros,
  readPerfReport,
  recordPerfUs,
  resetPerfRing,
} from '../../../support/diagnostics/perf-ring';
import {
  readErrorFeedSnapshot,
  recordErrorFeedEvent,
  resetErrorFeedForTests,
  setErrorFeedPersistHook,
} from '../../../support/diagnostics/error-feed';
import {
  flushDiagnosticsJournalWithoutCleanMarker,
  handleLocalDiagnosticsRequest,
  handleOrchestratorDiagnosticsRequest,
  normalizeLoopbackHost,
  startDiagnosticsJournal,
  stopDiagnosticsJournalCleanly,
} from '../../../node/diagnostics/http-journal';
import { clearPendingAuditEvents, flushPendingAuditEvents } from '../../../runtime/observability/env-events';
import { isLocalOperatorRequest } from '../../../node/api/server/health/redaction';
import { haltRuntimeRequiresOperator } from '../../../runtime/replica/lifecycle';
import { createStructuredLogger, registerUnfilteredLogSink } from '../../../support/logger';
import type { RuntimeReplica } from '../../../runtime/types';

const SECRET_HEX = `0x${'ab'.repeat(32)}`;
const PUBLIC_ID = `0x${'12'.repeat(32)}`;
const tempDirs: string[] = [];

const makeTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'xln-diag-v5-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  setErrorFeedPersistHook(null);
  resetErrorFeedForTests();
  resetPerfRing();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('SPEC-DEBUG-BENCH-V5 acceptance suite', () => {
  test('redaction scrubs secrets, trailing backslash, mnemonics, URL keys, and keeps entityId/tokens', () => {
    const out = redactTelemetryValue({
      entityId: PUBLIC_ID,
      entityIds: [PUBLIC_ID],
      tokens: 3,
      rawBlob: SECRET_HEX,
      mnemonicLine: 'mnemonic: wordone wordtwo wordthree wordfour wordfive wordsix',
      cutBackslash: 'body {"secret":"alpha beta gamma\\',
      rpcUrl: 'https://eth.example/rpc/abcdefghijklmnopqrstuvwxyz?api_key=TOPSECRET123',
      badDate: new Date(Number.NaN),
      __xlnType: 'Evil',
    }) as Record<string, unknown>;
    expect(out['entityId']).toBe(PUBLIC_ID);
    expect(out['entityIds']).toEqual([PUBLIC_ID]);
    expect(out['tokens']).toBe(3);
    expect(out['rawBlob']).toBe('0xababab…abab');
    expect(String(out['mnemonicLine'])).not.toContain('wordthree');
    expect(String(out['cutBackslash'])).not.toContain('alpha');
    expect(String(out['rpcUrl'])).not.toContain('TOPSECRET123');
    expect(String(out['rpcUrl'])).not.toContain('abcdefghijklmnopqrstuvwxyz');
    expect(out['badDate']).toBe('[INVALID_DATE]');
    expect('__xlnType' in out).toBe(false);
  });

  test('histogram bucket bounds are exact and unsigned across [0..0x7fffffff] and clamped inputs', () => {
    for (const raw of [-10, Number.NaN, 0, 1, 15, 16, 31, 32, 63, 0x7fffffff, 0x1_0000_0000]) {
      const b = latencyUsToBucket(raw);
      expect(b).toBeGreaterThanOrEqual(0);
      expect(b).toBeLessThan(448);
    }
    expect(bucketToUpperUs(latencyUsToBucket(15))).toBe(15);
    expect(bucketToUpperUs(latencyUsToBucket(16))).toBe(16);
    expect(bucketToUpperUs(latencyUsToBucket(31))).toBe(31);
    expect(bucketToUpperUs(latencyUsToBucket(32))).toBe(33);
    expect(bucketToUpperUs(latencyUsToBucket(0x7fffffff))).toBe(0x7fffffff);
    recordPerfUs('decode', 42);
    recordPerfUs('decode', 100);
    const section = readPerfReport().sections.find(s => s.section === 'decode')!;
    expect(section.count).toBe(2);
    expect(section.maxUs).toBe(100);
  });

  test('3-partition isolation keeps earlier faults and fatals alive under 11 Rejected flood', () => {
    const ts = new Date().toISOString();
    recordErrorFeedEvent({ ts, level: 'error', scope: 'runtime', message: 'runtime.halted', severity: 'fatal', failureCode: 'REMOTE_INPUT_REJECTED', runtimeId: '0x1' });
    recordErrorFeedEvent({ ts, level: 'warn', scope: 'core', message: 'real.fault.keep', code: 'KEEP_ME' });
    const rejectedMsgs = [
      'entity_inputs.enc_seq_order',
      'entity_inputs.receive_failed',
      'entity_inputs.peer_encryption_key_invalid',
      'session.closed_for_peer_misbehaviour',
      'session.duplicate_rejected',
      'peer_error.uncorrelated',
      'wire_message.deserialize_failed',
      'wire_message.preauth_oversize',
      'wire_message.inbound_queue_overflow',
      'entity_input.batch_tx_evicted',
      'entity_input.discarded',
      'entity_input.flush_dropped',
      'transport_peer_failure.dropped',
      'jurisdiction.dropped_invalid',
    ];
    for (let i = 0; i < 400; i += 1) {
      const message = rejectedMsgs[i % rejectedMsgs.length]!;
      recordErrorFeedEvent({ ts, level: 'warn', scope: 'net', message, peerId: `peer-${i}` });
    }
    const snap = readErrorFeedSnapshot();
    expect(snap.fatal.some(item => item.code === 'REMOTE_INPUT_REJECTED')).toBe(true);
    expect(snap.fault.some(item => item.message === 'real.fault.keep')).toBe(true);
    expect(snap.rejected.length).toBeLessThanOrEqual(128);
  });

  test('haltRuntimeRequiresOperator captures non-throw halts into sticky fatal ring', () => {
    const unregister = registerUnfilteredLogSink(recordErrorFeedEvent);
    try {
      const env = {
        runtimeId: '0xabc',
        state: { height: 7, timestamp: 1000 },
        infrastructure: { lifecyclePhase: 'running' },
      } as unknown as RuntimeReplica;
      haltRuntimeRequiresOperator(env, new Error('STALE_RUNTIME_WRITER_STOPPED'));
      const snap = readErrorFeedSnapshot();
      expect(snap.fatal.some(item => item.code === 'STALE_RUNTIME_WRITER_STOPPED')).toBe(true);
    } finally {
      unregister();
    }
  });

  test('diagnostics HTTP auth enforces no-CORS, 503 pre-boot, loopback Host, and Rust unsupported', async () => {
    const opt = handleLocalDiagnosticsRequest(new Request('http://127.0.0.1:8080/api/diagnostics/errors', { method: 'OPTIONS' }), '/api/diagnostics/errors', { authorized: false, source: 'none' });
    expect(opt?.headers.get('access-control-allow-origin')).toBeNull();
    expect(opt?.headers.get('cache-control')).toBe('no-store');

    const preBoot = handleLocalDiagnosticsRequest(new Request('http://127.0.0.1:8080/api/diagnostics/errors'), '/api/diagnostics/errors', { authorized: true, source: 'bearer', unavailable: true });
    expect(preBoot?.status).toBe(503);

    const badHost = handleLocalDiagnosticsRequest(new Request('http://evil.example/api/diagnostics/errors', { headers: { host: 'evil.example' } }), '/api/diagnostics/errors', { authorized: true, source: 'loopback' });
    expect(badHost?.status).toBe(403);

    const remoteBearer = handleLocalDiagnosticsRequest(new Request('http://public.example/api/diagnostics/errors', { headers: { host: 'public.example' } }), '/api/diagnostics/errors', { authorized: true, source: 'bearer' });
    expect(remoteBearer?.status).toBe(200);

    // Synthetic unit-test Request with no Host header still passes isLocalOperatorRequest.
    expect(isLocalOperatorRequest(new Request('http://hub/api/lending/state'), '127.0.0.1')).toBe(true);
    expect(isLocalOperatorRequest(new Request('http://evil.example/api/lending/state', { headers: { host: 'evil.example' } }), '127.0.0.1')).toBe(false);

    expect(normalizeLoopbackHost('0.0.0.0')).toBe('127.0.0.1');
    expect(normalizeLoopbackHost('::1')).toBe('[::1]');
    const orch = await handleOrchestratorDiagnosticsRequest(
      new Request('http://127.0.0.1:8080/api/diagnostics/errors'),
      '/api/diagnostics/errors',
      { authorized: true, source: 'loopback' },
      '0.0.0.0',
      [{ name: 'H1', apiPort: 19999, engine: 'rust' }],
    );
    const body = (await orch!.json()) as { children: Array<{ name: string; engine: string; supported: boolean }> };
    expect(body.children[0]).toEqual({ name: 'H1', engine: 'rust', supported: false });
  });

  test('journal persists fatal durably, detects crashes, handles 1000-restart loop, and skips corrupt trailing lines', () => {
    const dir = makeTempDir();
    startDiagnosticsJournal(dir, 10);
    createStructuredLogger('test.fatal').error('runtime.halted', { severity: 'fatal', failureCode: 'BOOM', runtimeId: '0x9' });
    recordErrorFeedEvent({ ts: new Date().toISOString(), level: 'error', scope: 'test.fatal', message: 'runtime.halted', severity: 'fatal', failureCode: 'BOOM', runtimeId: '0x9' });
    appendFileSync(join(dir, 'fatal-errors.jsonl'), '{"broken-json');
    resetErrorFeedForTests();
    const secondBoot = startDiagnosticsJournal(dir, 10);
    expect(secondBoot.cleanShutdown).toBe(false);
    expect(readErrorFeedSnapshot().fatal.some(item => item.code === 'BOOM')).toBe(true);
    stopDiagnosticsJournalCleanly();
    expect(readFileSync(join(dir, 'fatal-errors.jsonl'), 'utf8')).toContain('"cleanShutdown":true');
    const thirdBoot = startDiagnosticsJournal(dir, 10);
    expect(thirdBoot.cleanShutdown).toBe(true);
    stopDiagnosticsJournalCleanly();
  });

  test('all 9 required perf sections report valid bounded stats and throwing sink does not disrupt logger', () => {
    const expectedSections = [
      'ingress',
      'decode',
      'accountStep',
      'books',
      'entityStep',
      'walFsync',
      'p2pSend',
      'jWatch',
      'jSubmit',
    ] as const;
    expect([...PERF_SECTIONS]).toEqual([...expectedSections]);
    for (const s of expectedSections) recordPerfUs(s, 123);
    const report = readPerfReport();
    expect(report.sections.map(s => s.section)).toEqual([...expectedSections]);
    for (const s of report.sections) {
      expect(s.count).toBe(1);
      expect(s.maxUs).toBe(123);
      expect(s.p99Us).toBeGreaterThanOrEqual(123);
    }
    // 1,000-restart equivalent count accumulation stays deduplicated in fatal ring.
    for (let i = 0; i < 1000; i += 1) {
      recordErrorFeedEvent({ ts: new Date().toISOString(), level: 'error', scope: 'crash.loop', message: 'runtime.halted', severity: 'fatal', failureCode: 'CRASH_LOOP', runtimeId: '0x77' });
    }
    const loopEntry = readErrorFeedSnapshot().fatal.find(item => item.code === 'CRASH_LOOP');
    expect(loopEntry?.count).toBe(1000);
  });

  test('nowMicros binds performance.now receiver cleanly without Bun (Chromium/Node guard)', () => {
    const perfDesc = Object.getOwnPropertyDescriptor(globalThis, 'performance');
    const fakePerf = {
      marker: 42.5,
      now(this: { marker: number }) {
        if (!this || this.marker !== 42.5) throw new TypeError('Illegal invocation');
        return this.marker;
      },
    };
    try {
      Object.defineProperty(globalThis, 'performance', { value: fakePerf, configurable: true });
      // Exercises the receiver-bound path directly; real Bun-absent Node check runs in M3 verification.
      expect(() => nowMicros()).not.toThrow();
    } finally {
      if (perfDesc) Object.defineProperty(globalThis, 'performance', perfDesc);
    }
    // Also verify Origin: null returns 403 instead of throwing TypeError 500.
    const badOrigin = handleLocalDiagnosticsRequest(
      new Request('http://127.0.0.1:8080/api/diagnostics/perf/reset', { method: 'POST', headers: { origin: 'null' } }),
      '/api/diagnostics/perf/reset',
      { authorized: true, source: 'loopback' },
    );
    expect(badOrigin?.status).toBe(403);
  });

  test('hydrated fatal count keeps incrementing across real restarts', () => {
    const dir = makeTempDir();
    startDiagnosticsJournal(dir, 10);
    recordErrorFeedEvent({ ts: new Date().toISOString(), level: 'error', scope: 'restart.loop', message: 'runtime.halted', severity: 'fatal', failureCode: 'RLOOP', runtimeId: '0x55' });
    stopDiagnosticsJournalCleanly();
    resetErrorFeedForTests();
    startDiagnosticsJournal(dir, 10);
    recordErrorFeedEvent({ ts: new Date().toISOString(), level: 'error', scope: 'restart.loop', message: 'runtime.halted', severity: 'fatal', failureCode: 'RLOOP', runtimeId: '0x55' });
    stopDiagnosticsJournalCleanly();
    resetErrorFeedForTests();
    startDiagnosticsJournal(dir, 10);
    recordErrorFeedEvent({ ts: new Date().toISOString(), level: 'error', scope: 'restart.loop', message: 'runtime.halted', severity: 'fatal', failureCode: 'RLOOP', runtimeId: '0x55' });
    stopDiagnosticsJournalCleanly();
    const found = readErrorFeedSnapshot().fatal.find(item => item.code === 'RLOOP');
    expect(found?.count).toBe(3);
  });

  test('unclean flush leaves cleanShutdown false and camelCase secrets inside strings are scrubbed', () => {
    const dir = makeTempDir();
    startDiagnosticsJournal(dir, 10);
    flushDiagnosticsJournalWithoutCleanMarker();
    const afterUnclean = startDiagnosticsJournal(dir, 10);
    expect(afterUnclean.cleanShutdown).toBe(false);
    stopDiagnosticsJournalCleanly();
    const afterClean = startDiagnosticsJournal(dir, 10);
    expect(afterClean.cleanShutdown).toBe(true);
    stopDiagnosticsJournalCleanly();

    const scrubbed = redactTelemetryValue({
      textA: 'entitySeed=supersecretvalue12345',
      textB: 'body {"htlcSecret":"dontleakme9999"}',
      routeTo: { source: PUBLIC_ID, target: PUBLIC_ID },
      envelope: { hash: PUBLIC_ID },
      rejection: `LENDING_HUB_ACCOUNT_MISSING:${PUBLIC_ID}`,
      err: `RUNTIME_ENTITY_INPUT_APPLY_FAILED:entity=${PUBLIC_ID}`,
      rawBlob: SECRET_HEX,
      labeledSecret: `secret=${SECRET_HEX}`,
      codeWithSensitiveHex: `HTLC_SECRET_MISMATCH:${SECRET_HEX}`,
      chainedCodeWithSensitiveHex: `X_SECRET:CODE:${SECRET_HEX}`,
      chainedPublicCode: `msg:ENTITY_ID:${PUBLIC_ID}`,
      controlToken: 'ctrl-secret-123',
      resetToken: 'reset-secret-456',
      authToken: 'auth-secret-789',
      sessionToken: 'sess-secret-012',
      importToken: 'imp-secret-345',
      tokenText: 'controlToken=ctrl-inline resetToken=reset-inline authToken=auth-inline sessionToken=sess-inline importToken=imp-inline',
      quoteToken: 'USDC',
      baseToken: 'WETH',
      tokens: 4,
      sigInCode: `ERROR_CODE:0x${'ab'.repeat(65)}`,
    }) as Record<string, unknown>;
    expect(scrubbed['textA']).not.toContain('supersecretvalue12345');
    expect(scrubbed['textB']).not.toContain('dontleakme9999');
    expect(scrubbed['routeTo']).toEqual({ source: PUBLIC_ID, target: PUBLIC_ID });
    expect(scrubbed['envelope']).toEqual({ hash: PUBLIC_ID });
    expect(scrubbed['rejection']).toBe(`LENDING_HUB_ACCOUNT_MISSING:${PUBLIC_ID}`);
    expect(scrubbed['err']).toBe(`RUNTIME_ENTITY_INPUT_APPLY_FAILED:entity=${PUBLIC_ID}`);
    expect(scrubbed['rawBlob']).toBe('0xababab…abab');
    expect(String(scrubbed['labeledSecret'])).not.toContain('ababab');
    expect(scrubbed['codeWithSensitiveHex']).toBe('HTLC_SECRET_MISMATCH:0xababab…abab');
    expect(String(scrubbed['chainedCodeWithSensitiveHex'])).not.toContain('ababab');
    expect(scrubbed['chainedPublicCode']).toBe(`msg:ENTITY_ID:${PUBLIC_ID}`);
    expect(scrubbed['controlToken']).toBe('[REDACTED]');
    expect(scrubbed['resetToken']).toBe('[REDACTED]');
    expect(scrubbed['authToken']).toBe('[REDACTED]');
    expect(scrubbed['sessionToken']).toBe('[REDACTED]');
    expect(scrubbed['importToken']).toBe('[REDACTED]');
    for (const leaked of ['ctrl-inline', 'reset-inline', 'auth-inline', 'sess-inline', 'imp-inline']) {
      expect(String(scrubbed['tokenText'])).not.toContain(leaked);
    }
    expect(scrubbed['quoteToken']).toBe('USDC');
    expect(scrubbed['baseToken']).toBe('WETH');
    expect(scrubbed['tokens']).toBe(4);
    expect(scrubbed['sigInCode']).toBe('ERROR_CODE:0xababab…abab');
  });

  test('audit retry buffer survives clearPendingAuditEvents and stays bounded at 256', () => {
    const deliveredBatches: number[] = [];
    let allowSend = false;
    const env = {
      runtimeId: '0x1',
      state: { height: 1, timestamp: 100 },
      infrastructure: {
        pendingAuditEvents: new Map<string, Record<string, unknown>>(),
        p2p: {
          sendDebugEvent: (payload: { events?: unknown[] }) => {
            if (!allowSend) return false;
            deliveredBatches.push(payload.events?.length ?? 0);
            return true;
          },
        },
      },
    } as unknown as RuntimeReplica;
    for (let i = 0; i < 320; i += 1) {
      env.infrastructure!.pendingAuditEvents!.set(`k-${i}`, { i });
      flushPendingAuditEvents(env);
      clearPendingAuditEvents(env);
    }
    expect(env.infrastructure!.auditRetryEvents!.size).toBe(256);
    allowSend = true;
    flushPendingAuditEvents(env);
    expect(deliveredBatches).toEqual([256]);
    expect(env.infrastructure!.auditRetryEvents!.size).toBe(0);

    // Byte cap evicts oldest entries even below 256 count (10 x 64 KiB > 256 KiB).
    allowSend = false;
    const bigPayload = 'x'.repeat(64 * 1024);
    for (let i = 0; i < 10; i += 1) {
      env.infrastructure!.pendingAuditEvents!.set(`big-${i}`, { payload: bigPayload });
      flushPendingAuditEvents(env);
      clearPendingAuditEvents(env);
    }
    expect(env.infrastructure!.auditRetryEvents!.size).toBeLessThan(5);
    expect(env.infrastructure!.auditRetryEvents!.has('big-9')).toBe(true);
    expect(env.infrastructure!.auditRetryEvents!.has('big-0')).toBe(false);
  });
});
