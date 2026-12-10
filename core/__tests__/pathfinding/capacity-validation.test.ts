import { describe, expect, test } from 'bun:test';
import { getTokenCapacity } from '../../pathfinding/capacity';

describe('getTokenCapacity runtime validation', () => {
  test('returns valid non-negative bigint capacities from Map and plain object containers', () => {
    const cap = { inCapacity: 100n, outCapacity: 250n };
    expect(getTokenCapacity(new Map([[1, cap]]), 1)).toEqual(cap);
    expect(getTokenCapacity(new Map([['2', cap]]), 2)).toEqual(cap);
    expect(getTokenCapacity({ 0: { inCapacity: 0n, outCapacity: 0n }, '65535': cap }, 0)).toEqual({
      inCapacity: 0n,
      outCapacity: 0n,
    });
    expect(getTokenCapacity({ '65535': cap }, 65535)).toEqual(cap);
  });

  test('fails closed on invalid, out-of-range, NaN, or non-number tokenId without throwing', () => {
    const container = { 1: { inCapacity: 10n, outCapacity: 20n } };
    const badIds: unknown[] = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      -1,
      1.5,
      65536,
      '1',
      'toString',
      'constructor',
      '__proto__',
      null,
      undefined,
      Symbol('tok'),
      Object.create(null),
    ];
    for (const id of badIds) {
      expect(getTokenCapacity(container, id as unknown as number)).toBeNull();
    }
  });

  test('fails closed on non-object/array/string containers and inherited prototype keys', () => {
    expect(getTokenCapacity('abc' as unknown as Record<string, never>, 0)).toBeNull();
    expect(getTokenCapacity([{ inCapacity: 1n, outCapacity: 1n }] as unknown as Record<string, never>, 0)).toBeNull();
    const proto = { '1': { inCapacity: 50n, outCapacity: 50n } };
    const inherited = Object.create(proto) as Record<string, { inCapacity: bigint; outCapacity: bigint }>;
    expect(getTokenCapacity(inherited, 1)).toBeNull();
  });

  test('fails closed on malformed or negative gossip capacity entries', () => {
    const malformed: unknown[] = [
      { inCapacity: -1n, outCapacity: 10n },
      { inCapacity: 10n, outCapacity: -1n },
      { inCapacity: 100, outCapacity: 200 },
      { inCapacity: '100', outCapacity: '200' },
      { inCapacity: Number.NaN, outCapacity: 0n },
      [10n, 20n],
      '100',
    ];
    for (const entry of malformed) {
      expect(getTokenCapacity({ 1: entry as unknown as { inCapacity: bigint; outCapacity: bigint } }, 1)).toBeNull();
      expect(getTokenCapacity(new Map([[1, entry as unknown as { inCapacity: bigint; outCapacity: bigint }]]), 1)).toBeNull();
    }
  });
});
