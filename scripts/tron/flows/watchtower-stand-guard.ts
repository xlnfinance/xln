import { readFile } from 'node:fs/promises';
import { TronWeb } from 'tronweb';

import { assertCanonicalRpcContractStack } from '../../../core/node/orchestrator/bootstrap/contract-readiness';
import { DEV_CHAIN_IDS, TRON_CHAIN_IDS, VALUELESS_CHAIN_IDS } from '../../../core/jurisdiction/adapter/chain-ids';
import { safeStringify } from '../../../core/protocol/serialization';

// Trust boundary of the native TVM watchtower drill. `graph.json` is data from a previous phase, so it
// is untrusted until it is proven to describe the one local private java-tron that native-stand.ts boots:
//   1. endpoints are compared as exact strings with the three loopback URLs the stand serves, so no
//      graph (Nile, mainnet, a copied one, a look-alike host) can steer funding or signing elsewhere;
//   2. its chain id may not be any known public, valueless or simulator network;
//   3. the live node's eth_chainId, graph.chainId and the stand's own boot.json must agree and the boot
//      signer must be the public stand key;
//   4. the four contracts must be the canonical bytecode on that live chain.
// Everything here runs before any funding, signing or file creation.
export const LOCAL_STAND = {
  rpc: 'http://127.0.0.1:18545/jsonrpc',
  fullHost: 'http://127.0.0.1:19090',
  solidityHost: 'http://127.0.0.1:19091',
} as const;

export const STAND_KEY = '1'.padStart(64, '0'); // public disposable private-chain signer
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const CONTRACT_KEYS = ['account', 'depository', 'entityRegistry', 'clauseEvaluator'] as const;
const PUBLIC_OR_SIMULATED = new Set<number>([1, ...DEV_CHAIN_IDS, ...VALUELESS_CHAIN_IDS, ...TRON_CHAIN_IDS]);

export type VerifiedStand = Readonly<{
  chainId: number;
  rpc: string;
  fullHost: string;
  solidityHost: string;
  contracts: Readonly<Record<(typeof CONTRACT_KEYS)[number], string>>;
  entityRegistryDeploymentBlock: number;
  tokenEvm: string;
}>;

export type StandDeps = Readonly<{
  readChainId: (rpc: string) => Promise<string>;
  verifyStack: (rpc: string, contracts: Readonly<Record<string, string>>) => Promise<void>;
}>;

const record = (value: unknown, label: string): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`NATIVE_WATCHTOWER_STAND_INPUT_INVALID:${label}`);
  return value as Record<string, unknown>;
};

const exactEndpoint = (chain: Record<string, unknown>, field: 'defaultRpc' | 'defaultFullHost' | 'defaultSolidityHost', expected: string): void => {
  if (chain[field] !== expected) {
    throw new Error(`NATIVE_WATCHTOWER_GRAPH_ENDPOINT_FORBIDDEN:${field}:${safeStringify(chain[field])}`);
  }
};

const contractsOf = (value: unknown): VerifiedStand['contracts'] => {
  const contracts = record(value, 'graph.contracts');
  const entries = CONTRACT_KEYS.map(key => {
    const address = contracts[key];
    if (typeof address !== 'string' || !ADDRESS.test(address)) throw new Error(`NATIVE_WATCHTOWER_STAND_INPUT_INVALID:contract:${key}`);
    return [key, address] as const;
  });
  return Object.fromEntries(entries) as VerifiedStand['contracts'];
};

const readJson = async (data: string, name: string): Promise<Record<string, unknown>> =>
  record(JSON.parse(await readFile(`${data}/${name}`, 'utf8')), name);

const liveChainId = async (rpc: string): Promise<string> => {
  const response = await fetch(rpc, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: safeStringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
    signal: AbortSignal.timeout(5_000),
  });
  const body = record(await response.json(), 'eth_chainId');
  if (typeof body['result'] !== 'string') throw new Error('NATIVE_WATCHTOWER_LIVE_CHAIN_ID_MISSING');
  return body['result'];
};

const canonicalStack = (rpc: string, contracts: Readonly<Record<string, string>>): Promise<void> =>
  assertCanonicalRpcContractStack(rpc, contracts, 'NATIVE_WATCHTOWER', 20_000, 'tron');

/** Throws before any side effect unless `data` is the fresh local private TVM stand the drill may use. */
export const loadVerifiedStand = async (
  data: string,
  deps: StandDeps = { readChainId: liveChainId, verifyStack: canonicalStack },
): Promise<VerifiedStand> => {
  const graph = await readJson(data, 'graph.json');
  const chain = record(graph['chain'], 'graph.chain');
  exactEndpoint(chain, 'defaultRpc', LOCAL_STAND.rpc);
  exactEndpoint(chain, 'defaultFullHost', LOCAL_STAND.fullHost);
  exactEndpoint(chain, 'defaultSolidityHost', LOCAL_STAND.solidityHost);
  const chainId = graph['chainId'];
  if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId <= 0) throw new Error('NATIVE_WATCHTOWER_STAND_INPUT_INVALID:chainId');
  if (PUBLIC_OR_SIMULATED.has(chainId)) throw new Error(`NATIVE_WATCHTOWER_GRAPH_CHAIN_FORBIDDEN:${chainId}`);
  const block = graph['entityRegistryDeploymentBlock'];
  if (typeof block !== 'number' || !Number.isSafeInteger(block) || block < 0) throw new Error('NATIVE_WATCHTOWER_STAND_INPUT_INVALID:deploymentBlock');
  const contracts = contractsOf(graph['contracts']);
  const token = await readJson(data, 'token.json');
  if (typeof token['evm'] !== 'string' || !ADDRESS.test(token['evm'])) throw new Error('NATIVE_WATCHTOWER_STAND_INPUT_INVALID:token');
  const boot = await readJson(data, 'boot.json');
  if (boot['kind'] !== 'NATIVE_TRON_BOOT' || typeof boot['chainId'] !== 'string' || BigInt(boot['chainId']) !== BigInt(chainId)) {
    throw new Error('NATIVE_WATCHTOWER_STAND_CHAIN_MISMATCH:boot');
  }
  if (boot['signer'] !== TronWeb.address.fromPrivateKey(STAND_KEY)) throw new Error('NATIVE_WATCHTOWER_STAND_SIGNER_MISMATCH');
  const live = await deps.readChainId(LOCAL_STAND.rpc);
  if (BigInt(live) !== BigInt(chainId)) throw new Error(`NATIVE_WATCHTOWER_STAND_CHAIN_MISMATCH:live:${live}:${chainId}`);
  await deps.verifyStack(LOCAL_STAND.rpc, contracts);
  return { chainId, ...LOCAL_STAND, contracts, entityRegistryDeploymentBlock: block, tokenEvm: token['evm'] };
};

/** A transfer may only reach an address derived by this drill; never an address read from a file. */
export const assertSyntheticRecipient = (label: string, actual: string, allowed: readonly string[]): void => {
  if (!allowed.some(address => address.toLowerCase() === actual.toLowerCase())) {
    throw new Error(`NATIVE_WATCHTOWER_RECIPIENT_FORBIDDEN:${label}:${actual}`);
  }
};
