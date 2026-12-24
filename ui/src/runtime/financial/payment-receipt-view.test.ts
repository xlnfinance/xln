import { expect, test } from 'bun:test';
import { buildHtlcFinalizedEventPayload, buildHtlcReceivedEventPayload } from '../../../../core/protocol/htlc/events';
import { formatSettlementDuration, paymentReceiptFacts, resolveSettlementElapsedMs } from './payment-receipt-view';

test('same amount for different payments never invents a final recipient from local intent', () => {
  const event = { toEntity: 'Hub', tokenId: 1, amount: '25', description: 'invoice' };
  const first = paymentReceiptFacts('HtlcFinalized', { ...event, hashlock: 'alice-hash' });
  const second = paymentReceiptFacts('HtlcFinalized', { ...event, hashlock: 'bob-hash' });
  expect(first.counterparty).toBe('hub');
  expect(second.counterparty).toBe('hub');
  expect(first.amount).toBe(25n);
});

test('missing receipt fields are unknown, never a fabricated zero USDC receipt', () => {
  expect(paymentReceiptFacts('HtlcReceived', {})).toEqual({ sent: false, counterparty: '', tokenId: null, amount: null, settledAtMs: null });
  expect(paymentReceiptFacts('HtlcReceived', { amount: 'invalid', tokenId: 'invalid' }).amount).toBeNull();
});

test('both sides of a payment carry the time at which their own wallet signed it', () => {
  const event = { entityId: 'me', hashlock: '0x1' };
  const paid = buildHtlcFinalizedEventPayload({ ...event, finalizedAtMs: 1_766_597_302_000 });
  const received = buildHtlcReceivedEventPayload({ ...event, receivedAtMs: 1_766_597_301_000 });
  expect(paymentReceiptFacts('HtlcFinalized', paid)).toMatchObject({ settledAtMs: 1_766_597_302_000 });
  expect(paymentReceiptFacts('HtlcReceived', received)).toMatchObject({ settledAtMs: 1_766_597_301_000 });
  expect(paymentReceiptFacts('HtlcFailed', event)).toMatchObject({ settledAtMs: null });
});

test('recipient evidence binds by canonical hashlock and owner, never equal amounts', async () => {
  const { originatedRecipient } = await import('./payment-receipt-view');
  const event = { id: 'a', height: 1, timestamp: 1, kind: 'offchain' as const, type: 'payment' as const, source: 'runtime_log' as const, direction: 'out' as const, title: '', subtitle: '', status: 'initiated', entityId: 'owner', rawType: 'HtlcInitiated', amount: '25', tokenId: 1 };
  const events = [{ ...event, hash: 'alice-hash', counterpartyId: 'alice' }, { ...event, id: 'b', hash: 'bob-hash', counterpartyId: 'bob' }];
  expect(originatedRecipient(events, 'owner', 'alice-hash')).toBe('alice');
  expect(originatedRecipient(events, 'owner', 'bob-hash')).toBe('bob');
  expect(originatedRecipient(events, 'other-owner', 'alice-hash')).toBeNull();
  expect(() => originatedRecipient([...events, { ...events[0]!, counterpartyId: 'mallory' }], 'owner', 'alice-hash')).toThrow('PAYMENT_RECIPIENT_EVIDENCE_CONFLICT');
});

test('formats instant settlement durations in ms and resolves bounded client-observed submit-to-commit latency', () => {
  expect(formatSettlementDuration(123)).toBe('123ms');
  expect(formatSettlementDuration(1425)).toBe('1.43s');
  expect(formatSettlementDuration(9_999)).toBe('10.0s');
  expect(formatSettlementDuration(12_340)).toBe('12.3s');
  expect(formatSettlementDuration(null)).toBeNull();
  expect(formatSettlementDuration(0)).toBeNull();

  expect(resolveSettlementElapsedMs({ finalizedInMs: 88 }, 1000, 1500, 'HtlcFinalized')).toBe(88);
  expect(resolveSettlementElapsedMs({ elapsedMs: true }, 1000, 1500, 'HtlcFinalized')).toBe(500);
  expect(resolveSettlementElapsedMs({ elapsedMs: true }, null, 1500, 'HtlcFinalized')).toBeNull();
  expect(resolveSettlementElapsedMs({ finalizedInMs: 0 }, 1000, 1500, 'HtlcFinalized')).toBe(500);
  expect(resolveSettlementElapsedMs({}, 1000, 1000, 'HtlcFinalized')).toBeNull();
  expect(resolveSettlementElapsedMs({}, 1000, 1123, 'HtlcFinalized')).toBe(123);
  expect(resolveSettlementElapsedMs({}, 1000, 61_000, 'HtlcFinalized')).toBe(60_000);
  expect(resolveSettlementElapsedMs({}, 1000, 61_001, 'HtlcFinalized')).toBeNull();
  expect(resolveSettlementElapsedMs({}, 1000, 1123, 'HtlcReceived')).toBeNull();
  expect(resolveSettlementElapsedMs({ finalizedInMs: 88 }, 1000, 1123, 'HtlcFailed')).toBeNull();
});
