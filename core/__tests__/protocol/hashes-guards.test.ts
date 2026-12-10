import { describe, expect, test } from 'bun:test';
import {
  toBoardHash,
  toBoardProposalHash,
  toEntityContextPayloadHash,
  toFrameHash,
  toRuntimeMachineRootHash,
  toRuntimeOutputsDigest,
  toStateHash,
} from '../../protocol/hashes';

const VALID_UPPER = `0x${'A'.repeat(64)}`;
const VALID_LOWER = `0x${'a'.repeat(64)}`;

describe('protocol hash domain brand guards', () => {
  test('rejects non-string objects and arrays that spoof bytes32 via toString()', () => {
    let calls = 0;
    const toctouSpoof = {
      toString() {
        calls += 1;
        return calls === 1 ? VALID_LOWER : `0x${'b'.repeat(64)}`;
      },
    };
    expect(() => toFrameHash(toctouSpoof as unknown as string)).toThrow(
      /PROTOCOL_FRAME_HASH_INVALID/,
    );
    expect(() => toStateHash([VALID_LOWER] as unknown as string)).toThrow(
      /PROTOCOL_STATE_HASH_INVALID/,
    );
    expect(() => toBoardHash([VALID_LOWER] as unknown as string)).toThrow(
      /PROTOCOL_BOARD_HASH_INVALID/,
    );
    expect(() => toBoardProposalHash(new String(VALID_LOWER) as unknown as string)).toThrow(
      /PROTOCOL_BOARD_PROPOSAL_HASH_INVALID/,
    );
    expect(() => toRuntimeOutputsDigest({ toString: () => VALID_LOWER } as unknown as string)).toThrow(
      /PROTOCOL_RUNTIME_OUTPUTS_DIGEST_INVALID/,
    );
    expect(() => toEntityContextPayloadHash([VALID_LOWER] as unknown as string)).toThrow(
      /PROTOCOL_ENTITY_CONTEXT_PAYLOAD_HASH_INVALID/,
    );
    expect(() => toRuntimeMachineRootHash([VALID_LOWER] as unknown as string)).toThrow(
      /PROTOCOL_RUNTIME_MACHINE_ROOT_HASH_INVALID/,
    );
  });

  test('does not crash with TypeError on Symbol or null-prototype inputs and bounds error length', () => {
    expect(() => toFrameHash(Symbol('bad') as unknown as string)).toThrow(
      /PROTOCOL_FRAME_HASH_INVALID/,
    );
    expect(() => toStateHash(Object.create(null) as unknown as string)).toThrow(
      /PROTOCOL_STATE_HASH_INVALID/,
    );

    const huge = `0x${'z'.repeat(10_000)}`;
    let caught: Error | undefined;
    try {
      toBoardHash(huge);
    } catch (err) {
      caught = err as Error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught?.message).toMatch(/^PROTOCOL_BOARD_HASH_INVALID:/);
    expect((caught?.message ?? '').length).toBeLessThan(256);
  });

  test('preserves valid bytes32 parsing and casing semantics across all hash helpers', () => {
    expect(toFrameHash(VALID_UPPER)).toBe(VALID_UPPER);
    expect(toStateHash(VALID_UPPER)).toBe(VALID_UPPER);
    expect(toBoardHash(VALID_UPPER)).toBe(VALID_LOWER);
    expect(toBoardProposalHash(VALID_UPPER)).toBe(VALID_LOWER);
    expect(toRuntimeOutputsDigest(VALID_UPPER)).toBe(VALID_LOWER);
    expect(toEntityContextPayloadHash(VALID_UPPER)).toBe(VALID_LOWER);
    expect(toRuntimeMachineRootHash(VALID_UPPER)).toBe(VALID_LOWER);
  });
});
