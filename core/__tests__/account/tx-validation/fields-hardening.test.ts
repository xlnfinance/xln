import assert from 'node:assert/strict';
import { validateAccountTxDataFields } from '../../../account/tx-validation/fields';

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
};

test('rejects sparse arrays in array and stringArray fields', () => {
  const sparseStrings = new Array<string>(3);
  sparseStrings[0] = 'ok';
  assert.throws(
    () => validateAccountTxDataFields({ tags: sparseStrings }, { required: { tags: 'stringArray' } }, 'TX'),
    { message: /^TX_TAGS$/ },
  );
  const sparseGeneric = new Array<unknown>(2);
  sparseGeneric[1] = 1;
  assert.throws(
    () => validateAccountTxDataFields({ items: sparseGeneric }, { required: { items: 'array' } }, 'TX'),
    { message: /^TX_ITEMS$/ },
  );
  const ok = validateAccountTxDataFields(
    { tags: ['a', 'b'], items: [1, 'x'] },
    { required: { tags: 'stringArray', items: 'array' } },
    'TX',
  );
  assert.deepEqual(ok['tags'], ['a', 'b']);
});

test('ignores prototype-inherited optional and literal properties instead of reading prototype chain', () => {
  const pollutedKey = '__xln_test_optional_field__';
  Object.defineProperty(Object.prototype, pollutedKey, {
    value: 'forged',
    configurable: true,
    enumerable: false,
    writable: true,
  });
  try {
    const out = validateAccountTxDataFields(
      { mode: 'direct' },
      {
        required: { mode: 'string' },
        optional: { [pollutedKey]: 'bigint' },
        literals: { [pollutedKey]: ['allowed-only'] },
      },
      'TX',
    );
    assert.equal(out['mode'], 'direct');
  } finally {
    delete (Object.prototype as Record<string, unknown>)[pollutedKey];
  }
});

test('rejects malformed schema and sparse literal allowlists', () => {
  assert.throws(
    () => validateAccountTxDataFields({}, null as unknown as never, 'TX'),
    { message: /^TX_SCHEMA$/ },
  );
  const sparseLiterals = new Array<unknown>(2);
  sparseLiterals[0] = 'a';
  assert.throws(
    () =>
      validateAccountTxDataFields(
        { mode: 'a' },
        { required: { mode: 'string' }, literals: { mode: sparseLiterals } },
        'TX',
      ),
    { message: /^TX_MODE_LITERALS$/ },
  );
});

console.log(`ALL_PASSED:${passed}`);
