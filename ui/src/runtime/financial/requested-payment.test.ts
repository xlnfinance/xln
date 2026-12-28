import { expect, test } from 'bun:test';
import { directPaymentReceipts } from '@xln/core/node/api/runtime-adapter/read/direct-payment-receipts';
import { unwrittenPaymentNote } from '@xln/core/protocol/payments/delivery';
import type { AccountTx } from '@xln/core/types/account';
import type { FrameLogEntry } from '@xln/core/types/logging';
import { answers, createRequestedPayment, observeRequestedPayment, sameRequest } from './requested-payment';

const owner = '0x' + '11'.repeat(32);
const peer = '0x' + '22'.repeat(32);
const hub = '0x' + '33'.repeat(32);
const invoice = { runtimeId: 'wallet', entityId: owner, tokenId: 1, amount: 5n, description: 'tea', fromHeight: 9 };
const direct: Extract<AccountTx, { type: 'direct_payment' }> = {
  type: 'direct_payment',
  data: { fromEntityId: peer, toEntityId: owner, tokenId: 1, amount: 5n, description: 'tea', deliveryMode: 'direct', route: [owner] },
};
const committed = (entityId: string, counterpartyId: string, ...accountTxs: AccountTx[]): FrameLogEntry => ({
  message: 'AccountFrameReceived', id: 1, level: 'info', category: 'system', timestamp: 1234,
  data: { entityId, counterpartyId, accountTxs, accountFrameHash: '0x' + '44'.repeat(32) },
});

test('only the last committed Trusted leg can settle a request', () => {
  const data = { ...direct.data, deliveryMode: 'trusted' as const, trustedGatewayEntityId: hub };
  const first = committed(hub, peer, {
    type: 'direct_payment', data: { ...data, toEntityId: hub, amount: 6n, forwardAmount: 5n, route: [hub, owner] },
  });
  expect(directPaymentReceipts(first)).toEqual([]);
  const final = committed(owner, hub, { type: 'direct_payment', data: { ...data, fromEntityId: hub } });
  for (const message of ['PaymentSent', 'PaymentFailed', 'AccountFrameProposed']) {
    expect(directPaymentReceipts({ ...final, message })).toEqual([]);
  }
  expect(directPaymentReceipts(committed(peer, hub, direct))).toEqual([]);
  expect(directPaymentReceipts(committed(owner, peer, { type: 'direct_payment', data }))).toEqual([]);
  const [receipt] = directPaymentReceipts(final);
  const event = { runtimeId: invoice.runtimeId, height: 9, name: 'DirectPaymentReceived' as const, data: receipt?.data ?? {} };
  expect(answers(invoice, event)).toBe(true);
  expect(answers(invoice, { ...event, name: 'HtlcFinalized' })).toBe(false);
  expect(answers(invoice, { ...event, runtimeId: 'other' })).toBe(false);
  expect(answers(invoice, { ...event, height: 8 })).toBe(false);
  for (const change of [{ tokenId: 2 }, { entityId: hub }, { toEntity: hub }, { amount: '6' }, { description: '' }]) {
    expect(answers(invoice, { ...event, data: { ...event.data, ...change } })).toBe(false);
  }
});

test('one invoice keeps its first receipt even with two equal payments in one frame', () => {
  const frame = committed(owner, peer, direct, direct, {
    type: 'direct_payment', data: { ...direct.data, description: unwrittenPaymentNote(owner) },
  });
  const rows = directPaymentReceipts(frame);
  expect(rows).toHaveLength(3);
  expect(new Set(rows.map(row => row.data?.['paymentId'])).size).toBe(3);
  expect(rows[2]?.data?.['description']).toBeUndefined();
  const request = createRequestedPayment();
  request.setState({ invoice });
  for (const { data } of rows) observeRequestedPayment(request, {
    runtimeId: invoice.runtimeId, height: 9, name: 'DirectPaymentReceived', data: data ?? {},
  });
  expect(request.getState().incoming?.data).toEqual(rows[0]?.data);
});

test('a restored request keeps its original height only for the same terms and owner', () => {
  const later = { ...invoice, fromHeight: 15 };
  expect(sameRequest(invoice, later)).toBe(true);
  for (const change of [{ runtimeId: 'another' }, { entityId: peer }, { tokenId: 2 }, { amount: 0n }, { description: 'coffee' }]) {
    expect(sameRequest(invoice, { ...later, ...change })).toBe(false);
  }
});
