import { join } from 'node:path';
import { toQuantity } from 'ethers';
import { watcherAccess } from './access';
import { startReceiptCache } from './cache/supervisor';
import { report } from './pending';
import { SharedReads } from './shared-reads';
import type { ReceiptBlock } from '../../../../../core/jurisdiction/adapter/receipt/reader';
import type { RpcBatchRequest } from '../../../../../core/jurisdiction/adapter/rpc-utils';
import { normalizeReceiptHash, parseReceiptQuantity } from '../../../../../core/jurisdiction/machine/receipt-codec';
import { requireBoundaryRecord, requireExactBoundaryKeys } from '../../../../../core/protocol/boundary-validation';
import type { networks } from '../../identities';
import { requireLiveHeaderClient } from '../header-read-queue';
import { createHyperRpcReceiptReader } from '../hyperrpc-receipts';

type Chain = (typeof networks)[number];

const decodeBlocks = (params: readonly unknown[], limit: number): ReceiptBlock[] => {
  const [blocks] = params;
  if (params.length !== 1 || !Array.isArray(blocks) || !blocks.length || blocks.length > limit)
    throw new Error('USDC_WATCHER_RECEIPT_BATCH_SIZE_INVALID');
  let previous = 0;
  return blocks.map((raw: unknown) => {
    const block = requireBoundaryRecord(raw, 'USDC_WATCHER_RECEIPT_BLOCK_INVALID');
    requireExactBoundaryKeys(block, ['height', 'blockHash'], [], 'USDC_WATCHER_RECEIPT_FIELDS_INVALID');
    const { height, blockHash } = block;
    if (typeof height !== 'number' || !Number.isSafeInteger(height) || height <= previous)
      throw new Error('USDC_WATCHER_RECEIPT_HEIGHT_INVALID');
    if (typeof blockHash !== 'string' || !/^0x[0-9a-f]{64}$/.test(blockHash))
      throw new Error('USDC_WATCHER_RECEIPT_HASH_INVALID');
    previous = height;
    return { height, blockHash };
  });
};

// The archive can switch branches between the header and receipt reads.
// Never relabel its response. The watcher still verifies every log and trie.
const checkBlock = (block: ReceiptBlock, result: unknown): void => {
  if (result === null) return; // Reader owns the typed missing-block disposition.
  if (!Array.isArray(result)) throw new Error('USDC_WATCHER_RECEIPT_SET_INVALID');
  for (const raw of result) {
    const receipt = requireBoundaryRecord(raw, 'USDC_WATCHER_RECEIPT_INVALID');
    if (
      normalizeReceiptHash(receipt['blockHash'], 'BLOCK_HASH') !== block.blockHash ||
      parseReceiptQuantity(receipt['blockNumber'], 'BLOCK_NUMBER') !== BigInt(block.height)
    )
      throw new Error(`USDC_WATCHER_RECEIPT_BLOCK_MISMATCH:${block.height}`);
  }
};

export const createWatcherReceiptReader = (
  readArchive: (chain: Chain, call: RpcBatchRequest, signal: AbortSignal, dispatched: () => void) => Promise<unknown>,
) => {
  const ethereum = createHyperRpcReceiptReader();
  const directory = process.env['POC_RECEIPT_CACHE_DIR'];
  if (directory === '') throw new Error('USDC_RECEIPT_CACHE_DIRECTORY_INVALID');
  const access = directory ? watcherAccess() : undefined;
  const shared = directory ? new SharedReads(startReceiptCache(join(directory, 'receipts.level'))) : undefined;
  const fetch = async (
    chain: Chain,
    blocks: ReceiptBlock[],
    signal: AbortSignal,
    dispatched: () => void = () => report('upstream', { network: chain.chainId, blocks }),
  ) => {
    const hyper = chain.chainId === 11155111 ? ethereum : undefined;
    const calls = blocks.map(({ height }, index): RpcBatchRequest => ({
      jsonrpc: '2.0',
      id: index + 1,
      method: 'eth_getBlockReceipts',
      params: [toQuantity(height)],
    }));
    requireLiveHeaderClient(signal);
    const results = hyper
      ? await hyper.read(calls, signal, dispatched)
      : [await readArchive(chain, calls[0]!, signal, dispatched)];
    requireLiveHeaderClient(signal);
    blocks.forEach((block, index) => checkBlock(block, results[index]));
    return results;
  };
  const handle = (chain: Chain, params: readonly unknown[], request: Request, settle: boolean) => {
    const owner = access?.(request.headers.get('x-xln-watcher'));
    requireLiveHeaderClient(request.signal);
    if (settle) {
      if (!shared || !owner) throw new Error('USDC_WATCHER_ACCESS_DENIED');
      return shared.settle(chain.chainId, owner, params);
    }
    const blocks = decodeBlocks(params, chain.chainId === 11155111 ? (ethereum?.limit ?? 1) : 1);
    if (!shared || !owner) return fetch(chain, blocks, request.signal);
    return shared.read(chain.chainId, owner, blocks, request.signal, (missing, signal, dispatched) =>
      fetch(chain, missing, signal, dispatched),
    );
  };
  return { handle, close: () => shared?.close() };
};
