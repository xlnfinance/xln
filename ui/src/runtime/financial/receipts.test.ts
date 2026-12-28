import { afterEach, expect, test } from 'bun:test';
import { directPaymentReceipts } from '@xln/core/node/api/runtime-adapter/read/direct-payment-receipts';
import { paymentSubmissionKey } from './payment-receipt-view';
import { useReceipts } from './receipt-state';
import { outcomeNotice } from './outcomes';
import type { CommandOutcomeEvent, PaymentTerminalEvent } from '@xln/frontend/lib/stores/network/paymentTerminalMonitor';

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

test('starting a payment retires the previous credit notice until a new receipt commits', () => {
  const payer = '0x' + '11'.repeat(32);
  const hub = '0x' + '22'.repeat(32);
  const [credit] = directPaymentReceipts({
    message: 'AccountFrameReceived', id: 1, level: 'info', category: 'system', timestamp: 1234,
    data: {
      entityId: payer, counterpartyId: hub, accountFrameHash: '0x' + '33'.repeat(32),
      accountTxs: [{ type: 'direct_payment', data: {
        fromEntityId: hub, toEntityId: payer, tokenId: 1, amount: 100_000_000n, deliveryMode: 'direct', route: [payer],
      } }],
    },
  });
  expect(credit?.message).toBe('DirectPaymentReceived');
  const receipts = useReceipts.getState;
  receipts().show({ runtimeId: 'runtime', height: 10, name: 'DirectPaymentReceived', data: credit?.data ?? {} });
  expect(receipts().latest?.data['amount']).toBe('100000000');

  const key = paymentSubmissionKey(payer, hub, 1, '25000000');
  receipts().markSubmitted(key);
  expect(receipts().latest).toBeNull();
  expect(receipts().opened).toBeNull();
  expect(receipts().pendingSubmissions[key]).toHaveLength(1);

  receipts().show({
    runtimeId: 'runtime', height: 12, name: 'HtlcFinalized',
    data: { fromEntity: payer, toEntity: hub, amount: '25000000', tokenId: 1, hashlock: '0x' + '44'.repeat(32) },
  });
  receipts().open();
  expect(receipts().opened).toMatchObject({ name: 'HtlcFinalized', height: 12, data: { amount: '25000000' } });
  expect(receipts().pendingSubmissions[key]).toBeUndefined();
});

test('starting another payment keeps the open receipt and allows fresh incoming notices', () => {
  useReceipts.getState().show(event(10));
  useReceipts.getState().open();
  useReceipts.getState().show(event(11));
  useReceipts.getState().markSubmitted(paymentSubmissionKey('alice', 'bob', 1, '25000000'));
  expect(useReceipts.getState().opened?.height).toBe(10);
  expect(useReceipts.getState().latest).toBeNull();
  useReceipts.getState().show(event(12));
  expect(useReceipts.getState().latest?.height).toBe(12);
  expect(useReceipts.getState().opened?.height).toBe(10);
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

test('every confirmed command ends in one plain notice', () => {
  const notice = (name: CommandOutcomeEvent['name'], data: Record<string, unknown>) =>
    outcomeNotice({ runtimeId: 'runtime', height: 9, name, data }, (tokenId, amount) => `${amount} T${tokenId}`);
  const order = { entityId: 'me', makerEntityId: 'me', offerId: 'o1', giveTokenId: 1, wantTokenId: 2, remainingGiveAmount: 40n };
  const fill = { ...order, giveAmount: 60n, wantAmount: 30n, feeAmount: 1n };

  expect(notice('CommandRefused', { txType: 'swap_offer', reason: 'Too many open same-j swap offers: max 32' })).toMatchObject({
    kind: 'danger',
    text: 'Order was not placed. This account already holds as many open orders as it can. Cancel one of them and try again.',
  });
  expect(notice('CommandRefused', { txType: 'htlcPayment', reason: 'SOME_NEW_CODE:1' })?.text)
    .toBe('Payment was not sent. Your money stays where it was. The exact reason is in Activity.');
  expect(notice('CommandRefused', { txType: 'j_event_claim', reason: 'late' })).toBeNull();
  const votedDown = 'ENTITY_PROPOSAL_VOTED_DOWN';
  expect(notice('CommandRefused', { txType: 'propose', reason: votedDown })?.text)
    .toBe('Your board did not agree. The board voted against this request. Nothing was done.');
  expect(notice('CommandRefused', { txType: 'directPayment', reason: votedDown })?.text)
    .toBe('Payment was not sent. The board voted against this request. Nothing was done.');
  expect(notice('PaymentSent', { targetEntityId: 'bob', tokenId: 1, amount: 5n })?.text).toBe('Payment sent: 5 T1.');
  expect(notice('PaymentFailed', { targetEntityId: 'bob', tokenId: 1, amount: 5n, reason: 'insufficient_capacity' })?.text)
    .toBe('Payment of 5 T1 was not sent. You do not have that much free in this account. Your money stays where it was.');

  expect(notice('SwapFilled', { ...fill, closed: false })?.text).toBe('Order filled: 60 T1 → 29 T2. 40 T1 is still in the order.');
  expect(notice('SwapFilled', { ...fill, closed: true })?.text).toBe('Order filled: 60 T1 → 29 T2. The other 40 T1 is free again.');
  expect(notice('SwapFilled', { ...fill, entityId: 'hub', closed: true })).toBeNull();
  expect(notice('SwapClosed', { ...order, reason: 'cancel_request' })).toMatchObject({ kind: 'info', text: 'Order cancelled. 40 T1 is free again.' });
  expect(notice('SwapClosed', { ...order, reason: 'outside-anchor-band:12' })).toMatchObject({
    kind: 'danger',
    text: 'The hub closed your order without a trade. Its price is too far from the market. 40 T1 is free again.',
  });

  const cross = { orderId: 'x1', sourceTokenId: 1, sourceAmount: 60n, targetTokenId: 2, targetAmount: 30n };
  expect(notice('CrossSwapClosed', { ...cross, leg: 'target' })?.text).toBe('Swap across Jurisdictions finished. You received 30 T2 here.');
  expect(notice('CrossSwapClosed', { ...cross, leg: 'source', sourceAmount: 0n, targetAmount: 0n })?.text)
    .toBe('Order across Jurisdictions closed without a trade. The money in it is free again.');
});
