import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

import {
  LOCAL_TEST_STACK_BASES,
  localTestHeavyLaneCount,
  localTestLaneCount,
  localTestLoadPercent,
  usableCores,
} from '../../../scripts/e2e/harness/local-test-port-lease';

// The share is passed explicitly so a host's own XLN_LOCAL_TEST_LOAD_PERCENT cannot move these vectors.
const lanes = (hostCores: number, ...cpuMax: string[]): number =>
  localTestLaneCount(usableCores(hostCores, cpuMax), localTestLoadPercent({}));

test('one full stack per two cores of 70 % of the host, between two lanes and the port pool', () => {
  expect(lanes(1)).toBe(2);
  expect(lanes(8)).toBe(2);
  expect(lanes(16)).toBe(5);
  expect(lanes(18)).toBe(6);
  expect(lanes(20)).toBe(7);
  expect(lanes(45)).toBe(15);
  expect(lanes(46)).toBe(LOCAL_TEST_STACK_BASES.length);
  expect(lanes(96)).toBe(LOCAL_TEST_STACK_BASES.length);
  for (let cores = 1; cores <= 96; cores += 1) {
    if (lanes(cores) > 2) expect(lanes(cores) * 2).toBeLessThanOrEqual(cores * 0.7);
  }
});

test('the load share is a validated host setting: 70 % by default, and an invalid value throws', () => {
  const percent = (value: string) => localTestLoadPercent({ XLN_LOCAL_TEST_LOAD_PERCENT: value });
  expect(localTestLoadPercent({})).toBe(70);
  expect(['10', '70', '100'].map(percent)).toEqual([10, 70, 100]);
  expect(localTestLaneCount(8, percent('100'))).toBe(4);
  expect(localTestLaneCount(8, percent('70'))).toBe(2);
  expect(localTestHeavyLaneCount(localTestLaneCount(8, percent('100')))).toBe(2);
  for (const invalid of ['', ' 70', '9', '101', '0', '-70', '70.5', '7e1', '0x46', '070', '70%', 'max']) {
    expect(() => percent(invalid), invalid).toThrow(`LOCAL_TEST_LOAD_PERCENT_INVALID:${invalid}`);
  }
});

test('market-maker stacks and cold resets take half the lanes, between one and four', () => {
  expect([1, 2, 3, 4, 6, 7, 8, 9, 16].map(localTestHeavyLaneCount)).toEqual([1, 1, 1, 2, 3, 3, 4, 4, 4]);
  expect(localTestHeavyLaneCount(lanes(18))).toBe(3);
});

test('a cgroup CPU quota below the host count sizes the lanes', () => {
  expect(usableCores(8, ['750000 100000\n'])).toBe(7.5);
  expect(lanes(16, '1150000 100000\n')).toBe(4);
  expect(lanes(16, 'max 100000\n')).toBe(5);
  expect(lanes(64, 'max 100000\n', '1600000 100000\n', '2400000 100000\n')).toBe(5);
  expect(lanes(16, '6400000 100000\n')).toBe(5);
});

test('the full browser suite takes its lane count from the host', () => {
  const full = (JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> }).scripts[
    'test:e2e:full'
  ]!;
  for (const flag of ['--shards', '--max-mm-concurrency', '--max-reset-concurrency']) expect(full).not.toContain(flag);
  const runner = readFileSync('core/scripts/e2e/runners/run-e2e-parallel-isolated.ts', 'utf8');
  expect(runner).toContain("getFlag('shards') || String(localTestLaneCount(readUsableCores()))");
  expect(runner).toContain('const heavyLanes = String(localTestHeavyLaneCount(shardsRaw));');
  expect(runner).toContain("getFlag('max-mm-concurrency') || heavyLanes");
  expect(runner).toContain("getFlag('max-reset-concurrency') || heavyLanes");
});
