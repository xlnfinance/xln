import { expect, test } from 'bun:test';
import { isNewer, readRelease } from './extension';

const release = (committedAt: number, commit = 'a'.repeat(40)) => ({ version: '1.0.0', commit, committedAt });

test('only later sources on the site are a newer version', () => {
  expect(isNewer(release(2), release(1))).toBe(true);
  expect(isNewer(release(1), release(1))).toBe(false);
  expect(isNewer(release(1), release(2))).toBe(false);
});

test('a record that does not name its commit is refused', () => {
  expect(readRelease(release(1))).toEqual(release(1));
  expect(readRelease(release(1, 'a'.repeat(40) + ' with local changes')).commit).toContain('local changes');
  for (const wrong of [null, {}, release(1, 'main'), { ...release(1), committedAt: '1' }])
    expect(() => readRelease(wrong)).toThrow('WALLET_RELEASE_INVALID');
});
