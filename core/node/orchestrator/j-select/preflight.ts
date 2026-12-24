import { readFileSync } from 'node:fs';
import { ethers } from 'ethers';
import { providers } from 'tronweb';
import { readBoundTronSolidHeader } from '../../../jurisdiction/adapter/operations/tron-authority';
import { retryLater } from '../bootstrap/contract-readiness';
import { deploySecondaryJurisdictionStacks, provisionPrimaryRpcJurisdictionStack } from './jurisdictions';
import { readOperatorPair } from './operator-pair';

export async function runJurisdictionPreflight(args: string[]) {
  const [flag, path] = args;
  if (flag !== '--preflight-jurisdictions' || args.length !== 2 || !path || path.startsWith('-')) {
    throw new Error('JURISDICTION_PREFLIGHT_EXPECTED_RECORD_PATH');
  }
  const pair = readOperatorPair(readFileSync(path));
  const { evmRpc, nativeRpc, primaryKey, nativeKey, recordText } = pair;
  const full = pair.tronFullHost;
  const solidity = pair.tronSolidityHost;

  const config = { shardJurisdictionsPath: path, rpcUrls: { 1: evmRpc, 2: nativeRpc },
    attachExisting: { primaryKey, nativeKey, recordText } };
  const evm = await provisionPrimaryRpcJurisdictionStack(config);
  const tron = await deploySecondaryJurisdictionStacks(config);

  const timeoutMs = 5_000;
  const request = new ethers.FetchRequest(nativeRpc);
  request.timeout = timeoutMs;
  const rpc = new ethers.JsonRpcProvider(request, tron.chainId, { staticNetwork: true, batchMaxCount: 1 });
  try {
    const solidifiedBlock = await retryLater(() => readBoundTronSolidHeader({
      fullNode: new providers.HttpProvider(full, timeoutMs),
      solidityNode: new providers.HttpProvider(solidity, timeoutMs),
    }, rpc));
    return {
      recordSha256: pair.recordSha256,
      verifiedBindings: [{ mode: 'rpc', ...evm }, { mode: 'tron', ...tron, solidifiedBlock }],
      activation: 'not_started',
    };
  } finally {
    rpc.destroy();
  }
}
