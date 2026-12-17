import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toQuantity } from 'ethers';
import { loadCount } from './load';
import { saveMarker } from './catch-up';
import { fullNodeArgs, GAS_LIMIT, OBSERVER } from '../network';
import {
  anchorFields,
  checkFull,
  checkOffline,
  checkStopped,
  coverage,
  dayInterval,
  header,
  readAnchor,
  same,
  votedBlock,
  votedHead,
} from './catch-up-proof';

const fixture = {
  number: '0x1',
  timestamp: '0x100000',
  hash: '0x' + 'a'.repeat(64),
  stateRoot: '0x' + 'b'.repeat(64),
  gasUsed: '0x0',
  gasLimit: toQuantity(GAS_LIMIT),
};
const head = header(fixture);
const now = head.timestamp * 1000;
const marker = { head: fixture, startedMs: now - 600_000, stoppedMs: now, fingerprint: '0x' + 'c'.repeat(64) };
const old = readAnchor(marker);
const cycle = { ...head, number: 7151, timestamp: head.timestamp + 85_800 };
const day = { ...head, number: 7201, timestamp: head.timestamp + 86_400 };

describe('XLNC synthetic catch-up invariants', () => {
  test('three distinct pinned votes survive one dissent', () => {
    const votes = ['A', 'B', 'C'].map(signer => ({ signer, head }));
    const tip = votedHead([...votes, { signer: 'D', head: cycle }], now);
    expect(tip.matchingRpcValidators).toEqual(['A', 'B', 'C']);
    expect(header(anchorFields(tip))).toEqual(head);
    expect(() => votedHead([...votes, { signer: 'a', head }], now)).toThrow('DUPLICATE_VOTE');
    expect(() => votedHead(votes.slice(0, 2), now)).toThrow('NO_COMMON_HEAD');
    expect(() => votedHead(votes, now + 24001)).toThrow('STALE_OR_FUTURE_HEAD');
    expect(() => votedHead(votes, now - 1)).toThrow('STALE_OR_FUTURE_HEAD');
  });

  test('height alone cannot admit a fork or inconsistent state root', () => {
    const variants = [
      { number: 2 },
      { hash: head.stateRoot },
      { stateRoot: head.hash },
      { timestamp: 0 },
      { gasUsed: 4 },
    ];
    for (const change of variants) {
      const fork = { ...head, ...change };
      expect(same(head, fork)).toBe(false);
      const split = ['A', 'B', 'C', 'D'].map((signer, i) => ({ signer, head: i < 2 ? head : fork }));
      expect(() => votedHead(split, now)).toThrow('NO_COMMON_HEAD');
    }
  });

  test('invalid digests, unsafe heights and gas outside the profile are rejected', () => {
    for (const invalid of [
      { number: '0x01' },
      { number: '0x20000000000000' },
      { timestamp: -1 },
      { hash: '0x1234' },
      { stateRoot: '0x' + '0'.repeat(64) },
      { gasLimit: '0x1' },
      { gasUsed: toQuantity(GAS_LIMIT + 1) },
    ])
      expect(() => header({ ...fixture, ...invalid })).toThrow();
  });

  test('cycle requires the next daily slot, 23h50 offline and 7150 historic blocks', () => {
    const next = now + 85_800_000;
    expect(checkOffline('cycle', old, cycle, next)).toEqual({ offlineMs: 85_800_000, backlog: 7150 });
    expect(() => checkOffline('cycle', old, cycle, next - 1)).toThrow('SHORT_OFFLINE');
    expect(() => checkOffline('cycle', { ...old, startedMs: now - 1000 }, cycle, next)).toThrow('SHORT_OFFLINE');
    expect(() => checkOffline('cycle', old, { ...cycle, number: 7150 }, next)).toThrow('SHORT_BACKLOG');
    expect(() => checkOffline('cycle', old, { ...cycle, timestamp: cycle.timestamp - 1 }, next)).toThrow(
      'SHORT_CHAIN_TIME',
    );
  });

  test('a shutdown across a slot boundary cannot overstate the backlog by one', () => {
    const slow = readAnchor({ ...marker, startedMs: now, stoppedMs: now + 11_000 });
    expect(slow.latestPossibleHeight).toBe(2);
    expect(() =>
      checkOffline('smoke', slow, { ...head, number: 2, timestamp: head.timestamp + 12 }, now + 13_000),
    ).toThrow('NO_COLD_BLOCK');
    expect(
      checkOffline('smoke', slow, { ...head, number: 3, timestamp: head.timestamp + 24 }, now + 24_000).backlog,
    ).toBe(1);
    expect(() => checkOffline('day', slow, day, now + 86_412_000)).toThrow('SHORT_BACKLOG');
  });

  test('day is a separate 7200-block stress case and rejects short coverage', () => {
    const next = now + 86_400_000;
    expect(checkOffline('day', old, day, next)).toEqual({ offlineMs: 86_400_000, backlog: 7200 });
    expect(() => checkOffline('day', old, day, next - 1)).toThrow('SHORT_OFFLINE');
    expect(() => checkOffline('day', old, { ...day, number: day.number - 1 }, next)).toThrow('SHORT_BACKLOG');
    expect(() => checkOffline('day', old, { ...day, timestamp: day.timestamp - 1 }, next)).toThrow('SHORT_CHAIN_TIME');
    expect(() => readAnchor({ ...marker, startedMs: now - 600_001 })).toThrow('BAD_ANCHOR_WINDOW');
    expect(() => readAnchor({ ...marker, fingerprint: null })).toThrow('HASH');
  });

  test('extra waiting cannot conceal a missed slot at the fixed target', () => {
    const votes = ['A', 'B', 'C'].map(signer => ({ signer, head: day }));
    const late = { ...day, timestamp: day.timestamp + 12 };
    expect(dayInterval(head, votedBlock(votes))).toEqual({ seconds: 86400, onSchedule: true });
    expect(dayInterval(head, late)).toEqual({ seconds: 86412, onSchedule: false });
    expect(() => votedBlock([...votes.slice(0, 2), { signer: 'C', head: late }])).toThrow('NO_COMMON_HEAD');
    expect(() => dayInterval(head, { ...late, number: late.number + 1 })).toThrow('BAD_DAY_TARGET');
    expect(() => dayInterval(head, { ...day, timestamp: day.timestamp - 1 })).toThrow('SHORT_CHAIN_TIME');
  });

  test('a smoke run, sparse blocks or an ordinary daily cycle cannot certify a full gas day', () => {
    const full = { blocks: 7200, emptyBlocks: 0, meanGasUsedRatio: 1 };
    expect(coverage('anchor', undefined).dailyWindow).toBe(false);
    expect(coverage('smoke', full).dailyWindow).toBe(false);
    expect(coverage('cycle', full)).toEqual({ dailyWindow: true, fullDay: false, fullGasDay: false });
    expect(coverage('day', { ...full, blocks: 7199 }).fullGasDay).toBe(false);
    expect(coverage('day', { ...full, emptyBlocks: 1 }).fullGasDay).toBe(false);
    expect(coverage('day', { ...full, meanGasUsedRatio: 0.99 }).fullGasDay).toBe(false);
    expect(coverage('day', full).fullGasDay).toBe(true);
  });

  test('a marker cannot advance on timeout, invalid input or a smoke restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'xlnc-marker-'));
    const path = join(dir, 'catch-up.json');
    try {
      const start = performance.now() - 1;
      saveMarker(path, 'anchor', marker, start);
      const original = readFileSync(path, 'utf8');
      const next = { ...marker, fingerprint: '0x' + 'd'.repeat(64) };
      expect(() => saveMarker(path, 'day', next, start - 600_000)).toThrow('WINDOW_EXCEEDED');
      expect(readFileSync(path, 'utf8')).toBe(original);
      expect(() => saveMarker(path, 'cycle', { ...next, fingerprint: 'bad' }, start)).toThrow('HASH');
      expect(readFileSync(path, 'utf8')).toBe(original);
      saveMarker(path, 'smoke', next, start);
      expect(readFileSync(path, 'utf8')).toBe(original);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  test('only one explicit FULL sync mode may be launched', () => {
    const args = fullNodeArgs('/tmp/xlnc-fixture', OBSERVER);
    checkFull(args);
    for (const other of ['SNAP', 'LIGHT', 'CHECKPOINT', 'FAST']) {
      expect(() => checkFull([...args, '--sync-mode=' + other])).toThrow('FULL_ONLY');
    }
    expect(() => checkFull([...args, '--data-storage-format=BONSAI'])).toThrow('FOREST_ONLY');
    expect(() => checkFull(args.filter(arg => !arg.startsWith('--sync-mode')))).toThrow('FULL_ONLY');
  });

  test('startup and clean shutdown count against the 600-second deadline', () => {
    checkStopped(600_000, 0, null);
    checkStopped(590_000, 143, null);
    expect(() => checkStopped(600_001, 0, null)).toThrow('WINDOW_EXCEEDED');
    expect(() => checkStopped(200, 143, 'SIGTERM')).toThrow('OBSERVER_SHUTDOWN');
    expect(() => checkStopped(200, 137, 'SIGKILL')).toThrow('OBSERVER_SHUTDOWN');
    expect(() => checkStopped(200, 1, null)).toThrow('OBSERVER_SHUTDOWN');
  });
});

test('a load run requires an explicit bounded block count', () => {
  expect(loadCount('1')).toBe(1);
  expect(loadCount('7400')).toBe(7400);
  for (const input of [undefined, '', '-1', '0', '01', '1.2', '3e2', '7401', '10000'])
    expect(() => loadCount(input)).toThrow('LOAD_BLOCKS_1_TO_7400');
});
