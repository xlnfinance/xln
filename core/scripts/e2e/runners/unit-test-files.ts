import { Glob } from 'bun';
import { resolve } from 'node:path';

// All unit roots are shared. CI divides core into one process per first-level directory.
export const unitRoots = [
  'core/__tests__', 'tests/unit', 'tests/frontend', 'native/__tests__', 'cli/__tests__', 'packages/sdk',
  'scripts/deployment', 'scripts/verification', 'tools/agentic-dashboard', 'tools/xlnc', 'tools/checks',
  'brainvault/site', 'frontend/src/lib/wallet-shells', 'ui/tools',
];

// Wire and queue tests in this directory still run in the TypeScript pass.
export const nativeProcessSuites = [
  'ack-proposal-nonce-differential', 'offline-account-import', 'process-client',
  'refused-frame', 'resident-entity', 'trusted-hold',
].map(name => 'core/__tests__/rscore/process/' + name + '.test.ts');

/** The file names Bun's test runner treats as tests when it scans a directory. */
const TEST_FILE_GLOB = new Glob('**/*{.test,_test,.spec,_spec}.{ts,tsx,js,jsx,mjs,cjs,mts,cts}');
export const isTestFile = (file: string): boolean => TEST_FILE_GLOB.match(file);

/** Test files under the targets, as root-relative paths, minus the ignore patterns the run passes to Bun. */
export const discoverUnitTestFiles = (
  root: string,
  targets: readonly string[],
  ignorePatterns: readonly string[],
): string[] => {
  const ignored = ignorePatterns.map(pattern => new Glob(pattern));
  return targets
    .flatMap(target => Array.from(TEST_FILE_GLOB.scanSync({ cwd: resolve(root, target) }), file => `${target}/${file}`))
    .filter(file => !file.includes('/node_modules/') && !ignored.some(glob => glob.match(file)))
    .sort();
};

export interface UnitTestFileReport {
  file: string;
  tests: number;
  seconds: number;
}

/** Tests and wall time per file from Bun's JUnit report: one entry for every time a file was run. */
export const reportedUnitTestFiles = (junitXml: string): UnitTestFileReport[] =>
  // Bun writes one suite named after the file per run of that file; `describe` suites carry their own name.
  Array.from(junitXml.matchAll(/<testsuite\s+([^>]+)>/g), match => {
    const attrs = match[1]!;
    const name = attrs.match(/\bname="([^"]+)"/)?.[1];
    const file = attrs.match(/\bfile="([^"]+)"/)?.[1];
    const tests = attrs.match(/\btests="(\d+)"/)?.[1];
    if (!name || !file || name !== file || tests === undefined) return null;
    const time = Number(attrs.match(/\btime="([0-9.eE+-]+)"/)?.[1] ?? '0');
    return { file: file.replace(/^\.\//, ''), tests: Number(tests), seconds: Number.isFinite(time) ? time : 0 };
  }).filter((entry): entry is UnitTestFileReport => entry !== null);

/** Top N slowest files combining JUnit file entries with optional beside-runner wall timings. */
export const slowestUnitTestFiles = (
  junitXml: string,
  extra: readonly UnitTestFileReport[] = [],
  limit = 10,
): UnitTestFileReport[] =>
  [...reportedUnitTestFiles(junitXml), ...extra]
    .sort((left, right) => right.seconds - left.seconds || left.file.localeCompare(right.file))
    .slice(0, limit);

/**
 * Invariant: parallel workers run every discovered file exactly once. A file that a worker
 * dropped, ran twice, or that discovery did not list fails the stage instead of shrinking it.
 */
export const assertEveryUnitTestFileRanOnce = (
  discovered: readonly string[],
  junitXml: string,
): { files: number; tests: number } => {
  const reported = reportedUnitTestFiles(junitXml);
  const runs = new Map<string, number>();
  for (const { file } of reported) runs.set(file, (runs.get(file) ?? 0) + 1);
  const expected = new Set(discovered);
  const missing = discovered.filter(file => !runs.has(file));
  const repeated = Array.from(runs).filter(([, count]) => count > 1).map(([file]) => file);
  const unlisted = Array.from(runs.keys()).filter(file => !expected.has(file));
  if (missing.length + repeated.length + unlisted.length > 0) {
    throw new Error(
      `UNIT_TEST_FILE_SET_MISMATCH:discovered=${discovered.length}:ran=${runs.size}:` +
        `missing=${missing.join(',')}:repeated=${repeated.join(',')}:unlisted=${unlisted.join(',')}`,
    );
  }
  return { files: runs.size, tests: reported.reduce((sum, { tests }) => sum + tests, 0) };
};
