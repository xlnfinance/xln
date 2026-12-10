import { describe, expect, test } from 'bun:test';
import {
  deriveDisputeTokenFinalization,
  type DisputeTokenFinalizationInput,
} from '../../../protocol/dispute/finalization';

const validInput = (
  overrides: Partial<DisputeTokenFinalizationInput> = {},
): DisputeTokenFinalizationInput => ({
  tokenId: 1,
  leftReserve: 100n,
  rightReserve: 100n,
  collateral: 50n,
  ondelta: 0n,
  offdelta: 25n,
  ...overrides,
});

describe('deriveDisputeTokenFinalization runtime guards and uint16 tokenId bound', () => {
  test('accepts uint16 tokenId boundary values (0 and 65535)', () => {
    expect(deriveDisputeTokenFinalization(validInput({ tokenId: 0 })).tokenId).toBe(0);
    expect(deriveDisputeTokenFinalization(validInput({ tokenId: 65535 })).tokenId).toBe(65535);
  });

  test('rejects tokenId above uint16 max (65535), negative, fractional, NaN, and non-number', () => {
    const badIds: unknown[] = [65536, 0x1_0000, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1', null, undefined];
    for (const bad of badIds) {
      expect(() =>
        deriveDisputeTokenFinalization(validInput({ tokenId: bad as unknown as number })),
      ).toThrow('DISPUTE_FINALIZATION_INVALID: tokenId');
    }
  });

  test('rejects null, primitive, and array top-level inputs with DISPUTE_FINALIZATION_INVALID', () => {
    for (const bad of [null, undefined, 0, 'x', [], true]) {
      expect(() =>
        deriveDisputeTokenFinalization(bad as unknown as DisputeTokenFinalizationInput),
      ).toThrow('DISPUTE_FINALIZATION_INVALID: input');
    }
  });

  test('rejects explicitly null, array, or primitive existingDebtOutstanding instead of silently defaulting to zero', () => {
    for (const bad of [null, [], '0', 0, true]) {
      expect(() =>
        deriveDisputeTokenFinalization(
          validInput({ existingDebtOutstanding: bad as unknown as { left: bigint; right: bigint } }),
        ),
      ).toThrow('DISPUTE_FINALIZATION_INVALID: existingDebtOutstanding');
    }
  });
});
