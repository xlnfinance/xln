import { describe, expect, test } from 'bun:test';
import {
  canonicalEntityBoardSignerId,
  isCollectiveEntityActionTx,
  isEntityProtocolTx,
  isIndividualEntityCommandTx,
  isSelfRuntimeContinuationOutput,
  resolveCanonicalEntityBoardShares,
} from '../../../entity/auth/authorization';

const ENTITY_A = '0x' + 'a'.repeat(64);
const SIGNER_1 = '0x1111111111111111111111111111111111111111';

describe('entity/auth/authorization runtime guards', () => {
  test('canonicalEntityBoardSignerId rejects coerced objects, Symbol, and null-proto without TypeError', () => {
    expect(canonicalEntityBoardSignerId('  ' + SIGNER_1.toUpperCase() + '  ')).toBe(SIGNER_1);
    for (const bad of [{ toString: () => SIGNER_1 }, Symbol('s'), Object.create(null), null, '   ']) {
      expect(() => canonicalEntityBoardSignerId(bad)).toThrow('ENTITY_BOARD_SIGNER_ID_REQUIRED');
    }
  });

  test('resolveCanonicalEntityBoardShares validates container shapes and safely formats Symbol/null-proto shares and threshold', () => {
    const valid = resolveCanonicalEntityBoardShares({
      mode: 'proposer-based',
      validators: [SIGNER_1.toUpperCase()],
      shares: { [SIGNER_1]: 5n },
      threshold: 3n,
    });
    expect(valid.total).toBe(5n);
    expect(valid.bySigner.get(SIGNER_1)).toBe(5n);

    expect(() => resolveCanonicalEntityBoardShares(null as any)).toThrow('ENTITY_BOARD_CONFIG_INVALID');
    expect(() => resolveCanonicalEntityBoardShares({ validators: 'bad', shares: {}, threshold: 1n } as any)).toThrow('ENTITY_BOARD_SIZE_INVALID');
    expect(() => resolveCanonicalEntityBoardShares({ validators: [SIGNER_1], shares: null, threshold: 1n } as any)).toThrow('ENTITY_BOARD_SHARES_INVALID');

    expect(() => resolveCanonicalEntityBoardShares({
      mode: 'proposer-based',
      validators: [SIGNER_1],
      shares: { [SIGNER_1]: Symbol('share') as any },
      threshold: 1n,
    })).toThrow(/ENTITY_BOARD_SHARE_INVALID/);

    expect(() => resolveCanonicalEntityBoardShares({
      mode: 'proposer-based',
      validators: [SIGNER_1],
      shares: { [SIGNER_1]: 5n },
      threshold: Object.create(null) as any,
    })).toThrow(/ENTITY_BOARD_THRESHOLD_INVALID/);
  });

  test('isSelfRuntimeContinuationOutput rejects sparse arrays, non-arrays, null elements, and Symbol entity IDs', () => {
    const validTx = { type: 'j_broadcast' } as any;
    expect(isSelfRuntimeContinuationOutput(ENTITY_A, ENTITY_A.toUpperCase(), [validTx])).toBe(true);

    const sparse: any[] = [];
    sparse[0] = validTx;
    sparse.length = 2;
    expect(isSelfRuntimeContinuationOutput(ENTITY_A, ENTITY_A, sparse)).toBe(false);

    expect(isSelfRuntimeContinuationOutput(ENTITY_A, ENTITY_A, [validTx, null as any])).toBe(false);
    expect(isSelfRuntimeContinuationOutput(ENTITY_A, ENTITY_A, { length: 1, every: () => true } as any)).toBe(false);
    expect(isSelfRuntimeContinuationOutput(Symbol('a') as any, Symbol('a') as any, [validTx])).toBe(false);
    expect(isSelfRuntimeContinuationOutput({ toString: () => ENTITY_A } as any, ENTITY_A, [validTx])).toBe(false);
  });

  test('tx classification guards return false on null or malformed tx objects', () => {
    expect(isEntityProtocolTx(null as any)).toBe(false);
    expect(isIndividualEntityCommandTx(undefined as any)).toBe(false);
    expect(isCollectiveEntityActionTx(null as any)).toBe(false);
    expect(isCollectiveEntityActionTx({ type: 123 } as any)).toBe(false);
    expect(isEntityProtocolTx({ type: 'j_event' } as any)).toBe(true);
    expect(isIndividualEntityCommandTx({ type: 'vote' } as any)).toBe(true);
    expect(isCollectiveEntityActionTx({ type: 'customAction' } as any)).toBe(true);
  });
});
