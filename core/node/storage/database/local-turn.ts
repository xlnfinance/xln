import { createStructuredLogger } from '../../../support/logger';

/** How long a commit waits for one read. Closing a Runtime gives its loop 10 s, so this must stay below that. */
export const STORAGE_READ_GRACE_MS = 8_000;
/** How long a read waits for one and the same holder of the turn. */
export const STORAGE_READ_WAIT_MS = 30_000;

export type LocalTurnLimits = { readGraceMs?: number; readWaitMs?: number };

export type LocalTurn = {
  /** Runs the work of this turn. The result of a read that a commit gave up on is an error for its caller. */
  run<T>(work: () => Promise<T>, onAbandoned: () => void): Promise<T>;
  /** Passes the turn on. Does nothing when this turn has been passed on already. */
  end(): void;
};

type Holder = {
  /** Null for a writer. */
  reader: string | null;
  /** Present only while the work of a read is running. */
  abandon?: () => void;
  timer?: ReturnType<typeof setTimeout>;
};
type Waiter = { holder: Holder; start: (turn: LocalTurn) => void; fail: (error: Error) => void };
type Line = { holder: Holder; writer: Waiter | null; readers: Waiter[] };

const log = createStructuredLogger('runtime.storage');
const lines = new Map<string, Line>();

/**
 * The turn of one Runtime store between the commits and the consistent reads of this process.
 *
 * Invariant: at most one holder per store, and the turn passes in one synchronous step, so nobody slips in between.
 * Order: the waiting commit first, then the reads as they came.
 * - A commit waits for one read at most, however many reads are in line. Reads do not starve either: a Runtime commits
 *   one frame at a time, and its next commit comes after the read that already waits.
 * - A Runtime has one writer. A second one in the same process is a fault and is refused, never queued.
 * - A commit inside a read, or a read that never returns: after the grace the read is given up. Its caller gets
 *   STORAGE_READ_STUCK with the name of the read, its late result is dropped, and its late end moves nobody.
 *   A read only reads, so what it still does cannot change the store.
 * - A read inside a commit waits for a holder that waits for it. It fails with STORAGE_READ_WAIT_TIMEOUT, and the
 *   commit goes on. A commit itself is never given up here: half a write is worse than a stopped Runtime.
 * - Closing takes a turn like a commit, so it waits for a running read and never pulls the store away from it.
 */
export const takeWriterTurn = (key: string, limits: LocalTurnLimits = {}): Promise<LocalTurn> | null => {
  const line = lines.get(key);
  if (line && (line.holder.reader === null || line.writer)) return null;
  return takeTurn(key, { reader: null }, limits);
};

export const takeReaderTurn = (key: string, reader: string, limits: LocalTurnLimits = {}): Promise<LocalTurn> =>
  takeTurn(key, { reader }, limits);

const takeTurn = (key: string, holder: Holder, limits: LocalTurnLimits): Promise<LocalTurn> => {
  const line = lines.get(key);
  if (!line) {
    lines.set(key, { holder, writer: null, readers: [] });
    return Promise.resolve(createTurn(key, holder, limits));
  }
  return new Promise((resolve, reject) => {
    const waiter: Waiter = { holder, start: resolve, fail: reject };
    if (holder.reader === null) {
      line.writer = waiter;
      limitRunningRead(line, limits);
    } else {
      line.readers.push(waiter);
      limitWait(key, waiter, limits);
    }
  });
};

const limitRunningRead = (line: Line, limits: LocalTurnLimits): void => {
  const { holder, writer } = line;
  if (!writer || !holder.abandon || holder.timer) return;
  holder.timer = setTimeout(holder.abandon, limits.readGraceMs ?? STORAGE_READ_GRACE_MS);
};

const limitWait = (key: string, waiter: Waiter, limits: LocalTurnLimits): void => {
  const waitingFor = lines.get(key)?.holder;
  const waitMs = limits.readWaitMs ?? STORAGE_READ_WAIT_MS;
  waiter.holder.timer = setTimeout(() => {
    const line = lines.get(key);
    if (!line) return;
    if (line.holder !== waitingFor) {
      limitWait(key, waiter, limits);
      return;
    }
    line.readers = line.readers.filter(other => other !== waiter);
    waiter.fail(
      new Error(
        `STORAGE_READ_WAIT_TIMEOUT:${waiter.holder.reader}:behind=${line.holder.reader ?? 'commit'}:ms=${waitMs}`,
      ),
    );
  }, waitMs);
};

const createTurn = (key: string, holder: Holder, limits: LocalTurnLimits): LocalTurn => {
  const end = (): void => {
    const line = lines.get(key);
    if (line?.holder !== holder) return;
    clearTimeout(holder.timer);
    delete holder.abandon;
    const next = line.writer ?? line.readers.shift();
    if (!next) {
      lines.delete(key);
      return;
    }
    if (next === line.writer) line.writer = null;
    clearTimeout(next.holder.timer);
    delete next.holder.timer;
    line.holder = next.holder;
    next.start(createTurn(key, next.holder, limits));
  };
  const run = <T>(work: () => Promise<T>, onAbandoned: () => void): Promise<T> => {
    const { reader } = holder;
    if (reader === null) return work();
    return new Promise<T>((resolve, reject) => {
      let abandoned = false;
      const finish = (settle: () => void): void => {
        if (abandoned) return;
        // From here on the read is over. What is left of its turn is short and must not be cut.
        clearTimeout(holder.timer);
        delete holder.timer;
        delete holder.abandon;
        settle();
      };
      holder.abandon = () => {
        abandoned = true;
        const error = new Error(`STORAGE_READ_STUCK:${reader}`);
        log.error('storage_read.stuck', { reader, store: key });
        onAbandoned();
        reject(error);
        end();
      };
      const line = lines.get(key);
      if (line) limitRunningRead(line, limits);
      work().then(
        value => finish(() => resolve(value)),
        error => {
          if (abandoned) log.warn('storage_read.late_failure', { reader, error: String(error) });
          finish(() => reject(error));
        },
      );
    });
  };
  return { run, end };
};
