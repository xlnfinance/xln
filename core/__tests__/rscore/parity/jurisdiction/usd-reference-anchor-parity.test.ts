import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { safeStringify } from '../../../../protocol/serialization';
import { executeUsdReferenceAnchorVector } from '../../../../../rscore/fixtures/entity-kernel/usd-reference-anchor';

test('USD reference rows match the shared TypeScript vector the Rust engine checks', () => {
  const actual = executeUsdReferenceAnchorVector();
  const expected = readFileSync(
    join(import.meta.dir, '../../../../../rscore/fixtures/entity-kernel/usd-reference-anchor-v1.json'),
    'utf8',
  );
  expect(`${safeStringify(actual, 2)}\n`).toBe(expected);
  const roots = new Map(actual.authority.cases.map(testCase => [testCase.name, testCase.authorityRoot]));
  // No rows and an absent field are one committed state; order and letter case never change the root.
  expect(roots.get('empty')).toBe(roots.get('absent'));
  expect(roots.get('twoRowsReversedUpperCase')).toBe(roots.get('twoRows'));
  expect(new Set([roots.get('absent'), roots.get('lateListedStack'), roots.get('twoRows')]).size).toBe(3);
  // The late-listed token at id 2 sits on the catalog slot of WETH and gets no policy.
  expect(actual.setHubConfig.policyTokenIds).toEqual([1]);
});
