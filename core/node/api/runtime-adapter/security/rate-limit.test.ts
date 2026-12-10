import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTokenBucket, consumeToken, tokenRetryAfterMs } from './rate-limit';

describe('rate-limit token bucket guards', () => {
  test('createTokenBucket rejects NaN, Infinity, and negative values', () => {
    assert.throws(() => createTokenBucket(Number.NaN, 1), /RATE_LIMIT_CAPACITY_INVALID/);
    assert.throws(() => createTokenBucket(-1, 1), /RATE_LIMIT_CAPACITY_INVALID/);
    assert.throws(() => createTokenBucket(Number.POSITIVE_INFINITY, 1), /RATE_LIMIT_CAPACITY_INVALID/);
    assert.throws(() => createTokenBucket(5, Number.NaN), /RATE_LIMIT_REFILL_INVALID/);
    assert.throws(() => createTokenBucket(5, -2), /RATE_LIMIT_REFILL_INVALID/);
  });

  test('consumeToken fails closed on NaN, zero, or negative amount without poisoning bucket', () => {
    const b = createTokenBucket(2, 0);
    assert.equal(consumeToken(b, Number.NaN), false);
    assert.equal(consumeToken(b, 0), false);
    assert.equal(consumeToken(b, -10), false);
    assert.equal(b.tokens, 2);
    assert.equal(consumeToken(b, 1), true);
    assert.equal(consumeToken(b, 1), true);
    assert.equal(consumeToken(b, 1), false);
  });

  test('consumeToken fails closed when bucket state is corrupted with NaN', () => {
    const b = createTokenBucket(5, 1);
    b.updatedAt = Number.NaN;
    assert.equal(consumeToken(b, 1), false);
    b.updatedAt = Date.now();
    b.tokens = Number.NaN;
    assert.equal(consumeToken(b, 1), false);
  });

  test('tokenRetryAfterMs never returns NaN on invalid inputs', () => {
    const b = createTokenBucket(1, 1);
    assert.equal(tokenRetryAfterMs(b, Number.NaN), 1_000);
    b.tokens = Number.NaN;
    assert.equal(tokenRetryAfterMs(b, 1), 1_000);
  });
});
