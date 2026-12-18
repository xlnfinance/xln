import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { localTestLoadPercent, localUnitTestWorkerCount } from '../../../scripts/e2e/harness/local-test-port-lease';
import {
  assertEveryUnitTestFileRanOnce,
  discoverUnitTestFiles,
  slowestUnitTestFiles,
} from '../../../scripts/e2e/runners/unit-test-files';

const suite = (file: string, tests: number, seconds?: number): string =>
  `<testsuite name="${file}" file="${file}" tests="${tests}" assertions="1" failures="0"` +
  (seconds === undefined ? '' : ` time="${seconds}"`) +
  `><testsuite name="a describe block" file="${file}" line="3" tests="${tests}"></testsuite></testsuite>`;
const report = (...suites: string[]): string => `<testsuites name="bun test">${suites.join('')}</testsuites>`;

test('unit workers take one core each of the host load share, and at least one', () => {
  const workers = (cores: number, percent: string) =>
    localUnitTestWorkerCount(cores, localTestLoadPercent({ XLN_LOCAL_TEST_LOAD_PERCENT: percent }));
  expect(localUnitTestWorkerCount(8, localTestLoadPercent({}))).toBe(5);
  expect([1, 2, 7.5, 8, 16].map(cores => workers(cores, '100'))).toEqual([1, 2, 7, 8, 16]);
  expect([1, 8, 10].map(cores => workers(cores, '70'))).toEqual([1, 5, 7]);
});

test('discovery lists the test files of the targets and leaves out the ignored groups', () => {
  const root = mkdtempSync(join(tmpdir(), 'xln-unit-files-'));
  try {
    for (const file of [
      'core/__tests__/a.test.ts',
      'core/__tests__/deep/b.spec.tsx',
      'core/__tests__/deep/helper.ts',
      'core/__tests__/deep/own-process.test.ts',
      'core/__tests__/rscore/ts-worker/pool.test.ts',
      'core/__tests__/node_modules/dep/c.test.ts',
      'tests/unit/d_test.mjs',
      'elsewhere/e.test.ts',
    ]) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), '');
    }
    expect(
      discoverUnitTestFiles(root, ['core/__tests__', 'tests/unit'], ['**/deep/own-process.test.ts', '**/rscore/ts-worker/**']),
    ).toEqual(['core/__tests__/a.test.ts', 'core/__tests__/deep/b.spec.tsx', 'tests/unit/d_test.mjs']);
  } finally {
    rmSync(root, { recursive: true });
  }
});

test('a run that reports every discovered file once passes and counts its tests', () => {
  expect(assertEveryUnitTestFileRanOnce(['a.test.ts', 'b.test.ts'], report(suite('b.test.ts', 2), suite('a.test.ts', 5)))).toEqual({
    files: 2,
    tests: 7,
  });
});

test('a dropped, repeated or undiscovered file fails the run', () => {
  const discovered = ['a.test.ts', 'b.test.ts'];
  expect(() => assertEveryUnitTestFileRanOnce(discovered, report(suite('a.test.ts', 5)))).toThrow(
    'UNIT_TEST_FILE_SET_MISMATCH:discovered=2:ran=1:missing=b.test.ts:repeated=:unlisted=',
  );
  expect(() =>
    assertEveryUnitTestFileRanOnce(discovered, report(suite('a.test.ts', 5), suite('b.test.ts', 2), suite('a.test.ts', 5))),
  ).toThrow('UNIT_TEST_FILE_SET_MISMATCH:discovered=2:ran=2:missing=:repeated=a.test.ts:unlisted=');
  expect(() =>
    assertEveryUnitTestFileRanOnce(discovered, report(suite('a.test.ts', 5), suite('b.test.ts', 2), suite('c.test.ts', 1))),
  ).toThrow('UNIT_TEST_FILE_SET_MISMATCH:discovered=2:ran=3:missing=:repeated=:unlisted=c.test.ts');
  expect(() => assertEveryUnitTestFileRanOnce(discovered, '')).toThrow('missing=a.test.ts,b.test.ts');
});

test('slowest file summary ranks JUnit and beside-runner durations descending', () => {
  const xml = report(suite('fast.test.ts', 3, 0.25), suite('slow.test.ts', 7, 12.5), suite('mid.test.ts', 4, 2.0));
  expect(slowestUnitTestFiles(xml, [{ file: 'real-clock.test.ts', tests: 1, seconds: 42.1 }], 2)).toEqual([
    { file: 'real-clock.test.ts', tests: 1, seconds: 42.1 },
    { file: 'slow.test.ts', tests: 7, seconds: 12.5 },
  ]);
});
