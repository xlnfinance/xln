import { describe, expect, test } from 'bun:test';
import { RecencyMemo } from '../../../support/collections/recency-memo';

describe('RecencyMemo', () => {
  test('updating a stale key does not double-count size', () => {
    const memo = new RecencyMemo<string, number>(2);
    memo.set('a', 1);
    memo.set('b', 2);
    memo.set('c', 3); // rotates a,b into stale
    expect(memo.size).toBe(3);

    memo.set('a', 10);
    expect(memo.size).toBe(3);
    expect(memo.get('a')).toBe(10);
  });

  test('supports undefined values without falling through to stale', () => {
    const memo = new RecencyMemo<string, number | undefined>(2);
    memo.set('a', 1);
    memo.set('b', 2);
    memo.set('c', 3); // a is now in stale with value 1

    memo.set('a', undefined);
    expect(memo.has('a')).toBe(true);
    expect(memo.get('a')).toBeUndefined();
  });

  test('safely formats Symbol and null-prototype invalid generation sizes', () => {
    expect(() => new RecencyMemo(Symbol('bad') as unknown as number)).toThrow(/RECENCY_MEMO_GENERATION_INVALID/);
    expect(() => new RecencyMemo(Object.create(null) as unknown as number)).toThrow(/RECENCY_MEMO_GENERATION_INVALID/);
  });
});
