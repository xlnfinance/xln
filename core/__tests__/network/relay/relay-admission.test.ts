import { expect, test } from 'bun:test';
import { reserveRelayUpgrade, type RelaySlot } from '../../../node/network/relay/admission';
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
    store,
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

test('an empty sibling socket wakes exactly once when its address can fit the dropped frame', () => {
  const { connect } = relay();
  const full = Math.max(32 * MiB, resolveRuntimeWsMaxMessageBytes());
  const cap = Math.max(32 * MiB, Math.floor(full / 2));
  const holder = connect();
  const sibling = connect();
  holder.noteBuffered(cap);
  expect(sibling.canSend(2)).toBe(false);
  let ready = 0;
  sibling.whenWritable(() => { ready++; }, 2);
  holder.drain(cap - 1);
  expect(ready).toBe(0);
  holder.drain(cap - 2);
  expect(sibling.canSend(2)).toBe(true);
  expect(ready).toBe(1);
  holder.release();
  expect(ready).toBe(1);
});

test('late drain after release cannot re-add bytes to either buffer counter', () => {
  const { connect, store } = relay();
  const slot = connect();
  const pool = store.admission!;
  slot.noteBuffered(4 * MiB);
  expect(pool.buffered).toBe(4 * MiB);
  expect(pool.bufferedByIp.get(remote)).toBe(4 * MiB);
  slot.release();
  expect(pool.buffered).toBe(0);
  expect(pool.bufferedByIp.has(remote)).toBe(false);
  slot.drain(2 * MiB);
  expect(pool.buffered).toBe(0);
  expect(pool.bufferedByIp.has(remote)).toBe(false);
});

test('a default-size waiter wakes on sibling release below the global limit', () => {
  const { connect, store } = relay();
  const holder = connect();
  const sibling = connect();
  holder.noteBuffered(12 * MiB);
  expect(sibling.canSend(store.admission!.perIpBufferedCap)).toBe(false);
  let woke = 0;
  sibling.whenWritable(() => { woke++; });
  expect(woke).toBe(0);
  holder.release();
  expect(woke).toBe(1);
  sibling.release();
});

test('releasing an address holder wakes open siblings and forgets closed ones', () => {
  const { connect } = relay();
  const full = Math.max(32 * MiB, resolveRuntimeWsMaxMessageBytes());
  const holder = connect();
  const sibling = connect();
  const closed = connect();
  holder.noteBuffered(full);
  expect(sibling.canSend(full)).toBe(false);
  const ready: string[] = [];
  sibling.whenWritable(() => { ready.push('open'); }, full);
  closed.whenWritable(() => { ready.push('closed'); }, full);
  closed.release();
  holder.drain(1);
  expect(ready).toEqual([]);
  holder.release();
  expect(ready).toEqual(['open']);
  holder.drain(full);
  expect(sibling.canSend(full)).toBe(true);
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

test('two partial drains count together within the current stall window', () => {
  const { connect } = relay();
  const slot = connect();
  slot.bindSocket({ close() {} });
  try {
    slot.noteBuffered(64 * 1024, 1_000);
    // At the deadline, include bytes drained since the last notification.
    expect(slot.isStalled(16_500, 60 * 1024)).toBe(true);
    expect(slot.isStalled(16_500, 0)).toBe(false);
    slot.drain(54 * 1024);
    expect(slot.isStalled(16_500, 49 * 1024)).toBe(true);
    expect(slot.isStalled(16_500, 48 * 1024)).toBe(false);
    slot.drain(44 * 1024);
    expect(slot.isStalled(16_500)).toBe(false);
  } finally {
    slot.release();
  }
});

test('a throwing pool waiter cannot block an eligible sibling on release', () => {
  const { connect } = relay();
  const holder = connect();
  const sibling = connect();
  const unrelated = connect('203.0.113.53');
  const full = Math.max(32 * MiB, resolveRuntimeWsMaxMessageBytes());
  holder.noteBuffered(Math.max(32 * MiB, Math.floor(full / 2)));
  unrelated.noteBuffered(full);
  let resumed = 0;
  const waiting = connect('203.0.113.54');
  waiting.whenWritable(() => { throw new Error('pool-waiter-boom'); }, 1);
  sibling.whenWritable(() => { resumed++; }, 1);
  expect(() => holder.release()).toThrow('pool-waiter-boom');
  expect(resumed).toBe(1);
  unrelated.release();
  waiting.release();
  sibling.release();
});
