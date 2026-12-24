import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { safeStringify } from '../../../protocol/serialization';
import { appendDurableFileSync, writeDurableFileSync } from '../../../support/durable-file-sync';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const emptyRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'xln-durable-file-'));
  roots.push(root);
  return root;
};

/** A file size limit makes the system take a part of a write and refuse the rest, as a disk without space does. */
const runWithFileLimit = async (path: string, script: string): Promise<string> => {
  const child = Bun.spawn({
    cmd: ['bash', '-c', 'trap "" XFSZ; ulimit -f 8; exec "$@"', 'bash', process.execPath, '-e',
      `const { appendDurableFileSync, writeDurableFileSync } = await import(${safeStringify(
        join(import.meta.dir, '../../../support/durable-file-sync.ts'))}); const path = ${safeStringify(path)}; ${script}`],
    env: { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  expect(exitCode, stderr).toBe(0);
  return stdout.trim();
};

test('an append that the disk refuses halfway leaves the earlier line and room for the next one', async () => {
  const path = join(emptyRoot(), 'journal.jsonl');
  appendDurableFileSync(path, 'before\n');
  expect(await runWithFileLimit(path, `
    try { appendDurableFileSync(path, 'n'.repeat(100_000) + '\\n'); console.log('WRITTEN'); } catch { console.log('REFUSED'); }
  `)).toBe('REFUSED');

  appendDurableFileSync(path, 'after\n');
  expect(readFileSync(path, 'utf8')).toBe('before\nafter\n');
});

test('a replacement that the disk refuses halfway keeps the old file and leaves nothing beside it', async () => {
  const root = emptyRoot();
  const path = join(root, 'state.json');
  writeDurableFileSync(path, 'old');
  expect(await runWithFileLimit(path, `
    try { writeDurableFileSync(path, 'n'.repeat(100_000)); console.log('WRITTEN'); } catch { console.log('REFUSED'); }
  `)).toBe('REFUSED');

  expect(readFileSync(path, 'utf8')).toBe('old');
  expect(readdirSync(root)).toEqual(['state.json']);
});
