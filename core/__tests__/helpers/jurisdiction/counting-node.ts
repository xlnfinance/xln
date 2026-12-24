import { ethers } from 'ethers';
import { RpcAnswerError } from '../../../protocol/errors/j-adapter-failure';
import {
  computeCanonicalReceiptsRoot,
  type CanonicalRpcReceipt,
  type RpcBatchCall,
} from '../../../jurisdiction/adapter/receipt-root';
import { sealedHeader } from './sealed-header';

export const CHAIN_ID = 42_161;
export const DEPOSITORY = `0x${'dd'.repeat(20)}`;
const TOPIC = ethers.id('Counted()');
const EMPTY_BLOOM = `0x${'00'.repeat(256)}`;

const bloomOf = (address: string, topic: string): string => {
  const bits = new Uint8Array(256);
  for (const value of [address, topic]) {
    const hash = ethers.getBytes(ethers.keccak256(value));
    for (const offset of [0, 2, 4]) {
      const bit = (((hash[offset] ?? 0) << 8) | (hash[offset + 1] ?? 0)) & 2047;
      bits[255 - (bit >> 3)]! |= 1 << (bit & 7);
    }
  }
  return ethers.hexlify(bits);
};

/**
 * A chain of any length that exists only where it is read. Each block of `events` holds one transaction with two logs.
 * The node counts what it is asked, and refuses eth_getLogs over more than `maxRange` blocks as public nodes do.
 */
export const createCountingNode = async (options: { events: number[]; maxRange?: number }) => {
  const events = new Set(options.events);
  const node = {
    maxRange: options.maxRange ?? Number.POSITIVE_INFINITY,
    /** Changes the logs of one eth_getLogs answer. */
    tamper: (logs: unknown[]): unknown[] => logs,
    /** Requests after a moment without any: what a client waits for one after the other. */
    roundTrips: 0,
    peak: 0,
    refused: 0,
    pages: [] as number[],
    listedLogs: 0,
  };
  let active = 0;
  const bloom = bloomOf(DEPOSITORY, TOPIC);
  const unboundReceipt = (height: number): CanonicalRpcReceipt => ({
    type: '0x2', status: '0x1', cumulativeGasUsed: '0x5208', logsBloom: bloom, transactionIndex: '0x0',
    logs: [1, 2].map(value => ({ address: DEPOSITORY, topics: [TOPIC], data: ethers.zeroPadValue(ethers.toBeHex(height * 10 + value), 32) })),
  } as unknown as CanonicalRpcReceipt);
  const roots = new Map(await Promise.all(options.events.map(async height =>
    [height, await computeCanonicalReceiptsRoot([unboundReceipt(height)])] as const)));
  const headers = new Map<number, ReturnType<typeof sealedHeader>>();
  const headerAt = (height: number): ReturnType<typeof sealedHeader> => {
    const known = headers.get(height);
    if (known) return known;
    const header = sealedHeader({
      number: height,
      // Only the neighbours of a block with events are ever read next to it.
      parentHash: events.has(height) || events.has(height - 1) ? headerAt(height - 1).hash : ethers.id(`parent of ${height}`),
      stateRoot: `0x${'55'.repeat(32)}`,
      receiptsRoot: roots.get(height) ?? `0x${'66'.repeat(32)}`,
      logsBloom: events.has(height) ? bloom : EMPTY_BLOOM,
    });
    if (events.has(height)) header['transactions'] = [ethers.id(`transaction of ${height}`)];
    headers.set(height, header);
    return header;
  };
  const receiptsAt = (height: number) => events.has(height) ? [unboundReceipt(height)].map(receipt => {
    const position = {
      blockNumber: ethers.toQuantity(height), blockHash: headerAt(height).hash,
      transactionHash: ethers.id(`transaction of ${height}`), transactionIndex: '0x0',
    };
    return { ...receipt, ...position, logs: receipt.logs.map((log, index) => ({ ...log, ...position, logIndex: ethers.toQuantity(index) })) };
  }) : [];
  const ordered = [...events].sort((left, right) => left - right);
  const answer = ({ method, params }: RpcBatchCall): unknown => {
    if (method === 'eth_chainId') return ethers.toQuantity(CHAIN_ID);
    if (method === 'eth_getBlockByNumber') return headerAt(Number(params[0]));
    if (method === 'eth_getBlockReceipts') return receiptsAt(Number(params[0]));
    if (method !== 'eth_getLogs') throw new Error(`UNEXPECTED_CALL:${method}`);
    const query = params[0] as { fromBlock: string; toBlock: string };
    const from = Number(query.fromBlock);
    const to = Number(query.toBlock);
    node.pages.push(to - from + 1);
    if (to - from + 1 > node.maxRange) {
      node.refused += 1;
      throw new RpcAnswerError(`eth_getLogs is limited to a ${node.maxRange} range`);
    }
    const logs = ordered.filter(height => height >= from && height <= to).flatMap(height => receiptsAt(height).flatMap(receipt => receipt.logs));
    node.listedLogs += logs.length;
    return node.tamper(logs);
  };
  const sendBatch = async (calls: readonly RpcBatchCall[]): Promise<unknown[]> => {
    if (active === 0) node.roundTrips += 1;
    node.peak = Math.max(node.peak, ++active);
    try {
      await Bun.sleep(1);
      return calls.map(answer);
    } finally {
      active -= 1;
    }
  };
  return Object.assign(node, { headerAt, sendBatch, send: async (method: string, params: unknown[]) => (await sendBatch([{ method, params }]))[0] });
};
