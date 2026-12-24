import { matchesLogFilter, watcherLogFilters, type LogFilter, type WalletFilter } from './log-filters';
import { replacedBlockError, RpcTransportUnavailableError } from '../../../protocol/errors/j-adapter-failure';
import type { LogPageWidths } from './log-pages';
import { discoverIndexedLogs, type LogQuorum } from './log-quorum';
import { mapConcurrent, sendBatchInChunks, type RpcBatchCall, type RpcBatchSend } from '../rpc-utils';
export type { RpcBatchCall, RpcBatchSend } from '../rpc-utils';
import { ethers } from 'ethers';
import {
  assertCanonicalReceiptsRoot,
  createLogBloomMatcher,
  createCanonicalReceiptProofs,
  encodeCanonicalRpcReceipt,
  normalizeReceiptHash,
  parseReceiptHex,
  parseReceiptQuantity,
  type AuthenticatedRpcLog,
  type CanonicalRpcLog,
  type CanonicalRpcReceipt,
  type CanonicalReceiptMptProof,
} from '../../machine/receipt-codec';
import { jurisdictionHeaderHash } from '../rpc/state-anchor/rpc-header-hash';

type CanonicalRpcBlock = {
  number: number;
  hash: string;
  parentHash: string;
  receiptsRoot: string;
  /** Ethereum state commitment; null for TRON, whose JSON-RPC exposes none. */
  stateRoot: string | null;
  matchesWatchedBloom: boolean;
  transactions: string[];
};

type RpcSend = (method: string, params: unknown[]) => Promise<unknown>;

export type ReceiptReadProfile = {
  /** Explicit reliance on the configured node's index for discovery of event heights. `checkpoints` names the quiet
   * blocks whose headers are wanted as well, given the last block that the range really covers. */
  indexedEvents?: {
    checkpoints: (through: number) => readonly number[];
    widths: LogPageWidths;
    wallet?: WalletFilter;
    quorum?: LogQuorum;
  };
  chainId?: number;
  commitment?: 'ethereum-trie' | 'tron-complete-receipts';
  nativeRpc?: { chainId: number; rpcUrl: string; solidifiedThroughHeight: number };
  expectedParent?: {
    height: number;
    hash: string;
    finalized: boolean;
  };
};

/** With indexed events the range may end below the block that was asked for: the last header is the covered tip. */
export type AuthenticatedReceiptRange = {
  anchor: { jHeight: number; jBlockHash: string; parentHash: string };
  headers: Array<{ jHeight: number; jBlockHash: string; parentHash: string }>;
  /** stateRoot of the range tip, equal in both fence passes; null for TRON. */
  tipStateRoot: string | null;
  logs: AuthenticatedRpcLog[];
};

export type ReceiptAvailabilityFailureCode = 'J_RECEIPT_BLOCK_MISSING' | 'J_RECEIPT_TRANSACTION_RECEIPT_MISSING';

/** The node has not exposed data that may legitimately appear on a retry. */
export class ReceiptAvailabilityError extends RpcTransportUnavailableError {
  constructor(
    readonly code: ReceiptAvailabilityFailureCode,
    detail: string,
  ) {
    super(`${code}:${detail}`);
    this.name = 'ReceiptAvailabilityError';
  }
}

const ZERO_HASH = `0x${'00'.repeat(32)}`;

/** One step becomes one Runtime input, so what it carries is bounded by blocks with events and not by its length. The
 * rest of the list is dropped with the step, and with it the end that a node with a silent limit may have cut off. */
const MAX_EVENT_BLOCKS_PER_STEP = 256;

const parseCanonicalBlock = (
  raw: unknown,
  height: number,
  matchesWatchedBloom: (logsBloom: string) => boolean,
  withStateRoot: boolean,
  chainId?: number,
): CanonicalRpcBlock => {
  if (!raw || typeof raw !== 'object') {
    throw new ReceiptAvailabilityError('J_RECEIPT_BLOCK_MISSING', String(height));
  }
  const block = raw as Partial<Omit<CanonicalRpcBlock, 'matchesWatchedBloom'>> & { logsBloom?: string };
  if (parseReceiptQuantity(block.number, 'BLOCK_NUMBER') !== BigInt(height)) {
    throw new Error(`J_RECEIPT_BLOCK_NUMBER_MISMATCH:${height}:${String(block.number)}`);
  }
  const hash = normalizeReceiptHash(block.hash, 'BLOCK_HASH');
  const parentHash = normalizeReceiptHash(block.parentHash, 'PARENT_HASH');
  const receiptsRoot = normalizeReceiptHash(block.receiptsRoot, 'ROOT');
  const stateRoot = withStateRoot ? normalizeReceiptHash((raw as { stateRoot?: unknown }).stateRoot, 'STATE_ROOT') : null;
  const watchedBloom = matchesWatchedBloom(String(block.logsBloom ?? ''));
  // receiptsRoot authenticates receipts and logsBloom lets a block skip its
  // receipt read entirely; both are trusted only once they hash to the
  // block hash. An RPC that zeroes the bloom to hide a DisputeStarted, or
  // swaps the root under a real hash, fails here instead of skipping a block.
  if (withStateRoot) {
    const computed = jurisdictionHeaderHash(raw as Record<string, unknown>, chainId);
    if (computed !== hash) throw new Error(`J_RECEIPT_HEADER_HASH_MISMATCH:${height}:${hash}:${computed}`);
  }
  if (!Array.isArray(block.transactions) || block.transactions.some(hash => typeof hash !== 'string')) {
    throw new Error(`J_RECEIPT_BLOCK_TRANSACTIONS_INVALID:${height}`);
  }
  // This pass owns validation. Reuse these normalized fields for parent/fence
  // comparisons; the other complete observation is decoded independently.
  return {
    number: height,
    hash,
    parentHash,
    receiptsRoot,
    stateRoot,
    matchesWatchedBloom: watchedBloom,
    transactions: block.transactions,
  };
};

const readCanonicalBlocks = async (
  send: RpcSend,
  heights: readonly number[],
  concurrentChunks: 1 | 2 | 4 | 8,
  matchesWatchedBloom: (logsBloom: string) => boolean,
  withStateRoot: boolean,
  chainId?: number,
  sendBatch?: RpcBatchSend,
): Promise<CanonicalRpcBlock[]> => {
  const calls = heights.map((height): RpcBatchCall => ({
    method: 'eth_getBlockByNumber',
    params: [ethers.toQuantity(height), false],
  }));
  const rawBlocks = sendBatch
    ? await sendBatchInChunks(sendBatch, calls, concurrentChunks)
    : await mapConcurrent(calls, 16, call => send(call.method, call.params));
  if (rawBlocks.length !== heights.length) {
    throw new Error(`J_RECEIPT_BATCH_LENGTH_MISMATCH:expected=${heights.length}:actual=${rawBlocks.length}`);
  }
  return rawBlocks.map((raw, index) => {
    const height = heights[index];
    if (height === undefined) throw new Error(`J_RECEIPT_BATCH_LENGTH_MISMATCH:index=${index}`);
    return parseCanonicalBlock(raw, height, matchesWatchedBloom, withStateRoot, chainId);
  });
};

const canonicalHeader = (block: CanonicalRpcBlock) => ({
  jHeight: block.number,
  jBlockHash: block.hash,
  parentHash: block.parentHash,
});

const assertContiguousBlocks = (
  blocks: readonly CanonicalRpcBlock[],
  expectedParent: ReceiptReadProfile['expectedParent'],
): void => {
  const firstBlock = blocks[0];
  if (!firstBlock) throw new Error('J_RECEIPT_EMPTY_RANGE');
  let previous = firstBlock;
  for (const current of blocks.slice(1)) {
    const parent = canonicalHeader(previous);
    const child = canonicalHeader(current);
    if (child.jHeight !== parent.jHeight + 1 || child.parentHash !== parent.jBlockHash) {
      throw new RpcTransportUnavailableError(
        `J_RECEIPT_RANGE_PARENT_MISMATCH:height=${child.jHeight}:` +
          `expected=${parent.jBlockHash}:actual=${child.parentHash}`,
      );
    }
    previous = current;
  }
  if (!expectedParent) return;
  const anchor = canonicalHeader(firstBlock);
  const expectedHash = normalizeReceiptHash(expectedParent.hash, 'EXPECTED_PARENT_HASH');
  if (anchor.jHeight !== expectedParent.height || anchor.jBlockHash !== expectedHash) {
    throw replacedBlockError(
      expectedParent.finalized ? 'J_RECEIPT_FINALIZED_PARENT_REORG' : null,
      `height=${expectedParent.height}:expected=${expectedHash}:actual=${anchor.jBlockHash}`,
    );
  }
};

const assertRangeFenceUnchanged = (before: readonly CanonicalRpcBlock[], after: readonly CanonicalRpcBlock[]): void => {
  if (before.length !== after.length) throw replacedBlockError(null, 'LENGTH');
  for (const [index, beforeBlock] of before.entries()) {
    const afterBlock = after[index];
    if (!afterBlock) throw replacedBlockError(null, 'LENGTH');
    const expected = canonicalHeader(beforeBlock);
    const actual = canonicalHeader(afterBlock);
    if (
      expected.jHeight !== actual.jHeight ||
      expected.jBlockHash !== actual.jBlockHash ||
      expected.parentHash !== actual.parentHash ||
      beforeBlock.stateRoot !== afterBlock.stateRoot
    ) {
      throw replacedBlockError(
        null,
        `height=${expected.jHeight}:` +
          `expected=${expected.jBlockHash}:${expected.parentHash}:` +
          `actual=${actual.jBlockHash}:${actual.parentHash}`,
      );
    }
  }
};

const validateReceiptSet = async (
  block: CanonicalRpcBlock,
  unorderedReceipts: readonly CanonicalRpcReceipt[],
): Promise<CanonicalRpcReceipt[]> => {
  // A node behind a balancer can serve the receipts later than the block, or from another branch: read both again.
  if (unorderedReceipts.length !== block.transactions.length) {
    throw new RpcTransportUnavailableError(
      `J_RECEIPT_COUNT_MISMATCH:expected=${block.transactions.length}:actual=${unorderedReceipts.length}`,
    );
  }
  const receipts = [...unorderedReceipts].sort(
    (left, right) =>
      Number(parseReceiptQuantity(left.transactionIndex, 'TRANSACTION_INDEX')) -
      Number(parseReceiptQuantity(right.transactionIndex, 'TRANSACTION_INDEX')),
  );
  const blockHash = normalizeReceiptHash(block.hash, 'BLOCK_HASH');
  const blockNumber = parseReceiptQuantity(block.number, 'BLOCK_NUMBER');
  await Promise.all(
    receipts.map(async (receipt, index) => {
      const transactionHash = normalizeReceiptHash(block.transactions[index], `TRANSACTION_${index}_HASH`);
      if (parseReceiptQuantity(receipt.transactionIndex, 'TRANSACTION_INDEX') !== BigInt(index)) {
        throw new Error(`J_RECEIPT_TRANSACTION_INDEX_MISMATCH:${transactionHash}`);
      }
      if (normalizeReceiptHash(receipt.transactionHash, 'RECEIPT_TRANSACTION_HASH') !== transactionHash) {
        throw new Error(`J_RECEIPT_TRANSACTION_HASH_MISMATCH:${transactionHash}`);
      }
      if (normalizeReceiptHash(receipt.blockHash, 'RECEIPT_BLOCK_HASH') !== blockHash) {
        throw new RpcTransportUnavailableError(`J_RECEIPT_BLOCK_HASH_MISMATCH:${transactionHash}`);
      }
      if (parseReceiptQuantity(receipt.blockNumber, 'RECEIPT_BLOCK_NUMBER') !== blockNumber) {
        throw new Error(`J_RECEIPT_BLOCK_NUMBER_MISMATCH:${transactionHash}`);
      }
      if (!Array.isArray(receipt.logs)) throw new Error(`J_RECEIPT_LOGS_INVALID:${transactionHash}`);
      for (const [logIndex, log] of receipt.logs.entries()) {
        if (normalizeReceiptHash(log.blockHash, 'LOG_BLOCK_HASH') !== blockHash) {
          throw new Error(`J_RECEIPT_LOG_BLOCK_HASH_MISMATCH:${transactionHash}:${logIndex}`);
        }
        if (parseReceiptQuantity(log.blockNumber, 'LOG_BLOCK_NUMBER') !== blockNumber) {
          throw new Error(`J_RECEIPT_LOG_BLOCK_NUMBER_MISMATCH:${transactionHash}:${logIndex}`);
        }
        if (normalizeReceiptHash(log.transactionHash, 'LOG_TRANSACTION_HASH') !== transactionHash) {
          throw new Error(`J_RECEIPT_LOG_TRANSACTION_HASH_MISMATCH:${transactionHash}:${logIndex}`);
        }
        if (parseReceiptQuantity(log.transactionIndex, 'LOG_TRANSACTION_INDEX') !== BigInt(index)) {
          throw new Error(`J_RECEIPT_LOG_TRANSACTION_INDEX_MISMATCH:${transactionHash}:${logIndex}`);
        }
      }
      await encodeCanonicalRpcReceipt(receipt);
    }),
  );
  return receipts;
};

// Public RPCs rate-limit the per-transaction fan-out of busy blocks. Fetch the
// complete set once; the block hash, transaction order and receiptsRoot still
// authenticate every receipt before advancing the cursor.
const readBlockReceipts = async (send: RpcSend, block: CanonicalRpcBlock): Promise<CanonicalRpcReceipt[]> => {
  const raw = await send('eth_getBlockReceipts', [
    ethers.toQuantity(parseReceiptQuantity(block.number, 'BLOCK_NUMBER')),
  ]);
  if (raw === null) throw new ReceiptAvailabilityError('J_RECEIPT_BLOCK_MISSING', String(block.number));
  if (!Array.isArray(raw)) throw new Error('J_RECEIPT_BLOCK_RECEIPTS_INVALID');
  return validateReceiptSet(block, raw as CanonicalRpcReceipt[]);
};

const readTronReceipts = async (send: RpcSend, block: CanonicalRpcBlock): Promise<CanonicalRpcReceipt[]> => {
  const receipts = await readBlockReceipts(send, block);
  const root = normalizeReceiptHash(block.receiptsRoot, 'ROOT');
  if (root !== ZERO_HASH) await assertCanonicalReceiptsRoot(receipts, root);
  return receipts;
};

const canonicalLogKey = (log: CanonicalRpcLog): string => {
  if (!Array.isArray(log.topics)) throw new Error('J_RECEIPT_LOG_TOPICS_INVALID');
  const topics = log.topics.map((topic, index) => normalizeReceiptHash(topic, `CROSSCHECK_TOPIC_${index}`)).join(',');
  return [
    ethers.getAddress(log.address).toLowerCase(),
    topics,
    ethers.hexlify(parseReceiptHex(log.data, 'CROSSCHECK_DATA')).toLowerCase(),
    parseReceiptQuantity(log.blockNumber, 'CROSSCHECK_BLOCK_NUMBER').toString(),
    normalizeReceiptHash(log.blockHash, 'CROSSCHECK_BLOCK_HASH'),
    normalizeReceiptHash(log.transactionHash, 'CROSSCHECK_TRANSACTION_HASH'),
    parseReceiptQuantity(log.transactionIndex, 'CROSSCHECK_TRANSACTION_INDEX').toString(),
    parseReceiptQuantity(log.logIndex ?? log.index, 'CROSSCHECK_LOG_INDEX').toString(),
  ].join('|');
};

const logSetDigest = (keys: readonly string[]): string =>
  ethers.keccak256(ethers.toUtf8Bytes([...keys].sort().join('\n')));

const crossCheckTronLogs = async (
  send: RpcSend,
  fromBlock: number,
  toBlock: number,
  addresses: ReadonlySet<string>,
  expected: readonly AuthenticatedRpcLog[],
): Promise<void> => {
  const raw = await send('eth_getLogs', [
    {
      fromBlock: ethers.toQuantity(fromBlock),
      toBlock: ethers.toQuantity(toBlock),
      address: [...addresses],
    },
  ]);
  if (!Array.isArray(raw)) throw new Error('J_RECEIPT_TRON_LOGS_INVALID');
  const actual = raw
    .map((value, index) => {
      if (!value || typeof value !== 'object') throw new Error(`J_RECEIPT_TRON_LOG_INVALID:${index}`);
      const log = value as CanonicalRpcLog & { removed?: boolean };
      if (log.removed === true) throw new Error(`J_RECEIPT_TRON_REMOVED_LOG:${index}`);
      if (!addresses.has(ethers.getAddress(log.address).toLowerCase())) {
        throw new Error(`J_RECEIPT_TRON_UNWATCHED_LOG:${index}`);
      }
      return canonicalLogKey(log);
    })
    .sort();
  const authenticated = expected.map(canonicalLogKey).sort();
  if (actual.length !== authenticated.length || actual.some((key, index) => key !== authenticated[index])) {
    throw new Error(
      `J_RECEIPT_TRON_LOG_CROSSCHECK_MISMATCH:` +
        `expected=${authenticated.length}:${logSetDigest(authenticated)}:` +
        `actual=${actual.length}:${logSetDigest(actual)}`,
    );
  }
};

const collectWatchedLogs = (
  block: CanonicalRpcBlock,
  receipts: readonly CanonicalRpcReceipt[],
  addresses: ReadonlySet<string>,
  proofs?: ReadonlyMap<number, Omit<CanonicalReceiptMptProof, 'receiptLogIndex'>>,
  nativeRpc?: ReceiptReadProfile['nativeRpc'],
): AuthenticatedRpcLog[] => {
  const blockNumber = Number(parseReceiptQuantity(block.number, 'BLOCK_NUMBER'));
  const blockHash = normalizeReceiptHash(block.hash, 'BLOCK_HASH');
  const authenticated: AuthenticatedRpcLog[] = [];
  let logIndex = 0;
  for (const receipt of receipts) {
    const transactionHash = normalizeReceiptHash(receipt.transactionHash, 'RECEIPT_TRANSACTION_HASH');
    const transactionIndex = Number(parseReceiptQuantity(receipt.transactionIndex, 'TRANSACTION_INDEX'));
    for (const [receiptLogIndex, log] of receipt.logs.entries()) {
      const canonicalLogIndex = logIndex;
      logIndex += 1;
      if (!addresses.has(ethers.getAddress(log.address).toLowerCase())) continue;
      const receiptProof = proofs?.get(transactionIndex);
      if (proofs && !receiptProof) {
        throw new Error(`J_RECEIPT_PROOF_MISSING:${blockNumber}:${transactionIndex}`);
      }
      authenticated.push({
        address: log.address,
        topics: [...log.topics],
        data: log.data,
        blockNumber,
        blockHash,
        transactionHash,
        transactionIndex,
        logIndex: canonicalLogIndex,
        index: canonicalLogIndex,
        ...(receiptProof
          ? {
              receiptProof: {
                ...receiptProof,
                receiptLogIndex,
              },
            }
          : {}),
        ...(nativeRpc
          ? {
              nativeRpcAttestation: {
                chainId: nativeRpc.chainId,
                rpcEndpointHash: ethers.keccak256(ethers.toUtf8Bytes(new URL(nativeRpc.rpcUrl).toString())),
                finality: 'tron-solidified' as const,
                transactionIndex,
                receiptLogIndex,
              },
            }
          : {}),
      });
    }
  }
  return authenticated;
};

const normalizeIndexedLogs = (raw: unknown, filters: LogFilter[], fromBlock: number, toBlock: number): Map<string, number> => {
  if (!Array.isArray(raw) || raw.length !== filters.length) throw new Error('J_RECEIPT_INDEX_INVALID');
  const logs = new Map<string, number>();
  for (const [i, page] of raw.entries()) {
    const filter = filters[i];
    if (!filter || !Array.isArray(page)) throw new Error('J_RECEIPT_INDEX_INVALID');
    const seen = new Set<string>();
    for (const value of page) {
      const log = value as CanonicalRpcLog & { removed?: boolean };
      if (!log || log.removed || !matchesLogFilter(log, filter)) throw new Error('J_RECEIPT_INDEX_INVALID_LOG');
      const height = Number(parseReceiptQuantity(log.blockNumber, 'BLOCK_NUMBER'));
      if (height < fromBlock || height > toBlock) throw new Error('J_RECEIPT_INDEX_OUT_OF_RANGE');
      const key = canonicalLogKey(log);
      if (seen.has(key)) throw new Error('J_RECEIPT_INDEX_DUPLICATE');
      seen.add(key);
      // A transfer between two tracked wallets matches both filters.
      logs.set(key, height);
    }
  }
  return logs;
};

/**
 * With `indexedEvents` the reader relies on the chosen indexes for event
 * discovery and checks all matching logs against receipts on each reported
 * block. A matching omission by the indexes is not detectable. Without it the
 * full continuous header chain is read. TRON's JSON-RPC
 * currently exposes zero receipt roots/blooms, so its explicit profile instead
 * requires a complete ordered receipt set and an exact getLogs response from
 * the configured RPC. Agreement is an RPC attestation, not an execution proof.
 * Neither profile may silently fall back or advance on disagreement.
 */
export const readAuthenticatedReceiptRange = async (
  send: RpcSend,
  fromBlock: number,
  toBlock: number,
  watchedAddresses: readonly string[],
  profile: ReceiptReadProfile = {},
  sendBatch?: RpcBatchSend,
): Promise<AuthenticatedReceiptRange> => {
  if (!Number.isSafeInteger(fromBlock) || !Number.isSafeInteger(toBlock) || fromBlock < 1 || toBlock < fromBlock) {
    throw new Error(`J_RECEIPT_RANGE_INVALID:${fromBlock}:${toBlock}`);
  }
  const addresses = new Set(watchedAddresses.map(address => ethers.getAddress(address).toLowerCase()));
  if (addresses.size === 0) throw new Error('J_RECEIPT_WATCH_ADDRESS_EMPTY');
  if (addresses.size !== watchedAddresses.length) throw new Error('J_RECEIPT_WATCH_ADDRESS_DUPLICATE');
  const commitment = profile.commitment ?? 'ethereum-trie';
  if (
    profile.nativeRpc &&
    (commitment !== 'tron-complete-receipts' ||
      !Number.isSafeInteger(profile.nativeRpc.chainId) ||
      profile.nativeRpc.chainId < 1 ||
      !Number.isSafeInteger(profile.nativeRpc.solidifiedThroughHeight) ||
      toBlock > profile.nativeRpc.solidifiedThroughHeight)
  ) {
    throw new Error('J_RECEIPT_NATIVE_SOLIDIFIED_RANGE_INVALID');
  }
  const anchorHeight = fromBlock > 1 ? fromBlock - 1 : fromBlock;
  if (profile.indexedEvents) {
    const isTron = commitment === 'tron-complete-receipts';
    // A TRON batch is sent as single requests, 12 at a time. Its chunks go one after another.
    const read = (heights: number[]) => readCanonicalBlocks(
      send, heights, isTron ? 1 : 8, createLogBloomMatcher([...addresses]), !isTron, profile.chainId, sendBatch,
    );
    // Fence the query itself. A tip first sampled after getLogs cannot detect
    // an empty response spanning a reorg.
    const before = await read([...new Set([anchorHeight, toBlock])]);
    assertContiguousBlocks(before.slice(0, 1), profile.expectedParent);
    const filters = watcherLogFilters(addresses, fromBlock, toBlock, profile.indexedEvents.wallet);
    const beforeTip = before.at(-1);
    if (!beforeTip) throw new Error('J_RECEIPT_EMPTY_RANGE');
    if (profile.chainId === undefined) throw new Error('J_RECEIPT_INDEX_CHAIN_REQUIRED');
    const index = await discoverIndexedLogs({
      primary: sendBatch ?? (calls => Promise.all(calls.map(call => send(call.method, call.params)))),
      filters, from: fromBlock, tip: { height: toBlock, hash: beforeTip.hash }, chainId: profile.chainId,
      widths: profile.indexedEvents.widths, normalize: normalizeIndexedLogs, quorum: profile.indexedEvents.quorum,
    });
    const eventHeights = [...new Set(index.logs.values())].sort((a, b) => a - b);
    const nextEvent = eventHeights[MAX_EVENT_BLOCKS_PER_STEP];
    // The quiet blocks before the next event are known to be quiet and belong to this step.
    const through = nextEvent === undefined ? index.through : nextEvent - 1;
    const hits = new Set(eventHeights.slice(0, MAX_EVENT_BLOCKS_PER_STEP));
    const keys = [...index.logs].filter(([, height]) => height <= through).map(([key]) => key).sort();
    const checkpoints = profile.indexedEvents.checkpoints(through);
    const heights = [...new Set([through, ...hits, ...checkpoints, ...(checkpoints.length ? [...hits].map(height => height + 1) : [])])]
      .filter(height => height > anchorHeight && height <= through && height !== toBlock).sort((a, b) => a - b);
    // The queried tip stays in the fence even when the step ends below it: it is what binds the lists of logs to one chain.
    const fenced = [...before, ...(heights.length ? await read(heights) : [])].sort((a, b) => a.number - b.number);
    for (const [position, block] of fenced.entries()) {
      const previous = fenced[position - 1];
      if (previous && previous.number + 1 === block.number) assertContiguousBlocks([previous, block], undefined);
    }
    const blocks = fenced.filter(block => block.number <= through);
    const anchor = blocks[0];
    const tip = blocks.at(-1);
    if (!anchor || !tip) throw new Error('J_RECEIPT_EMPTY_RANGE');
    const logs = (await mapConcurrent(blocks.filter(block => hits.has(block.number)), 4, async block => {
      if (isTron) return collectWatchedLogs(block, await readTronReceipts(send, block), addresses, undefined, profile.nativeRpc);
      const receipts = await readBlockReceipts(send, block);
      return collectWatchedLogs(block, receipts, addresses, await createCanonicalReceiptProofs(receipts, block.receiptsRoot));
    })).flat().filter(log => filters.some(filter => matchesLogFilter(log, filter)));
    assertRangeFenceUnchanged(fenced, await read(fenced.map(block => block.number)));
    const actual = logs.map(canonicalLogKey).sort();
    if (keys.length !== actual.length || keys.some((key, i) => key !== actual[i])) {
      throw new RpcTransportUnavailableError('J_RECEIPT_INDEX_MISMATCH');
    }
    return {
      anchor: canonicalHeader(anchor),
      headers: blocks.filter(block => block.number >= fromBlock).map(canonicalHeader),
      tipStateRoot: tip.stateRoot,
      logs,
    };
  }
  const rangeHeights = Array.from({ length: toBlock - anchorHeight + 1 }, (_, index) => anchorHeight + index);
  // Native TRON already fans each chunk out to 12 scalar workers. Keep its
  // chunks sequential; overlap only Ethereum JSON-RPC batches within a pass.
  const concurrentChunks = commitment === 'ethereum-trie' ? 8 : 1;
  const matchesWatchedBloom = createLogBloomMatcher([...addresses]);
  const withStateRoot = commitment === 'ethereum-trie';
  const rangeBlocks = await readCanonicalBlocks(
    send, rangeHeights, concurrentChunks, matchesWatchedBloom, withStateRoot, profile.chainId, sendBatch,
  );
  assertContiguousBlocks(rangeBlocks, profile.expectedParent);
  const blocks = rangeBlocks.filter(block => block.number >= fromBlock);
  const logsByBlock = await mapConcurrent(blocks, 4, async block => {
    if (commitment === 'ethereum-trie' && !block.matchesWatchedBloom) return [];
    if (commitment === 'tron-complete-receipts') {
      return collectWatchedLogs(block, await readTronReceipts(send, block), addresses, undefined, profile.nativeRpc);
    }
    const receipts = await readBlockReceipts(send, block);
    const proofs = await createCanonicalReceiptProofs(receipts, block.receiptsRoot);
    return collectWatchedLogs(block, receipts, addresses, proofs);
  });
  const logs = logsByBlock
    .flat()
    .sort((left, right) => left.blockNumber - right.blockNumber || left.index - right.index);
  const tipBlock = rangeBlocks.at(-1);
  if (!tipBlock) throw new Error('J_RECEIPT_RANGE_EMPTY');
  if (commitment === 'tron-complete-receipts') {
    await crossCheckTronLogs(send, fromBlock, toBlock, addresses, logs);
    const fenceBlocks = await readCanonicalBlocks(
      send, rangeHeights, concurrentChunks, matchesWatchedBloom, withStateRoot, profile.chainId, sendBatch,
    );
    assertContiguousBlocks(fenceBlocks, profile.expectedParent);
    assertRangeFenceUnchanged(rangeBlocks, fenceBlocks);
  } else {
    // Pass 1 already verified jurisdictionHeaderHash(header) === hash and continuous
    // parentHash links from anchorHeight through toBlock. Re-reading only the
    // tip header authenticates the entire ancestor chain against post-receipt
    // reorgs without doubling header RPC traffic on catch-up and reload.
    const fenceTip = await readCanonicalBlocks(
      send, [toBlock], 1, matchesWatchedBloom, true, profile.chainId, sendBatch,
    );
    assertRangeFenceUnchanged([tipBlock], fenceTip);
  }
  const rangeAnchor = rangeBlocks[0];
  if (!rangeAnchor) throw new Error('J_RECEIPT_EMPTY_RANGE');
  return {
    anchor: canonicalHeader(rangeAnchor),
    headers: blocks.map(canonicalHeader),
    tipStateRoot: tipBlock.stateRoot,
    logs,
  };
};

export const readAuthenticatedLogsForRange = async (
  send: RpcSend,
  fromBlock: number,
  toBlock: number,
  watchedAddresses: readonly string[],
  profile: ReceiptReadProfile = {},
  sendBatch?: RpcBatchSend,
): Promise<AuthenticatedRpcLog[]> =>
  (await readAuthenticatedReceiptRange(send, fromBlock, toBlock, watchedAddresses, profile, sendBatch)).logs;
