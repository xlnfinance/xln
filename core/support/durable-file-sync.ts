import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

const syncAndClose = (fd: number, write?: () => void): void => {
  try {
    write?.();
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

/** fsync a file that was changed by path, for example truncated. */
export const fsyncFileSync = (path: string): void => syncAndClose(openSync(path, 'r+'));

/** Append to an operator-only file and return once the bytes are on disk. */
export const appendDurableFileSync = (path: string, payload: string): void => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fd = openSync(path, 'a', 0o600);
  syncAndClose(fd, () => writeSync(fd, payload));
};

/**
 * Replace an operator-only file atomically: body, file fsync, rename, directory
 * fsync. The storage writer in `fs-durability.ts` is asynchronous; these
 * receipts are written inside synchronous error handlers.
 */
export const writeDurableFileSync = (path: string, payload: string): void => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}`;
  const fd = openSync(temporary, 'w', 0o600);
  syncAndClose(fd, () => writeSync(fd, payload));
  renameSync(temporary, path);
  syncAndClose(openSync(dirname(path), 'r'));
};
