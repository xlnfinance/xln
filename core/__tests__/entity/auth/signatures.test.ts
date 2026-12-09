import { describe, expect, test } from 'bun:test';
import { hasEntityCommitCertificate } from '../../../entity/auth/signatures';
import type { EntityFrame } from '../../../entity/types';

describe('hasEntityCommitCertificate', () => {
  test('returns true for a frame carrying a single non-empty hanko string', () => {
    expect(hasEntityCommitCertificate({ hankos: ['0x01'] } as unknown as EntityFrame)).toBe(true);
    expect(hasEntityCommitCertificate({ hankos: ['0xquorum-hanko'] } as unknown as EntityFrame)).toBe(true);
  });

  test('returns false for missing, empty, multi-entry, or non-array hankos', () => {
    expect(hasEntityCommitCertificate(undefined)).toBe(false);
    expect(hasEntityCommitCertificate(null as unknown as EntityFrame)).toBe(false);
    expect(hasEntityCommitCertificate({} as unknown as EntityFrame)).toBe(false);
    expect(hasEntityCommitCertificate({ hankos: [] } as unknown as EntityFrame)).toBe(false);
    expect(hasEntityCommitCertificate({ hankos: ['0x01', '0x02'] } as unknown as EntityFrame)).toBe(false);
    expect(hasEntityCommitCertificate({ hankos: '0x01' } as unknown as EntityFrame)).toBe(false);
  });

  test('returns false for sparse arrays, empty/whitespace strings, and non-string hanko entries', () => {
    const sparse = new Array<string>(1);
    expect(hasEntityCommitCertificate({ hankos: sparse } as unknown as EntityFrame)).toBe(false);
    const badEntries: unknown[] = ['', '   ', '\t\n', null, undefined, 0, 123, true, {}, []];
    for (const entry of badEntries) {
      expect(hasEntityCommitCertificate({ hankos: [entry] } as unknown as EntityFrame)).toBe(false);
    }
  });
});
