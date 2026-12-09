import { describe, expect, test } from 'bun:test';
import {
  canonicalAccountDisputeConfig,
  canonicalAccountDisputeFloorSeconds,
  defaultAccountDisputeConfigForParties,
  type AccountDisputeConfig,
} from '../../account/config/dispute-config';

describe('account dispute-config strict runtime validation', () => {
  test('canonicalAccountDisputeConfig rejects null/empty/boolean/array coercion that would waive response windows to 0s', () => {
    const coercedCases: Array<[unknown, unknown]> = [
      [null, 3600],
      ['', 3600],
      ['   ', 3600],
      [false, 3600],
      [true, 3600],
      [[], 3600],
      ['3600', 3600],
      [3600, null],
      [3600, false],
      [3600, ''],
    ];

    for (const [leftResponseSeconds, rightResponseSeconds] of coercedCases) {
      expect(() =>
        canonicalAccountDisputeConfig({
          leftResponseSeconds,
          rightResponseSeconds,
        } as unknown as AccountDisputeConfig),
      ).toThrow(/ACCOUNT_DISPUTE_(LEFT|RIGHT)_RESPONSE_SECONDS_INVALID:/);
    }

    expect(() => canonicalAccountDisputeConfig([] as unknown as AccountDisputeConfig)).toThrow(
      'ACCOUNT_DISPUTE_CONFIG_INVALID:',
    );
    expect(
      canonicalAccountDisputeConfig({ leftResponseSeconds: 0, rightResponseSeconds: 3600 }),
    ).toEqual({ leftResponseSeconds: 0, rightResponseSeconds: 3600 });
  });

  test('canonicalAccountDisputeConfig and canonicalAccountDisputeFloorSeconds handle Symbol/null-proto/NaN/Infinity without TypeError', () => {
    const nullProto = Object.create(null);
    const sym = Symbol('sec');

    for (const bad of [nullProto, sym, Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(() =>
        canonicalAccountDisputeConfig({
          leftResponseSeconds: bad,
          rightResponseSeconds: 3600,
        } as unknown as AccountDisputeConfig),
      ).toThrow('ACCOUNT_DISPUTE_LEFT_RESPONSE_SECONDS_INVALID:');

      expect(() => canonicalAccountDisputeFloorSeconds(bad)).toThrow(
        'ACCOUNT_DISPUTE_FLOOR_SECONDS_INVALID:',
      );
    }
    expect(canonicalAccountDisputeFloorSeconds(60)).toBe(60);
  });

  test('defaultAccountDisputeConfigForParties rejects non-string entity IDs instead of coercing null/undefined', () => {
    expect(() =>
      defaultAccountDisputeConfigForParties(null as unknown as string, true, 'entity-b', false),
    ).toThrow('ACCOUNT_DISPUTE_PARTIES_INVALID');
    expect(() =>
      defaultAccountDisputeConfigForParties('entity-a', true, undefined as unknown as string, false),
    ).toThrow('ACCOUNT_DISPUTE_PARTIES_INVALID');
    expect(() =>
      defaultAccountDisputeConfigForParties('entity-a', true, 123 as unknown as string, false),
    ).toThrow('ACCOUNT_DISPUTE_PARTIES_INVALID');
    expect(defaultAccountDisputeConfigForParties('entity-a', true, 'entity-b', false)).toEqual({
      leftResponseSeconds: 3600,
      rightResponseSeconds: 86400,
    });
  });
});
