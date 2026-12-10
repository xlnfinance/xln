import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ethers } from 'ethers';
import { providers } from 'tronweb';
import { readBoundTronSolidHeader } from '../../../jurisdiction/adapter/operations/tron-authority';
import { deployRpc2JurisdictionStack, parseShardJurisdictions, provisionPrimaryRpcJurisdictionStack } from './jurisdictions';

const requireEndpoint = (value: unknown, code: string): string => {
  if (typeof value !== 'string' || !URL.canParse(value)) throw new Error(code);
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) || url.username || url.password || url.hash) {
    throw new Error(code);
  }
  return url.href;
};

export async function runJurisdictionPreflight(args: string[]) {
  const [flag, path] = args;
  if (flag !== '--preflight-jurisdictions' || args.length !== 2 || !path || path.startsWith('-')) {
    throw new Error('JURISDICTION_PREFLIGHT_EXPECTED_RECORD_PATH');
  }
  const bytes = readFileSync(path);
  const recordText = bytes.toString('utf8');
  const entries = Object.entries(parseShardJurisdictions(recordText, 'PREFLIGHT_RECORD_INVALID').jurisdictions ?? {})
    .filter(([, entry]) => entry['status'] === 'active');
  const primary = entries.find(([, entry]) => entry.mode === 'rpc');
  const native = entries.find(([, entry]) => entry.mode === 'tron');
  if (entries.length !== 2 || !primary || !native) throw new Error('PREFLIGHT_ACTIVE_PAIR_REQUIRED');
  const evmRpc = requireEndpoint(primary[1].rpc, 'PREFLIGHT_EVM_RPC_REQUIRED');
  const nativeRpc = requireEndpoint(native[1].rpc, 'PREFLIGHT_TRON_RPC_REQUIRED');
  const full = requireEndpoint(native[1].tronFullHost, 'PREFLIGHT_TRON_FULL_HOST_REQUIRED');
  const solidity = requireEndpoint(native[1].tronSolidityHost, 'PREFLIGHT_TRON_SOLIDITY_HOST_REQUIRED');

  const config = { shardJurisdictionsPath: path, rpcUrls: { 1: evmRpc }, rpc2Url: nativeRpc,
    attachExisting: { primaryKey: primary[0], nativeKey: native[0], recordText } };
  const evm = await provisionPrimaryRpcJurisdictionStack(config);
  const tron = await deployRpc2JurisdictionStack(config);

  const timeoutMs = 5_000;
  const request = new ethers.FetchRequest(nativeRpc);
  request.timeout = timeoutMs;
  const rpc = new ethers.JsonRpcProvider(request, tron.chainId, { staticNetwork: true, batchMaxCount: 1 });
  try {
    const solidifiedBlock = await readBoundTronSolidHeader({
      fullNode: new providers.HttpProvider(full, timeoutMs),
      solidityNode: new providers.HttpProvider(solidity, timeoutMs),
    }, rpc);
    return {
      recordSha256: createHash('sha256').update(bytes).digest('hex'),
      verifiedBindings: [{ mode: 'rpc', ...evm }, { mode: 'tron', ...tron, solidifiedBlock }],
      activation: 'not_started',
    };
  } finally {
    rpc.destroy();
  }
}
