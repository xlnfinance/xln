import test from 'node:test';
import assert from 'node:assert/strict';
import { asOfferId, isCanonicalOfferId, swapKey } from '../../../core/books/swap/swap-keys';

test('isCanonicalOfferId returns false for non-string inputs instead of throwing or coercing objects', () => {
  assert.equal(isCanonicalOfferId(null as unknown as string), false);
  assert.equal(isCanonicalOfferId(undefined as unknown as string), false);
  assert.equal(
    isCanonicalOfferId({ length: 4, toString: () => 'abcd' } as unknown as string),
    false,
  );
  assert.equal(isCanonicalOfferId('offer-1.2_a'), true);
  assert.equal(isCanonicalOfferId('offer with space'), false);
});

test('asOfferId rejects non-strings, whitespace/control chars, and non-ASCII characters', () => {
  assert.throws(() => asOfferId(null as unknown as string), /SWAP_OFFER_ID_INVALID/);
  assert.throws(() => asOfferId(123 as unknown as string), /SWAP_OFFER_ID_INVALID/);
  assert.throws(() => asOfferId(Object.create(null) as unknown as string), /SWAP_OFFER_ID_INVALID/);
  assert.throws(() => asOfferId(Symbol('id') as unknown as string), /SWAP_OFFER_ID_INVALID/);
  assert.throws(() => asOfferId('bad offer'), /SWAP_OFFER_ID_INVALID/);
  assert.throws(() => asOfferId('bad\nid'), /SWAP_OFFER_ID_INVALID/);
  assert.throws(() => asOfferId('offer-é'), /SWAP_OFFER_ID_INVALID/);
  assert.equal(asOfferId('offer-01_A.b'), 'offer-01_A.b');
});

test('swapKey rejects non-string accountId without String() coercion', () => {
  assert.throws(() => swapKey(null as unknown as string, 'offer-1'), /SWAP_KEY_ACCOUNT_INVALID/);
  assert.throws(() => swapKey(Object.create(null) as unknown as string, 'offer-1'), /SWAP_KEY_ACCOUNT_INVALID/);
});
