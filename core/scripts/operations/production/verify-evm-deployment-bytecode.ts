import { JsonRpcProvider, keccak256 } from 'ethers';
import { decodeStackProtocolManifest } from '../../../jurisdiction/adapter/stack-manager/validation';
import { verifyStackProtocolBytecode } from '../../../jurisdiction/adapter/stack-manager/verification';

/** Read the canonical deployment receipts and the same protocol contracts at one confirmed observation block. */
export const verifyEvmDeploymentBytecode = async (deployment: unknown, rpcUrl: string, confirmations: number) => {
  const manifest = decodeStackProtocolManifest(deployment);
  const provider = new JsonRpcProvider(rpcUrl, undefined, { cacheTimeout: -1 });
  try {
    const contracts = await verifyStackProtocolBytecode(provider, manifest, confirmations);
    const height = (await provider.getBlockNumber()) - confirmations + 1;
    const observed = await provider.getBlock(height);
    if (!observed?.hash) throw new Error('VERIFY_OBSERVATION_BLOCK_MISSING');
    for (const contract of contracts) {
      if (keccak256(await provider.getCode(contract.address, height)) !== contract.runtimeCodeHash) {
        throw new Error(`VERIFY_OBSERVED_BYTECODE_MISMATCH:${contract.name}`);
      }
    }
    if ((await provider.getBlock(height))?.hash !== observed.hash) throw new Error('VERIFY_OBSERVATION_BLOCK_CHANGED');
    return {
      kind: 'EVM_PROTOCOL_DEPLOYMENT_BYTECODE', chainId: manifest.chainId, confirmations,
      observedBlock: { number: height, hash: observed.hash }, contracts,
    };
  } finally {
    provider.destroy();
  }
};
