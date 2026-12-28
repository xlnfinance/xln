import { describe, expect, test } from 'bun:test';
import { createAdaptiveReservePageFetcher } from '../../daemon-client';

describe('createAdaptiveReservePageFetcher (custody-2)', () => {
  test('halves block limit on oversized responses down to 1 and doubles back up on success', async () => {
    const seenLimits: number[] = [];
    const shrinks: Array<[number, number]> = [];
    const fetcher = createAdaptiveReservePageFetcher(
      async (fromHeight, limit) => {
        seenLimits.push(limit);
        if (fromHeight === 10 && limit > 8) {
          throw new Error('runtime adapter response too large');
        }
        return { fromHeight, limit };
      },
      { maxBlocks: 64, onShrink: (fromHeight, nextLimit) => shrinks.push([fromHeight, nextLimit]) },
    );

    const first = await fetcher.fetch(10);
    expect(first).toEqual({ fromHeight: 10, limit: 8 });
    expect(seenLimits).toEqual([64, 32, 16, 8]);
    expect(shrinks).toEqual([[10, 32], [10, 16], [10, 8]]);
    expect(fetcher.getCurrentLimit()).toBe(16);

    const second = await fetcher.fetch(18);
    expect(second).toEqual({ fromHeight: 18, limit: 16 });
    expect(fetcher.getCurrentLimit()).toBe(32);

    const third = await fetcher.fetch(34);
    expect(third).toEqual({ fromHeight: 34, limit: 32 });
    expect(fetcher.getCurrentLimit()).toBe(64);
  });

  test('propagates non-size errors immediately without shrinking and stops halving at 1', async () => {
    const seenLimits: number[] = [];
    const fetcher = createAdaptiveReservePageFetcher(
      async (_fromHeight, limit) => {
        seenLimits.push(limit);
        throw new Error('runtime adapter response too large');
      },
      { maxBlocks: 4 },
    );
    await expect(fetcher.fetch(1)).rejects.toThrow('response too large');
    expect(seenLimits).toEqual([4, 2, 1]);

    const other = createAdaptiveReservePageFetcher(
      async () => {
        throw new Error('network unreachable');
      },
      { maxBlocks: 64 },
    );
    await expect(other.fetch(1)).rejects.toThrow('network unreachable');
    expect(other.getCurrentLimit()).toBe(64);
  });
});
