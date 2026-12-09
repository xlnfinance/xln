import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { validateAccountDeltas, validateDelta } from '../../account/validation/delta-validation';

const makeDelta = (tokenId = 1) => ({
  tokenId,
  collateral: 100n,
  ondelta: 0n,
  offdelta: 0n,
  leftCreditLimit: 0n,
  rightCreditLimit: 0n,
  leftAllowance: 0n,
  rightAllowance: 0n,
  leftHold: 0n,
  rightHold: 0n,
});

describe('delta-validation security guards', () => {
  it('accepts matching Map and Object delta entries', () => {
    const mapRes = validateAccountDeltas(new Map([[1, makeDelta(1)]]), 'test');
    assert.equal(mapRes.get(1)?.tokenId, 1);
    const objRes = validateAccountDeltas({ '2': makeDelta(2) }, 'test');
    assert.equal(objRes.get(2)?.tokenId, 2);
  });

  it('rejects Map key vs delta.tokenId mismatch', () => {
    assert.throws(
      () => validateAccountDeltas(new Map([[1, makeDelta(2)]]), 'test'),
      /ACCOUNT_DELTAS_TOKEN_ID_MISMATCH/,
    );
  });

  it('rejects Object key vs delta.tokenId mismatch', () => {
    assert.throws(
      () => validateAccountDeltas({ '1': makeDelta(9) }, 'test'),
      /ACCOUNT_DELTAS_TOKEN_ID_MISMATCH/,
    );
  });

  it('rejects non-number Map key', () => {
    assert.throws(
      () => validateAccountDeltas(new Map([['1' as unknown as number, makeDelta(1)]]), 'test'),
      /ACCOUNT_DELTAS_INVALID_TOKEN_ID/,
    );
  });

  it('formats Symbol and null-prototype field values without throwing TypeError', () => {
    const symDelta = { ...makeDelta(1), collateral: Symbol('bad') };
    assert.throws(() => validateDelta(symDelta, 'test'), /Symbol\(bad\)/);

    const nullProto = Object.create(null);
    const npDelta = { ...makeDelta(1), tokenId: nullProto, offdelta: nullProto };
    assert.throws(() => validateDelta(npDelta, 'test'), /Delta validation failed/);
  });
});
