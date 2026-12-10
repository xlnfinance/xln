import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const repoRoot = resolve(import.meta.dir, '../../../..');
export async function ensureNativeContractArtifacts(): Promise<void> {
  const artifacts = ['Court', 'Depository', 'HankoVerifier', 'EntityRegistry', 'ClauseEvaluator', 'HashLadderRegistry', 'DepositoryBounds', 'NftCustody'];
  if (artifacts.every(name => existsSync(resolve(repoRoot, 'jurisdictions/build-tron/contracts', `${name}.json`)))) return;
  const child = Bun.spawn([
    'bun', 'run', 'stand:run', '--reason', 'native-contract-test-artifacts', '--timeout-ms', '180000', '--',
    'bun', 'jurisdictions/scripts/compile-tron.cjs', '--all', '--quiet',
  ], { cwd: repoRoot, stdout: 'inherit', stderr: 'inherit' });
  const code = await child.exited;
  if (code !== 0) throw new Error(`TRON_TEST_ARTIFACT_COMPILE_FAILED:${code}`);
}
