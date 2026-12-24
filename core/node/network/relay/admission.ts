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
    buffered: 0,
    waiters: new Map<RelaySlot, () => void>(),
  };
};
export type RelayPool = ReturnType<typeof createPool>;

export class RelaySlot {
  private timer?: ReturnType<typeof setTimeout>;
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
  ) {
    this.peer = createFrameBudget(256, pool.maxPayload, 2_048, 32 * MiB);
  }

  open(ws: { close(code: number, reason: string): unknown }): void {
    this.timer = setTimeout(() => ws.close(1013, 'hello-timeout'), Math.max(0, this.deadline - Date.now()));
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
    // One legal large envelope can start on an empty socket.
    return !this.closed && (!this.buffered || this.buffered + size <= 8 * MiB)
      && this.pool.buffered + size <= 2 * this.pool.maxPayload;
  }

  noteBuffered(bytes: number): void {
    this.pool.buffered += bytes - this.buffered;
    this.buffered = bytes;
  }

  whenWritable(notify: () => void): void {
    if (this.closed) return;
    if (this.buffered) this.onDrain = notify;
    else if (this.pool.buffered > this.pool.maxPayload) this.pool.waiters.set(this, notify);
  }

  drain(bytes: number): void {
    const congested = this.pool.buffered > this.pool.maxPayload;
    this.noteBuffered(bytes);
    if (!bytes && this.onDrain) {
      this.pool.waiters.set(this, this.onDrain);
      this.onDrain = undefined;
    } else if (!congested) return;
    if (this.pool.buffered <= this.pool.maxPayload) {
      let hasError = false;
      let firstError: unknown;
      for (const [slot, notify] of this.pool.waiters) {
        if (this.pool.buffered > this.pool.maxPayload) break;
        this.pool.waiters.delete(slot);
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
    }
  }

  release(): void {
    if (this.closed) return;
    this.closed = true;
    this.activate();
    this.freeSocket();
    this.onDrain = undefined;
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
  return new RelaySlot(pool, release, pending, now + HELLO_MS, local ? undefined : pool.reads(ip));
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
  const bytes = typeof payload === 'string' ? Buffer.byteLength(payload) : payload.byteLength;
  if (!slot.canSend(bytes)) {
    if (typeof payload === 'string') ws.close?.(1013, 'market-busy');
    return 0;
  }
  const result = ws.send(payload);
  slot.noteBuffered(ws.getBufferedAmount?.() ?? 0);
  return result;
};
