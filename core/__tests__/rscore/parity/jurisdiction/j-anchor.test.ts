import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { safeStringify } from '../../../../protocol/serialization';
import { executeAnchorVectors } from '../../../../../rscore/fixtures/j-anchor/generate';

test('signed j_anchor executes against the shared Entity state and rejection oracle', () => {
  const expected = JSON.parse(readFileSync(
    join(import.meta.dir, '../../../../../rscore/fixtures/j-anchor/parity-v1.json'), 'utf8',
  ));
  const actual = executeAnchorVectors();
  expect(JSON.parse(safeStringify(actual))).toEqual(expected);
  const before = new Map(actual.before.sections.map(row => [row.field, row.digest]));
  expect(actual.after.sections.filter(row => row.digest !== before.get(row.field)).map(row => row.field)).toEqual([
    'certifiedBoardState', 'entityRegistryActionState', 'jBatchState', 'jHistoryFinality', 'lastFinalizedJHeight', 'reserves',
  ]);
  expect(actual.rejections.filter(row => row.basis === 'after').map(row => row.reason)).toEqual([
    'J_ANCHOR_PROPOSER_SIGNATURE_INVALID', 'J_ANCHOR_FINALITY_EXISTS',
  ]);
});
