import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { safeStringify } from '../../../../protocol/serialization';
import { executeAccountRefusalSemanticVector } from '../../../../../rscore/fixtures/account-semantics/refusals';

test('refusal texts and the settlement release order match the vector Rust replays', async () => {
  const expected = readFileSync(
    join(import.meta.dir, '../../../../../rscore/fixtures/account-semantics/refusals-v1.json'),
    'utf8',
  );
  expect(`${safeStringify(await executeAccountRefusalSemanticVector(), 2)}\n`).toBe(expected);
});
