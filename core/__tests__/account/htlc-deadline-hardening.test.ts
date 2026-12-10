import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  isHtlcDeadlineExpired,
  isHtlcTimelockExpired,
  maxHtlcHorizonMs,
} from '../../account/htlc-deadline';

describe('htlc-deadline runtime hardening', () => {
  it('evaluates valid timelock boundaries accurately', () => {
    assert.equal(isHtlcTimelockExpired(0, 0n), true);
    assert.equal(isHtlcTimelockExpired(999, 1000n), false);
    assert.equal(isHtlcTimelockExpired(1000, 1000n), true);
    assert.equal(isHtlcTimelockExpired(1001, 1000n), true);
  });

  it('rejects non-finite, negative, fractional, unsafe, and non-number entityTimestamp', () => {
    for (const bad of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -1,
      100.5,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      assert.throws(() => isHtlcTimelockExpired(bad, 1000n), RangeError);
    }
    for (const bad of [null, undefined, true, '1000', 1000n, Symbol('ts'), Object.create(null)]) {
      assert.throws(() => isHtlcTimelockExpired(bad as unknown as number, 1000n), TypeError);
    }
  });

  it('rejects non-bigint and negative timelock instead of silently coercing', () => {
    for (const bad of [undefined, null, Number.NaN, 1000, '1000', true, Symbol('tl'), Object.create(null)]) {
      assert.throws(() => isHtlcTimelockExpired(1000, bad as unknown as bigint), TypeError);
    }
    assert.throws(() => isHtlcTimelockExpired(1000, -1n), RangeError);
  });

  it('evaluates valid isHtlcDeadlineExpired objects and rejects null/array/inherited properties', () => {
    assert.equal(
      isHtlcDeadlineExpired({ timelock: 500n, revealBeforeHeight: 10 }, { timestamp: 499, jHeight: 999 }),
      false,
    );
    assert.equal(
      isHtlcDeadlineExpired({ timelock: 500n, revealBeforeHeight: 10 }, { timestamp: 500, jHeight: 1 }),
      true,
    );

    assert.throws(() => isHtlcDeadlineExpired(null as never, { timestamp: 1, jHeight: 1 }), TypeError);
    assert.throws(() => isHtlcDeadlineExpired({ timelock: 1n, revealBeforeHeight: 1 }, null as never), TypeError);
    assert.throws(() => isHtlcDeadlineExpired([] as never, { timestamp: 1, jHeight: 1 }), TypeError);

    const inheritedDeadline = Object.create({ timelock: 500n, revealBeforeHeight: 10 });
    assert.throws(
      () => isHtlcDeadlineExpired(inheritedDeadline, { timestamp: 500, jHeight: 1 }),
      /own property timelock/,
    );

    const inheritedClock = Object.create({ timestamp: 500, jHeight: 1 });
    assert.throws(
      () => isHtlcDeadlineExpired({ timelock: 500n, revealBeforeHeight: 10 }, inheritedClock),
      /own property timestamp/,
    );
  });

  it('validates chainId in maxHtlcHorizonMs', () => {
    assert.ok(maxHtlcHorizonMs() > 0);
    assert.ok(maxHtlcHorizonMs(1) > maxHtlcHorizonMs(31_337));
    assert.throws(() => maxHtlcHorizonMs(Number.NaN), RangeError);
    assert.throws(() => maxHtlcHorizonMs(-1), RangeError);
    assert.throws(() => maxHtlcHorizonMs(1.5), RangeError);
    assert.throws(() => maxHtlcHorizonMs('1' as unknown as number), TypeError);
    assert.throws(() => maxHtlcHorizonMs(Symbol('id') as unknown as number), TypeError);
  });
});
