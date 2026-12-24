import { rpcEndpointIdentity } from '../chain-ids';
import type { LogFilter } from './log-filters';
import { OWN_NODE, readLogPages, type LogPageWidths } from './log-pages';
import { ethers } from 'ethers';
import type { JReplica } from '../../../types/jurisdiction-runtime';
import { RpcTransportUnavailableError } from '../../../protocol/errors/j-adapter-failure';
import { readRpcBatch, sendRpcBatch, type RpcBatchSend } from '../rpc-utils';

export type LogQuorum = { peers: string[]; min: number; chainId: number };

export const watcherLogSources = (replica: JReplica, primary?: string): { quorum?: LogQuorum } => {
  const min = replica.watcherLogQuorum;
  if (min === undefined) return {};
  const peers = replica.rpcs?.slice(1) ?? [];
  const chainId = replica.chainId;
  if (!primary || !chainId || !Number.isSafeInteger(min) || min < 1 || min > peers.length + 1 || peers.length > 3) {
    throw new Error('J_LOG_QUORUM_CONFIG_INVALID');
  }
  if (!replica.rpcs?.[0] || rpcEndpointIdentity(replica.rpcs[0]) !== rpcEndpointIdentity(primary)) {
    throw new Error('J_LOG_QUORUM_PRIMARY_MISMATCH');
  }
  const urls = [primary, ...peers].map(value => {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol) || url.hash || url.username || url.password) {
      throw new Error('J_LOG_QUORUM_URL_INVALID');
    }
    return rpcEndpointIdentity(url.href);
  });
  if (new Set(urls).size !== urls.length) throw new Error('J_LOG_QUORUM_DUPLICATE');
  return { quorum: { peers, min, chainId } };
};

/** What one index reported up to the last block that it covered: each log by its identity, with its block. */
export type IndexedLogs = { through: number; logs: Map<string, number> };

/** The nodes' limits differ, so their votes end at different blocks. Votes are compared at each of these ends: two
 * answers with enough votes at any of them are a split, and the widest agreed answer wins. A node with a narrow limit
 * neither hides its objection nor holds back the nodes that reach further. */
export const selectLogQuorum = (votes: readonly IndexedLogs[], min: number): IndexedLogs => {
  let agreed: IndexedLogs | undefined;
  // At most four sources. Compare normalized log lists without serializing them.
  for (const through of [...new Set(votes.map(vote => vote.through))].sort((a, b) => a - b)) {
    const groups: { count: number; logs: Map<string, number> }[] = [];
    for (const vote of votes) {
      if (vote.through < through) continue;
      const logs = new Map([...vote.logs].filter(([, height]) => height <= through));
      const group = groups.find(({ logs: other }) => other.size === logs.size && [...logs.keys()].every(key => other.has(key)));
      if (group) group.count++;
      else groups.push({ count: 1, logs });
    }
    const winners = groups.filter(group => group.count >= min);
    if (winners.length > 1) throw new RpcTransportUnavailableError(`J_LOG_QUORUM_UNAVAILABLE:${min}:${votes.length}:${winners.length}`);
    if (winners[0]) agreed = { through, logs: winners[0].logs };
  }
  if (!agreed) throw new RpcTransportUnavailableError(`J_LOG_QUORUM_UNAVAILABLE:${min}:${votes.length}:0`);
  return agreed;
};

/** Each index must report the same chain and terminal block as the checked
 * headers with every page, including on a single node. Only the primary supplies receipt proofs. */
export const discoverIndexedLogs = async ({ primary, filters, from, tip, chainId, widths, normalize, quorum }: {
  primary: RpcBatchSend;
  filters: LogFilter[];
  from: number;
  tip: { height: number; hash: string };
  chainId: number;
  widths: LogPageWidths;
  normalize: (raw: unknown, filters: LogFilter[], from: number, to: number) => Map<string, number>;
  quorum: LogQuorum | undefined;
}): Promise<IndexedLogs> => {
  const tipTag = ethers.toQuantity(tip.height);
  const read = async (node: string, send: RpcBatchSend): Promise<IndexedLogs> => {
    const { through, pages } = await readLogPages(widths, node, from, tip.height, async (first, last) => {
      const bounds = { fromBlock: ethers.toQuantity(first), toBlock: ethers.toQuantity(last) };
      const queries = filters.map(filter => ({ ...filter, ...bounds }));
      const [chain, rawTip, ...answers] = await send([
        { method: 'eth_chainId', params: [] },
        { method: 'eth_getBlockByNumber', params: [tipTag, false] },
        ...queries.map(query => ({ method: 'eth_getLogs', params: [query] })),
      ]);
      const served = rawTip as { hash?: unknown; number?: unknown } | null;
      if (chain !== ethers.toQuantity(chainId) || served?.number !== tipTag ||
          typeof served.hash !== 'string' || served.hash.toLowerCase() !== tip.hash) {
        throw new RpcTransportUnavailableError('J_LOG_INDEX_CHAIN_MISMATCH');
      }
      try {
        return normalize(answers, queries, first, last);
      } catch (cause) {
        // An unusable index answer isn't a contradiction in authenticated receipts.
        throw new RpcTransportUnavailableError('J_LOG_INDEX_UNAVAILABLE', { cause });
      }
    }, { eventBlocksOf: page => new Set(page.values()).size });
    return { through, logs: new Map(pages.flatMap(page => [...page])) };
  };
  if (!quorum?.peers.length) return read(OWN_NODE, primary);
  const peers = quorum.peers.map(url => read(url, calls => readRpcBatch(calls, batch => sendRpcBatch(url, batch))));
  const results = await Promise.allSettled([read(OWN_NODE, primary), ...peers]);
  return selectLogQuorum(results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []), quorum.min);
};
