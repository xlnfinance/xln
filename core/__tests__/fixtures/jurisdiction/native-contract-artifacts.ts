import { STACK_ARTIFACTS } from '../../../jurisdiction/adapter/stack-manager/artifacts';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const repoRoot = resolve(import.meta.dir, '../../../..');
export async function ensureNativeContractArtifacts(): Promise<void> {
  const root = resolve(repoRoot, 'jurisdictions/build-tron/contracts');
  if (Object.values(STACK_ARTIFACTS).every(({ contractName }) => existsSync(resolve(root, `${contractName}.json`)))) return;
  const child = Bun.spawn([
    'bun', 'run', 'stand:run', '--reason', 'native-contract-test-artifacts', '--timeout-ms', '180000', '--',
    'bun', 'jurisdictions/scripts/compile-tron.cjs', '--all', '--quiet',
  ], { cwd: repoRoot, stdout: 'inherit', stderr: 'inherit' });
  const code = await child.exited;
  if (code !== 0) throw new Error(`TRON_TEST_ARTIFACT_COMPILE_FAILED:${code}`);
}
