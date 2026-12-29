/** Runs every compiled Rust test target concurrently, then runs doctests. */

import { mkdtempSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { basename, join } from 'node:path';

const ROOT = import.meta.dir + '/../..';
const MANIFEST = ROOT + '/rscore/Cargo.toml';
// Test binaries are internally small but collectively allocation-heavy. Using
// every host CPU here competes with the sibling source gates and makes the
// mandatory 30-second check slower and flaky on high-core hosts.
const concurrency = Math.max(1, Math.min(8, availableParallelism()));
const threadsPerBinary = Math.max(1, Math.min(4, availableParallelism()));
const active = new Set<ReturnType<typeof Bun.spawn>>();

const stopChildren = (): void => {
  for (const child of active) child.kill('SIGTERM');
};

process.on('SIGINT', stopChildren);
process.on('SIGTERM', stopChildren);

const compile = Bun.spawnSync([
  'cargo', 'test', '--manifest-path', MANIFEST, '--workspace', '--all-features',
  '--no-run', '--message-format=json',
], { cwd: ROOT, stdout: 'pipe', stderr: 'inherit' });
if (compile.exitCode !== 0) process.exit(compile.exitCode);

const executables = [...new Set(
  compile.stdout.toString().trim().split('\n').flatMap(line => {
    try {
      const message = JSON.parse(line) as {
        reason?: string;
        profile?: { test?: boolean };
        executable?: string | null;
      };
      return message.reason === 'compiler-artifact' && message.profile?.test && message.executable
        ? [message.executable]
        : [];
    } catch {
      return [];
    }
  }),
)];
if (executables.length === 0) throw new Error('RSCORE_TEST_EXECUTABLES_MISSING');

// Tests name their stores by process id. Ids come round again, and a store that another run left behind would be opened as a new one,
// so each run has an empty folder of its own.
const scratch = mkdtempSync(join(tmpdir(), 'xln-rscore-run-'));

type Failure = Readonly<{ executable: string; exitCode: number; output: string }>;
const failures: Failure[] = [];
let nextIndex = 0;

const runLane = async (): Promise<void> => {
  // Report all failing targets in one run, independent of lane scheduling.
  while (nextIndex < executables.length) {
    const executable = executables[nextIndex++];
    if (!executable) break;
    const startedAt = performance.now();
    console.log(`RSCORE_TEST_START:${basename(executable)}`);
    const child = Bun.spawn([executable, `--test-threads=${String(threadsPerBinary)}`], {
      cwd: ROOT,
      env: { ...process.env, TMPDIR: scratch },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    active.add(child);
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    active.delete(child);
    const summary = stdout.split('\n').find(line => line.startsWith('test result:'));
    console.log(
      `RSCORE_TEST_DONE:${basename(executable)}:exit=${exitCode} ` +
      `wallMs=${Math.round(performance.now() - startedAt)} ${summary ?? 'test summary unavailable'}`,
    );
    if (exitCode !== 0) failures.push({
      executable,
      exitCode,
      output: stdout + stderr,
    });
  }
};

await Promise.all(Array.from(
  { length: Math.min(concurrency, executables.length) },
  runLane,
));
if (failures.length > 0) {
  for (const failure of failures) {
    console.error(`RSCORE_TEST_FAILED:${failure.executable}:exit=${failure.exitCode}`);
    console.error(failure.output);
  }
  console.error(`RSCORE_TEST_STORES_KEPT:${scratch}`);
  process.exit(1);
}
rmSync(scratch, { recursive: true });

const docs = Bun.spawnSync([
  'cargo', 'test', '--manifest-path', MANIFEST, '--workspace', '--all-features', '--doc',
], { cwd: ROOT, stdout: 'inherit', stderr: 'inherit' });
if (docs.exitCode !== 0) process.exit(docs.exitCode);

console.log(
  `RSCORE_TESTS_OK executables=${executables.length} ` +
  `concurrency=${concurrency} threadsPerBinary=${threadsPerBinary}`,
);
