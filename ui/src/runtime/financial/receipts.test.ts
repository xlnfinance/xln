import { afterEach, expect, test } from 'bun:test';
import { paymentSubmissionKey } from './payment-receipt-view';
import { useReceipts } from './receipt-state';
import type { PaymentTerminalEvent } from '@xln/frontend/lib/stores/network/paymentTerminalMonitor';

const event = (height: number): PaymentTerminalEvent => ({
  runtimeId: 'runtime', height, name: 'HtlcReceived',
  data: { amount: '1000000', tokenId: 1, hashlock: `payment-${height}` },
});
afterEach(() => useReceipts.getState().dismiss());

test('committed payments notify without opening a receipt or replacing one the user is reading', () => {
  useReceipts.getState().show(event(10));
  expect(useReceipts.getState().latest?.height).toBe(10);
  expect(useReceipts.getState().opened).toBeNull();
  useReceipts.getState().open();
  expect(useReceipts.getState().latest).toBeNull();
  expect(useReceipts.getState().opened?.height).toBe(10);
  useReceipts.getState().show(event(11));
  expect(useReceipts.getState().latest?.height).toBe(11);
  expect(useReceipts.getState().opened?.height).toBe(10);
  useReceipts.getState().close();
  expect(useReceipts.getState().latest?.height).toBe(11);
  expect(useReceipts.getState().opened).toBeNull();
});

test('owner switch clears both the notification and an explicitly opened receipt', () => {
  useReceipts.getState().show(event(10));
  useReceipts.getState().open();
  useReceipts.getState().show(event(11));
  useReceipts.getState().dismiss();
  expect(useReceipts.getState().latest).toBeNull();
  expect(useReceipts.getState().opened).toBeNull();
});

test('binds client-observed latency per payment key, rejects ambiguous concurrent tuples, and clears failed submits', () => {
  const realNow = Date.now;
  let clock = 100_000;
  Date.now = () => clock;
  try {
    const keyA = paymentSubmissionKey('alice', 'bob', 1, '1000000');
    const keyB = paymentSubmissionKey('alice', 'carol', 1, '2000000');
    useReceipts.getState().markSubmitted(keyA, 99_877);
    useReceipts.getState().markSubmitted(keyB, 99_750);

    // Distinct concurrent payment B finalizes first without consuming A.
    useReceipts.getState().show({
      runtimeId: 'runtime',
      height: 12,
      name: 'HtlcFinalized',
      data: { fromEntity: 'alice', toEntity: 'carol', amount: '2000000', tokenId: 1, hashlock: 'pay-b' },
    });
    expect(useReceipts.getState().latest?.elapsedMs).toBe(250);

    // Original payment A finalizes later with its own exact elapsed time.
    clock = 100_100;
    useReceipts.getState().show({
      runtimeId: 'runtime',
      height: 13,
      name: 'HtlcFinalized',
      data: { fromEntity: 'alice', toEntity: 'bob', amount: '1000000', tokenId: 1, hashlock: 'pay-a' },
    });
    expect(useReceipts.getState().latest?.elapsedMs).toBe(223);
    expect(useReceipts.getState().pendingSubmissions[keyA]).toBeUndefined();

    // Failed submission cleared cleanly so next unrelated payment does not inherit its time.
    const failedId = useReceipts.getState().markSubmitted(keyA, 100_000);
    useReceipts.getState().clearSubmitted(keyA, failedId);
    clock = 100_250;
    useReceipts.getState().show({
      runtimeId: 'runtime',
      height: 14,
      name: 'HtlcFinalized',
      data: { fromEntity: 'alice', toEntity: 'bob', amount: '1000000', tokenId: 1, hashlock: 'pay-c' },
    });
    expect(useReceipts.getState().latest?.elapsedMs).toBeNull();

    // Concurrent identical-tuple sends A & B stay tainted even if C joins before B finishes; fails also dequeue cleanly.
    useReceipts.getState().markSubmitted(keyA, 100_000); // A
    useReceipts.getState().markSubmitted(keyA, 100_050); // B overlaps A
    useReceipts.getState().show({
      runtimeId: 'runtime',
      height: 15,
      name: 'HtlcFinalized',
      data: { fromEntity: 'alice', toEntity: 'bob', amount: '1000000', tokenId: 1, hashlock: 'pay-a2' },
    });
    expect(useReceipts.getState().latest?.elapsedMs).toBeNull();
    clock = 100_100;
    useReceipts.getState().markSubmitted(keyA, 100_100); // C overlaps still-in-flight B
    clock = 100_200;
    useReceipts.getState().show({
      runtimeId: 'runtime',
      height: 16,
      name: 'HtlcFailed',
      data: { fromEntity: 'alice', toEntity: 'bob', amount: '1000000', tokenId: 1, hashlock: 'pay-b2' },
    });
    expect(useReceipts.getState().latest?.elapsedMs).toBeNull();
    clock = 100_300;
    useReceipts.getState().show({
      runtimeId: 'runtime',
      height: 17,
      name: 'HtlcFinalized',
      data: { fromEntity: 'alice', toEntity: 'bob', amount: '1000000', tokenId: 1, hashlock: 'pay-c2' },
    });
    expect(useReceipts.getState().latest?.elapsedMs).toBeNull();
    expect(useReceipts.getState().pendingSubmissions[keyA]).toBeUndefined();

    // Fresh solo send D after queue drains resolves cleanly again.
    useReceipts.getState().markSubmitted(keyA, 100_300);
    clock = 100_420;
    useReceipts.getState().show({
      runtimeId: 'runtime',
      height: 18,
      name: 'HtlcFinalized',
      data: { fromEntity: 'alice', toEntity: 'bob', amount: '1000000', tokenId: 1, hashlock: 'pay-d2' },
    });
    expect(useReceipts.getState().latest?.elapsedMs).toBe(120);

    // Send A unresolved after 60_001ms still taints new overlapping B so A cannot borrow B's clock.
    useReceipts.getState().markSubmitted(keyA, 200_000);
    clock = 260_001;
    useReceipts.getState().markSubmitted(keyA, 260_001);
    clock = 260_101;
    useReceipts.getState().show({
      runtimeId: 'runtime',
      height: 19,
      name: 'HtlcFinalized',
      data: { fromEntity: 'alice', toEntity: 'bob', amount: '1000000', tokenId: 1, hashlock: 'pay-e1' },
    });
    expect(useReceipts.getState().latest?.elapsedMs).toBeNull();
    clock = 260_200;
    useReceipts.getState().show({
      runtimeId: 'runtime',
      height: 20,
      name: 'HtlcFinalized',
      data: { fromEntity: 'alice', toEntity: 'bob', amount: '1000000', tokenId: 1, hashlock: 'pay-e2' },
    });
    expect(useReceipts.getState().latest?.elapsedMs).toBeNull();
    expect(useReceipts.getState().pendingSubmissions[keyA]).toBeUndefined();
  } finally {
    Date.now = realNow;
  }
});
