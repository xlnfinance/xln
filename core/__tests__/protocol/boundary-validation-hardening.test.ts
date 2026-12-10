import assert from 'node:assert/strict';
import {
  requireBoundaryInteger,
  requireBoundaryUint,
  requireExactBoundaryKeys,
} from '../../protocol/boundary-validation';

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
};

test('requireBoundaryUint rejects oversized digit strings without BigInt allocation DoS and bounds error text', () => {
  const huge = '9'.repeat(1_000_000);
  let msg = '';
  try {
    requireBoundaryUint(huge, 'NONCE');
  } catch (err) {
    msg = (err as Error).message;
  }
  assert.ok(msg.startsWith('NONCE:9999999999'), `unexpected message: ${msg}`);
  assert.ok(msg.length < 128, `error message too large: ${msg.length}`);
  assert.equal(requireBoundaryUint(String(Number.MAX_SAFE_INTEGER), 'NONCE'), Number.MAX_SAFE_INTEGER);
  assert.throws(() => requireBoundaryUint('9007199254740992', 'NONCE'), { message: /^NONCE:9007199254740992$/ });
});

test('requireBoundaryInteger and requireBoundaryUint handle null-prototype objects and Symbols safely', () => {
  const nullProto = Object.create(null);
  assert.throws(() => requireBoundaryInteger(nullProto, 'INT'), { message: /^INT:\[unstringifiable\]$/ });
  assert.throws(() => requireBoundaryUint(nullProto, 'UINT'), { message: /^UINT:\[unstringifiable\]$/ });
  assert.throws(() => requireBoundaryInteger(Symbol('x'), 'INT'), { message: /^INT:Symbol\(x\)$/ });
  assert.throws(() => requireBoundaryUint(Symbol('y'), 'UINT'), { message: /^UINT:Symbol\(y\)$/ });
});

test('requireBoundaryInteger rejects NaN and non-integer minimum bypass', () => {
  assert.throws(() => requireBoundaryInteger(-5, 'H', Number.NaN), { message: /^H_MINIMUM_INVALID:NaN$/ });
  assert.throws(() => requireBoundaryInteger(0, 'H', Number.POSITIVE_INFINITY), { message: /^H_MINIMUM_INVALID:Infinity$/ });
  assert.throws(() => requireBoundaryInteger(0, 'H', 1.5), { message: /^H_MINIMUM_INVALID:1\.5$/ });
  assert.equal(requireBoundaryInteger(5, 'H', 5), 5);
});

test('requireExactBoundaryKeys rejects non-object value and sparse key specification arrays', () => {
  assert.throws(
    () => requireExactBoundaryKeys(null as unknown as Record<string, unknown>, ['a'], [], 'KEYS'),
    { message: /^KEYS$/ },
  );
  const sparseRequired = new Array<string>(2);
  sparseRequired[0] = 'a';
  assert.throws(
    () => requireExactBoundaryKeys({ a: 1 }, sparseRequired, [], 'KEYS'),
    { message: /^KEYS_REQUIRED_KEYS_INVALID$/ },
  );
  const sparseOptional = new Array<string>(1);
  assert.throws(
    () => requireExactBoundaryKeys({ a: 1 }, ['a'], sparseOptional, 'KEYS'),
    { message: /^KEYS_OPTIONAL_KEYS_INVALID$/ },
  );
  assert.doesNotThrow(() => requireExactBoundaryKeys({ a: 1 }, ['a'], ['b'], 'KEYS'));
});

console.log(`ALL_PASSED:${passed}`);
