import { describe, expect, test } from 'bun:test';

import {
  asTokenId,
  exclusiveUnixMsBigIntToUnixS,
  toUnixMs,
  toUsdMarketCapTicks,
  toUsdPriceTicks,
  unixSToUnixMsClamped,
  type UnixS,
} from '../../protocol/units';

describe('protocol units runtime guards', () => {
  test('toUsdPriceTicks and toUsdMarketCapTicks reject non-bigint values like undefined and NaN', () => {
    expect(toUsdPriceTicks(100n)).toBe(100n);
    expect(toUsdMarketCapTicks(500n)).toBe(500n);
    for (const bad of [undefined, null, Number.NaN, 100, '100', 0n, -1n, Symbol('p'), Object.create(null)]) {
      expect(() => toUsdPriceTicks(bad as unknown as bigint)).toThrow('PROTOCOL_USD_PRICE_TICKS_INVALID:');
      expect(() => toUsdMarketCapTicks(bad as unknown as bigint)).toThrow('PROTOCOL_USD_MARKET_CAP_TICKS_INVALID:');
    }
  });

  test('asTokenId and toUnixMs safely format Symbol and null-proto values without TypeError', () => {
    expect(() => asTokenId(Symbol('t'))).toThrow('ACCOUNT_TX_TOKEN_ID_INVALID:Symbol(t)');
    expect(() => asTokenId(Object.create(null))).toThrow('ACCOUNT_TX_TOKEN_ID_INVALID:[unprintable]');
    expect(() => toUnixMs(Symbol('ms') as unknown as number)).toThrow('PROTOCOL_UNIX_MS_INVALID:Symbol(ms)');
  });

  test('exclusiveUnixMsBigIntToUnixS and unixSToUnixMsClamped fail closed on invalid runtime types', () => {
    expect(() => exclusiveUnixMsBigIntToUnixS('10000' as unknown as bigint, 'BAD_DEADLINE')).toThrow('BAD_DEADLINE');
    expect(() => unixSToUnixMsClamped(Number.NaN as unknown as UnixS)).toThrow('PROTOCOL_UNIX_S_INVALID:NaN');
    expect(() => unixSToUnixMsClamped(-1 as unknown as UnixS)).toThrow('PROTOCOL_UNIX_S_INVALID:-1');
  });
});
