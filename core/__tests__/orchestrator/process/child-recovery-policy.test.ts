import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { safeStringify } from '../../../protocol/serialization';
import {
  persistChildFailureReceipt,
  readChildFailureHistory,
  type ChildFailureReceipt,
} from '../../../node/orchestrator/process/child-failure-diagnostics';
import {
  decideChildFailure,
  selectChildFailureReason,
  shouldCaptureUnexpectedChildExit,
  type ChildFailureHistory,
} from '../../../node/orchestrator/process/child-recovery-policy';

const crash = (reason: string) => ({
  role: 'hub' as const,
  name: 'H2',
  code: 1,
  signal: null,
  reason,
});

describe('managed child recovery policy', () => {
  test('fail-stops a declared bootstrap stall on its first occurrence', () => {
    const decision = decideChildFailure({}, crash('MESH_BOOTSTRAP_STALLED idleMs=60001'));

    expect(decision).toMatchObject({ action: 'fail-stop', count: 1, backoffMs: 0 });
  });

  test('no failure of the market maker stops the Hubs: it is started again, later once it repeats', () => {
    const failRepeatedly = (reason: string, times: number) => {
      let counts: ChildFailureHistory = {};
      return Array.from({ length: times }, () => {
        const decision = decideChildFailure(counts, { ...crash(reason), role: 'market-maker', name: 'MM' });
        counts = decision.counts;
        return [decision.action, decision.count, decision.backoffMs];
      });
    };

    expect(failRepeatedly('MARKET_MAKER_BOOTSTRAP_STALLED:phase=bootstrap-cross:idleMs=60001', 5)).toEqual([
      ['recover', 1, 2_000],
      ['recover', 2, 4_000],
      ['recover', 3, 60_000],
      ['recover', 4, 60_000],
      ['recover', 5, 60_000],
    ]);
    expect(failRepeatedly('[ERROR][runtime] loop.error {"message":"JOURNAL_HASH_MISMATCH"}', 3)).toEqual([
      ['recover', 1, 0],
      ['recover', 2, 0],
      ['recover', 3, 60_000],
    ]);
  });

  test('immediately recovers Runtime-loop fatals but fail-stops an identical crash loop', () => {
    const first = decideChildFailure(
      {},
      crash('[ERROR][runtime] loop.error {"message":"CROSS_J_LOCAL_EVENT_REJECTED:order=42"}'),
    );
    const second = decideChildFailure(
      first.counts,
      crash('[ERROR][runtime] loop.error {"message":"CROSS_J_LOCAL_EVENT_REJECTED:order=42"}'),
    );
    const third = decideChildFailure(
      second.counts,
      crash('[ERROR][runtime] loop.error {"message":"CROSS_J_LOCAL_EVENT_REJECTED:order=42"}'),
    );

    expect(first).toMatchObject({
      action: 'recover',
      count: 1,
      backoffMs: 0,
      reasonCode: 'CROSS_J_LOCAL_EVENT_REJECTED',
    });
    expect(second).toMatchObject({ action: 'recover', count: 2, backoffMs: 0 });
    expect(third).toMatchObject({ action: 'fail-stop', count: 3, backoffMs: 0 });
    expect(new Set([first.fingerprint, second.fingerprint, third.fingerprint]).size).toBe(1);
  });

  test('recovers transient failures twice and fail-stops on the third identical failure', () => {
    const first = decideChildFailure({}, crash('RPC_RESPONSE_JSON_TRUNCATED'));
    const second = decideChildFailure(first.counts, crash('RPC_RESPONSE_JSON_TRUNCATED'));
    const third = decideChildFailure(second.counts, crash('RPC_RESPONSE_JSON_TRUNCATED'));

    expect(first).toMatchObject({ action: 'recover', count: 1, backoffMs: 2_000 });
    expect(second).toMatchObject({ action: 'recover', count: 2, backoffMs: 4_000 });
    expect(third).toMatchObject({ action: 'fail-stop', count: 3, backoffMs: 6_000 });
    expect(new Set([first.fingerprint, second.fingerprint, third.fingerprint]).size).toBe(1);
  });

  test('identical crashes hours apart recover; only a crash loop inside one hour fail-stops', () => {
    const hour = 60 * 60_000;
    const first = decideChildFailure({}, crash('RPC_RESPONSE_JSON_TRUNCATED'), 0);
    const second = decideChildFailure(first.counts, crash('RPC_RESPONSE_JSON_TRUNCATED'), 3 * hour);
    const third = decideChildFailure(second.counts, crash('RPC_RESPONSE_JSON_TRUNCATED'), 6 * hour);
    expect([first, second, third].map(decision => [decision.action, decision.count])).toEqual([
      ['recover', 1],
      ['recover', 1],
      ['recover', 1],
    ]);

    const loopSecond = decideChildFailure(third.counts, crash('RPC_RESPONSE_JSON_TRUNCATED'), 6 * hour + 30_000);
    const loopThird = decideChildFailure(loopSecond.counts, crash('RPC_RESPONSE_JSON_TRUNCATED'), 6 * hour + 60_000);
    expect(loopSecond).toMatchObject({ action: 'recover', count: 2 });
    expect(loopThird).toMatchObject({ action: 'fail-stop', count: 3 });
  });

  test('failure history keeps only failures inside the window', () => {
    const hour = 60 * 60_000;
    const old = decideChildFailure({}, crash('JOURNAL_HASH_MISMATCH'), 0);
    const later = decideChildFailure(old.counts, crash('MESH_PEER_TIMEOUT'), 2 * hour);
    expect(Object.keys(later.counts)).toEqual([later.fingerprint]);
  });

  test('tracks distinct failure reasons independently', () => {
    const first = decideChildFailure({}, crash('MESH_BOOTSTRAP_STALLED'));
    const different = decideChildFailure(first.counts, crash('JOURNAL_HASH_MISMATCH'));

    expect(different).toMatchObject({ action: 'recover', count: 1 });
    expect(different.fingerprint).not.toBe(first.fingerprint);
  });

  test('does not merge exits with different process semantics', () => {
    const exit = decideChildFailure({}, crash('RUNTIME_FATAL'));
    const signal = decideChildFailure(exit.counts, { ...crash('RUNTIME_FATAL'), code: null, signal: 'SIGKILL' });

    expect(signal).toMatchObject({ action: 'recover', count: 1 });
    expect(signal.fingerprint).not.toBe(exit.fingerprint);
  });

  test('shutdown signal cannot manufacture child failure receipts', () => {
    expect(shouldCaptureUnexpectedChildExit(false, false, true)).toBe(true);
    expect(shouldCaptureUnexpectedChildExit(true, false, true)).toBe(false);
    expect(shouldCaptureUnexpectedChildExit(false, true, true)).toBe(false);
    expect(shouldCaptureUnexpectedChildExit(false, false, false)).toBe(false);
  });

  test('selects a stable fatal code instead of a trailing stack frame', () => {
    const reason = selectChildFailureReason(
      ['Error: J_WATCHER_DRAIN_STALLED:idleMs=120000', '    at processTicksAndRejections (native:7:39)'],
      [],
      'MM_UNEXPECTED_EXIT',
      null,
    );
    expect(reason).toBe('Error: J_WATCHER_DRAIN_STALLED:idleMs=120000');
    expect(decideChildFailure({}, crash(reason)).reasonCode).toBe('J_WATCHER_DRAIN_STALLED');
  });

  test('ignores bootstrap WARN tails so SIGKILL keeps H2_UNEXPECTED_EXIT', () => {
    const reason = selectChildFailureReason(
      ['[WARN][mesh.hub] mesh.direct_peers.grace_expired {"graceMs":15000,"hub":"H2","peers":2}'],
      [],
      'H2_UNEXPECTED_EXIT code=null signal=SIGKILL',
      'SIGKILL',
    );
    expect(reason).toBe('H2_UNEXPECTED_EXIT code=null signal=SIGKILL');
    expect(decideChildFailure({}, crash(reason)).reasonCode).toBe('H2_UNEXPECTED_EXIT');
  });

  test('ordinary stdout before SIGKILL cannot replace the process exit cause', () => {
    const reason = selectChildFailureReason(
      [],
      ['📤 [JAdapter:rpc] submitTx type=batch entity=e1da'],
      'H1_UNEXPECTED_EXIT code=null signal=SIGKILL',
      'SIGKILL',
    );
    expect(reason).toBe('H1_UNEXPECTED_EXIT code=null signal=SIGKILL');
    expect(decideChildFailure({}, crash(reason)).reasonCode).toBe('H1_UNEXPECTED_EXIT');
  });

  test('classifies a structured truncated RPC response instead of its closing brace', () => {
    const reason = selectChildFailureReason(
      [
        '[network] WS_DIRECT_ERROR {',
        '[JAdapter:rpc] fatal watcher error; exiting: {',
        'message: "Unexpected end of JSON input",',
        '}',
      ],
      [],
      'H3_UNEXPECTED_EXIT',
      null,
    );
    expect(reason).toBe('message: "Unexpected end of JSON input",');
    expect(decideChildFailure({}, crash(reason)).reasonCode).toBe('RPC_RESPONSE_JSON_TRUNCATED');
  });

  test('classifies the parent cause before nested health failure codes', () => {
    const reason = 'HUB_BASELINE_STALLED hubs=H1 health={"failures":["MARKET_MAKER_CHILD_INACTIVE"]}';
    expect(decideChildFailure({}, crash(reason)).reasonCode).toBe('HUB_BASELINE_STALLED');
  });

  test('atomically preserves both historical and latest fatal diagnostics', () => {
    const root = mkdtempSync(join(tmpdir(), 'xln-child-failure-'));
    const receipt: ChildFailureReceipt = {
      schema: 'xln-child-failure-v1',
      recordedAt: '2026-07-18T12:00:00.000Z',
      role: 'hub',
      name: 'H2',
      pid: 42,
      code: 1,
      signal: null,
      reason: 'MESH_BOOTSTRAP_STALLED',
      reasonCode: 'MESH_BOOTSTRAP_STALLED',
      fingerprint: 'abc',
      identicalFailureCount: 1,
      action: 'fail-stop',
      backoffMs: 0,
      startedAt: 1,
      exitedAt: 2,
      reset: { inProgress: true },
      codeFingerprint: { gitHead: 'deadbeef' },
      lastHealth: { ok: false },
      lastInfo: null,
      recentStdout: ['before'],
      recentStderr: ['fatal'],
    };
    try {
      const paths = persistChildFailureReceipt(root, receipt, 'unit');
      expect(readFileSync(paths.receiptPath, 'utf8')).toBe(readFileSync(paths.latestPath, 'utf8'));
      expect(readdirSync(root).sort()).toEqual([
        '20260718T120000000Z-H2-unit.json', 'failure-counts.json', 'last-fatal.json',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('recoverable child receipt cannot overwrite the latest fatal diagnosis', () => {
    const root = mkdtempSync(join(tmpdir(), 'xln-child-failure-'));
    const base: ChildFailureReceipt = {
      schema: 'xln-child-failure-v1',
      recordedAt: '2026-07-18T12:00:00.000Z',
      role: 'hub',
      name: 'H1',
      pid: 42,
      code: 1,
      signal: null,
      reason: 'MESH_BOOTSTRAP_STALLED',
      reasonCode: 'MESH_BOOTSTRAP_STALLED',
      fingerprint: 'fatal',
      identicalFailureCount: 1,
      action: 'fail-stop',
      backoffMs: 0,
      startedAt: 1,
      exitedAt: 2,
      reset: { inProgress: true },
      codeFingerprint: { gitHead: 'deadbeef' },
      lastHealth: { ok: false },
      lastInfo: null,
      recentStdout: [],
      recentStderr: ['fatal'],
    };
    try {
      const fatal = persistChildFailureReceipt(root, base, 'fatal');
      const fatalPayload = readFileSync(fatal.latestPath, 'utf8');
      persistChildFailureReceipt(
        root,
        {
          ...base,
          recordedAt: '2026-07-18T12:00:01.000Z',
          role: 'market-maker',
          name: 'MM',
          reason: 'MARKET_MAKER_BOOTSTRAP_STALLED',
          reasonCode: 'MARKET_MAKER_BOOTSTRAP_STALLED',
          fingerprint: 'recover',
          action: 'recover',
          backoffMs: 2_000,
        },
        'recover',
      );

      expect(readFileSync(fatal.latestPath, 'utf8')).toBe(fatalPayload);
      expect(readdirSync(root).sort()).toEqual([
        '20260718T120000000Z-H1-fatal.json',
        '20260718T120001000Z-MM-recover.json',
        'failure-counts.json',
        'last-fatal.json',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('receipts of a crash loop', () => {
  const start = Date.parse('2026-07-18T12:00:00.000Z');
  const withRoot = (run: (root: string) => void): void => {
    const root = mkdtempSync(join(tmpdir(), 'xln-crash-loop-'));
    try {
      run(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  /** One start of the orchestrator: it knows only what the directory says, then sees its hub fail. */
  const failAfterStart = (root: string, reason: string, at: number, uniqueId: string) => {
    const observation = crash(reason);
    const decision = decideChildFailure(readChildFailureHistory(root), observation, at);
    persistChildFailureReceipt(root, {
      ...observation, schema: 'xln-child-failure-v1', recordedAt: new Date(at).toISOString(), pid: 42,
      reasonCode: decision.reasonCode, fingerprint: decision.fingerprint, identicalFailureCount: decision.count,
      action: decision.action, backoffMs: decision.backoffMs, startedAt: at, exitedAt: at, reset: null,
      codeFingerprint: null, lastHealth: null, lastInfo: null, recentStdout: [], recentStderr: [],
    }, uniqueId);
    return decision;
  };
  const receiptsOf = (root: string, suffix: string): string[] =>
    readdirSync(root).filter(name => name.endsWith(`${suffix}.json`)).sort();

  test('keep the first and the last 20 of each cause and the whole count', () => withRoot(root => {
    for (let index = 0; index < 100; index += 1) {
      failAfterStart(root, 'JOURNAL_HASH_MISMATCH', start + index * 1_000, `${index}-loop`);
    }
    const other = failAfterStart(root, 'MESH_PEER_TIMEOUT', start, 'other');
    const looped = decideChildFailure({}, crash('JOURNAL_HASH_MISMATCH'), start);

    expect(receiptsOf(root, '-loop').map(name => Number(name.split('-').at(-2)))).toEqual([
      0, ...Array.from({ length: 20 }, (_, index) => 80 + index),
    ]);
    expect(receiptsOf(root, '-other')).toHaveLength(1);
    const counts = JSON.parse(readFileSync(join(root, 'failure-counts.json'), 'utf8')) as Record<string, unknown>;
    expect(counts[looped.fingerprint]).toMatchObject({
      name: 'H2', reasonCode: 'JOURNAL_HASH_MISMATCH', count: 100, firstAt: start,
    });
    expect(counts[other.fingerprint]).toMatchObject({ count: 1 });
  }));

  test('the third equal failure in an hour stops, also when each came after a new start', () => withRoot(root => {
    const actions = [0, 1, 2].map(index =>
      failAfterStart(root, 'JOURNAL_HASH_MISMATCH', start + index * 60_000, String(index)).action);
    expect(actions).toEqual(['recover', 'recover', 'fail-stop']);
    expect(failAfterStart(root, 'JOURNAL_HASH_MISMATCH', start + 3 * 60 * 60_000, 'later').action).toBe('recover');
  }));

  type StoredCause = { count: number; receipts: { file: string | null; at: number }[] };
  const storedCauses = (root: string): StoredCause[] =>
    Object.values(JSON.parse(readFileSync(join(root, 'failure-counts.json'), 'utf8')) as Record<string, StoredCause>);
  const totalCount = (root: string): number => storedCauses(root).reduce((sum, { count }) => sum + count, 0);
  const numberOf = (name: string): number => Number(name.split('-').at(-2));

  test('stay bounded when each failure has another text, and lose no failure from the count', () => withRoot(root => {
    const stopping = 'connect refused on port 5';
    failAfterStart(root, stopping, start + 5_500, '5-again');
    for (let index = 0; index < 1_000; index += 1) {
      failAfterStart(root, `connect refused on port ${index}`, start + index * 1_000, `${index}-port`);
    }
    expect(receiptsOf(root, '-port').map(numberOf)).toEqual([
      0, ...Array.from({ length: 19 }, (_, index) => 981 + index),
    ]);
    expect(receiptsOf(root, '-again')).toEqual([]);
    expect(totalCount(root)).toBe(1_001);

    // Its receipts are gone, but two failures inside the hour still count towards the stop.
    expect(failAfterStart(root, stopping, start + 1_001_000, '5-third')).toMatchObject({ action: 'fail-stop', count: 3 });
    expect(receiptsOf(root, '-third')).toHaveLength(1);

    // After the hour no old cause can stop anything, so their counts are folded into one.
    failAfterStart(root, 'connect refused on port 7777', start + 3 * 60 * 60_000, '7777-late');
    expect(storedCauses(root)).toHaveLength(21);
    expect(totalCount(root)).toBe(1_003);
    expect(readdirSync(root)).toHaveLength(22);
  }));

  test('of an older version, which no counter names, are counted and bounded too', () => withRoot(root => {
    const nameOf = (index: number): string =>
      `${new Date(start + index * 1_000).toISOString().replaceAll(/[^0-9TZ]/g, '')}-H2-${index}-old.json`;
    for (let index = 0; index < 1_000; index += 1) writeFileSync(join(root, nameOf(index)), '{}');
    writeFileSync(join(root, 'last-fatal.json'), '{}');
    writeFileSync(join(root, 'notes.json'), '{}');
    for (const index of [0, 1]) {
      failAfterStart(root, 'JOURNAL_HASH_MISMATCH', start + (2_000 + index) * 1_000, `${index}-new`);
      expect(receiptsOf(root, '-old').map(numberOf)).toEqual([
        0, ...Array.from({ length: 20 }, (_, last) => 980 + last),
      ]);
      expect(totalCount(root)).toBe(1_001 + index);
    }
    expect(readdirSync(root)).toContain('last-fatal.json');
    expect(readdirSync(root)).toContain('notes.json');
  }));

  test('of more causes than the bound, written before there was one, go with the next failure', () => withRoot(root => {
    const causes = Array.from({ length: 1_000 }, (_, index) => {
      const file = `${new Date(start + index).toISOString().replaceAll(/[^0-9TZ]/g, '')}-H2-${index}-old.json`;
      writeFileSync(join(root, file), '{}');
      return [`cause-${index}`, {
        name: 'H2', reasonCode: `port ${index}`, count: 1, firstAt: start + index, receipts: [{ file, at: start + index }],
      }];
    });
    writeFileSync(join(root, 'failure-counts.json'), safeStringify(Object.fromEntries(causes)));
    failAfterStart(root, 'JOURNAL_HASH_MISMATCH', start + 2 * 60 * 60_000, 'new');
    expect(receiptsOf(root, '-old').map(numberOf)).toEqual([
      0, ...Array.from({ length: 18 }, (_, index) => 982 + index),
    ]);
    expect(storedCauses(root)).toHaveLength(21);
    expect(totalCount(root)).toBe(1_001);
  }));

  test('a damaged counter file hides no failure and holds up no start', () => withRoot(root => {
    writeFileSync(join(root, 'failure-counts.json'), '{');
    expect(readChildFailureHistory(root)).toEqual({});
    failAfterStart(root, 'JOURNAL_HASH_MISMATCH', start, 'after');
    expect(receiptsOf(root, '-after')).toHaveLength(1);
    expect(Object.values(readChildFailureHistory(root))).toEqual([[start]]);
  }));
});

test('native J lifecycle progress cannot replace the actual SIGKILL cause or hide a fatal', () => {
  // Captured from the native rebalance SIGKILL run; only the producer's level changed.
  const batch = '0xc718bfd43c58eb7d21ecf82598ca9354ed61b2a79a8a7578d1e5dd94b9280e0f';
  const progress = [
    `[INFO][runtime.jsubmit] RSCORE_J_BATCH_INTENT:batch=${batch}:nonce=1:generation=1`,
    `[INFO][runtime.jsubmit] RSCORE_J_RETRY_ADMITTED:batch=${batch}:nonce=1:generation=1:attempt=1`,
    `[INFO][runtime.jsubmit] RSCORE_J_RETRY_SKIPPED:pending-attempt:batch=${batch}`,
  ];
  expect(selectChildFailureReason([], progress, 'H1_UNEXPECTED_EXIT:SIGKILL', 'SIGKILL')).toBe(
    'H1_UNEXPECTED_EXIT:SIGKILL',
  );
  const fatal = 'RRS_RUNTIME_FATAL:J_SUBMIT_RECEIPT_MISMATCH';
  expect(selectChildFailureReason([fatal], progress, 'H1_UNEXPECTED_EXIT', null)).toBe(fatal);
  expect(selectChildFailureReason([], [...progress, fatal], 'H1_UNEXPECTED_EXIT', null)).toBe(fatal);
});

test('SIGKILL keeps one bounded recovery history despite changing stderr tails', () => {
  let history: ChildFailureHistory = {};
  const tails = ['GOSSIP_PROFILE_FETCH_NO_CLIENT', 'GOSSIP_PROFILE_MISS', 'SOME_PREVIOUS_ERROR'];
  for (const [index, code] of tails.entries()) {
    const reason = selectChildFailureReason(
      [`[network] ${code} {`],
      [],
      'H1_UNEXPECTED_EXIT code=null signal=SIGKILL',
      'SIGKILL',
    );
    expect(reason).toBe('H1_UNEXPECTED_EXIT code=null signal=SIGKILL');
    const decision = decideChildFailure(history, { ...crash(reason), code: null, signal: 'SIGKILL' });
    expect(decision.count).toBe(index + 1);
    expect(decision.action).toBe(index === 2 ? 'fail-stop' : 'recover');
    history = decision.counts;
  }
});
