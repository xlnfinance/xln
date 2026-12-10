import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  getTokenUsdMicros,
  hasTokenUsdRate,
  usdMicrosToTokenAmount,
  wholeUsdToTokenAmount,
} from '../../../jurisdiction/machine/config/usd-reference-rate';

describe('usd-reference-rate security hardening', () => {
  it('safely formats Symbol and null-prototype tokenId errors without throwing TypeError', () => {
    assert.throws(
      () => getTokenUsdMicros(Symbol('bad') as unknown as number),
      /TOKEN_USD_RATE_UNAVAILABLE:Symbol\(bad\)/,
    );
    assert.throws(
      () => getTokenUsdMicros(Object.create(null) as unknown as number),
      /TOKEN_USD_RATE_UNAVAILABLE:\[object Object\]/,
    );
    assert.equal(hasTokenUsdRate(0), false);
    assert.equal(hasTokenUsdRate(-1), false);
    assert.equal(hasTokenUsdRate(999_999), false);
  });

  it('rejects non-bigint usdMicros with structured USD_AMOUNT_INVALID instead of raw TypeError', () => {
    for (const bad of [null, undefined, Number.NaN, 100, '100', {}]) {
      assert.throws(
        () => usdMicrosToTokenAmount(1, bad as unknown as bigint),
        /USD_AMOUNT_INVALID:token=1/,
      );
    }
  });

  it('rejects non-bigint dollars with structured USD_DOLLARS_INVALID instead of raw TypeError', () => {
    for (const bad of [null, undefined, Number.NaN, 5, '5', {}]) {
      assert.throws(
        () => wholeUsdToTokenAmount(1, bad as unknown as bigint),
        /USD_DOLLARS_INVALID:token=1/,
      );
    }
  });

  it('preserves deterministic conversion for valid catalog tokens and rejects negative amounts', () => {
    assert.equal(hasTokenUsdRate(1), true);
    assert.ok(getTokenUsdMicros(1) > 0n);
    assert.equal(usdMicrosToTokenAmount(1, 0n), 0n);
    assert.ok(wholeUsdToTokenAmount(1, 10n) > 0n);
    assert.throws(() => usdMicrosToTokenAmount(1, -1n), /USD_AMOUNT_NEGATIVE/);
    assert.throws(() => wholeUsdToTokenAmount(1, -1n), /USD_AMOUNT_NEGATIVE/);
  });
});
