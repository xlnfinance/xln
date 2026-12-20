import type { CustodyStore, SessionRecord } from '../store';

const MAX_INCOMING_STREAMS_PER_USER = 4;
const MAX_INCOMING_STREAMS_GLOBAL = 256;
const KEEPALIVE_POLL_MS = 15_000;
// Allow two missed heartbeats without changing the timeout for ordinary requests.
export const INCOMING_IDLE_SECONDS = 3 * KEEPALIVE_POLL_MS / 1_000;
const activeStreamsByStore = new Map<CustodyStore, Map<string, number>>();

const getStoreStreamCounts = (store: CustodyStore): Map<string, number> => {
  let counts = activeStreamsByStore.get(store);
  if (!counts) {
    counts = new Map();
    activeStreamsByStore.set(store, counts);
  }
  return counts;
};

const totalStoreStreams = (counts: ReadonlyMap<string, number>): number => {
  let total = 0;
  for (const count of counts.values()) total += count;
  return total;
};

/** The per-owner sequence is assigned in the same transaction as available balance. */
export function incomingStream(
  req: Request,
  store: CustodyStore,
  session: SessionRecord,
  shutdownSignal?: AbortSignal,
): Response {
  const cursor = req.headers.get('Last-Event-ID') ?? new URL(req.url).searchParams.get('after') ?? '0';
  if (!/^(0|[1-9][0-9]*)$/.test(cursor) || !Number.isSafeInteger(Number(cursor)))
    return new Response('INVALID_DEPOSIT_CURSOR', { status: 400 });
  let after = Number(cursor);
  // A saved position above this owner's highest credit comes from a reset or wiped ledger;
  // silently streaming from `after` would skip the first credits.
  if (after > store.maxCreditSeq(session.userId)) return new Response('STALE_DEPOSIT_CURSOR', { status: 409 });
  const signal = shutdownSignal ? AbortSignal.any([req.signal, shutdownSignal]) : req.signal;
  if (signal.aborted) {
    return new Response(new ReadableStream<Uint8Array>({ start: c => c.close() }), {
      headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' },
    });
  }
  const counts = getStoreStreamCounts(store);
  const currentCount = counts.get(session.userId) ?? 0;
  if (currentCount >= MAX_INCOMING_STREAMS_PER_USER || totalStoreStreams(counts) >= MAX_INCOMING_STREAMS_GLOBAL) {
    return new Response('TOO_MANY_STREAMS', { status: 429 });
  }
  counts.set(session.userId, currentCount + 1);
  let wakeWaiter: (() => void) | null = null;
  let pendingWake = false;
  const triggerWake = (): void => {
    if (wakeWaiter) {
      const notify = wakeWaiter;
      wakeWaiter = null;
      notify();
    } else {
      pendingWake = true;
    }
  };
  const unsubscribeDeposit = store.onDepositCredited(session.userId, triggerWake);
  const unsubscribeLogout = store.onSessionDeleted(session.token, triggerWake);
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    unsubscribeDeposit();
    unsubscribeLogout();
    signal.removeEventListener('abort', release);
    triggerWake();
    const next = (counts.get(session.userId) ?? 1) - 1;
    if (next <= 0) {
      counts.delete(session.userId);
      if (counts.size === 0) activeStreamsByStore.delete(store);
    } else {
      counts.set(session.userId, next);
    }
  };
  const waitForNextSignal = (): Promise<void> => {
    if (signal.aborted || released) return Promise.resolve();
    if (pendingWake) {
      pendingWake = false;
      return Promise.resolve();
    }
    return new Promise<void>(resolve => {
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        if (wakeWaiter === done) wakeWaiter = null;
        resolve();
      };
      wakeWaiter = done;
      const timer = setTimeout(done, KEEPALIVE_POLL_MS);
      signal.addEventListener('abort', done, { once: true });
    });
  };
  signal.addEventListener('abort', release, { once: true });
  const encoder = new TextEncoder();
  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (signal.aborted || store.getSessionByToken(session.token)?.userId !== session.userId) {
        release();
        return controller.close();
      }
      try {
        const deposits = store.incoming(session.userId, after);
        for (const row of deposits) {
          if (!row.credited || row.creditSeq === null || row.creditSeq <= after) {
            throw new Error('INVALID_DEPOSIT_ORDER');
          }
          after = row.creditSeq;
          const data = JSON.stringify({
            id: row.eventKey,
            rail: row.rail,
            tokenId: row.tokenId,
            amountMinor: row.amountMinor.toString(),
            fromEntityId: row.fromEntityId,
            createdAt: row.createdAt,
          });
          controller.enqueue(encoder.encode(`id: ${after}\nevent: deposit\ndata: ${data}\n\n`));
        }
        if (!deposits.length) {
          controller.enqueue(encoder.encode(': live\n\n'));
          await waitForNextSignal();
          if (signal.aborted) {
            release();
            if (!closed) {
              closed = true;
              controller.close();
            }
            return;
          }
        }
      } catch (error) {
        release();
        throw error;
      }
    },
    cancel() {
      closed = true;
      release();
    },
  });
  return new Response(stream, {
    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' },
  });
}
