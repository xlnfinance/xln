import { describe, expect, test } from 'bun:test';
import { getAccountFrameStructuralError } from '../../../account/consensus/frame/hash';

const VALID_ROOT = '0x' + '11'.repeat(32);

describe('getAccountFrameStructuralError malformed-input guards', () => {
  test('returns structural error instead of throwing when frame is null or non-object', () => {
    expect(getAccountFrameStructuralError(null as any)).toBe('frame is invalid');
    expect(getAccountFrameStructuralError(undefined as any)).toBe('frame is invalid');
  });

  test('returns structural error instead of throwing when accountTxs is not an array', () => {
    const missingTxs = { height: 1, jHeight: 1, timestamp: 1000, accountStateRoot: VALID_ROOT } as any;
    const nullTxs = { height: 1, jHeight: 1, timestamp: 1000, accountTxs: null, accountStateRoot: VALID_ROOT } as any;
    const objTxs = { height: 1, jHeight: 1, timestamp: 1000, accountTxs: {}, accountStateRoot: VALID_ROOT } as any;

    expect(getAccountFrameStructuralError(missingTxs)).toBe('accountTxs is not an array');
    expect(getAccountFrameStructuralError(nullTxs)).toBe('accountTxs is not an array');
    expect(getAccountFrameStructuralError(objTxs)).toBe('accountTxs is not an array');
  });

  test('accepts structurally valid frame with empty accountTxs array', () => {
    const valid = { height: 1, jHeight: 1, timestamp: 1000, accountTxs: [], accountStateRoot: VALID_ROOT } as any;
    expect(getAccountFrameStructuralError(valid, 1000)).toBe('');
  });
});
