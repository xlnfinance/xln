import { describe, expect, it } from 'bun:test';
import {
  buildHtlcFinalizedEventPayload,
  buildHtlcReceivedEventPayload,
} from '../../../protocol/htlc/events';

describe('HTLC event payload builders', () => {
  it('preserves startedAtMs=0 and computes elapsedMs accurately', () => {
    const received = buildHtlcReceivedEventPayload({
      entityId: 'ent-1',
      hashlock: '0xabc',
      startedAtMs: 0,
      receivedAtMs: 25,
      amount: 0n,
      tokenId: 0,
    });
    expect(received.startedAtMs).toBe(0);
    expect(received.receivedAtMs).toBe(25);
    expect(received.elapsedMs).toBe(25);
    expect(received.amount).toBe('0');
    expect(received.tokenId).toBe(0);

    const finalized = buildHtlcFinalizedEventPayload({
      entityId: 'ent-1',
      hashlock: '0xabc',
      secret: '0x123',
      startedAtMs: 0,
      finalizedAtMs: 0,
    });
    expect(finalized.startedAtMs).toBe(0);
    expect(finalized.elapsedMs).toBe(1);
    expect(finalized.finalizedInMs).toBe(1);
  });

  it('omits timing deltas when timestamps are non-finite', () => {
    const receivedNaN = buildHtlcReceivedEventPayload({
      entityId: 'ent-1',
      hashlock: '0xabc',
      startedAtMs: 100,
      receivedAtMs: Number.NaN,
    });
    expect(receivedNaN).not.toHaveProperty('elapsedMs');
    expect(receivedNaN).not.toHaveProperty('startedAtMs');

    const finalizedInf = buildHtlcFinalizedEventPayload({
      entityId: 'ent-1',
      hashlock: '0xabc',
      startedAtMs: Number.POSITIVE_INFINITY,
      finalizedAtMs: 500,
    });
    expect(finalizedInf).not.toHaveProperty('elapsedMs');
    expect(finalizedInf).not.toHaveProperty('finalizedInMs');
    expect(finalizedInf).not.toHaveProperty('startedAtMs');
  });

  it('safely omits runtime null amount and non-finite tokenId without throwing', () => {
    const payload = buildHtlcReceivedEventPayload({
      entityId: 'ent-2',
      hashlock: '0xdef',
      receivedAtMs: 1000,
      amount: null as unknown as bigint,
      tokenId: Number.NaN,
    });
    expect(payload).not.toHaveProperty('amount');
    expect(payload).not.toHaveProperty('tokenId');

    const finalized = buildHtlcFinalizedEventPayload({
      entityId: 'ent-2',
      hashlock: '0xdef',
      finalizedAtMs: 2000,
      amount: null as unknown as bigint,
      tokenId: null as unknown as number,
    });
    expect(finalized).not.toHaveProperty('amount');
    expect(finalized).not.toHaveProperty('tokenId');
  });
});
