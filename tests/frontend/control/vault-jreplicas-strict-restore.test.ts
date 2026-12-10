import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const vaultStoreSource = readFileSync(
  join(import.meta.dir, '../../../frontend/src/lib/stores/vault/vaultStore.ts'),
  'utf8',
);

test('buildOrRestoreRuntimeEnv fails closed when tower-restored env lacks jReplicas (issue #91)', () => {
  expect(vaultStoreSource).not.toContain('retrying tower restore before local re-import');
  expect(vaultStoreSource).toContain("const source = restoredFromTower ? 'tower-restored' : 'restored';");
  expect(vaultStoreSource).toContain('env missing jReplicas');
});
