import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { safeStringify } from '../../../protocol/serialization';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const historyFile = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'xln-storage-history-'));
  roots.push(root);
  return join(root, 'health.json');
};

/** The monitor reads its paths at load, so each reading is a process of its own. */
const readHealth = (path: string, fileLimitKiB = 'unlimited') => {
  const child = Bun.spawnSync({
    cmd: ['bash', '-c', 'trap "" XFSZ; ulimit -f "$1"; shift; exec "$@"', 'bash', fileLimitKiB, process.execPath, '-e',
      `const { getStorageHealth } = await import(${safeStringify(
        join(import.meta.dir, '../../../support/storage-monitor.ts'))}); console.log(JSON.stringify(await getStorageHealth()));`],
    env: {
      ...process.env,
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
      XLN_STORAGE_HISTORY_PATH: path,
      XLN_MIN_DISK_FREE_BYTES: '1',
    },
  });
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  return JSON.parse(child.stdout.toString()) as { disk: { freeBytes: number }; historyError: string | null };
};

const point = (ageMs: number) => ({ ts: Date.now() - ageMs, freeBytes: 1, tracked: {} });
const minutes = (count: number) => count * 60_000;

test('a damaged history is named beside the disk numbers and stays for a person to look at', () => {
  const path = historyFile();
  writeFileSync(path, '{');
  const health = readHealth(path);
  expect(health.disk.freeBytes).toBeGreaterThan(0);
  expect(health.historyError).toStartWith(`STORAGE_HISTORY_INVALID:path=${path}`);
  expect(readFileSync(path, 'utf8')).toBe('{');
});

test('a disk that refuses the history point still answers and keeps the earlier points', () => {
  const path = historyFile();
  const earlier = safeStringify([point(minutes(60)), point(minutes(30))]);
  writeFileSync(path, earlier);
  const health = readHealth(path, '0');
  expect(health.disk.freeBytes).toBeGreaterThan(0);
  expect(health.historyError).toStartWith(`STORAGE_HISTORY_WRITE_FAILED:path=${path}`);
  expect(readFileSync(path, 'utf8')).toBe(earlier);
  expect(readdirSync(join(path, '..'))).toEqual(['health.json']);
});

test('the history takes one point in ten minutes and drops points older than 26 hours', () => {
  const path = historyFile();
  const recent = [point(minutes(26 * 60 + 1)), point(minutes(20)), point(minutes(9))];
  writeFileSync(path, safeStringify(recent));
  expect(readHealth(path).historyError).toBeNull();
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(recent);

  writeFileSync(path, safeStringify(recent.slice(0, 2)));
  expect(readHealth(path).historyError).toBeNull();
  const stored = JSON.parse(readFileSync(path, 'utf8')) as unknown[];
  expect(stored).toHaveLength(2);
  expect(stored[0]).toEqual(recent[1]);
});
