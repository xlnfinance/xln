import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { MarketSubscriptionLimiter } from './subscription-limiter';

describe('MarketSubscriptionLimiter security guards', () => {
  test('constructor rejects NaN, negative, and non-integer limits', () => {
    assert.throws(() => new MarketSubscriptionLimiter(Number.NaN, 2, 10), /MARKET_SUBSCRIPTION_LIMIT_INVALID:maxTotal/);
    assert.throws(() => new MarketSubscriptionLimiter(10, Number.NaN, 10), /MARKET_SUBSCRIPTION_LIMIT_INVALID:maxPerIp/);
    assert.throws(() => new MarketSubscriptionLimiter(10, 2, -1), /MARKET_SUBSCRIPTION_LIMIT_INVALID:maxCellsPerSubscription/);
  });

  test('remove() for untracked IP does not decrement total for other active IPs', () => {
    const limiter = new MarketSubscriptionLimiter(2, 2, 10);
    limiter.add('10.0.0.1');
    limiter.add('10.0.0.2');
    assert.equal(limiter.canOpen('10.0.0.3').ok, false);
    limiter.remove('10.0.0.99');
    assert.equal(limiter.snapshot().total, 2);
    assert.equal(limiter.canOpen('10.0.0.3').ok, false);
  });

  test('normalizes IPv6 casing so mixed-case addresses cannot bypass maxPerIp', () => {
    const limiter = new MarketSubscriptionLimiter(10, 1, 10);
    limiter.add('2001:DB8::1');
    assert.equal(limiter.canOpen('2001:db8::1').ok, false);
    limiter.remove('2001:db8::1');
    assert.equal(limiter.snapshot().total, 0);
  });

  test('non-string IP inputs (Symbol/null-proto) normalize safely without throwing', () => {
    const limiter = new MarketSubscriptionLimiter(2, 1, 10);
    assert.equal(limiter.canOpen(Symbol('x') as unknown as string).ok, true);
    limiter.add(Object.create(null) as unknown as string);
    assert.equal(limiter.canOpen('unknown').ok, false);
  });
});
