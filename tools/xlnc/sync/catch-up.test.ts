import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toQuantity } from 'ethers';
import { isTransientRpcError, loadCall, loadCount, rpcWithFailover } from './load';
import { saveMarker } from './catch-up';
import { BLOCK_PERIOD_SECONDS, fullNodeArgs, GAS_LIMIT, OBSERVER, XLNC } from '../network';
import {
  anchorFields,
  checkFull,
  checkOffline,
  checkStopped,
  coverage,
  DAY_BLOCKS,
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
const slotMs = BLOCK_PERIOD_SECONDS * 1000;
const marker = { head: fixture, startedMs: now - 600_000, stoppedMs: now, fingerprint: '0x' + 'c'.repeat(64) };
const old = readAnchor(marker);
const cycle = { ...head, number: head.number + 2860, timestamp: head.timestamp + 85_800 };
const day = { ...head, number: head.number + DAY_BLOCKS, timestamp: head.timestamp + 86_400 };

describe('XLNC synthetic catch-up invariants', () => {
  test('three distinct pinned votes survive one dissent', () => {
    const votes = ['A', 'B', 'C'].map(signer => ({ signer, head }));
    const tip = votedHead([...votes, { signer: 'D', head: cycle }], now);
    expect(tip.matchingRpcValidators).toEqual(['A', 'B', 'C']);
    expect(header(anchorFields(tip))).toEqual(head);
    expect(() => votedHead([...votes, { signer: 'a', head }], now)).toThrow('DUPLICATE_VOTE');
    expect(() => votedHead(votes.slice(0, 2), now)).toThrow('NO_COMMON_HEAD');
    expect(votedHead(votes, now + 2 * slotMs).number).toBe(head.number);
    expect(() => votedHead(votes, now + 2 * slotMs + 1)).toThrow('STALE_OR_FUTURE_HEAD');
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

  test('cycle requires the next daily slot, 23h50 offline and 2860 historic blocks', () => {
    const next = now + 85_800_000;
    expect(checkOffline('cycle', old, cycle, next)).toEqual({ offlineMs: 85_800_000, backlog: 2860 });
    expect(() => checkOffline('cycle', old, cycle, next - 1)).toThrow('SHORT_OFFLINE');
    expect(() => checkOffline('cycle', { ...old, startedMs: now - 1000 }, cycle, next)).toThrow('SHORT_OFFLINE');
    expect(() => checkOffline('cycle', old, { ...cycle, number: cycle.number - 1 }, next)).toThrow('SHORT_BACKLOG');
    expect(() => checkOffline('cycle', old, { ...cycle, timestamp: cycle.timestamp - 1 }, next)).toThrow(
      'SHORT_CHAIN_TIME',
    );
  });

  test('a shutdown across a slot boundary cannot overstate the backlog by one', () => {
    const slow = readAnchor({ ...marker, startedMs: now, stoppedMs: now + slotMs - 1000 });
    expect(slow.latestPossibleHeight).toBe(2);
    expect(() =>
      checkOffline(
        'smoke',
        slow,
        { ...head, number: 2, timestamp: head.timestamp + BLOCK_PERIOD_SECONDS },
        now + slotMs,
      ),
    ).toThrow('NO_COLD_BLOCK');
    expect(
      checkOffline(
        'smoke',
        slow,
        { ...head, number: 3, timestamp: head.timestamp + 2 * BLOCK_PERIOD_SECONDS },
        now + 2 * slotMs,
      ).backlog,
    ).toBe(1);
    expect(() => checkOffline('day', slow, day, now + 86_400_000 + slotMs)).toThrow('SHORT_BACKLOG');
  });

  test('day is a separate 2880-block stress case and rejects short coverage', () => {
    const next = now + 86_400_000;
    expect(checkOffline('day', old, day, next)).toEqual({ offlineMs: 86_400_000, backlog: 2880 });
    expect(() => checkOffline('day', old, day, next - 1)).toThrow('SHORT_OFFLINE');
    expect(() => checkOffline('day', old, { ...day, number: day.number - 1 }, next)).toThrow('SHORT_BACKLOG');
    expect(() => checkOffline('day', old, { ...day, timestamp: day.timestamp - 1 }, next)).toThrow('SHORT_CHAIN_TIME');
    expect(() => readAnchor({ ...marker, startedMs: now - 600_001 })).toThrow('BAD_ANCHOR_WINDOW');
    expect(() => readAnchor({ ...marker, fingerprint: null })).toThrow('HASH');
  });

  test('extra waiting cannot conceal a missed slot at the fixed target', () => {
    const votes = ['A', 'B', 'C'].map(signer => ({ signer, head: day }));
    const late = { ...day, timestamp: day.timestamp + BLOCK_PERIOD_SECONDS };
    expect(dayInterval(head, votedBlock(votes))).toEqual({ seconds: 86400, onSchedule: true });
    expect(dayInterval(head, late)).toEqual({ seconds: 86430, onSchedule: false });
    expect(() => votedBlock([...votes.slice(0, 2), { signer: 'C', head: late }])).toThrow('NO_COMMON_HEAD');
    expect(() => dayInterval(head, { ...late, number: late.number + 1 })).toThrow('BAD_DAY_TARGET');
    expect(() => dayInterval(head, { ...day, timestamp: day.timestamp - 1 })).toThrow('SHORT_CHAIN_TIME');
  });

  test('a smoke run, sparse blocks or an ordinary daily cycle cannot certify a day at the gas target', () => {
    const full = { blocks: DAY_BLOCKS, emptyBlocks: 0, meanGasUsedRatio: 0.5 };
    expect(coverage('anchor', undefined).dailyWindow).toBe(false);
    expect(coverage('smoke', full).dailyWindow).toBe(false);
    expect(coverage('cycle', full)).toEqual({ dailyWindow: true, fullDay: false, targetGasDay: false });
    expect(coverage('day', { ...full, blocks: DAY_BLOCKS - 1 }).targetGasDay).toBe(false);
    expect(coverage('day', { ...full, emptyBlocks: 1 }).targetGasDay).toBe(false);
    expect(coverage('day', { ...full, meanGasUsedRatio: 0.499 }).targetGasDay).toBe(false);
    expect(coverage('day', full).targetGasDay).toBe(true);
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
    const args = fullNodeArgs(XLNC, '/tmp/xlnc-fixture', OBSERVER);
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
  expect(loadCount('3000')).toBe(3000);
  for (const input of [undefined, '', '-1', '0', '01', '1.2', '3e2', '3001', '10000'])
    expect(() => loadCount(input)).toThrow('LOAD_BLOCKS_OUT_OF_RANGE');
});

test('the load call is sized to exactly the gas target or the gas limit', () => {
  const gas = (rounds: number, zeroBytes: number) => 21000 + 3 + 1399 + 2 + rounds * (66 + 6 * 375) + 4 * zeroBytes;
  expect(gas(2149, 128)).toBe(5_000_000);
  expect(gas(4308, 67)).toBe(10_000_000);
  expect(loadCall(5_000_000)).toMatchObject({ code: '0x6108655b612ee05f205f5260019003806003575000', data: '0x' + '00'.repeat(128) });
  expect(loadCall(10_000_000)).toMatchObject({ code: '0x6110d45b612ee05f205f5260019003806003575000', data: '0x' + '00'.repeat(67) });
  expect(() => loadCall(5_000_001)).toThrow('LOAD_GAS_NOT_EXACT');
});

test('transient RPC errors fail over round-robin across validators with bounded exponential backoff', async () => {
  const seen: number[] = [];
  const waits: number[] = [];
  const refused = () => Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:19451'), { code: 'ECONNREFUSED' });
  const reset = () => new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
  const timedOut = () => new DOMException('aborted', 'TimeoutError');
  const errors = [refused(), reset(), timedOut(), refused(), refused()];

  expect(isTransientRpcError(refused())).toBe(true);
  expect(isTransientRpcError(reset())).toBe(true);
  expect(isTransientRpcError(timedOut())).toBe(true);
  expect(isTransientRpcError(new Error('XLNC_RPC_eth_getBlockByNumber_19451'))).toBe(false);

  const result = await rpcWithFailover('eth_blockNumber', [], {
    ports: [19451, 19452, 19453, 19454],
    call: async port => {
      seen.push(port);
      const err = errors.shift();
      if (err) throw err;
      return '0x10';
    },
    sleep: async ms => {
      waits.push(ms);
    },
  });
  expect(result).toBe('0x10');
  expect(seen).toEqual([19451, 19452, 19453, 19454, 19451, 19452]);
  expect(waits).toEqual([500, 1000, 2000, 4000, 8000]);

  const fatalWaits: number[] = [];
  await expect(
    rpcWithFailover('eth_blockNumber', [], {
      ports: [19451, 19452],
      call: async () => {
        throw new Error('XLNC_RPC_eth_blockNumber_19451');
      },
      sleep: async ms => {
        fatalWaits.push(ms);
      },
    }),
  ).rejects.toThrow('XLNC_RPC_eth_blockNumber_19451');
  expect(fatalWaits).toEqual([]);

  const exhaustedPorts: number[] = [];
  await expect(
    rpcWithFailover('eth_blockNumber', [], {
      ports: [19451, 19452, 19453, 19454],
      maxRetries: 2,
      call: async port => {
        exhaustedPorts.push(port);
        throw refused();
      },
      sleep: async () => {},
    }),
  ).rejects.toThrow('ECONNREFUSED');
  expect(exhaustedPorts).toEqual([19451, 19452, 19453]);
});
