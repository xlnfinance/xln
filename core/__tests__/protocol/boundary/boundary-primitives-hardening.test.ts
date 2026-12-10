import assert from 'node:assert/strict';
import {
  requireArray,
  requireBigInt,
  requireBytes,
  requireFiniteNumber,
  requireStringArray,
  validateStorageSafeValue,
} from '../../../protocol/boundary/boundary-primitives';

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
};

test('requireArray and requireStringArray reject sparse arrays instead of skipping holes', () => {
  const sparse = new Array<string>(3);
  sparse[0] = 'a';
  assert.throws(() => requireArray(sparse, 'ARR'), { message: /^ARR_SPARSE_1$/ });
  assert.throws(() => requireStringArray(sparse, 'STRS'), { message: /^STRS_SPARSE_1$/ });
  assert.deepEqual(requireStringArray(['a', 'b'], 'STRS'), ['a', 'b']);
});

test('requireFiniteNumber, requireBigInt, and requireBytes reject invalid bound parameters', () => {
  assert.throws(() => requireFiniteNumber(-5, 'NUM', Number.NaN), { message: /^NUM_MINIMUM_INVALID$/ });
  assert.throws(() => requireFiniteNumber(0, 'NUM', Number.POSITIVE_INFINITY), { message: /^NUM_MINIMUM_INVALID$/ });
  assert.throws(
    () => requireBigInt(1n, 'BI', 0 as unknown as bigint),
    { message: /^BI_MINIMUM_INVALID$/ },
  );
  assert.throws(() => requireBytes(new Uint8Array(4), 'BYTES', -1), { message: /^BYTES_LENGTH_INVALID$/ });
  assert.throws(() => requireBytes(new Uint8Array(4), 'BYTES', Number.NaN), { message: /^BYTES_LENGTH_INVALID$/ });
  assert.equal(requireFiniteNumber(5, 'NUM', 0), 5);
  assert.equal(requireBigInt(5n, 'BI', 0n), 5n);
  assert.equal(requireBytes(new Uint8Array(4), 'BYTES', 4).byteLength, 4);
});

test('validateStorageSafeValue rejects sparse arrays and deep nesting stack-overflow DoS', () => {
  const sparse = new Array(2);
  sparse[0] = 'ok';
  assert.throws(() => validateStorageSafeValue(sparse, 'STORE'), { message: /^STORE_SPARSE_1$/ });

  let deep: unknown = 'leaf';
  for (let i = 0; i < 80; i++) {
    deep = [deep];
  }
  assert.throws(() => validateStorageSafeValue(deep, 'STORE'), /_MAX_DEPTH$/);
  assert.doesNotThrow(() => validateStorageSafeValue({ a: [1, 'x', new Uint8Array([1])] }, 'STORE'));
});

console.log(`ALL_PASSED:${passed}`);
