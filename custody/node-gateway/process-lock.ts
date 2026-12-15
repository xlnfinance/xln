import { Database } from 'bun:sqlite';
import { existsSync, lstatSync, unlinkSync } from 'node:fs';

/**
 * One service per ledger. The operating system drops this file lock together with the process, so a crash or a
 * `kill -9` never leaves a stale lock behind. Keep the result: closing it releases the ledger.
 */
export function claimLedger(dbPath: string): Database {
  const lock = new Database(dbPath + '.lock', { create: true });
  try {
    lock.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;');
  } catch (error) {
    lock.close();
    throw new Error('LEDGER_ALREADY_SERVED:' + dbPath, { cause: error });
  }
  return lock;
}

/** Removes the socket of a crashed process. Call only while holding the ledger of this service. */
export function clearSocket(path: string): void {
  if (!existsSync(path)) return;
  if (!lstatSync(path).isSocket()) throw new Error('SOCKET_PATH_OCCUPIED:' + path);
  unlinkSync(path);
}
