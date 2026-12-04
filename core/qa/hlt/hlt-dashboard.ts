/**
 * HLT dashboard disk snapshot: progress ledger, latest workload reports,
 * and parsed hub perf rows. Writes never touch the live 8082 mesh.
 */

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  statSync,
  writeSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';

import { safeStringify } from '../../protocol/serialization';
import { summarizeRuntimePerfLines } from '../../scripts/operations/benchmark/analyze-runtime-perf';

const MAX_PERF_LOG_BYTES = 8_000_000;
const MAX_PERF_ROWS = 24;

const hltDashboardDir = (root = process.cwd()): string =>
  resolve(root, '.logs', 'qa', 'hlt');

const writeJsonAtomic = (path: string, value: unknown): void => {
  const encoded = `${safeStringify(value, 2)}\n`;
  const temporary = `${path}.tmp-${process.pid}`;
  const descriptor = openSync(temporary, 'wx', 0o600);
  try {
    writeSync(descriptor, encoded);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  renameSync(temporary, path);
};

const readLogTailLines = (path: string): string[] => {
  const size = statSync(path).size;
  if (size === 0) return [];
  const start = Math.max(0, size - MAX_PERF_LOG_BYTES);
  const length = size - start;
  const buffer = Buffer.alloc(length);
  const descriptor = openSync(path, 'r');
  try {
    readSync(descriptor, buffer, 0, length, start);
  } finally {
    closeSync(descriptor);
  }
  const lines = buffer.toString('utf8').split('\n');
  if (start > 0) lines.shift();
  return lines;
};

export const publishHltDashboardReport = (
  kind: 'payment' | 'swap' | 'cross',
  value: unknown,
  root = process.cwd(),
): void => {
  const directory = hltDashboardDir(root);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeJsonAtomic(join(directory, `latest-${kind}.json`), value);
};

export const publishHltDashboardPerfFromWorkDir = (workDir: string, root = process.cwd()): void => {
  const logPath = join(workDir, 'server.log');
  if (!existsSync(logPath)) return;
  const summary = summarizeRuntimePerfLines(readLogTailLines(logPath));
  const directory = hltDashboardDir(root);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeJsonAtomic(join(directory, 'latest-perf.json'), {
    runId: basename(workDir),
    parsedProfiles: summary.parsedProfiles,
    rows: summary.rows.slice(0, MAX_PERF_ROWS),
  });
};
