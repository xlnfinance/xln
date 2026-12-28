import { expect, test } from 'bun:test';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { STACK_ARTIFACTS } from '../../../core/jurisdiction/adapter/stack-manager/artifacts';
import { creationOrder, POST_DEPLOY_NONCE } from '../deployment-sequence';
import { copyStackArtifacts } from '../package-artifacts';

test('devnet deploys every stack artifact once in RPC order and then binds the registry', () => {
  expect([...creationOrder].sort()).toEqual(Object.keys(STACK_ARTIFACTS).sort());
  expect(creationOrder.map(name => STACK_ARTIFACTS[name].contractName)).toEqual([
    'Court', 'HankoVerifier', 'EntityRegistryOps', 'EntityRegistry', 'ClauseEvaluator',
    'DepositoryOps', 'HashLadderRegistry', 'Depository',
  ]);
  expect(POST_DEPLOY_NONCE).toBe(9);
});

test('a standalone package preserves verifier paths and fails if EntityRegistryOps is missing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xlnc-artifacts-'));
  try {
    const source = join(root, 'compiler');
    const target = join(root, 'package');
    await mkdir(join(source, 'build-info'), { recursive: true });
    await writeFile(join(source, 'build-info/compiler.json'), '{}');
    for (const { contractName, path } of Object.values(STACK_ARTIFACTS)) {
      const file = join(source, path);
      await mkdir(dirname(file), { recursive: true });
      await copyFile(join(import.meta.dir, '../../../frontend/static/contracts', contractName + '.json'), file);
    }
    await copyStackArtifacts(source, target);
    for (const { path } of Object.values(STACK_ARTIFACTS)) {
      expect(await readFile(join(target, path))).toEqual(await readFile(join(source, path)));
    }
    expect(await readFile(join(target, 'build-info/compiler.json'), 'utf8')).toBe('{}');
    await rm(join(source, STACK_ARTIFACTS.entityRegistryOps.path));
    await expect(copyStackArtifacts(source, join(root, 'incomplete'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true });
  }
});
