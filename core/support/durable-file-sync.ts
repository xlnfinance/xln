import {
  closeSync, fstatSync, fsyncSync, ftruncateSync, mkdirSync, openSync, renameSync, rmSync, writeSync,
} from 'node:fs';
import { dirname } from 'node:path';

const syncAndClose = (fd: number, write?: () => void): void => {
  try {
    write?.();
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

/** The system may take only a part of the bytes without an error: write the rest or throw. */
const writeAll = (fd: number, payload: string): void => {
  const bytes = Buffer.from(payload);
  for (let offset = 0; offset < bytes.length;) {
    const written = writeSync(fd, bytes, offset);
    if (written === 0) throw new Error('DURABLE_WRITE_STALLED');
    offset += written;
  }
};

/** fsync a file that was changed by path, for example truncated. */
export const fsyncFileSync = (path: string): void => syncAndClose(openSync(path, 'r+'));

/**
 * Append to an operator-only file with one writer and return once the bytes are on disk. A failed append
 * leaves the file as it was: the next line must never join a half line.
 */
export const appendDurableFileSync = (path: string, payload: string): void => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fd = openSync(path, 'a', 0o600);
  syncAndClose(fd, () => {
    const { size } = fstatSync(fd);
    try {
      writeAll(fd, payload);
      fsyncSync(fd);
    } catch (error) {
      ftruncateSync(fd, size);
      throw error;
    }
  });
};

/**
 * Replace an operator-only file atomically: body, file fsync, rename, directory
 * fsync. A failure before the rename leaves the old file and no temporary one.
 * The storage writer in `fs-durability.ts` is asynchronous; these receipts are
 * written inside synchronous error handlers.
 */
export const writeDurableFileSync = (path: string, payload: string): void => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}`;
  const fd = openSync(temporary, 'w', 0o600);
  try {
    syncAndClose(fd, () => writeAll(fd, payload));
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  syncAndClose(openSync(dirname(path), 'r'));
};
