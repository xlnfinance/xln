import { describe, expect, test } from 'bun:test';
import {
  scrubCounterDisputesForActiveStart,
  scrubCounterDisputesForCounterparty,
  scrubCounterDisputesSupersededByObserved,
  scrubDisputeFinalizationsForCounterparty,
  scrubDisputeStartsForCounterparty,
  scrubSourceHashLadderRegistrationsForCounterparty,
} from '../../../entity/tx/dispute-finalize-guards';

const PEER_A = '0x' + 'a'.repeat(64);
const PEER_B = '0x' + 'b'.repeat(64);
const HASH_1 = '0x' + '1'.repeat(64);
const HASH_2 = '0x' + '2'.repeat(64);

describe('dispute-finalize-guards', () => {
  test('scrubs matching counterparty entries while preserving other counterparties', () => {
    const batch: any = {
      disputeFinalizations: [{ counterentity: PEER_A }, { counterentity: PEER_B }],
      disputeStarts: [{ counterentity: PEER_A }, { counterentity: PEER_B }],
      counterDisputes: [
        { counterentity: PEER_A, initialProofbodyHash: HASH_1, counterNonce: 2, proposerIsLeft: true },
        { counterentity: PEER_A, initialProofbodyHash: HASH_2, counterNonce: 5, proposerIsLeft: true },
        { counterentity: PEER_B, initialProofbodyHash: HASH_2, counterNonce: 1, proposerIsLeft: false },
      ],
      hashLadderRegistrations: [
        { targetRole: false, counterpartyEntity: PEER_A },
        { targetRole: true, counterpartyEntity: PEER_A },
      ],
    };

    expect(scrubDisputeFinalizationsForCounterparty(batch, PEER_A.toUpperCase())).toBe(1);
    expect(scrubDisputeStartsForCounterparty(batch, PEER_A)).toBe(1);
    expect(scrubCounterDisputesForActiveStart(batch, PEER_A, HASH_1)).toBe(1);
    expect(scrubSourceHashLadderRegistrationsForCounterparty(batch, PEER_A)).toBe(1);
    expect(batch.hashLadderRegistrations).toHaveLength(1);
    expect(scrubCounterDisputesForCounterparty(batch, PEER_A)).toBe(1);
    expect(batch.counterDisputes).toHaveLength(1);
  });

  test('fails closed on NaN, negative, or fractional observedNonce without scrubbing higher-nonce entries', () => {
    for (const badNonce of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) {
      const batch: any = {
        counterDisputes: [
          { counterentity: PEER_A, counterNonce: 10, proposerIsLeft: false, counterProofbody: {} },
        ],
      };
      expect(scrubCounterDisputesSupersededByObserved(batch, PEER_A, badNonce, true, HASH_1, false)).toBe(0);
      expect(batch.counterDisputes).toHaveLength(1);
    }
  });

  test('fails closed on non-boolean flags or empty/non-string hash in superseded check', () => {
    const batch: any = {
      counterDisputes: [
        { counterentity: PEER_A, counterNonce: 1, proposerIsLeft: false, counterProofbody: {} },
      ],
    };
    expect(scrubCounterDisputesSupersededByObserved(batch, PEER_A, 5, 'yes' as any, HASH_1, false)).toBe(0);
    expect(scrubCounterDisputesSupersededByObserved(batch, PEER_A, 5, true, '' as any, false)).toBe(0);
    expect(scrubCounterDisputesSupersededByObserved(batch, PEER_A, 5, true, Symbol('h') as any, false)).toBe(0);
    expect(batch.counterDisputes).toHaveLength(1);
  });

  test('does not throw or scrub on empty, Symbol, or null-prototype counterpartyEntityId or missing arrays', () => {
    const batch: any = {
      counterDisputes: [{ counterentity: '', initialProofbodyHash: HASH_1, counterNonce: 1, proposerIsLeft: true }],
    };
    for (const badId of ['', '   ', Symbol('s'), Object.create(null), { toString: () => PEER_A }]) {
      expect(scrubCounterDisputesForActiveStart(batch, badId, HASH_2)).toBe(0);
      expect(scrubCounterDisputesForCounterparty(batch, badId)).toBe(0);
      expect(scrubDisputeStartsForCounterparty(batch, badId)).toBe(0);
      expect(scrubSourceHashLadderRegistrationsForCounterparty(batch, badId)).toBe(0);
    }
    expect(batch.counterDisputes).toHaveLength(1);
  });
});
