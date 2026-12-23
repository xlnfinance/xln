import { rpcEndpointIdentity } from '../chain-ids';
import type { LogFilter } from './log-filters';
import { ethers } from 'ethers';
import type { JReplica } from '../../../types/jurisdiction-runtime';
import { RpcTransportUnavailableError } from '../../../protocol/errors/j-adapter-failure';
import { sendRpcBatch, type RpcBatchSend } from '../rpc-utils';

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

export type IndexedLogs = { keys: string[]; hits: Set<number> };

export const selectLogQuorum = (votes: readonly IndexedLogs[], min: number): IndexedLogs => {
  // At most four sources. Compare normalized log lists without serializing them.
  const groups: { count: number; vote: IndexedLogs }[] = [];
  for (const vote of votes) {
    const group = groups.find(({ vote: other }) =>
      other.keys.length === vote.keys.length && vote.keys.every((key, i) => key === other.keys[i]));
    if (group) group.count++;
    else groups.push({ count: 1, vote });
  }
  const winners = groups.filter(group => group.count >= min);
  if (winners.length !== 1 || !winners[0]) {
    throw new RpcTransportUnavailableError(`J_LOG_QUORUM_UNAVAILABLE:${min}:${votes.length}:${winners.length}`);
  }
  return winners[0].vote;
};

/** Each index must report the same chain and terminal block as the checked
 * headers, including on a single node. Only the primary supplies receipt proofs. */
export const discoverIndexedLogs = async (
  primary: RpcBatchSend,
  filters: LogFilter[],
  chainId: number,
  tipHash: string,
  normalize: (raw: unknown) => IndexedLogs,
  quorum?: LogQuorum,
): Promise<IndexedLogs> => {
  const filter = filters[0];
  if (!filter) throw new Error('J_LOG_FILTER_MISSING');
  const calls = [
    { method: 'eth_chainId', params: [] },
    { method: 'eth_getBlockByNumber', params: [filter.toBlock, false] },
    ...filters.map(query => ({ method: 'eth_getLogs', params: [query] })),
  ];
  const read = async (send: RpcBatchSend) => {
    const [chain, rawTip, ...pages] = await send(calls);
    const tip = rawTip as { hash?: unknown; number?: unknown } | null;
    if (chain !== ethers.toQuantity(chainId) || tip?.number !== filter.toBlock ||
        typeof tip.hash !== 'string' || tip.hash.toLowerCase() !== tipHash) {
      throw new RpcTransportUnavailableError('J_LOG_INDEX_CHAIN_MISMATCH');
    }
    try {
      return normalize(pages);
    } catch (cause) {
      // An unusable index answer isn't a contradiction in authenticated receipts.
      throw new RpcTransportUnavailableError('J_LOG_INDEX_UNAVAILABLE', { cause });
    }
  };
  if (!quorum?.peers.length) return read(primary);
  const peers = quorum.peers.map(url => read(async batch => {
    const requests = batch.map((call, i) => ({ ...call, id: i + 1, jsonrpc: '2.0' as const }));
    const answers = await sendRpcBatch(url, requests);
    return requests.map(({ id }) => {
      const answer = answers.get(id);
      if (!answer || answer.error) throw new RpcTransportUnavailableError('J_LOG_INDEX_UNAVAILABLE');
      return answer.result;
    });
  }));
  const results = await Promise.allSettled([read(primary), ...peers]);
  return selectLogQuorum(results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []), quorum.min);
};
