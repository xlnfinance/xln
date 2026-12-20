import { createHash } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { safeStringify } from '../../core/protocol/serialization';
import { pidAlive } from './metadata';

/** Session IDs identify a caller across processes but never appear in metadata or logs. */
export const standAgent = (env: NodeJS.ProcessEnv = process.env): string => {
  const name = env['XLN_STAND_AGENT']?.trim();
  if (name && /^[a-zA-Z0-9._-]{1,64}$/.test(name)) return name;
  const session = name || env['CODEX_THREAD_ID']?.trim() || env['CLAUDE_CODE_SESSION_ID']?.trim();
  return session ? 'session-' + createHash('sha256').update(session).digest('hex').slice(0, 16) : 'parent-' + process.ppid;
};

export type StandWaiter = Readonly<{
  id: string;
  agent: string;
  pid: number;
  reason: string;
  deadline: number;
}>;

const readQueue = (root: string): StandWaiter[] => {
  let raw: string;
  try {
    raw = readFileSync(join(root, 'queue.json'), 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
  const rows: unknown = JSON.parse(raw);
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row.id !== 'string'
    || typeof row.agent !== 'string' || typeof row.reason !== 'string'
    || !Number.isSafeInteger(row.pid) || row.pid <= 0 || !Number.isSafeInteger(row.deadline))) {
    throw new Error('STAND_LOCK_QUEUE_INVALID');
  }
  return rows;
};

const live = (rows: StandWaiter[], now: number): StandWaiter[] =>
  rows.filter(row => row.deadline > now && pidAlive(row.pid));

/** Caller holds the metadata lock. Publish the whole FIFO in one rename, only on change. */
export const updateStandQueue = <T>(root: string, update: (queue: StandWaiter[], now: number) => T): T => {
  const previous = readQueue(root);
  const now = Date.now();
  const queue = live(previous, now);
  const result = update(queue, now);
  if (queue.length !== previous.length || queue.some((row, index) => row !== previous[index])) {
    const path = join(root, 'queue.json');
    writeFileSync(path + '.tmp', safeStringify(queue), { mode: 0o600 });
    renameSync(path + '.tmp', path);
  }
  return result;
};

export const standQueueStatus = (root: string): string[] => {
  const queue = live(readQueue(root), Date.now());
  return [`waiters=${queue.length}`, ...queue.map((row, index) =>
    `waiter-${index + 1} agent=${row.agent} pid=${row.pid} deadline=${new Date(row.deadline).toISOString()} reason=${row.reason}`)];
};
