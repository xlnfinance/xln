import { toQuantity } from 'ethers';
import { EntityRegistry__factory } from '../../../../jurisdictions/typechain-types/index.ts';
import { record } from '../../../support/boundary-guards';
import { normalizeReceiptHash, parseReceiptQuantity } from '../../machine/receipt-codec';
import { XLNC_MAINNET_CHAIN_ID } from '../chain-ids';
import { assertXlncManifest, xlncRpc } from '../kernel/xlnc-manifest';
import { XLNC_OBSERVER_RPC, XLNC_PUBLIC_RPC } from '../kernel/xlnc-rpc';
import { readAuthenticatedReceiptRange } from '../receipt/reader';
import type { JAdapterConfig } from '../types';
import { assertRpcChainIdRaw } from './rpc-network';

type Point = Pick<Awaited<ReturnType<typeof assertXlncManifest>>, 'number' | 'hash' | 'stateRoot' | 'genesisHash'>;
type Read = (method: Parameters<typeof xlncRpc>[1], params: readonly unknown[]) => Promise<unknown>;

function checkBlock(raw: unknown, height: number, hash: string, stateRoot?: string): void {
  const block = record(raw, 'XLNC_ORIGIN_BLOCK_MISSING');
  if (block['number'] !== toQuantity(height) || normalizeReceiptHash(block['hash'], 'BLOCK') !== hash.toLowerCase() ||
      (stateRoot !== undefined && normalizeReceiptHash(block['stateRoot'], 'STATE_ROOT') !== stateRoot.toLowerCase())) {
    throw new Error(`XLNC_ORIGIN_CHAIN_MISMATCH:${height}`);
  }
}

/** One creation receipt only. The site attests the historical branch. The receipt reader checks its
 * QBFT headers, transaction order and receipt trie. contractAddress itself is not a receipt trie field,
 * so bind the CREATE to the constructor's unique, authenticated event at the expected address. */
export async function readXlncCreation(point: Point, registry: string, height: number, read: Read) {
  if (height >= point.number) throw new Error('XLNC_ORIGIN_NOT_BEFORE_CHECKPOINT');
  const [id, genesis, checkpoint] = await Promise.all([
    read('eth_chainId', []),
    read('eth_getBlockByNumber', ['0x0', false]),
    read('eth_getBlockByNumber', [toQuantity(point.number), false]),
  ]);
  assertRpcChainIdRaw(id, XLNC_MAINNET_CHAIN_ID);
  checkBlock(genesis, 0, point.genesisHash);
  checkBlock(checkpoint, point.number, point.hash, point.stateRoot);

  let receipts: unknown[] = [];
  const range = await readAuthenticatedReceiptRange(async (method, params) => {
    if (method === 'eth_getBlockByNumber') return read(method, params);
    if (method !== 'eth_getBlockReceipts' || params.length !== 1 || params[0] !== toQuantity(height))
      throw new Error('XLNC_ORIGIN_REQUEST_INVALID');
    const raw = await read(method, params);
    if (Array.isArray(raw)) receipts = raw;
    return raw;
  }, height, height, [registry], { chainId: XLNC_MAINNET_CHAIN_ID });

  if (range.anchor.jHeight === 1 && range.anchor.parentHash !== point.genesisHash.toLowerCase())
    throw new Error('XLNC_ORIGIN_GENESIS_MISMATCH');
  const iface = EntityRegistry__factory.createInterface();
  const event = iface.getEvent('FoundationBootstrapped');
  const hits = range.logs.filter(log => log.topics[0]?.toLowerCase() === event.topicHash);
  const [log] = hits;
  if (hits.length !== 1 || !log?.receiptProof) throw new Error('XLNC_ORIGIN_BOOTSTRAP_MISSING');
  iface.decodeEventLog(event, log.data, log.topics);
  const index = BigInt(log.receiptProof.transactionIndex);
  const receipt = record(receipts.find(raw =>
    parseReceiptQuantity(record(raw, 'XLNC_ORIGIN_RECEIPT')['transactionIndex'], 'INDEX') === index
  ), 'XLNC_ORIGIN_RECEIPT');
  const address = receipt['contractAddress'];
  if (receipt['to'] !== null || typeof address !== 'string' || address.toLowerCase() !== registry.toLowerCase() ||
      parseReceiptQuantity(receipt['status'], 'STATUS') !== 1n) throw new Error('XLNC_ORIGIN_CREATE_MISMATCH');
  return { receipt: Object.freeze(receipt), proof: log.receiptProof };
}

// One in-memory proof, discarded on process exit. Every reuse requires the same freshly verified
// manifest, local genesis, local checkpoint and deployment. Never publish it as watcher history.
let saved: { key: string; creation: Awaited<ReturnType<typeof readXlncCreation>> } | undefined;

export async function deploymentReceipts(config: JAdapterConfig, local: unknown, registry: string, height: number): Promise<unknown> {
  if (config.chainId !== XLNC_MAINNET_CHAIN_ID || config.mode !== 'rpc' ||
      (config.rpcUrl !== XLNC_OBSERVER_RPC && config.rpcUrl !== XLNC_OBSERVER_RPC + '/') ||
      !(local === null || (Array.isArray(local) && local.length === 0))) return local;

  // A known block with no creation, an RPC error or a malformed answer is never a reason to switch evidence.
  const header = await xlncRpc(XLNC_OBSERVER_RPC, 'eth_getBlockByNumber', [toQuantity(height), false]);
  if (header !== null) return local;
  const point = await assertXlncManifest(config);
  if (point.entityRegistryDeploymentBlock !== height || point.entityRegistry !== registry.toLowerCase())
    throw new Error('XLNC_ORIGIN_DEPLOYMENT_MISMATCH');
  const key = [point.genesisHash, point.number, point.hash, point.stateRoot, height, registry.toLowerCase()].join(':');
  if (saved?.key === key) return [saved.creation.receipt];
  const creation = await readXlncCreation(point, registry, height, (method, params) => xlncRpc(XLNC_PUBLIC_RPC, method, params));
  saved = { key, creation };
  return [creation.receipt];
}
