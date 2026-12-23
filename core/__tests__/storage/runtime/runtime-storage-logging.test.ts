import { expect, test } from 'bun:test';

import { normalizeDbNamespace, resolveDbNamespace } from '../../../node/storage/runtime-dbs';

test('runtime DB namespace normalization stays pure for explicit ids', () => {
  expect(normalizeDbNamespace('  0xABCDef  ')).toBe('0xabcdef');
  expect(resolveDbNamespace({ runtimeId: '  Runtime-A  ' })).toBe('runtime-a');
  expect(resolveDbNamespace({ env: { dbNamespace: '  Custom-DB  ' } as never })).toBe('custom-db');
});
