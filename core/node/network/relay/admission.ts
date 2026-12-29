import { errorMessage } from '../../../support/boundary-guards';
import { createStructuredLogger } from '../../../support/logger';
import { isLocalOperatorRequest } from '../../api/server/health/redaction';
import { createRequestSlots } from '../../api/server/network/gossip-admission';
import { resolveRequestClientIp } from '../../api/server/network/relay-direct';
import { createFrameBudget } from '../p2p/direct-admission';
import { MAX_WS_PREAUTH_MESSAGE_BYTES, resolveRuntimeWsMaxMessageBytes } from '../p2p/ws-protocol';
import type { WebSocketSendResult } from '../websocket-send-result';
import { createAddressReadBudgets, type ReadBudget } from './reads/read-budget';
import type { RelayStore } from './store';

const MiB = 1024 * 1024;
const HELLO_MS = 10_000;
const STALL_CLOSE_MS = 15_000;
const MIN_DRAIN_PROGRESS_BYTES = 16 * 1024;
const SOCKET_BUFFER_BYTES = 8 * MiB;
const admissionLog = createStructuredLogger('relay.admission');

/**
 * Outgoing bytes: who may queue how much, and who is woken when.
 * 1. The pool counts exactly what its open sockets have queued. A closed socket counts nothing.
 * 2. A socket queues 8 MiB, or one message of any legal size while it is empty.
 * 3. All sockets of one remote address together queue no more than they leave free for everybody else, and no more
 *    than one largest message. So every further slow address takes at most half of the rest: no few of them fill the pool.
 * 4. A refused sender waits with the size of its message. Each time queued bytes fall, every waiter whose own socket is
 *    empty and whose message now fits is woken once, the oldest first.
 * 5. A waiter that fails is logged. It stops neither the other waiters nor the socket that made the room.
 * 6. A remote socket with queued bytes drains 16 KiB or all of them in every stall window, or it is closed.
 */
const createPool = () => {
  const maxPayload = Math.max(32 * MiB, resolveRuntimeWsMaxMessageBytes());
  return {
    sockets: createRequestSlots(128, 1_024, 256, 8_192),
    pending: createRequestSlots(128, 1_024, 32, 512),
    local: createRequestSlots(8_192, 8_192, 8_192, 8_192),
    hello: createFrameBudget(8_192, 32 * MiB, 8_192, 16 * MiB),
    market: createFrameBudget(512, 32 * MiB, 2_048, 16 * MiB),
    verified: createFrameBudget(16_384, 2 * maxPayload, 32_768, 128 * MiB),
    reads: createAddressReadBudgets(),
    maxPayload,
    /** Three largest messages: one slow address may hold one of them, and another address can still be sent one. */
    capacity: 3 * maxPayload,
    stallMs: STALL_CLOSE_MS,
    buffered: 0,
    bufferedByIp: new Map<string, number>(),
    waiters: new Map<RelaySlot, RelayWaiter>(),
  };
};
type RelayWaiter = Readonly<{ notify: () => void; size: number }>;
export type RelayPool = ReturnType<typeof createPool>;

const wakeWaiters = (pool: RelayPool): void => {
  for (const [slot, waiter] of [...pool.waiters]) {
    // A waiter may send, and that may run this loop again: what the inner run woke is gone here.
    if (pool.waiters.get(slot) !== waiter || !slot.isWritable(waiter.size)) continue;
    pool.waiters.delete(slot);
    try {
      waiter.notify();
    } catch (error) {
      admissionLog.error('waiter_failed', { error: errorMessage(error) });
    }
  }
};

export class RelaySlot {
  private timer?: ReturnType<typeof setTimeout>;
  private stallTimer: ReturnType<typeof setTimeout> | undefined;
  private ws?: RelaySocketControl;
  private drainedInWindow = 0;
  private closed = false;
  private buffered = 0;
  private readonly peer;
  private readonly publicFrames = createFrameBudget(8, 2 * MiB, 32, MiB);

  constructor(
    private readonly pool: RelayPool,
    private readonly freeSocket: () => void,
    private readonly freePending: (() => void) | undefined,
    private readonly deadline: number,
    /** Shared by all sockets of one remote address; the operator's own services have none. */
    readonly addressReads: ReadBudget | undefined,
    private readonly clientIp: string,
    private readonly isLocal: boolean,
  ) {
    this.peer = createFrameBudget(256, pool.maxPayload, 2_048, 32 * MiB);
  }

  open(ws: RelaySocketControl): void {
    this.ws = ws;
    this.timer = setTimeout(() => ws.close(1013, 'hello-timeout'), Math.max(0, this.deadline - Date.now()));
  }

  private restartStallWindow(): void {
    clearTimeout(this.stallTimer);
    this.stallTimer = undefined;
    this.drainedInWindow = 0;
    const ws = this.ws;
    if (this.isLocal || !this.buffered || !ws) return;
    const window = setTimeout(() => {
      if (this.stallTimer !== window) return;
      try {
        // A transport may report only a full drain. A trickle releases the whole slot below.
        const remaining = ws.getBufferedAmount?.() ?? this.buffered;
        if (remaining === 0 || this.drainedInWindow + this.buffered - remaining >= MIN_DRAIN_PROGRESS_BYTES) {
          this.noteBuffered(remaining);
          return;
        }
      } catch (error) {
        admissionLog.error('buffer_read_failed', { error: errorMessage(error) });
      }
      this.release();
      try {
        ws.close(1013, 'send-buffer-stalled');
      } catch (error) {
        admissionLog.error('close_failed', { error: errorMessage(error) });
      }
    }, this.pool.stallMs);
    window.unref?.();
    this.stallTimer = window;
  }

  // A public market subscription may keep the connection, never the verified peer budget.
  activate(): void {
    clearTimeout(this.timer);
    this.freePending?.();
  }

  take(size: number, authenticated: boolean, text: boolean, now = Date.now()): (() => void) | null {
    if (this.closed) return null;
    const hello = !authenticated && !text;
    if (hello && (now >= this.deadline || size > MAX_WS_PREAUTH_MESSAGE_BYTES)) return null;
    const local = text || hello ? this.publicFrames : this.peer;
    const shared = text ? this.pool.market : hello ? this.pool.hello : this.pool.verified;
    if (!local.take(size)) return null;
    if (!shared.take(size)) {
      local.release(size);
      return null;
    }
    return () => {
      shared.release(size);
      local.release(size);
    };
  }

  canSend(size: number): boolean {
    if (this.closed || (this.buffered && this.buffered + size > SOCKET_BUFFER_BYTES)) return false;
    const free = this.pool.capacity - this.pool.buffered - size;
    if (this.isLocal) return free >= 0;
    const held = (this.pool.bufferedByIp.get(this.clientIp) ?? 0) + size;
    return held <= Math.min(this.pool.maxPayload, free);
  }

  /** Room for a refused message. It waits for an empty socket, so a slow reader is not announced for every few bytes. */
  isWritable(size: number): boolean {
    return !this.buffered && this.canSend(size);
  }

  private count(bytes: number): void {
    const delta = bytes - this.buffered;
    this.buffered = bytes;
    this.pool.buffered += delta;
    if (this.isLocal) return;
    const held = (this.pool.bufferedByIp.get(this.clientIp) ?? 0) + delta;
    if (held) this.pool.bufferedByIp.set(this.clientIp, held);
    else this.pool.bufferedByIp.delete(this.clientIp);
  }

  /** The socket now has this many bytes queued. Every reading comes here, from a send as well as from a drain event. */
  noteBuffered(bytes: number): void {
    // A drain event can still arrive after release().
    if (this.closed) return;
    const drained = Math.max(0, this.buffered - bytes);
    this.count(bytes);
    this.drainedInWindow += drained;
    if (!bytes || !this.stallTimer || this.drainedInWindow >= MIN_DRAIN_PROGRESS_BYTES) this.restartStallWindow();
    if (drained) wakeWaiters(this.pool);
  }

  /** Senders of several messages can wait for one socket: the smallest decides, the others are refused and wait again. */
  whenWritable(notify: () => void, size: number): void {
    if (this.closed) return;
    const waiting = this.pool.waiters.get(this);
    this.pool.waiters.set(this, { notify, size: Math.min(size, waiting?.size ?? size) });
  }

  release(): void {
    if (this.closed) return;
    this.count(0);
    this.closed = true;
    clearTimeout(this.stallTimer);
    this.activate();
    this.freeSocket();
    this.pool.waiters.delete(this);
    wakeWaiters(this.pool);
  }
}

export const reserveRelayUpgrade = (
  store: RelayStore,
  request: Request,
  peer: string | null,
  now = Date.now(),
): RelaySlot | Response => {
  const pool = store.admission ??= createPool();
  const ip = resolveRequestClientIp(request, peer);
  const local = isLocalOperatorRequest(request, peer);
  const release = (local ? pool.local : pool.sockets)(ip, now);
  const pending = release && !local ? pool.pending(ip, now) : undefined;
  if (!release || pending === null) {
    release?.();
    return new Response('Relay busy', { status: 429, headers: { 'Retry-After': '1' } });
  }
  return new RelaySlot(pool, release, pending, now + HELLO_MS, local ? undefined : pool.reads(ip), ip, local);
};

type RelaySocketControl = {
  getBufferedAmount?(): number;
  close(code: number, reason: string): unknown;
};

export type RelayFlow = {
  data?: { relaySlot?: RelaySlot; type?: string };
  getBufferedAmount?(): number;
  close?(code?: number, reason?: string): unknown;
};

export const sendRelayPayload = <T extends string | Uint8Array>(
  ws: RelayFlow & { send(payload: T): WebSocketSendResult },
  payload: T,
): WebSocketSendResult => {
  const slot = ws.data?.relaySlot;
  if (!slot) return ws.send(payload);
  // The socket may have drained since the last reading: admit against what it holds now.
  slot.noteBuffered(ws.getBufferedAmount?.() ?? 0);
  const bytes = typeof payload === 'string' ? Buffer.byteLength(payload) : payload.byteLength;
  if (!slot.canSend(bytes)) {
    if (typeof payload === 'string') ws.close?.(1013, 'market-busy');
    return 0;
  }
  const result = ws.send(payload);
  slot.noteBuffered(ws.getBufferedAmount?.() ?? 0);
  return result;
};
