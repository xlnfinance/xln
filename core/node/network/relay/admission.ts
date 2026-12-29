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
    waiters: new Map<RelaySlot, { size: number; notify: () => void }>(),
  };
};
export type RelayPool = ReturnType<typeof createPool>;

export class RelaySlot {
  private timer?: ReturnType<typeof setTimeout>;
  private stallTimer: ReturnType<typeof setTimeout> | undefined;
  private wsRef?: RelayFlow;
  private lastDrainAt = 0;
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
    private readonly clientIp: string = 'local',
    private readonly isLocal: boolean = false,
  ) {
    this.peer = createFrameBudget(256, pool.maxPayload, 2_048, 32 * MiB);
  }

  open(ws: { close(code: number, reason: string): unknown }): void {
    this.wsRef = ws;
    this.timer = setTimeout(() => ws.close(1013, 'hello-timeout'), Math.max(0, this.deadline - Date.now()));
  }

  bindSocket(ws: RelayFlow): void {
    this.wsRef = ws;
  }

  private clearStallTimer(): void {
    if (this.stallTimer) {
      clearTimeout(this.stallTimer);
      this.stallTimer = undefined;
    }
  }

  private madeDrainProgress(remaining: number): boolean {
    return remaining === 0 || this.drainedInWindow + (this.buffered - remaining) >= MIN_DRAIN_PROGRESS_BYTES;
  }

  private armStallTimer(now = Date.now()): void {
    if (this.isLocal || this.closed || this.buffered <= 0 || !this.wsRef?.close) return;
    if (this.stallTimer) return;
    this.lastDrainAt = now;
    const timer = setTimeout(() => {
      if (this.stallTimer !== timer) return;
      const ws = this.wsRef;
      try {
        // Some transports report a drain only when the entire queue empties.
        const remaining = ws?.getBufferedAmount?.();
        // A trickle releases the whole slot below, so waiters see the final budget only once.
        if (remaining !== undefined && remaining < this.buffered && this.madeDrainProgress(remaining)) {
          this.drain(remaining);
        }
      } finally {
        // A full drain clears the timer. Enough cumulative progress replaces it.
        if (this.stallTimer === timer) {
          try {
            this.release();
          } finally {
            ws?.close?.(1013, 'send-buffer-stalled');
          }
        }
      }
    }, STALL_CLOSE_MS);
    this.stallTimer = timer;
    timer.unref?.();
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
      if (ipBuffered > 0 && ipBuffered + size > this.pool.perIpBufferedCap) return false;
    }
    // One legal large envelope can start on an empty socket.
    return !this.buffered || this.buffered + size <= 8 * MiB;
  }

  noteBuffered(bytes: number, now = Date.now()): void {
    if (this.closed && bytes !== 0) return;
    const prev = this.buffered;
    const delta = bytes - prev;
    this.pool.buffered += delta;
    if (!this.isLocal) {
      const nextIp = Math.max(0, (this.pool.bufferedByIp.get(this.clientIp) ?? 0) + delta);
      if (nextIp === 0) this.pool.bufferedByIp.delete(this.clientIp);
      else this.pool.bufferedByIp.set(this.clientIp, nextIp);
    }
    this.buffered = bytes;
    if (bytes === 0) {
      this.drainedInWindow = 0;
      this.clearStallTimer();
    } else if (bytes < prev) {
      // Guard against 1-byte trickle readers resetting the stall deadline forever.
      this.drainedInWindow += prev - bytes;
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

  isStalled(now = Date.now(), remaining = this.buffered): boolean {
    return !this.isLocal && !this.closed && this.buffered > 0 &&
      now - this.lastDrainAt >= STALL_CLOSE_MS && !this.madeDrainProgress(remaining);
  }

  whenWritable(notify: () => void, size = this.pool.maxPayload): void {
    if (this.closed) return;
    // An empty socket can still be waiting for another socket at the same address.
    if (!this.buffered && this.pool.buffered <= this.pool.maxPayload && this.canSend(size)) return;
    const pending = this.pool.waiters.get(this);
    this.pool.waiters.set(this, { size: Math.min(size, pending?.size ?? size), notify });
  }

  drain(bytes: number): void {
    const previous = this.buffered;
    this.noteBuffered(bytes);
    if (bytes >= previous || !this.pool.waiters.size) return;
    let hasError = false;
    let firstError: unknown;
    for (const [slot, { size, notify }] of this.pool.waiters) {
      // A notification can immediately refill either budget.
      if (this.pool.buffered > this.pool.maxPayload) break;
      if (slot.buffered || !slot.canSend(size)) continue;
      this.pool.waiters.delete(slot);
      try {
        notify();
      } catch (error) {
        if (!hasError) {
          hasError = true;
          firstError = error;
        }
      }
    }
    if (hasError) throw firstError;
  }

  release(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearStallTimer();
    this.activate();
    this.freeSocket();
    this.pool.waiters.delete(this);
    this.drain(0);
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
  const before = ws.getBufferedAmount?.();
  if (before !== undefined) slot.drain(before);
  const bytes = typeof payload === 'string' ? Buffer.byteLength(payload) : payload.byteLength;
  if (!slot.canSend(bytes)) {
    if (typeof payload === 'string') ws.close?.(1013, 'market-busy');
    return 0;
  }
  const result = ws.send(payload);
  slot.noteBuffered(ws.getBufferedAmount?.() ?? 0);
  return result;
};
