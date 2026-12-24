import { expect, test } from 'bun:test';
import { readRuntimeFrameReceipts } from '../../../core/node/api/runtime-adapter/frame-receipts';
import {
  projectNotifications,
  RuntimeNotificationFeed,
} from '../../../core/node/api/runtime-adapter/read/notification-feed';
import { buildHtlcReceivedEventPayload } from '../../../core/protocol/htlc/events';
import type { FrameLogEntry } from '../../../core/types/logging';
import { createPaymentTerminalMonitor } from '../../../frontend/src/lib/stores/network/paymentTerminalMonitor';

const alice = '0x' + 'aa'.repeat(32);
const bob = '0x' + 'bb'.repeat(32);
const hub = '0x' + 'cc'.repeat(32);
const incoming = (id: number, entityId: string): FrameLogEntry => ({
  id,
  timestamp: 90,
  category: 'account',
  level: 'info',
  message: 'HtlcReceived',
  data: buildHtlcReceivedEventPayload({
    entityId,
    toEntity: entityId,
    receivedAtMs: 90,
    hashlock: '0x' + String(id).repeat(64),
    tokenId: 1,
    amount: 5_000_000n,
    description: 'Private invoice',
  }),
});

test('one committed page counts all owned wallets, hides payment details and only surfaces the selected receipts', async () => {
  const payment = incoming(2, bob);
  const logs = [
    incoming(1, alice),
    payment,
    { ...payment, id: 6 },
    incoming(3, hub),
    { ...payment, id: 4, message: 'HtlcFinalized' },
    { ...payment, id: 5, message: 'HtlcFailed' },
  ];
  const source = {
    async latestHeight() {
      return 9;
    },
    async *journals() {
      yield { height: 9, timestamp: 90, logs };
    },
  };
  const page = await readRuntimeFrameReceipts(source, { fromHeight: 9 });
  const feed = projectNotifications(page, alice, id => id === alice || id === bob);
  expect(feed.incoming).toEqual([{ height: 9, count: 2 }]);
  expect(feed.receipts[0]?.logs).toEqual([logs[0]!]);
  const signals: number[] = [];
  const focuses = new Set<(active: boolean) => void>();
  const events: string[] = [];
  const monitor = createPaymentTerminalMonitor({
    desktop: {
      setUnreadCount: count => signals.push(count),
      onWalletFocus: listener => {
        focuses.add(listener);
        return () => focuses.delete(listener);
      },
    },
    readPage: async () => ({ ...feed, scannedThroughHeight: feed.toHeight }),
    onEvent: event => events.push(event.name),
    onError: error => {
      throw error;
    },
  });
  const head = { runtimeId: 'wallet', entityId: alice, height: 8, connected: true };
  monitor.observe(head);
  monitor.observe({ ...head, height: 9 });
  await Bun.sleep(0);
  monitor.observe({ ...head, height: 9, entityId: bob });
  await Bun.sleep(0);
  expect(events).toEqual(['HtlcReceived']);
  expect(signals).toEqual([0, 2]);
  monitor.observe({ ...head, height: 9, connected: false });
  expect(signals).toEqual([0, 2]);
  for (const focus of focuses) focus(true);
  expect(signals).toEqual([0, 2, 0]);
  monitor.observe({ ...head, runtimeId: 'other', height: 9 });
  expect(signals).toEqual([0, 2, 0]);
  monitor.stop();
  expect(focuses.size).toBe(0);
});

test('replay, rewinds and read acknowledgments preserve an absolute unread count', () => {
  const feed = new RuntimeNotificationFeed(5);
  const items = [
    { height: 6, count: 3 },
    { height: 7, count: 2 },
  ];
  expect(feed.advance(7, items)).toBe(5);
  expect(feed.advance(7, items)).toBe(5);
  expect(feed.advance(6, [])).toBe(3);
  expect(feed.advance(7, [{ height: 7, count: 1 }])).toBe(4);
  expect(feed.markRead()).toBe(0);
  expect(feed.advance(8, items)).toBe(0);
});

test('a late page cannot notify after rollback or hide a replacement at the same height', async () => {
  const signals: number[] = [];
  const focuses = new Set<(active: boolean) => void>();
  const late = Promise.withResolvers<void>();
  let reads = 0;
  const monitor = createPaymentTerminalMonitor({
    desktop: {
      setUnreadCount: count => signals.push(count),
      onWalletFocus: listener => {
        focuses.add(listener);
        return () => focuses.delete(listener);
      },
    },
    readPage: async () => {
      const count = ++reads;
      if (count === 1) await late.promise;
      return { scannedThroughHeight: 9, incoming: [{ height: 9, count }], receipts: [] };
    },
    onEvent: () => {},
    onError: error => {
      throw error;
    },
  });
  const base = { runtimeId: 'wallet', entityId: alice, height: 8, connected: true };
  monitor.observe(base);
  monitor.observe({ ...base, height: 9 });
  monitor.observe(base);
  late.resolve();
  await Bun.sleep(0);
  expect(signals).toEqual([0]);
  monitor.observe({ ...base, height: 9 });
  await Bun.sleep(0);
  expect(signals).toEqual([0, 2]);
  monitor.stop();
  expect(focuses.size).toBe(0);
});

test('a count that starts late includes the payments above the last frame that its owner saw', async () => {
  const counts: number[] = [];
  const read: number[] = [];
  const monitor = createPaymentTerminalMonitor({
    desktop: { setUnreadCount: count => counts.push(count), seenThrough: runtimeId => runtimeId === 'mine' ? 5 : undefined },
    readPage: async ({ fromHeight, toHeight }) => {
      read.push(fromHeight);
      return { scannedThroughHeight: toHeight, receipts: [], incoming: [{ height: 5, count: 1 }, { height: 7, count: 2 }] };
    },
    onEvent: () => undefined,
    onError: error => { throw error; },
  });
  monitor.observe({ runtimeId: 'mine', entityId: alice, height: 9, connected: true });
  await Bun.sleep(1);
  expect(read).toEqual([6]);
  expect(counts).toEqual([0, 2]);
  monitor.stop();
});
