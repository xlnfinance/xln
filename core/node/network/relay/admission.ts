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
const createPool = () => {
  const maxPayload = Math.max(32 * MiB, resolveRuntimeWsMaxMessageBytes());
  const perIpBufferedCap = Math.max(32 * MiB, Math.floor(maxPayload / 2));
  return {
    sockets: createRequestSlots(128, 1_024, 256, 8_192),
    pending: createRequestSlots(128, 1_024, 32, 512),
    local: createRequestSlots(8_192, 8_192, 8_192, 8_192),
    hello: createFrameBudget(8_192, 32 * MiB, 8_192, 16 * MiB),
    market: createFrameBudget(512, 32 * MiB, 2_048, 16 * MiB),
    verified: createFrameBudget(16_384, 2 * maxPayload, 32_768, 128 * MiB),
    reads: createAddressReadBudgets(),
    maxPayload,
    perIpBufferedCap,
    buffered: 0,
    bufferedByIp: new Map<string, number>(),
    waiters: new Map<RelaySlot, () => void>(),
    ipWaiters: new Map<string, Map<RelaySlot, () => void>>(),
  };
};
export type RelayPool = ReturnType<typeof createPool>;

export class RelaySlot {
  private timer?: ReturnType<typeof setTimeout>;
  private stallTimer: ReturnType<typeof setTimeout> | undefined;
  private wsRef?: { getBufferedAmount?(): number; close?(code?: number, reason?: string): unknown };
  private lastDrainAt = 0;
  private drainedInWindow = 0;
  private lastObservedBuffered = 0;
  private closed = false;
  private buffered = 0;
  private onDrain: (() => void) | undefined;
  private readonly peer;
  private readonly publicFrames = createFrameBudget(8, 2 * MiB, 32, MiB);

  constructor(
    private readonly pool: RelayPool,
    private readonly freeSocket: () => void,
    private readonly freePending: (() => void) | undefined,
    private readonly deadline: number,
    /** Shared by all sockets of one remote address; the operator's own services have none. */
    readonly addressReads: ReadBudget | undefined,
    private readonly clientIp: string = 'local',
    private readonly isLocal: boolean = false,
  ) {
    this.peer = createFrameBudget(256, pool.maxPayload, 2_048, 32 * MiB);
  }

  open(ws: { close(code: number, reason: string): unknown }): void {
    this.wsRef = ws;
    this.timer = setTimeout(() => ws.close(1013, 'hello-timeout'), Math.max(0, this.deadline - Date.now()));
  }

  bindSocket(ws: { getBufferedAmount?(): number; close?(code?: number, reason?: string): unknown }): void {
    this.wsRef = ws;
  }

  private clearStallTimer(): void {
    if (this.stallTimer) {
      clearTimeout(this.stallTimer);
      this.stallTimer = undefined;
    }
  }

  private armStallTimer(now = Date.now()): void {
    if (this.isLocal || this.closed || this.buffered <= 0 || !this.wsRef?.close) return;
    if (this.stallTimer) return;
    this.lastDrainAt = now;
    this.lastObservedBuffered = this.buffered;
    this.stallTimer = setTimeout(() => {
      this.stallTimer = undefined;
      if (this.closed || this.buffered <= 0) return;
      const liveBuffered = this.wsRef?.getBufferedAmount?.();
      if (typeof liveBuffered === 'number' && liveBuffered < this.lastObservedBuffered) {
        const drained = this.lastObservedBuffered - liveBuffered;
        this.noteBuffered(liveBuffered);
        if (liveBuffered === 0) return;
        if (drained >= MIN_DRAIN_PROGRESS_BYTES) {
          this.armStallTimer();
          return;
        }
      }
      const ws = this.wsRef;
      this.release();
      ws?.close?.(1013, 'send-buffer-stalled');
    }, STALL_CLOSE_MS);
    this.stallTimer.unref?.();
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
    if (this.closed) return false;
    if (this.pool.buffered + size > 2 * this.pool.maxPayload) return false;
    if (!this.isLocal) {
      const ipBuffered = this.pool.bufferedByIp.get(this.clientIp) ?? 0;
      // Allow one legal large envelope to start on an empty socket unless sibling sockets hold > 8 MiB.
      const allowEmptyStart = !this.buffered && ipBuffered <= 8 * MiB;
      if (!allowEmptyStart && ipBuffered > 0 && ipBuffered + size > this.pool.perIpBufferedCap) return false;
    }
    // One legal large envelope can start on an empty socket.
    return !this.buffered || this.buffered + size <= 8 * MiB;
  }

  private updateBufferedCounters(bytes: number): { prev: number; nextIp: number } {
    const prev = this.buffered;
    const delta = bytes - prev;
    this.pool.buffered = Math.max(0, this.pool.buffered + delta);
    let nextIp = 0;
    if (!this.isLocal) {
      nextIp = Math.max(0, (this.pool.bufferedByIp.get(this.clientIp) ?? 0) + delta);
      if (nextIp === 0) this.pool.bufferedByIp.delete(this.clientIp);
      else this.pool.bufferedByIp.set(this.clientIp, nextIp);
    }
    this.buffered = bytes;
    return { prev, nextIp };
  }

  noteBuffered(bytes: number, now = Date.now()): void {
    // Ignore late drain callbacks after release() so pool.buffered/bufferedByIp never leak.
    if (this.closed) return;
    const { prev } = this.updateBufferedCounters(bytes);
    if (bytes === 0) {
      this.drainedInWindow = 0;
      this.lastObservedBuffered = 0;
      this.clearStallTimer();
    } else if (bytes < prev) {
      // Guard against 1-byte trickle readers resetting the stall deadline forever.
      this.drainedInWindow += prev - bytes;
      this.lastObservedBuffered = bytes;
      if (this.drainedInWindow >= MIN_DRAIN_PROGRESS_BYTES) {
        this.drainedInWindow = 0;
        this.clearStallTimer();
        this.lastDrainAt = now;
      }
      this.armStallTimer(now);
    } else {
      this.armStallTimer(now);
    }
  }

  isStalled(now = Date.now()): boolean {
    return !this.isLocal && !this.closed && this.buffered > 0 && now - this.lastDrainAt >= STALL_CLOSE_MS;
  }

  whenWritable(notify: () => void): void {
    if (this.closed) return;
    if (this.buffered) {
      this.onDrain = notify;
      return;
    }
    if (this.pool.buffered > this.pool.maxPayload) {
      this.pool.waiters.set(this, notify);
      return;
    }
    if (!this.isLocal && (this.pool.bufferedByIp.get(this.clientIp) ?? 0) > 8 * MiB) {
      let waiters = this.pool.ipWaiters.get(this.clientIp);
      if (!waiters) {
        waiters = new Map();
        this.pool.ipWaiters.set(this.clientIp, waiters);
      }
      waiters.set(this, notify);
    }
  }

  private flushWaiters(map: Map<RelaySlot, () => void>, canWake: () => boolean): unknown {
    let hasError = false;
    let firstError: unknown;
    for (const [slot, notify] of map) {
      if (!canWake()) break;
      map.delete(slot);
      if (slot.closed) continue;
      if (slot.buffered) slot.onDrain = notify;
      else {
        try {
          notify();
        } catch (error) {
          if (!hasError) {
            hasError = true;
            firstError = error;
          }
        }
      }
    }
    if (hasError) throw firstError;
    return undefined;
  }

  drain(bytes: number): void {
    if (this.closed) return;
    const congested = this.pool.buffered > this.pool.maxPayload;
    const ipCongested = !this.isLocal && this.pool.ipWaiters.has(this.clientIp);
    this.noteBuffered(bytes);
    if (!bytes && this.onDrain) {
      this.pool.waiters.set(this, this.onDrain);
      this.onDrain = undefined;
    } else if (!congested && !ipCongested) return;
    let hasError = false;
    let firstError: unknown;
    if (this.pool.buffered <= this.pool.maxPayload) {
      try {
        this.flushWaiters(this.pool.waiters, () => this.pool.buffered <= this.pool.maxPayload);
      } catch (err) {
        hasError = true;
        firstError = err;
      }
    }
    if (!this.isLocal) {
      const ipWaiters = this.pool.ipWaiters.get(this.clientIp);
      if (ipWaiters && (this.pool.bufferedByIp.get(this.clientIp) ?? 0) <= 8 * MiB) {
        try {
          this.flushWaiters(ipWaiters, () => (this.pool.bufferedByIp.get(this.clientIp) ?? 0) <= 8 * MiB);
        } catch (err) {
          if (!hasError) {
            hasError = true;
            firstError = err;
          }
        }
        if (ipWaiters.size === 0) this.pool.ipWaiters.delete(this.clientIp);
      }
    }
    if (hasError) throw firstError;
  }

  release(): void {
    if (this.closed) return;
    // Zero buffer counters before marking closed so late drain callbacks cannot re-add bytes.
    this.updateBufferedCounters(0);
    this.closed = true;
    this.clearStallTimer();
    this.activate();
    this.freeSocket();
    this.onDrain = undefined;
    this.pool.waiters.delete(this);
    const ipWaiters = this.pool.ipWaiters.get(this.clientIp);
    if (ipWaiters) {
      ipWaiters.delete(this);
      if (ipWaiters.size === 0) this.pool.ipWaiters.delete(this.clientIp);
    }
    if (this.pool.buffered <= this.pool.maxPayload) {
      this.flushWaiters(this.pool.waiters, () => this.pool.buffered <= this.pool.maxPayload);
    }
    if (!this.isLocal && (this.pool.bufferedByIp.get(this.clientIp) ?? 0) <= 8 * MiB) {
      const remaining = this.pool.ipWaiters.get(this.clientIp);
      if (remaining) {
        this.flushWaiters(remaining, () => (this.pool.bufferedByIp.get(this.clientIp) ?? 0) <= 8 * MiB);
        if (remaining.size === 0) this.pool.ipWaiters.delete(this.clientIp);
      }
    }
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
  slot.bindSocket(ws);
  const bytes = typeof payload === 'string' ? Buffer.byteLength(payload) : payload.byteLength;
  if (!slot.canSend(bytes)) {
    if (typeof payload === 'string') ws.close?.(1013, 'market-busy');
    return 0;
  }
  const before = ws.getBufferedAmount?.();
  if (typeof before === 'number') slot.noteBuffered(before);
  const result = ws.send(payload);
  slot.noteBuffered(ws.getBufferedAmount?.() ?? 0);
  return result;
};
