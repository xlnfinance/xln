import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

import {
  LOCAL_TEST_STACK_BASES,
  localTestLaneCount,
  usableCores,
} from '../../../scripts/e2e/harness/local-test-port-lease';

const lanes = (hostCores: number, ...cpuMax: string[]): number => localTestLaneCount(usableCores(hostCores, cpuMax));

test('one full stack per two usable cores, between two lanes and the port pool', () => {
  expect(lanes(1)).toBe(2);
  expect(lanes(4)).toBe(2);
  expect(lanes(8)).toBe(4);
  expect(lanes(16)).toBe(8);
  expect(lanes(32)).toBe(LOCAL_TEST_STACK_BASES.length);
  expect(lanes(96)).toBe(LOCAL_TEST_STACK_BASES.length);
});

test('a cgroup CPU quota below the host count sizes the lanes', () => {
  expect(usableCores(8, ['750000 100000\n'])).toBe(7.5);
  expect(lanes(8, '750000 100000\n')).toBe(3);
  expect(lanes(8, 'max 100000\n')).toBe(4);
  expect(lanes(64, 'max 100000\n', '1600000 100000\n', '2400000 100000\n')).toBe(8);
  expect(lanes(8, '6400000 100000\n')).toBe(4);
});

test('the full browser suite takes its lane count from the host', () => {
  const full = (JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> }).scripts[
    'test:e2e:full'
  ]!;
  expect(full).not.toContain('--shards');
  const runner = readFileSync('core/scripts/e2e/runners/run-e2e-parallel-isolated.ts', 'utf8');
  expect(runner).toContain("getFlag('shards') || String(localTestLaneCount(readUsableCores()))");
});
