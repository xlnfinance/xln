import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  FinancialDataCorruptionError,
  TypeSafetyViolationError,
  rejectUnexpectedKeys,
  validateArray,
  validateMapInstance,
  validateNumber,
  validateObject,
  validateString,
} from '../../../protocol/boundary/validation-primitives';

describe('protocol/boundary/validation-primitives hardening', () => {
  it('safe-formats Symbol and null-prototype objects in TypeSafetyViolationError without crashing', () => {
    const symErr = new TypeSafetyViolationError('bad field', Symbol('secret'));
    assert.ok(symErr instanceof TypeSafetyViolationError);
    assert.match(symErr.message, /Symbol\(secret\)/);

    const nullProtoErr = new TypeSafetyViolationError('bad field', Object.create(null));
    assert.ok(nullProtoErr instanceof TypeSafetyViolationError);
    assert.match(nullProtoErr.message, /\[object Object\]/);

    assert.throws(() => validateString(Symbol('s'), 'id'), TypeSafetyViolationError);
    assert.throws(() => validateNumber(Object.create(null), 'amount'), TypeSafetyViolationError);
    assert.throws(() => validateMapInstance(Symbol('m'), 'map'), TypeSafetyViolationError);
  });

  it('safe-formats non-Error Symbol/null-proto thrown from context serialization in FinancialDataCorruptionError', () => {
    const throwingCtx = {
      get bad() {
        throw Symbol('boom');
      },
    };
    const err = new FinancialDataCorruptionError('corrupt', throwingCtx);
    assert.ok(err instanceof FinancialDataCorruptionError);
    assert.match(err.message, /FINANCIAL-SAFETY VIOLATION: corrupt/);
  });

  it('rejects sparse arrays in validateArray while accepting dense arrays', () => {
    const sparse1 = new Array(3);
    // eslint-disable-next-line no-sparse-arrays
    const sparse2 = [1, , 3];
    assert.throws(() => validateArray(sparse1, 'items'), TypeSafetyViolationError);
    assert.throws(() => validateArray(sparse2, 'items'), TypeSafetyViolationError);
    assert.deepEqual(validateArray([1, undefined, 3], 'items'), [1, undefined, 3]);
    assert.deepEqual(validateArray([], 'items'), []);
  });

  it('rejects null/non-object value, sparse/non-string allowed list, and own Symbol keys in rejectUnexpectedKeys', () => {
    assert.throws(() => rejectUnexpectedKeys(null as never, ['a'], 'ctx'), TypeSafetyViolationError);
    assert.throws(() => rejectUnexpectedKeys([] as never, ['a'], 'ctx'), TypeSafetyViolationError);
    // eslint-disable-next-line no-sparse-arrays
    assert.throws(() => rejectUnexpectedKeys({ a: 1 }, ['a', , 'b'] as never, 'ctx'), TypeSafetyViolationError);
    assert.throws(() => rejectUnexpectedKeys({ a: 1 }, ['a', 42 as never], 'ctx'), TypeSafetyViolationError);

    const withSym: Record<PropertyKey, unknown> = { a: 1, [Symbol('injected')]: true };
    assert.throws(
      () => rejectUnexpectedKeys(withSym as Record<string, unknown>, ['a'], 'ctx'),
      FinancialDataCorruptionError,
    );

    assert.throws(
      () => rejectUnexpectedKeys({ a: 1, extra: 2 }, ['a'], 'ctx'),
      FinancialDataCorruptionError,
    );
    assert.doesNotThrow(() => rejectUnexpectedKeys({ a: 1 }, ['a', 'b'], 'ctx'));
  });

  it('validates primitive types cleanly for valid inputs', () => {
    assert.equal(validateString('ok', 's'), 'ok');
    assert.equal(validateNumber(42, 'n'), 42);
    assert.deepEqual(validateObject({ x: 1 }, 'o'), { x: 1 });
    const m = new Map([['k', 'v']]);
    assert.equal(validateMapInstance(m, 'm'), m);
  });
});
