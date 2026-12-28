import { expect, test } from 'bun:test';
import { reserveRelayUpgrade, RelaySlot } from '../../../node/network/relay/admission';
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

test('queued bytes block new sends without evicting accepted work, then signal readiness once', () => {
  const { connect } = relay();
  const full = Math.max(32 * MiB, resolveRuntimeWsMaxMessageBytes());
  const a = connect('192.0.2.10');
  const b = connect('192.0.2.11');
  const c = connect('192.0.2.12');
  expect(a.canSend(full)).toBe(true);
  a.noteBuffered(full);
  expect(a.canSend(1)).toBe(false);
  b.noteBuffered(full);
  expect(c.canSend(1)).toBe(false);
  let ready = 0;
  c.whenWritable(() => { ready++; });
  a.drain(0);
  expect(c.canSend(1)).toBe(true);
  expect(ready).toBe(1);
  b.release();
  expect(ready).toBe(1);
});

test('per-IP buffered bytes cap isolates a non-reading address and resists 1-byte trickle resets (node-2-1)', () => {
  const { connect } = relay();
  const full = Math.max(32 * MiB, resolveRuntimeWsMaxMessageBytes());
  const base = 10_000;
  const attacker1 = connect('198.51.100.7');
  const attacker2 = connect('198.51.100.7');
  const victim = connect('198.51.100.8');
  attacker1.bindSocket({ close: () => {} });
  attacker1.noteBuffered(full, base);
  expect(attacker2.canSend(1)).toBe(false);
  expect(victim.canSend(1)).toBe(true);
  // Draining 1 byte at a time must not reset the stall deadline.
  attacker1.noteBuffered(full - 1, base + 14_000);
  expect(attacker1.isStalled(base + 15_500)).toBe(true);
  // Draining >= 16 KiB resets the stall deadline cleanly.
  attacker1.noteBuffered(full - 1 - 16 * 1024, base + 16_000);
  expect(attacker1.isStalled(base + 16_500)).toBe(false);
  attacker1.drain(0);
  expect(attacker2.canSend(1)).toBe(true);
});

test('drain re-checks pool buffer after each wake and isolates throwing callbacks', () => {
  const { connect } = relay();
  const full = Math.max(32 * MiB, resolveRuntimeWsMaxMessageBytes());
  const holder = connect();
  const first = connect();
  const second = connect();
  const third = connect();
  holder.noteBuffered(full + 1);
  let wokeFirst = 0;
  let wokeSecond = 0;
  let wokeThird = 0;
  first.whenWritable(() => {
    wokeFirst++;
    first.noteBuffered(full + 1);
  });
  second.whenWritable(() => {
    wokeSecond++;
    throw new Error('waiter-boom');
  });
  third.whenWritable(() => {
    wokeThird++;
  });

  // First waiter immediately refills the pool above maxPayload; others stay queued.
  holder.drain(0);
  expect([wokeFirst, wokeSecond, wokeThird]).toEqual([1, 0, 0]);

  // Next drain throws from second waiter, yet third waiter still wakes.
  expect(() => first.drain(0)).toThrow('waiter-boom');
  expect([wokeFirst, wokeSecond, wokeThird]).toEqual([1, 1, 1]);
});

test('late drain after release does not leak pool.buffered or bufferedByIp (node-2-1)', () => {
  const store = createRelayStore('test-relay-leak');
  const slot = reserveRelayUpgrade(store, request, '203.0.113.50', 1_000) as RelaySlot;
  expect(slot instanceof RelaySlot).toBe(true);
  slot.noteBuffered(4 * MiB);
  expect(store.admission!.buffered).toBe(4 * MiB);
  expect(store.admission!.bufferedByIp.get('203.0.113.50')).toBe(4 * MiB);

  slot.release();
  expect(store.admission!.buffered).toBe(0);
  expect(store.admission!.bufferedByIp.has('203.0.113.50')).toBe(false);

  // Late WS drain callback after release must be ignored completely.
  slot.drain(2 * MiB);
  expect(store.admission!.buffered).toBe(0);
  expect(store.admission!.bufferedByIp.has('203.0.113.50')).toBe(false);
});

test('per-IP whenWritable waiter wakes when sibling socket releases buffer (node-2-1)', () => {
  const store = createRelayStore('test-relay-ip-waiters');
  const a = reserveRelayUpgrade(store, request, '203.0.113.51', 1_000) as RelaySlot;
  const b = reserveRelayUpgrade(store, request, '203.0.113.51', 1_000) as RelaySlot;
  a.noteBuffered(12 * MiB);
  expect(b.canSend(store.admission!.perIpBufferedCap)).toBe(false);
  let woke = 0;
  b.whenWritable(() => { woke += 1; });
  expect(woke).toBe(0);
  a.release();
  expect(woke).toBe(1);
  b.release();
});

test('relay stall timer counts cumulative drain progress within the same window', () => {
  const store = createRelayStore('test-relay-stall-window');
  const slot = reserveRelayUpgrade(store, request, '203.0.113.52', 1_000) as RelaySlot;
  let closed = false;
  let liveBuffered = 64 * 1024;
  let scheduled: (() => void) | null = null;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = ((fn: () => void) => {
    scheduled = fn;
    return { unref() {} } as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = (() => {
    scheduled = null;
  }) as typeof clearTimeout;
  try {
    slot.bindSocket({
      getBufferedAmount: () => liveBuffered,
      close: () => { closed = true; },
    });
    slot.noteBuffered(64 * 1024, 1_000);
    // 10 KiB drains before timer expiry (below 16 KiB threshold on its own).
    liveBuffered = 54 * 1024;
    slot.noteBuffered(54 * 1024, 2_000);
    // Another 10 KiB drains before expiry -> 20 KiB total in window must keep socket open.
    liveBuffered = 44 * 1024;
    expect(scheduled).not.toBeNull();
    scheduled!();
    expect(closed).toBe(false);
    expect(scheduled).not.toBeNull();
    expect(store.admission!.buffered).toBe(44 * 1024);
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    slot.release();
  }
});

test('release isolates throwing pool waiters before flushing ipWaiters', () => {
  const store = createRelayStore('test-relay-release-isolate');
  const a = reserveRelayUpgrade(store, request, '203.0.113.53', 1_000) as RelaySlot;
  const b = reserveRelayUpgrade(store, request, '203.0.113.53', 1_000) as RelaySlot;
  const c = reserveRelayUpgrade(store, request, '203.0.113.54', 1_000) as RelaySlot;
  a.noteBuffered(12 * MiB);
  let ipWoke = 0;
  b.whenWritable(() => { ipWoke += 1; });
  store.admission!.waiters.set(c, () => { throw new Error('pool-waiter-boom'); });
  expect(() => a.release()).toThrow('pool-waiter-boom');
  expect(ipWoke).toBe(1);
  expect(store.admission!.ipWaiters.has('203.0.113.53')).toBe(false);
  b.release();
  c.release();
});

test('stall timer closes socket even when a waiter throws and does not re-arm on trickle drain', () => {
  const store = createRelayStore('test-relay-stall-throw');
  const a = reserveRelayUpgrade(store, request, '203.0.113.55', 1_000) as RelaySlot;
  const b = reserveRelayUpgrade(store, request, '203.0.113.56', 1_000) as RelaySlot;
  let closed = false;
  let liveBuffered = 64 * 1024;
  let scheduled: (() => void) | null = null;
  let drainCalls = 0;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = ((fn: () => void) => {
    scheduled = fn;
    return { unref() {} } as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = (() => {
    scheduled = null;
  }) as typeof clearTimeout;
  try {
    a.bindSocket({ getBufferedAmount: () => liveBuffered, close: () => { closed = true; } });
    a.noteBuffered(64 * 1024, 1_000);
    // Waiter throws during stalled release -> socket must still close.
    store.admission!.waiters.set(b, () => { drainCalls += 1; throw new Error('stall-waiter-boom'); });
    // Trickle drain (< 16 KiB) must NOT wake waiter or re-arm timer.
    liveBuffered = 60 * 1024;
    expect(() => scheduled!()).toThrow('stall-waiter-boom');
    expect(closed).toBe(true);
    expect(scheduled).toBeNull();
    expect(drainCalls).toBe(1);
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    a.release();
    b.release();
  }
});
