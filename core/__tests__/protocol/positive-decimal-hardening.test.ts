import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parsePositiveDecimal,
  parsePositiveDecimalUnits,
} from '../../protocol/boundary/positive-decimal';

describe('positive-decimal boundary hardening', () => {
  it('parses valid positive plain decimals and base units', () => {
    assert.deepEqual(parsePositiveDecimal('12.34'), { coefficient: 1234n, scale: 2 });
    assert.deepEqual(parsePositiveDecimal(0.5), { coefficient: 5n, scale: 1 });
    assert.equal(parsePositiveDecimalUnits('12.34', 6), 12_340_000n);
    assert.equal(parsePositiveDecimalUnits('1', 0), 1n);
    assert.equal(parsePositiveDecimalUnits('1', 255), 10n ** 255n);
  });

  it('rejects non-finite, zero, negative, scientific, and non-primitive values safely', () => {
    for (const bad of [
      0,
      -0,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '0',
      '0.00',
      '-1.5',
      '1e5',
      '01.5',
      null,
      undefined,
      true,
      10n,
      Symbol('amt'),
      Object.create(null),
      {},
    ]) {
      assert.equal(parsePositiveDecimal(bad), null);
    }
  });

  it('rejects oversized raw whitespace-padded strings before trimming DoS', () => {
    const padded = `${' '.repeat(500)}1.5${' '.repeat(500)}`;
    assert.equal(parsePositiveDecimal(padded), null);
    assert.equal(parsePositiveDecimal('1'.repeat(81)), null);
    assert.deepEqual(parsePositiveDecimal('  42.5  '), { coefficient: 425n, scale: 1 });
  });

  it('returns null instead of throwing or hanging on invalid/DoS decimals in parsePositiveDecimalUnits', () => {
    for (const badDecimals of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -1,
      6.5,
      256,
      1_000_000_000,
      '6' as unknown as number,
      null as unknown as number,
      undefined as unknown as number,
      Symbol('d') as unknown as number,
      Object.create(null) as unknown as number,
    ]) {
      assert.equal(parsePositiveDecimalUnits('1.5', badDecimals), null);
    }
  });

  it('returns null when fractional precision exceeds decimals', () => {
    assert.equal(parsePositiveDecimalUnits('1.234', 2), null);
    assert.equal(parsePositiveDecimalUnits('0.1', 0), null);
  });
});
