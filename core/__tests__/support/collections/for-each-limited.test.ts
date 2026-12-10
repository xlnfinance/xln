import { describe, expect, test } from 'bun:test';
import { forEachLimited } from '../../../support/collections/for-each-limited';

describe('forEachLimited', () => {
  test('processes all items respecting concurrency limit', async () => {
    const seen: number[] = [];
    await forEachLimited([1, 2, 3, 4], 2, async (item) => {
      seen.push(item);
    });
    expect(seen).toEqual([1, 2, 3, 4]);
  });

  test('safely formats Symbol/null-proto concurrency and rejects non-array items', async () => {
    await expect(forEachLimited([1], Symbol('c') as unknown as number, async () => {})).rejects.toThrow(
      /FOR_EACH_LIMITED_CONCURRENCY_INVALID/,
    );
    await expect(forEachLimited([1], Object.create(null) as unknown as number, async () => {})).rejects.toThrow(
      /FOR_EACH_LIMITED_CONCURRENCY_INVALID/,
    );
    await expect(forEachLimited(null as unknown as number[], 2, async () => {})).rejects.toThrow(
      'FOR_EACH_LIMITED_ITEMS_INVALID',
    );
  });
});
