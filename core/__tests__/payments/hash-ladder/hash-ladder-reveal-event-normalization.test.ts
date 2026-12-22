import { describe, expect, test } from 'bun:test';

import { normalizeJurisdictionEvent } from '../../../jurisdiction/machine/events/event-normalization';

const bytes32 = (byte: string): string => `0x${byte.repeat(64)}`;

const revealData = {
  ladderHash: bytes32('3'),
  deadline: 1_700_000_000,
  fillRatio: 0x1234,
  fullSecret: bytes32('4'),
  reveals: [bytes32('5'), bytes32('6'), bytes32('7'), bytes32('8')],
} as const;

describe('HashLadderRevealRegistered event normalization', () => {
  test('preserves the slot, the ratio and the whole witness', () => {
    expect(normalizeJurisdictionEvent({
      type: 'HashLadderRevealRegistered',
      data: revealData,
    })).toEqual({
      type: 'HashLadderRevealRegistered',
      data: revealData,
    });
  });

  test('fails closed if any settlement-security field is absent', () => {
    // None of these fields is display-only. Omitting one could rebind a ladder
    // or credit the other leg, which has the same ladder and another deadline.
    for (const field of Object.keys(revealData)) {
      const malformed = { ...revealData } as Record<string, unknown>;
      delete malformed[field];
      expect(normalizeJurisdictionEvent({
        type: 'HashLadderRevealRegistered',
        data: malformed,
      })).toBeNull();
    }
  });

  test('rejects a deadline no signed Pull can have', () => {
    for (const deadline of [0, -1, 1.5, 2n ** 256n - 1n]) {
      expect(normalizeJurisdictionEvent({
        type: 'HashLadderRevealRegistered',
        data: { ...revealData, deadline },
      })).toBeNull();
    }
  });

  test('rejects ratios outside the contract uint16 domain', () => {
    expect(normalizeJurisdictionEvent({
      type: 'HashLadderRevealRegistered',
      data: { ...revealData, fillRatio: 0 },
    })).toBeNull();
    expect(normalizeJurisdictionEvent({
      type: 'HashLadderRevealRegistered',
      data: { ...revealData, fillRatio: 0xffff },
    })).toEqual({
      type: 'HashLadderRevealRegistered',
      data: { ...revealData, fillRatio: 0xffff },
    });
    expect(normalizeJurisdictionEvent({
      type: 'HashLadderRevealRegistered',
      data: { ...revealData, fillRatio: 0x1_0000 },
    })).toBeNull();
  });
});
