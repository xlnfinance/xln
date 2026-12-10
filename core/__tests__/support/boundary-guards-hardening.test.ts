import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  errorMessage,
  exactKeys,
  hasNonEmptyString,
  isRecord,
  normalizeEntityRef,
  raisePrefixedError,
  record,
  sleep,
} from '../../support/boundary-guards';

describe('boundary-guards security hardening', () => {
  it('accepts plain and null-prototype objects in isRecord/record and rejects built-ins/classes', () => {
    assert.equal(isRecord({ a: 1 }), true);
    assert.equal(isRecord(Object.create(null)), true);
    for (const bad of [null, undefined, [], new Map(), new Set(), new Date(), /re/, new Uint8Array(2), Buffer.from('a'), new Error('e'), 'str', 42]) {
      assert.equal(isRecord(bad), false);
      assert.throws(() => record(bad, 'BAD_RECORD'), /BAD_RECORD/);
    }
  });

  it('rejects non-records, Symbol own keys, and sparse/duplicate/non-string expected keys in exactKeys', () => {
    exactKeys({ b: 2, a: 1 }, ['a', 'b'], 'OK');
    assert.throws(() => exactKeys(null as unknown as Record<string, unknown>, ['a'], 'E'), /E_FIELDS:non-record/);
    const withSym = { a: 1, [Symbol('hidden')]: 2 } as unknown as Record<string, unknown>;
    assert.throws(() => exactKeys(withSym, ['a'], 'E'), /E_FIELDS:symbol-keys/);

    const sparse = new Array<string>(2);
    sparse[0] = 'a';
    assert.throws(() => exactKeys({ a: 1 }, sparse, 'E'), /E_EXPECTED_KEYS_INVALID/);
    assert.throws(() => exactKeys({ a: 1 }, ['a', 'a'], 'E'), /E_EXPECTED_KEYS_INVALID/);
    assert.throws(() => exactKeys({ a: 1 }, [123 as unknown as string], 'E'), /E_EXPECTED_KEYS_INVALID/);
  });

  it('normalizes entity refs strictly from strings without Symbol/null-proto crashes or object coercion', () => {
    assert.equal(normalizeEntityRef('  0xAbCd  '), '0xabcd');
    assert.equal(normalizeEntityRef(''), '');
    assert.equal(normalizeEntityRef(null), '');
    assert.equal(normalizeEntityRef(undefined), '');
    assert.equal(normalizeEntityRef({}), '');
    assert.equal(normalizeEntityRef(Symbol('s')), '');
    assert.equal(normalizeEntityRef(Object.create(null)), '');
  });

  it('rejects invalid sleep durations and resolves valid short durations', async () => {
    await sleep(0);
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648, '5' as unknown as number]) {
      await assert.rejects(() => sleep(bad), /SLEEP_DURATION_INVALID/);
    }
  });

  it('safe-formats errorMessage and raisePrefixedError on Symbol and null-prototype values', () => {
    assert.equal(errorMessage(new Error('boom')), 'boom');
    assert.equal(errorMessage(Symbol('sym')), 'Symbol(sym)');
    assert.equal(errorMessage(Object.create(null)), '[unformattable]');
    assert.equal(hasNonEmptyString('x'), true);
    assert.equal(hasNonEmptyString(''), false);
    assert.throws(
      () => raisePrefixedError('PRE', 'CODE', Symbol('d') as unknown as string),
      /PRE_CODE:Symbol\(d\)/,
    );
    assert.throws(
      () => raisePrefixedError('PRE', 'CODE', Object.create(null) as unknown as string),
      /PRE_CODE:\[unformattable\]/,
    );
  });
});
