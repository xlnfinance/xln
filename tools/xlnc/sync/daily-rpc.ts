import { getAddress, Interface, toBeHex, toQuantity, type JsonRpcProvider } from 'ethers';
import { isTronChainId, isXlncKindChainId, XLNC_MAINNET_CHAIN_ID } from '../../../core/jurisdiction/adapter/chain-ids';
import { createXlnJsonRpcProvider } from '../../../core/jurisdiction/adapter/kernel/factory';
import {
  createNativeTronClient, parseNativeTronHeader, readBoundTronSolidHeader,
} from '../../../core/jurisdiction/adapter/operations/tron-authority';
import { verifyLatestHeaderAnchor } from '../../../core/jurisdiction/adapter/rpc/state-anchor/rpc-header-hash';
import { assertTronSnapshotSourceUnchanged } from '../../../core/jurisdiction/adapter/rpc/wallet/tron-wallet-snapshot';
import { walletSnapshotSourceAdvance } from '../../../core/jurisdiction/adapter/rpc/wallet/snapshot-source';
import { safeParse } from '../../../core/protocol/serialization';
import { fields, quantity, requireFact } from './catch-up-proof';
import type { DailyEntry, Deployment } from '../../../core/jurisdiction/adapter/kernel/jurisdiction-root';

type Source = {
  deployment: Deployment;
  rpc: string;
  genesisHash?: string;
  tronFullHost?: string;
  tronSolidityHost?: string;
};

function endpoint(value: unknown, baseUrl?: string): string {
  requireFact(typeof value === 'string' && value.trim() !== '', 'DAILY_RPC_REQUIRED');
  const url = new URL(value, baseUrl);
  requireFact(['http:', 'https:'].includes(url.protocol) && !url.hash, 'DAILY_RPC_PROTOCOL');
  return url.href;
}

function contract(value: unknown): string {
  requireFact(typeof value === 'string' && /^0x(?!0{40}$)[0-9a-f]{40}$/i.test(value), 'DAILY_CONTRACT');
  return getAddress(value).toLowerCase();
}

export function dailySources(text: string, baseUrl?: string): Source[] {
  const rows = fields(fields(safeParse(text))['jurisdictions']);
  const sources: Source[] = [];
  for (const raw of Object.values(rows)) {
    const row = fields(raw);
    const status = row['status'] ?? 'active';
    if (status === 'disabled' || status === 'pending') continue;
    requireFact(status === 'active', 'DAILY_NETWORK_STATUS');
    const { chainId, entityRegistryDeploymentBlock, genesisHash, tronFullHost, tronSolidityHost } = row;
    requireFact(typeof chainId === 'number' && Number.isSafeInteger(chainId) && chainId > 0, 'DAILY_CHAIN_ID');
    requireFact(typeof entityRegistryDeploymentBlock === 'number' && Number.isSafeInteger(entityRegistryDeploymentBlock)
      && entityRegistryDeploymentBlock > 0, 'DAILY_DEPLOYMENT_BLOCK');
    requireFact(genesisHash === undefined || (typeof genesisHash === 'string' &&
      /^0x(?!0{64}$)[0-9a-f]{64}$/i.test(genesisHash)), 'DAILY_GENESIS');
    const { mode, rpcs } = row;
    requireFact(mode === undefined || (isTronChainId(chainId) ? mode === 'tron' : mode === 'rpc' || mode === 'anvil'),
      'DAILY_NETWORK_MODE');
    const contracts = fields(row['contracts']);
    const depository = contract(contracts['depository']);
    const entityRegistry = contract(contracts['entityRegistry']);
    requireFact(depository !== entityRegistry, 'DAILY_DEPLOYMENT');
    requireFact(!sources.some(({ deployment: d }) => d.chainId === chainId && d.depository === depository),
      'DAILY_DUPLICATE_NETWORK');
    sources.push({
      deployment: { chainId, depository, entityRegistry, entityRegistryDeploymentBlock },
      rpc: endpoint(row['rpc'] ?? (Array.isArray(rpcs) ? rpcs[0] : undefined), baseUrl),
      ...(genesisHash ? { genesisHash: genesisHash.toLowerCase() } : {}),
      ...(tronFullHost !== undefined ? { tronFullHost: endpoint(tronFullHost, baseUrl) } : {}),
      ...(tronSolidityHost !== undefined ? { tronSolidityHost: endpoint(tronSolidityHost, baseUrl) } : {}),
    });
  }
  requireFact(sources.length > 0, 'DAILY_EMPTY');
  return sources;
}

const views = new Interface([
  'function entityRegistry() view returns (address)',
  'function getEntityInfo(bytes32) view returns (bool,bytes32,bytes32,uint256)',
]);
type Read = (address: string, signature: string, data: string) => Promise<string>;

/** Entity #1 is registered in the constructor. Its height verifies the configured deployment without archive state. */
async function checkDeployment(d: Deployment, read: Read): Promise<void> {
  const [linked, foundation] = await Promise.all([
    read(d.depository, 'entityRegistry()', views.encodeFunctionData('entityRegistry')),
    read(d.entityRegistry, 'getEntityInfo(bytes32)', views.encodeFunctionData('getEntityInfo', [toBeHex(1, 32)])),
  ]);
  const [address] = views.decodeFunctionResult('entityRegistry', linked);
  const [exists, , , registered] = views.decodeFunctionResult('getEntityInfo', foundation);
  requireFact(typeof address === 'string' && address.toLowerCase() === d.entityRegistry &&
    exists === true && registered === BigInt(d.entityRegistryDeploymentBlock), 'DAILY_DEPLOYMENT_MISMATCH');
}

type Client = Awaited<ReturnType<typeof createNativeTronClient>>;

async function readTron(source: Source, provider: JsonRpcProvider, genesisHash: string): Promise<DailyEntry> {
  const { deployment, rpc, tronFullHost, tronSolidityHost } = source;
  const client = await createNativeTronClient({
    mode: 'tron', chainId: deployment.chainId, rpcUrl: rpc,
    ...(tronFullHost ? { tronFullHost } : {}), ...(tronSolidityHost ? { tronSolidityHost } : {}),
  });
  // A moving SolidityNode can advance while the two calls run. Discard the entire observation in that case.
  for (let attempt = 0; ; attempt++) {
    const head = await readBoundTronSolidHeader(client, provider);
    await checkDeployment(deployment, confirmedView(client));
    const after = parseNativeTronHeader(await client.solidityNode.request('walletsolidity/getnowblock', {}, 'post'));
    try {
      assertTronSnapshotSourceUnchanged(head, after);
    } catch (error) {
      if (attempt < 2 && walletSnapshotSourceAdvance(error)) continue;
      throw error;
    }
    // This block ID is a confirmed RPC observation. Neither txTrieRoot nor an omitted field proves account state.
    return {
      ...deployment, genesisHash, number: head.blockNumber, hash: head.blockHash,
      timestamp: Math.floor(head.timestamp / 1000), finality: 'tron-confirmed-rpc', stateRoot: null, totalDifficulty: null,
    };
  }
}

function confirmedView(client: Client): Read {
  return async (address, signature, data) => {
    const native = '41' + address.slice(2);
    const answer = fields(await client.solidityNode.request('walletsolidity/triggerconstantcontract', {
      owner_address: native, contract_address: native, function_selector: signature,
      parameter: data.slice(10), visible: false,
    }, 'post'));
    const words = answer['constant_result'];
    requireFact(fields(answer['result'])['result'] === true && Array.isArray(words) && words.length === 1 &&
      typeof words[0] === 'string' && /^(?:[0-9a-f]{64})+$/i.test(words[0]), 'DAILY_TRON_VIEW');
    return '0x' + words[0];
  };
}

async function readSource(source: Source): Promise<DailyEntry> {
  const { deployment } = source;
  const { chainId } = deployment;
  const provider = createXlnJsonRpcProvider(source.rpc, chainId);
  const block = async (tag: string) => fields(await provider.send('eth_getBlockByNumber', [tag, false]));
  try {
    requireFact(quantity(await provider.send('eth_chainId', [])) === chainId, 'DAILY_WRONG_CHAIN');
    const genesis = await block('0x0');
    const rawHash = genesis['hash'];
    requireFact(quantity(genesis['number']) === 0 && typeof rawHash === 'string' &&
      /^0x(?!0{64}$)[a-f0-9]{64}$/i.test(rawHash), 'DAILY_GENESIS');
    const genesisHash = rawHash.toLowerCase();
    requireFact(!source.genesisHash || source.genesisHash === genesisHash, 'DAILY_GENESIS_MISMATCH');
    if (isTronChainId(chainId)) return await readTron(source, provider, genesisHash);
    verifyLatestHeaderAnchor(genesis, chainId);
    const qbft = isXlncKindChainId(chainId);
    const height = qbft ? quantity(await provider.send('eth_blockNumber', [])) - 12 : null;
    requireFact(height === null || height >= deployment.entityRegistryDeploymentBlock, 'DAILY_QBFT_TOO_EARLY');
    const header = await block(height === null ? 'finalized' : toQuantity(height));
    // On the contract-governed network the local Besu node derives the committee from the parent.
    let committee;
    if (chainId === XLNC_MAINNET_CHAIN_ID) {
      requireFact(source.genesisHash && height !== null && height > 4, 'DAILY_MAINNET_PINS');
      const validators: unknown = await provider.send('qbft_getValidatorsByBlockNumber', [toQuantity(height - 1)]);
      requireFact(Array.isArray(validators) && validators.every(v => typeof v === 'string'), 'DAILY_COMMITTEE');
      committee = { contractMode: true, validators };
    }
    const { blockNumber: number, blockHash: hash, stateRoot } = verifyLatestHeaderAnchor(header, chainId, committee);
    requireFact((height === null || number === height) && number >= deployment.entityRegistryDeploymentBlock,
      'DAILY_WRONG_HEIGHT');
    const difficulty: unknown = header['totalDifficulty'] ?? null;
    requireFact(difficulty === null || typeof difficulty === 'string', 'DAILY_DIFFICULTY');
    const totalDifficulty = difficulty?.toLowerCase() ?? null;
    const tag = toQuantity(number);
    await checkDeployment(deployment, (to, _, data) => provider.send('eth_call', [{ to, data }, tag]));
    requireFact((await block(tag))['hash'] === hash, 'DAILY_HEADER_CHANGED');
    const entry = { ...deployment, genesisHash, number, hash, stateRoot, timestamp: quantity(header['timestamp']) };
    if (!qbft) return { ...entry, finality: 'finalized', totalDifficulty };
    requireFact(totalDifficulty !== null, 'DAILY_QBFT_DIFFICULTY');
    return { ...entry, finality: 'qbft', totalDifficulty };
  } finally {
    await provider.destroy();
  }
}

export async function collectDailyEntries(text: string, baseUrl?: string): Promise<DailyEntry[]> {
  const entries: DailyEntry[] = [];
  for (const source of dailySources(text, baseUrl)) entries.push(await readSource(source));
  return entries;
}
