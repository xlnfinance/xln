import { Glob } from 'bun';
import { resolve } from 'node:path';

/** The file names Bun's test runner treats as tests when it scans a directory. */
const TEST_FILE_GLOB = new Glob('**/*{.test,_test,.spec,_spec}.{ts,tsx,js,jsx,mjs,cjs,mts,cts}');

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

/** Tests per file from Bun's JUnit report: one entry for every time a file was run. */
const reportedUnitTestFiles = (junitXml: string): Array<{ file: string; tests: number }> =>
  // Bun writes one suite named after the file per run of that file; `describe` suites carry their own name.
  Array.from(junitXml.matchAll(/<testsuite name="([^"]+)" file="\1" tests="(\d+)"/g), match => ({
    file: match[1]!,
    tests: Number(match[2]),
  }));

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
