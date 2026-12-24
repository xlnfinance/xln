import { ethers } from 'ethers';
import { Depository__factory } from '../../../../jurisdictions/typechain-types';

export const TRON_CHAIN_ID = 3_448_148_188;
export const TRON_DEPOSITORY = `0x${'dd'.repeat(20)}`;
const ZERO_HASH = `0x${'00'.repeat(32)}`;
const EMPTY_BLOOM = `0x${'00'.repeat(256)}`;
const depository = Depository__factory.createInterface();

type Call = { id: number; method: string; params: unknown[] };

/**
 * A TRON node over HTTP with a chain of any length. It answers one call per request, exposes neither receipt roots nor
 * blooms, and refuses eth_getLogs over more than 5000 blocks, all as the public nodes do. Each block of `events` holds
 * one transaction that sets the reserve of `entityId` to the height of the block. The node counts what it is asked.
 */
export const startCountingTronNode = (options: { events: number[]; head: number; entityId: string }) => {
  const events = new Set(options.events);
  const ordered = [...events].sort((left, right) => left - right);
  const node = {
    head: options.head,
    maxRange: 5_000,
    /** Changes with a reorganisation: the blocks from this height on belong to another branch. */
    forkedFrom: Number.POSITIVE_INFINITY,
    /** Answers in place of the node, to refuse, to throttle or to answer short. */
    intercept: (_call: Call, _answer: unknown): Response | null => null,
    requests: 0,
    byMethod: {} as Record<string, number>,
    listedLogs: 0,
  };
  // The first eight bytes of a TRON block id are its height.
  const idOf = (height: number): string => ethers.concat([ethers.toBeHex(height, 8),
    ethers.dataSlice(ethers.id(`${height >= node.forkedFrom ? 'fork' : 'block'} ${height}`), 8)]);
  const transactionOf = (height: number): string => ethers.id(`transaction of ${height}`);
  const blockAt = (height: number) => height > node.head ? null : ({
    number: ethers.toQuantity(height), hash: idOf(height), parentHash: idOf(height - 1), timestamp: ethers.toQuantity(height * 3),
    receiptsRoot: ZERO_HASH, stateRoot: '0x', logsBloom: EMPTY_BLOOM, transactions: events.has(height) ? [transactionOf(height)] : [],
  });
  const receiptsAt = (height: number) => {
    if (!events.has(height)) return [];
    const position = {
      blockNumber: ethers.toQuantity(height), blockHash: idOf(height), transactionHash: transactionOf(height), transactionIndex: '0x0',
    };
    const log = depository.encodeEventLog('ReserveUpdated', [options.entityId, 1n, BigInt(height)]);
    return [{ ...position, type: '0x0', status: '0x1', cumulativeGasUsed: '0x5208', logsBloom: EMPTY_BLOOM,
      logs: [{ ...log, ...position, address: TRON_DEPOSITORY, logIndex: '0x0', removed: false }] }];
  };
  const answer = ({ method, params }: Call): unknown => {
    if (method === 'eth_chainId') return ethers.toQuantity(TRON_CHAIN_ID);
    if (method === 'eth_blockNumber') return ethers.toQuantity(node.head);
    if (method === 'eth_getBlockByNumber') return blockAt(Number(params[0]));
    if (method === 'eth_getBlockReceipts') return receiptsAt(Number(params[0]));
    // The only contract read of the watcher: the token registry holds nothing but its empty first slot.
    if (method === 'eth_call') return ethers.toBeHex(1, 32);
    if (method !== 'eth_getLogs') throw new Error(`UNEXPECTED_CALL:${method}`);
    const query = params[0] as { fromBlock: string; toBlock: string };
    const from = Number(query.fromBlock);
    const to = Number(query.toBlock);
    if (to - from > node.maxRange) return new Error(`exceed max block range: ${node.maxRange}`);
    const logs = ordered.filter(height => height >= from && height <= to).flatMap(height => receiptsAt(height).flatMap(receipt => receipt.logs));
    node.listedLogs += logs.length;
    return logs;
  };
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      node.requests += 1;
      if (new URL(request.url).pathname === '/walletsolidity/getnowblock') {
        const raw_data = { number: node.head, timestamp: node.head * 3_000 };
        return Response.json({ blockID: idOf(node.head).slice(2), block_header: { raw_data } });
      }
      const call = await request.json() as Call;
      node.byMethod[call.method] = (node.byMethod[call.method] ?? 0) + 1;
      const result = answer(call);
      return node.intercept(call, result) ?? Response.json({ jsonrpc: '2.0', id: call.id,
        ...(result instanceof Error ? { error: { code: -32602, message: result.message } } : { result }) });
    },
  });
  return Object.assign(node, { idOf, host: `http://127.0.0.1:${server.port}`, close: () => server.stop(true) });
};
