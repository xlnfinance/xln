import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { isTestFile, nativeProcessSuites, unitRoots } from './unit-test-files';

export const workerDirectory = 'core/__tests__/rscore/ts-worker';
export const storageStress = 'core/__tests__/storage/operations/storage-hub-10k-checkpoint-rollover.test.ts';
const webArtifacts = 'scripts/deployment/web-artifacts.test.ts';

// The remaining BrainVault suites require native engines or high-memory hosts.
const portableVault = ['brainvault/tests/historical.test.ts', 'brainvault/tests/progress.test.ts'];
const runtimeStands = new Map([
  ['core/__tests__/development/dev/dev-anvil-shutdown.test.ts', 180_000],
  ['core/__tests__/operations/hlt/sovereign-runtime-host.test.ts', 180_000],
  // Five crash cases retain their individual 60-second test deadlines.
  ['core/__tests__/storage/durability/lending-real-crash-recovery.test.ts', 300_000],
]);

// Deliberate assignments outside the ordinary Bun suite. Keep paths narrow so a
// new package under tools, scripts or tests cannot disappear from both plans.
const otherSuites = [
  '.archive/', 'lab/debates/', // historical sources and the independent lab package
  'brainvault/tests/', // package-specific engines, except the portable CI pair above
  'custody/', 'proofs/', // custody checks and proof tools
  'jurisdictions/test/', // contract runners
  'tests/release-integrity/', 'tests/rscore/', // release checks and Rust differential tests
  'ui/src/', // wallet unit job, with its own configuration
  'frontend/tests/', 'tests/e2e/', 'tests/sites/', 'ui/browser-tests/', 'ui/tests/', // browser suites
];

export const assignedUnitFiles = (files: readonly string[], tsFirst: boolean): string[] => {
  const unassigned: string[] = [];
  const tests: string[] = [];
  for (const file of files) {
    if (!isTestFile(file)) continue;
    if (unitRoots.some(root => file.startsWith(root + '/'))) {
      // The release job tests the installed artifacts after it builds them.
      if (file === webArtifacts || (tsFirst && nativeProcessSuites.includes(file))) continue;
      tests.push(file);
    } else if (!otherSuites.some(prefix => file.startsWith(prefix)) && !/^tests\/e2e-[^/]+\.spec\.ts$/.test(file)) {
      unassigned.push(file);
    }
  }
  if (unassigned.length) throw new Error('UNIT_TEST_ROOT_UNASSIGNED:' + unassigned.sort().join(','));
  return tests.sort();
};

/** Ask Git independently of the configured roots, including new local source files. */
export const unitTestManifest = (root: string, tsFirst: boolean): string[] => {
  const files = execFileSync('git', [
    'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--',
    '*.test.*', '*_test.*', '*.spec.*', '*_spec.*',
  ], { cwd: root, encoding: 'utf8' }).split('\0').filter(file => file && existsSync(resolve(root, file)));
  const listed = new Set(files);
  for (const file of [...nativeProcessSuites, ...runtimeStands.keys(), ...portableVault, storageStress, webArtifacts]) {
    if (!listed.has(file)) throw new Error('UNIT_TEST_ASSIGNMENT_MISSING:' + file);
  }
  return assignedUnitFiles(files, tsFirst);
};

export type UnitGroup = { label: string; files: string[]; standMs?: number };

/** CI includes the storage stress suite (a separate local command) and two portable vault tests. */
export const planUnitShard = (root: string, shard: number, shards: number): UnitGroup[] => {
  if (!Number.isInteger(shard) || !Number.isInteger(shards) || shard < 1 || shard > shards) {
    throw new Error('UNIT_TEST_SHARD_INVALID:' + shard + '/' + shards);
  }
  const byDirectory = new Map<string, string[]>();
  for (const file of unitTestManifest(root, true)) {
    if (runtimeStands.has(file)) continue;
    const directory = unitRoots.find(dir => file.startsWith(dir + '/'))!;
    const label = file.startsWith(workerDirectory + '/') ? workerDirectory
      : directory === 'core/__tests__' && file.split('/').length > 3 ? file.split('/').slice(0, 3).join('/')
      : directory;
    const bucket = byDirectory.get(label) ?? [];
    bucket.push(file);
    byDirectory.set(label, bucket);
  }
  const groups: UnitGroup[] = [...byDirectory].map(([label, files]) => ({ label, files }));
  groups.push({ label: 'brainvault/tests (portable)', files: portableVault });
  for (const [file, standMs] of runtimeStands) groups.push({ label: file, files: [file], standMs });
  const selected = groups.filter((_, index) => index % shards === shard - 1);
  if (!selected.length) throw new Error('UNIT_TEST_SHARD_EMPTY:' + shard);
  return selected;
};
