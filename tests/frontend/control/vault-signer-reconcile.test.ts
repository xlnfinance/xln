import { describe, expect, test } from 'bun:test';
import { planSignerEntityReconciliation } from '../../../frontend/src/lib/stores/vault/signerReconcile';

const LAZY_ID = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const NUMBERED_ID = '0x0000000000000000000000000000000000000000000000000000000000000042';
const SIGNER_ADDR = '0x1111111111111111111111111111111111111111';

describe('planSignerEntityReconciliation (issue #84)', () => {
  test('keeps stored non-lazy entityId when its replica exists in restored runtime', () => {
    const signers = [{ address: SIGNER_ADDR, entityId: NUMBERED_ID }];
    const result = planSignerEntityReconciliation(
      signers,
      () => LAZY_ID,
      id => id === NUMBERED_ID,
      { strictCheck: true },
    );

    expect(result.missing).toEqual([]);
    expect(result.updates).toEqual([]);
    expect(signers[0].entityId).toBe(NUMBERED_ID);
  });

  test('switches to lazy entityId only when stored id is absent and lazy replica exists', () => {
    const signers = [{ address: SIGNER_ADDR, entityId: NUMBERED_ID }];
    const result = planSignerEntityReconciliation(
      signers,
      () => LAZY_ID,
      id => id === LAZY_ID,
      { strictCheck: true },
    );

    expect(result.missing).toEqual([]);
    expect(result.updates).toHaveLength(1);
    expect(result.updates[0].nextEntityId).toBe(LAZY_ID);
    // Pure planning: original signer object not mutated until caller commits after check
    expect(signers[0].entityId).toBe(NUMBERED_ID);
  });

  test('fails without planning mutations when neither stored nor lazy replica exists', () => {
    const signers = [{ address: SIGNER_ADDR, entityId: NUMBERED_ID }];
    const result = planSignerEntityReconciliation(
      signers,
      () => LAZY_ID,
      () => false,
      { strictCheck: true },
    );

    expect(result.updates).toEqual([]);
    expect(result.missing).toHaveLength(1);
    expect(result.missing[0].entityId).toBe(NUMBERED_ID);
    expect(signers[0].entityId).toBe(NUMBERED_ID);
  });
});
