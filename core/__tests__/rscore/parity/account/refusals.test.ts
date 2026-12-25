import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { safeStringify } from '../../../../protocol/serialization';
import { executeAccountDoorVector } from '../../../../../rscore/fixtures/account-semantics/door';
import { executeAccountRefusalSemanticVector } from '../../../../../rscore/fixtures/account-semantics/refusals';

const stored = (name: string): string =>
  readFileSync(join(import.meta.dir, `../../../../../rscore/fixtures/account-semantics/${name}`), 'utf8');

test('every field of a peer meets the door that Rust replays', () => {
  expect(`${safeStringify(executeAccountDoorVector(), 2)}\n`).toBe(stored('door-v1.json'));
});

test('refusal texts and the settlement release order match the vector Rust replays', async () => {
  expect(`${safeStringify(await executeAccountRefusalSemanticVector(), 2)}\n`).toBe(stored('refusals-v1.json'));
});
