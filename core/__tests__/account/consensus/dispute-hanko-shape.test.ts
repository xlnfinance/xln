import { describe, expect, test } from 'bun:test';
import { getDisputeHankoShapeError } from '../../../account/consensus/incoming/replay';

const makeDisputeInput = (hanko: unknown) =>
  ({
    kind: 'dispute',
    fromEntityId: '0x0000000000000000000000000000000000000000000000000000000000000001',
    toEntityId: '0x0000000000000000000000000000000000000000000000000000000000000002',
    disputeHanko: { hanko },
  }) as any;

describe('getDisputeHankoShapeError', () => {
  test('accepts valid even-length hex with or without 0x prefix', () => {
    expect(getDisputeHankoShapeError(makeDisputeInput('0xdeadbeef'))).toBeUndefined();
    expect(getDisputeHankoShapeError(makeDisputeInput('AABBCCDD'))).toBeUndefined();
  });

  test('rejects even-length non-hex strings at ingress shape gate', () => {
    expect(getDisputeHankoShapeError(makeDisputeInput('0xzzzz'))).toBe('Invalid dispute hanko (non-hex)');
    expect(getDisputeHankoShapeError(makeDisputeInput('not-hex!'))).toBe('Invalid dispute hanko (non-hex)');
  });

  test('continues rejecting empty and odd-length strings', () => {
    expect(getDisputeHankoShapeError(makeDisputeInput('0x'))).toBe('Invalid dispute hanko (empty)');
    expect(getDisputeHankoShapeError(makeDisputeInput('0xabc'))).toBe('Invalid dispute hanko (odd length)');
  });
});
