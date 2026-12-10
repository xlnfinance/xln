import { describe, expect, test } from 'bun:test';

import type { JBatch } from '../../../jurisdiction/machine/batch';
import {
  scrubCounterDisputesForActiveStart,
  scrubCounterDisputesForCounterparty,
  scrubCounterDisputesSupersededByObserved,
  scrubDisputeFinalizationsForCounterparty,
  scrubDisputeStartsForCounterparty,
  scrubSourceHashLadderRegistrationsForCounterparty,
} from '../../../entity/tx/dispute-finalize-guards';

describe('dispute-finalize-guards runtime hardening', () => {
  test('handles missing/non-array batch fields and Symbol/empty counterparty IDs without throwing', () => {
    const partial = {} as unknown as JBatch;
    expect(scrubDisputeFinalizationsForCounterparty(partial, Symbol('id'))).toBe(0);
    expect(scrubDisputeStartsForCounterparty(partial, '0xabc')).toBe(0);
    expect(scrubCounterDisputesForActiveStart(partial, '0xabc', '0x123')).toBe(0);
    expect(scrubCounterDisputesForCounterparty(partial, '0xabc')).toBe(0);
    expect(scrubCounterDisputesSupersededByObserved(partial, '0xabc', 1, true, '0x123', false)).toBe(0);
    expect(scrubSourceHashLadderRegistrationsForCounterparty(partial, '0xabc')).toBe(0);
  });

  test('does not scrub items when counterpartyEntityId is empty or non-string', () => {
    const batch = {
      counterDisputes: [{ counterentity: '', initialProofbodyHash: '0x11' }],
    } as unknown as JBatch;
    expect(scrubCounterDisputesForCounterparty(batch, '')).toBe(0);
    expect(scrubCounterDisputesForActiveStart(batch, null, '0x22')).toBe(0);
    expect(batch.counterDisputes).toHaveLength(1);
  });

  test('does not scrub valid counter-disputes when observedNonce is NaN or non-integer', () => {
    const batch = {
      counterDisputes: [
        { counterentity: '0xpeer', counterNonce: 5, proposerIsLeft: true },
      ],
    } as unknown as JBatch;
    expect(
      scrubCounterDisputesSupersededByObserved(batch, '0xpeer', Number.NaN, true, '0xabc', false),
    ).toBe(0);
    expect(
      scrubCounterDisputesSupersededByObserved(
        batch,
        '0xpeer',
        5,
        'true' as unknown as boolean,
        '0xabc',
        false,
      ),
    ).toBe(0);
    expect(batch.counterDisputes).toHaveLength(1);
  });
});
