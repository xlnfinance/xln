import { STACK_ARTIFACTS, checkRuntimeSize } from '../../../jurisdiction/adapter/stack-manager/artifacts';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const buildInfoDir = join(root, 'jurisdictions', 'artifacts', 'build-info');
const staticDir = join(root, 'frontend', 'static', 'contracts');
const buildInfos = readdirSync(buildInfoDir)
  .filter(filename => filename.endsWith('.json'))
  .sort()
  .map(filename => JSON.parse(readFileSync(join(buildInfoDir, filename), 'utf8')));

for (const { contractName } of Object.values(STACK_ARTIFACTS)) {
  const artifact = JSON.parse(readFileSync(join(staticDir, `${contractName}.json`), 'utf8'));
  checkRuntimeSize(contractName, artifact.deployedBytecode);
  const matches = buildInfos.flatMap(buildInfo => {
    // Hardhat 3 prefixes locally-compiled sources with "project/" in build-info
    // output keys, but artifact.sourceName itself stays unprefixed.
    const contracts = buildInfo?.output?.contracts;
    const compiled =
      contracts?.[artifact.sourceName]?.[artifact.contractName] ??
      contracts?.[`project/${artifact.sourceName}`]?.[artifact.contractName];
    const deployed = compiled?.evm?.deployedBytecode;
    return `0x${String(deployed?.object || '')}`.toLowerCase() ===
      String(artifact.deployedBytecode || '').toLowerCase()
      ? [deployed]
      : [];
  });
  if (matches.length === 0) {
    throw new Error(`CONTRACT_IMMUTABLE_PARITY_BUILD_INFO_MISSING:${contractName}`);
  }
  const embedded = JSON.stringify(artifact.immutableReferences);
  for (const deployed of matches) {
    if (JSON.stringify(deployed.immutableReferences) !== embedded) {
      throw new Error(`CONTRACT_IMMUTABLE_PARITY_MISMATCH:${contractName}`);
    }
  }
}

console.log(`CONTRACT_IMMUTABLE_METADATA_PARITY_OK contracts=${Object.keys(STACK_ARTIFACTS).length}`);
