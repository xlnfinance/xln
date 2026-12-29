import { expect, test } from 'bun:test';
import { reserveRelayUpgrade, sendRelayPayload, type RelaySlot } from '../../../node/network/relay/admission';
import { createRelayStore } from '../../../node/network/relay/store';
import { MAX_WS_PREAUTH_MESSAGE_BYTES, resolveRuntimeWsMaxMessageBytes } from '../../../node/network/p2p/ws-protocol';

const request = new Request('http://localhost/relay', { headers: { upgrade: 'websocket' } });
const remote = '192.0.2.1';
const local = '127.0.0.1';
const MiB = 1024 * 1024;

const relay = () => {
  const store = createRelayStore('test-relay');
  const reserve = (ip = remote, at = 1_000, req = request) => reserveRelayUpgrade(store, req, ip, at);
  return {
    connect(...args: Parameters<typeof reserve>): RelaySlot {
      const slot = reserve(...args);
      if (slot instanceof Response) throw new Error('Unexpected relay refusal');
      return slot;
    },
    busy(...args: Parameters<typeof reserve>) {
      const response = reserve(...args);
      if (!(response instanceof Response)) throw new Error('Expected relay refusal');
      expect(response.status).toBe(429);
      expect(response.headers.get('Retry-After')).toBe('1');
    },
  };
};

test('pending HELLO slots expire independently of active connections and upgrade rates', () => {
  const { connect, busy } = relay();
  const slots = Array.from({ length: 32 }, () => connect());
  busy(remote, 2_000);
  const first = slots[0]!;
  expect(first.take(MAX_WS_PREAUTH_MESSAGE_BYTES + 1, false, false, 1_001)).toBeNull();
  first.take(MAX_WS_PREAUTH_MESSAGE_BYTES, false, false, 10_999)?.();
  expect(first.take(1, false, false, 11_000)).toBeNull();
  first.release();
  first.release();
  connect(remote, 11_000);
  busy(remote, 11_000);
  slots[1]!.activate();
  connect(remote, 11_000);
  busy(remote, 11_000);
});

test('public, proxy and direct localhost connections have distinct bounded capacity', () => {
  const { connect, busy } = relay();
  for (let i = 1; i <= 16; i++) {
    for (let j = 0; j < 32; j++) connect('192.0.2.' + i);
  }
  busy('192.0.2.17');
  busy(local, 1_000, new Request(request.url, { headers: { 'x-forwarded-for': remote } }));
  const burst = Array.from({ length: 5_000 }, () => connect(local));
  for (const peer of burst) peer.release();
});

test('an existing session survives both connection ceilings and frees its own slot on close', () => {
  const { connect, busy } = relay();
  const first = connect();
  first.activate();
  for (let i = 1; i < 128; i++) connect().activate();
  busy();
  for (let i = 0; i < 128; i++) connect(remote, 2_000).activate();
  busy(remote, 3_000);
  expect(first.take(64, true, false, 3_000)).toBeFunction();
  first.release();
  connect(remote, 3_000).release();
});

test('pending frame limits survive disconnect until admitted work finishes', () => {
  const { connect } = relay();
  const peers = Array.from({ length: 64 }, () => connect(local));
  const held = peers.flatMap(slot => Array.from({ length: 8 }, () => slot.take(1, false, true)));
  expect(held.every(Boolean)).toBe(true);
  const other = connect();
  expect(other.take(1, false, true)).toBeNull();
  peers[0]!.release();
  expect(other.take(1, false, true)).toBeNull();
  expect(other.take(1, true, false)).toBeFunction();
  held[0]!();
  expect(other.take(1, false, true)).toBeFunction();
  expect(peers[1]!.take(1, false, true)).toBeNull();
});

const LARGEST = Math.max(32 * MiB, resolveRuntimeWsMaxMessageBytes());
type Peer = Readonly<{ slot: RelaySlot; closes: string[]; socket: Parameters<typeof sendRelayPayload<Uint8Array>>[0]; holds(bytes: number): void }>;

/** Peers of one relay. `holds` sets what the kernel has not taken yet; only `slot.noteBuffered` is a drain event. */
const buffers = (stallMs = 15_000) => {
  const store = createRelayStore('test-relay-buffers');
  const connect = (ip: string): Peer => {
    const slot = reserveRelayUpgrade(store, request, ip, Date.now());
    if (slot instanceof Response) throw new Error('Unexpected relay refusal');
    store.admission!.stallMs = stallMs;
    let queued = 0;
    const closes: string[] = [];
    const socket = {
      data: { relaySlot: slot },
      getBufferedAmount: () => queued,
      send: (payload: Uint8Array) => payload.byteLength,
      close: (_code?: number, reason?: string) => { closes.push(String(reason)); },
    };
    slot.open(socket);
    slot.activate();
    return { slot, closes, socket, holds: bytes => { queued = bytes; } };
  };
  return { pool: () => store.admission!, connect };
};
const small = new Uint8Array(1);

test('two slow addresses with the largest messages leave room for a third one', () => {
  const { connect } = buffers();
  for (const ip of ['198.51.100.1', '198.51.100.2']) {
    const slow = connect(ip).slot;
    expect(slow.canSend(LARGEST)).toBe(true);
    slow.noteBuffered(LARGEST);
  }
  expect(connect('198.51.100.3').slot.canSend(LARGEST / 2)).toBe(true);
  expect(connect(local).slot.canSend(LARGEST)).toBe(true);
});

test('however many slow addresses take all they can, the next one can still be sent to', () => {
  const { connect, pool } = buffers();
  for (let i = 1; i <= 10; i++) {
    const { slot } = connect('198.51.100.' + i);
    let size = LARGEST;
    while (!slot.canSend(size)) size = Math.floor(size / 2);
    slot.noteBuffered(size);
  }
  expect(pool().buffered).toBeLessThan(3 * LARGEST);
  expect(connect('203.0.113.9').slot.canSend(64 * 1024)).toBe(true);
});

test('one address holds at most one largest message over all its sockets', () => {
  const { connect } = buffers();
  const [first, second] = [connect('198.51.100.7').slot, connect('198.51.100.7').slot];
  first.noteBuffered(8 * MiB);
  expect(second.canSend(LARGEST)).toBe(false);
  expect(second.canSend(LARGEST - 8 * MiB)).toBe(true);
  first.noteBuffered(LARGEST);
  expect(second.canSend(1)).toBe(false);
  expect(connect('198.51.100.8').slot.canSend(LARGEST)).toBe(true);
});

test('a waiter wakes once, only when its own message fits both the pool and its address', () => {
  const { connect } = buffers();
  const [sibling, waiting] = [connect('198.51.100.7').slot, connect('198.51.100.7').slot];
  const [x, y] = [connect('198.51.100.8').slot, connect('198.51.100.9').slot];
  for (const slot of [sibling, x, y]) slot.noteBuffered(LARGEST);
  let woke = 0;
  expect(waiting.canSend(MiB)).toBe(false);
  waiting.whenWritable(() => { woke += 1; }, MiB);
  // The pool has room again, the address has not.
  x.noteBuffered(0);
  y.noteBuffered(0);
  expect(woke).toBe(0);
  sibling.noteBuffered(LARGEST - MiB + 1);
  expect(woke).toBe(0);
  sibling.noteBuffered(LARGEST - MiB);
  expect(woke).toBe(1);
  sibling.release();
  expect(woke).toBe(1);
});

test('a socket waits for its smallest pending message and a closed waiter never wakes', () => {
  const { connect, pool } = buffers();
  const [holder, live, closed] = [connect(remote).slot, connect(remote).slot, connect(remote).slot];
  holder.noteBuffered(LARGEST);
  const woke: string[] = [];
  const notify = () => { woke.push('open'); };
  live.whenWritable(notify, 2);
  live.whenWritable(notify, MiB);
  closed.whenWritable(() => { woke.push('closed'); }, 1);
  closed.release();
  holder.noteBuffered(LARGEST - 1);
  expect(woke).toEqual([]);
  holder.noteBuffered(LARGEST - 2);
  holder.release();
  expect(woke).toEqual(['open']);
  expect(pool().waiters.size).toBe(0);
});

test('a socket with queued bytes is announced when it is empty, not for every few bytes', () => {
  const { slot } = buffers().connect(remote);
  slot.noteBuffered(8 * MiB);
  let woke = 0;
  slot.whenWritable(() => { woke += 1; }, 1);
  slot.noteBuffered(MiB);
  expect(woke).toBe(0);
  slot.noteBuffered(0);
  expect(woke).toBe(1);
});

test('a drain seen only by the next send wakes the waiter: no drain event follows an empty socket', () => {
  const { slot, socket, holds } = buffers().connect(remote);
  slot.noteBuffered(10 * MiB);
  let woke = 0;
  slot.whenWritable(() => { woke += 1; }, MiB);
  holds(0);
  expect(sendRelayPayload(socket, small)).toBe(1);
  expect(woke).toBe(1);
});

test('a waiter that refills the pool leaves the later ones waiting; one that throws harms nobody', () => {
  const { connect, pool } = buffers();
  const [holder, first, second, third] = [connect(remote).slot, connect(remote).slot, connect(remote).slot, connect(remote).slot];
  holder.noteBuffered(LARGEST);
  const woke: string[] = [];
  first.whenWritable(() => { woke.push('first'); first.noteBuffered(LARGEST); }, 1);
  second.whenWritable(() => { woke.push('second'); throw new Error('waiter-boom'); }, 1);
  third.whenWritable(() => { woke.push('third'); }, 1);
  holder.noteBuffered(0);
  expect(woke).toEqual(['first']);
  first.release();
  expect(woke).toEqual(['first', 'second', 'third']);
  expect([pool().buffered, pool().bufferedByIp.size, pool().waiters.size]).toEqual([0, 0, 0]);
});

test('a stalled socket is closed although the waiter it frees throws', async () => {
  const { connect, pool } = buffers(30);
  const [stalled, sibling] = [connect(remote), connect(remote)];
  stalled.holds(LARGEST);
  stalled.slot.noteBuffered(LARGEST);
  let woke = 0;
  sibling.slot.whenWritable(() => { woke += 1; throw new Error('waiter-boom'); }, 1);
  await Bun.sleep(80);
  expect(stalled.closes).toEqual(['send-buffer-stalled']);
  expect([woke, pool().buffered]).toEqual([1, 0]);
});

test('a failed socket read or close cannot keep its queue reserved', async () => {
  const { connect, pool } = buffers(30);
  const stalled = connect(remote);
  stalled.socket.getBufferedAmount = () => { throw new Error('read failed'); };
  stalled.socket.close = () => { throw new Error('close failed'); };
  stalled.slot.noteBuffered(LARGEST);
  await Bun.sleep(80);
  expect(stalled.slot.canSend(1)).toBe(false);
  expect([pool().buffered, pool().bufferedByIp.size]).toEqual([0, 0]);
});

test('16 KiB in a window keep a slow socket, a trickle does not, and an operator socket has no window', async () => {
  const { connect } = buffers(200);
  const [slow, trickle, own] = [connect(remote), connect(remote), connect(local)];
  for (const peer of [slow, trickle, own]) {
    peer.holds(64 * 1024);
    peer.slot.noteBuffered(64 * 1024);
  }
  await Bun.sleep(100);
  slow.slot.noteBuffered(54 * 1024);
  trickle.slot.noteBuffered(64 * 1024 - 1);
  // The rest of the 16 KiB leaves without a drain event.
  slow.holds(44 * 1024);
  await Bun.sleep(200);
  expect([slow.closes, trickle.closes, own.closes]).toEqual([[], ['send-buffer-stalled'], []]);
  for (const peer of [slow, trickle, own]) peer.slot.release();
});

test('a closed socket counts nothing, whatever it reported before or reports after', () => {
  const { connect, pool } = buffers();
  for (const bytes of [4 * MiB, -10]) {
    const { slot } = connect(remote);
    slot.noteBuffered(bytes);
    slot.release();
    slot.noteBuffered(2 * MiB);
    expect([pool().buffered, pool().bufferedByIp.size]).toEqual([0, 0]);
  }
});
