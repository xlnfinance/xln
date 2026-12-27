import { XLN_PROTOCOL_VERSION } from '../../../protocol/version';
import { expect, spyOn, test } from 'bun:test';

import { BRAINVAULT_V1_SPEC_ID } from '../../../../brainvault/src/core/primitives/spec';
import {
  createPaymentTerminalMonitor,
  readTerminalPage,
} from '../../../../frontend/src/lib/stores/network/paymentTerminalMonitor';
import {
  decodeRuntimeAdapterBrowserMessage,
  decodeRuntimeAdapterMessage,
  encodeRuntimeAdapterMessage,
} from '../../../node/api/runtime-adapter/codec';
import { RemoteRuntimeAdapter } from '../../../node/api/runtime-adapter/remote';
import {
  heightFromPayload,
  runtimeHeightFromReply,
} from '../../../node/api/runtime-adapter/wire/response-payloads';
import { signRuntimeAdapterServerIdentity } from '../../../node/api/runtime-adapter/security/server-identity-signer';
import type { RuntimeAdapterFrameReceipt } from '../../../node/api/runtime-adapter/types';
import type { RuntimeReplica } from '../../../runtime/types';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';

const decodeTestRuntimeAdapterMessage = <T>(raw: unknown): T =>
  (typeof raw === 'string'
    ? decodeRuntimeAdapterBrowserMessage(raw)
    : decodeRuntimeAdapterMessage(raw)) as unknown as T;

const identityEnv = { runtimeSeed: 'seed' } as RuntimeReplica;
const ENTITY_A = `0x${'aa'.repeat(32)}`;
const ENTITY_B = `0x${'bb'.repeat(32)}`;
type TestSocket = {
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event?: { code: number; reason: string }) => void) | null;
};

const terminalReceipt = (
  height: number,
  message: 'HtlcFinalized' | 'HtlcReceived' | 'HtlcFailed',
  entityIds = [ENTITY_A],
): RuntimeAdapterFrameReceipt => ({
  height,
  timestamp: height,
  logs: entityIds.map((entityId, id) => ({
    id, timestamp: height, level: 'info', category: 'payment', message, entityId,
    data: { entityId },
  })),
});

const pushTick = (
  socket: TestSocket | null,
  height: number,
  commandReady = true,
  commandReadyReason: string | null = null,
): void => socket?.onmessage?.({ data: encodeRuntimeAdapterMessage({
  v: XLN_PROTOCOL_VERSION, op: 'tick', height, commandReady, commandReadyReason,
}) });

const closeSocket = (socket: TestSocket | null, code: number, reason: string): void =>
  socket?.onclose?.({ code, reason });

const waitFor = async (predicate: () => boolean): Promise<void> => {
  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  throw new Error('TEST_ASYNC_CONDITION_TIMEOUT');
};

test('remote adapter refreshes authority and catches up durable payments across reconnect', async () => {
  const previousWebSocket = globalThis.WebSocket;
  let socket: TestSocket | null = null;
  let transportSendCount = 0;
  let deferCloseEvent = false;
  let serverHeight = 10;
  const serverReceipts = new Map<number, RuntimeAdapterFrameReceipt>();
  const receiptReadRanges: Array<[number, number]> = [];

  class DelayedAuthWebSocket {
    static readonly OPEN = 1;

    binaryType = 'arraybuffer';
    readyState = 0;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: ((event?: { code: number; reason: string }) => void) | null = null;

    constructor(_url: string) {
      socket = this;
      setTimeout(() => {
        this.readyState = DelayedAuthWebSocket.OPEN;
        this.onopen?.();
      }, 0);
    }

    send(raw: unknown): void {
      transportSendCount += 1;
      const request = decodeTestRuntimeAdapterMessage<{
        id: string;
        op: string;
        challenge?: string;
        query?: { fromHeight?: number; toHeight?: number };
      }>(raw);
      if (request.op === 'read') {
        const fromHeight = Number(request.query?.fromHeight);
        const toHeight = Number(request.query?.toHeight);
        const receipts = [...serverReceipts.values()]
          .filter(receipt => receipt.height >= fromHeight && receipt.height <= toHeight);
        receiptReadRanges.push([fromHeight, toHeight]);
        this.respond(request.id, { fromHeight, toHeight, returned: receipts.length, receipts });
        return;
      }
      if (request.op !== 'auth') return;
      const identity = signRuntimeAdapterServerIdentity(identityEnv, request.challenge || '');
      this.respond(request.id, {
        authLevel: 'admin',
        commandLaneKind: 'capability',
        currentHeight: serverHeight,
        nextCommandSequence: 1,
        commandReady: true,
        commandReadyReason: null,
        ...identity,
      }, 25);
    }

    private respond(inReplyTo: string, payload: unknown, delay = 0): void {
      setTimeout(() => this.onmessage?.({ data: encodeRuntimeAdapterMessage({
        v: XLN_PROTOCOL_VERSION, inReplyTo, ok: true, payload,
      }) }), delay);
    }

    close(): void {
      this.readyState = 3;
      if (!deferCloseEvent) this.onclose?.();
    }
  }

  (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
    DelayedAuthWebSocket as unknown as typeof WebSocket;
  try {
    const adapter = new RemoteRuntimeAdapter();
    const statuses: string[] = [];
    const heights: number[] = [];
    adapter.onStatus(status => statuses.push(status));
    adapter.onChange(height => heights.push(height));

    const connectPromise = adapter.connect({
      mode: 'remote',
      wsUrl: 'ws://localhost/rpc',
      authKey: 'token',
      reconnectMaxMs: 1_000,
      requestTimeoutMs: 1_000,
    });

    await new Promise(resolve => setTimeout(resolve, 5));
    expect(adapter.status).toBe('connecting');
    expect(statuses).not.toContain('connected');

    await connectPromise;
    expect(adapter.status).toBe('connected');
    expect(adapter.authLevel).toBe('admin');
    expect(adapter.currentHeight).toBe(10);
    expect(adapter.commandReady).toBe(true);
    expect(adapter.commandReadyReason).toBe(null);

    pushTick(socket, 2, false, 'phase=halted');
    expect(adapter.currentHeight).toBe(2);
    expect(adapter.commandReady).toBe(false);
    expect(adapter.commandReadyReason).toBe('phase=halted');
    expect(heights).toContain(2);
    const sendsBeforeRejectedCommands = transportSendCount;
    expect(() =>
      adapter.send({ runtimeTxs: [], entityInputs: [] }, { commandId: 'command-halted-0001', commandSequence: 1 }),
    ).toThrow('RUNTIME_COMMAND_NOT_READY:phase=halted');
    expect(() => adapter.submitCrossJurisdictionIntent({} as CrossJurisdictionSwapRoute)).toThrow(
      'RUNTIME_COMMAND_NOT_READY:phase=halted',
    );
    expect(transportSendCount).toBe(sendsBeforeRejectedCommands);

    const firstSocket = socket;
    firstSocket?.onclose?.();
    expect(adapter.status).toBe('error');
    expect(adapter.authLevel).toBe(null);
    expect(adapter.commandReady).toBe(false);
    expect(adapter.commandReadyReason).toBe('adapter-error');
    const sendsBeforeSecretRequests = transportSendCount;
    await expect(adapter.deriveBrainVault({
      specId: BRAINVAULT_V1_SPEC_ID,
      name: 'alice',
      passphrase: 'secret123456',
      shardInput: 1,
      workers: 1,
    })).rejects.toThrow('fresh admin auth');
    await expect(adapter.revealBrainVaultMnemonic()).rejects.toThrow('fresh admin auth');
    expect(transportSendCount).toBe(sendsBeforeSecretRequests);

    await waitFor(() => socket !== firstSocket);
    expect(socket).not.toBe(firstSocket);
    expect(adapter.status).toBe('connecting');
    expect(adapter.authLevel).toBe(null);
    const sendsWhileReauthPending = transportSendCount;
    await expect(adapter.revealBrainVaultMnemonic()).rejects.toThrow('fresh admin auth');
    expect(transportSendCount).toBe(sendsWhileReauthPending);

    await waitFor(() => adapter.status === 'connected');
    expect(adapter.status).toBe('connected');
    expect(adapter.authLevel).toBe('admin');
    pushTick(firstSocket, 999);
    firstSocket?.onclose?.();
    expect(adapter.status).toBe('connected');
    expect(adapter.currentHeight).toBe(10);
    expect(adapter.authLevel).toBe('admin');

    const terminalEvents: Array<[number, string]> = [];
    const createMonitor = () => createPaymentTerminalMonitor({
      readPage: request => readTerminalPage(adapter, request),
      onEvent: event => terminalEvents.push([event.height, event.name]),
      onError: error => { throw error; },
    });
    let monitor = createMonitor();
    const syncMonitor = () => monitor.observe({
      runtimeId: adapter.runtimeId,
      entityId: ENTITY_A,
      height: adapter.currentHeight,
      connected: adapter.status === 'connected',
    });
    const stopMonitorSync = [adapter.onStatus(syncMonitor), adapter.onChange(syncMonitor)];
    syncMonitor();
    expect(receiptReadRanges).toHaveLength(0);

    serverReceipts.set(11, terminalReceipt(11, 'HtlcFinalized', [ENTITY_A, ENTITY_B]));
    serverHeight = 11;
    pushTick(socket, serverHeight);
    await waitFor(() => terminalEvents.length === 1);
    expect(terminalEvents).toEqual([[11, 'HtlcFinalized']]);

    for (const [height, message] of [[12, 'HtlcReceived'], [13, 'HtlcFailed']] as const) {
      serverReceipts.set(height, terminalReceipt(height, message));
    }
    serverHeight = 13;
    const socketBeforePaymentGap = socket;
    socketBeforePaymentGap?.onclose?.();
    await waitFor(() => adapter.status === 'connected' && socket !== socketBeforePaymentGap);
    await waitFor(() => terminalEvents.length === 3);
    expect(receiptReadRanges).toEqual([[11, 11], [12, 13]]);
    expect(terminalEvents.map(([height]) => height)).toEqual([11, 12, 13]);

    monitor.stop();
    monitor = createMonitor();
    syncMonitor();
    expect(receiptReadRanges).toHaveLength(2);
    serverReceipts.set(14, terminalReceipt(14, 'HtlcFinalized'));
    serverHeight = 14;
    pushTick(socket, serverHeight);
    await waitFor(() => terminalEvents.length === 4);
    expect(receiptReadRanges).toEqual([[11, 11], [12, 13], [14, 14]]);
    expect(terminalEvents.at(-1)?.[0]).toBe(14);
    monitor.stop();
    stopMonitorSync.forEach(stop => stop());

    deferCloseEvent = true;
    socket?.onmessage?.({ data: 'malformed-server-message' });
    expect(adapter.status).toBe('error');
    expect(adapter.authLevel).toBe(null);
    await expect(adapter.revealBrainVaultMnemonic()).rejects.toThrow('fresh admin auth');
    adapter.disconnect();
    expect(adapter.authLevel).toBe(null);

    // A key that has ended can never open the socket again: no reconnect, and the reason is visible.
    deferCloseEvent = false;
    await adapter.connect({ mode: 'remote', wsUrl: 'ws://localhost/rpc', authKey: 'token', requestTimeoutMs: 1_000 });
    const timers = spyOn(globalThis, 'setTimeout');
    try {
      closeSocket(socket, 4401, 'access-ended');
      expect(adapter.status).toBe('error');
      expect(adapter.commandReadyReason).toBe('adapter-access-ended');
      expect(timers).not.toHaveBeenCalled();
    } finally {
      timers.mockRestore();
    }
  } finally {
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = previousWebSocket;
  }
});

// A peer that accepts TCP but never answers the WebSocket upgrade used to hold
// connect() forever, so every enclosing deadline had to guess how long opening
// may take (observer attach was cut at 6 s while auth alone allows 15 s).
test('remote adapter bounds a WebSocket open that never completes', async () => {
  const stalled = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: { data() {}, open() {} },
  });
  const adapter = new RemoteRuntimeAdapter();
  const startedAt = performance.now();
  try {
    await expect(adapter.connect({
      mode: 'remote',
      runtimeId: `0x${'11'.repeat(20)}`,
      wsUrl: `ws://127.0.0.1:${stalled.port}/ws`,
      authKey: 'unused',
      openTimeoutMs: 1_000,
      requestTimeoutMs: 15_000,
      reconnectMaxMs: 0,
    })).rejects.toThrow('runtime adapter socket open timed out after 1000ms');
    const elapsedMs = performance.now() - startedAt;
    expect(elapsedMs).toBeGreaterThanOrEqual(950);
    expect(elapsedMs).toBeLessThan(5_000);
  } finally {
    adapter.disconnect();
    stalled.stop(true);
  }
});

for (const wsUrl of ['ws://example.com/rpc', 'ws://192.0.2.1/rpc']) {
  test(`authenticated remote connect refuses plaintext transport: ${wsUrl}`, async () => {
    const adapter = new RemoteRuntimeAdapter();
    await expect(adapter.connect({ mode: 'remote', wsUrl, authKey: 'capability' }))
      .rejects.toMatchObject({ code: 'E_UNAUTHORIZED' });
  });
}

test('heightFromPayload and runtimeHeightFromReply isolate canonical Runtime height', () => {
  expect(heightFromPayload(null)).toBe(0);
  expect(heightFromPayload({ height: Number.NaN })).toBe(0);
  expect(heightFromPayload({ height: Number.POSITIVE_INFINITY })).toBe(0);
  expect(heightFromPayload({ height: -5 })).toBe(0);
  expect(heightFromPayload({ height: 12.9 })).toBe(0);
  expect(heightFromPayload({ height: '42' })).toBe(0);
  expect(heightFromPayload({ height: 12 })).toBe(12);
  expect(heightFromPayload({ latestHeight: 7, head: { latestHeight: 15 } })).toBe(15);

  const entityPayload = { entityId: ENTITY_A, height: 500 };
  for (const request of [
    { op: 'auth' },
    { op: 'control' },
    { op: 'control', controlAction: 'unknown' },
    { op: 'cross-j-intent' },
    { op: 'read', path: `entity/${ENTITY_A}` },
    { op: 'read', path: `entity/${ENTITY_A}/settlement-counters` },
    { op: 'read', path: `entity/${ENTITY_A}/accounts` },
    { op: 'read', path: `entity/${ENTITY_A}/account/${ENTITY_B}/swap-history` },
    { op: 'read', path: 'entities' },
  ]) {
    expect(runtimeHeightFromReply(request, entityPayload)).toBeNull();
  }

  for (const request of [
    { op: 'send' },
    { op: 'brainvault-derive' },
    { op: 'read', path: 'head' },
    { op: 'read', path: '/view-frame/' },
    { op: 'read', path: 'graph-frame' },
    { op: 'read', path: 'timeline-index' },
    { op: 'read', path: 'activity' },
    { op: 'read', path: 'solvency-summary' },
    { op: 'read', path: 'frame/latest' },
    { op: 'read', path: `entity/${ENTITY_A}/queued-payment` },
  ]) {
    expect(runtimeHeightFromReply(request, { height: 42 })).toBe(42);
  }
  expect(runtimeHeightFromReply({ op: 'read', path: `entity/${ENTITY_A}/lending` }, { atHeight: 51 })).toBe(51);
  expect(runtimeHeightFromReply({ op: 'read', path: `entity/${ENTITY_A}/cross-order/ord-1` }, { runtimeHeight: 52 })).toBe(52);
  expect(runtimeHeightFromReply({ op: 'numbered-registration' }, { committedHeight: 53 })).toBe(53);
  expect(runtimeHeightFromReply({ op: 'control', controlAction: 'verify-chain' }, { latestHeight: 54 })).toBe(54);
  expect(runtimeHeightFromReply({ op: 'control', controlAction: 'authorize-evm-fees' }, { height: 55 })).toBe(55);
  expect(runtimeHeightFromReply({ op: 'control', controlAction: 'settlement-evidence' }, { runtimeHeight: 56 })).toBe(56);
  expect(runtimeHeightFromReply({ op: 'read', path: 'head' }, { latestHeight: 0 })).toBeNull();
  expect(runtimeHeightFromReply({ op: 'read', path: 'head' }, { latestHeight: 42.5 })).toBeNull();
  expect(runtimeHeightFromReply({ op: 'read', path: 'head' }, { latestHeight: '42' })).toBeNull();
  expect(runtimeHeightFromReply({ op: 'read', path: 'entity//queued-payment' }, { height: 42 })).toBeNull();
  expect(runtimeHeightFromReply({ op: 'read', path: 'entity//lending' }, { atHeight: 42 })).toBeNull();
  expect(runtimeHeightFromReply({ op: 'read', path: 'entity/ /lending' }, { atHeight: 42 })).toBeNull();
  expect(runtimeHeightFromReply({ op: 'read', path: 'entity//cross-order/ord-1' }, { runtimeHeight: 42 })).toBeNull();
});

test('remote adapter ignores Entity height replies so the next tick never looks like a rollback', async () => {
  const previousWebSocket = globalThis.WebSocket;
  let socket: TestSocket | null = null;

  class EntityHeightWebSocket {
    static readonly OPEN = 1;
    binaryType = 'arraybuffer';
    readyState = 0;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: ((event?: { code: number; reason: string }) => void) | null = null;

    constructor(_url: string) {
      socket = this;
      setTimeout(() => {
        this.readyState = EntityHeightWebSocket.OPEN;
        this.onopen?.();
      }, 0);
    }

    send(raw: unknown): void {
      const request = decodeTestRuntimeAdapterMessage<{
        id: string;
        op: string;
        path?: string;
        challenge?: string;
      }>(raw);
      if (request.op === 'auth') {
        const identity = signRuntimeAdapterServerIdentity(identityEnv, request.challenge || '');
        this.respond(request.id, {
          authLevel: 'inspect',
          commandLaneKind: 'capability',
          currentHeight: 10,
          nextCommandSequence: 1,
          commandReady: true,
          commandReadyReason: null,
          ...identity,
        });
        return;
      }
      if (request.op === 'read' && request.path === `entity/${ENTITY_A}`) {
        this.respond(request.id, { entityId: ENTITY_A, height: 500 });
        return;
      }
      this.respond(request.id, { height: 10 });
    }

    private respond(inReplyTo: string, payload: unknown): void {
      setTimeout(() => this.onmessage?.({ data: encodeRuntimeAdapterMessage({
        v: XLN_PROTOCOL_VERSION, inReplyTo, ok: true, payload,
      }) }), 0);
    }

    close(): void {
      this.readyState = 3;
      this.onclose?.();
    }
  }

  (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
    EntityHeightWebSocket as unknown as typeof WebSocket;
  const adapter = new RemoteRuntimeAdapter();
  const heights: number[] = [];
  adapter.onChange(height => heights.push(height));
  try {
    await adapter.connect({
      mode: 'remote',
      wsUrl: 'ws://localhost/rpc',
      authKey: 'token',
      reconnectMaxMs: 1_000,
      requestTimeoutMs: 1_000,
    });
    expect(adapter.currentHeight).toBe(10);
    heights.length = 0;

    const entity = await adapter.read<{ entityId: string; height: number }>(`entity/${ENTITY_A}`);
    expect(entity.height).toBe(500);
    expect(adapter.currentHeight).toBe(10);
    expect(heights).toEqual([]);

    pushTick(socket, 11);
    expect(adapter.currentHeight).toBe(11);
    expect(heights).toEqual([11]);

    // The wire schema rejects a fractional tick height before it can reach noteHeight.
    expect(() => pushTick(socket, 11.5)).toThrow('RADAPTER_PUSH_HEIGHT_INVALID:11.5');
    expect(adapter.currentHeight).toBe(11);
    expect(heights).toEqual([11]);
  } finally {
    adapter.disconnect();
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = previousWebSocket;
  }
});

test('remote adapter rejects auth reply with non-integer currentHeight', async () => {
  const previousWebSocket = globalThis.WebSocket;

  class BadAuthHeightWebSocket {
    static readonly OPEN = 1;
    binaryType = 'arraybuffer';
    readyState = 0;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: ((event?: { code: number; reason: string }) => void) | null = null;

    constructor(_url: string) {
      setTimeout(() => {
        this.readyState = BadAuthHeightWebSocket.OPEN;
        this.onopen?.();
      }, 0);
    }

    send(raw: unknown): void {
      const request = decodeTestRuntimeAdapterMessage<{ id: string; op: string; challenge?: string }>(raw);
      if (request.op !== 'auth') return;
      const identity = signRuntimeAdapterServerIdentity(identityEnv, request.challenge || '');
      setTimeout(() => this.onmessage?.({ data: encodeRuntimeAdapterMessage({
        v: XLN_PROTOCOL_VERSION,
        inReplyTo: request.id,
        ok: true,
        payload: {
          authLevel: 'inspect',
          commandLaneKind: 'capability',
          currentHeight: 10.5,
          nextCommandSequence: 1,
          commandReady: true,
          commandReadyReason: null,
          ...identity,
        },
      }) }), 0);
    }

    close(): void {
      this.readyState = 3;
      this.onclose?.();
    }
  }

  (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
    BadAuthHeightWebSocket as unknown as typeof WebSocket;
  const adapter = new RemoteRuntimeAdapter();
  try {
    await expect(adapter.connect({
      mode: 'remote',
      wsUrl: 'ws://localhost/rpc',
      authKey: 'token',
      reconnectMaxMs: 1_000,
      requestTimeoutMs: 1_000,
    })).rejects.toMatchObject({ code: 'E_UNAUTHORIZED' });
    expect(adapter.currentHeight).toBe(0);
  } finally {
    adapter.disconnect();
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = previousWebSocket;
  }
});
