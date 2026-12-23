import { rpcEndpointIdentity } from '../chain-ids';
import type { LogFilter } from './log-filters';
import { ethers } from 'ethers';
import type { JReplica } from '../../../types/jurisdiction-runtime';
import { RpcTransportUnavailableError } from '../../../protocol/errors/j-adapter-failure';
import { sendRpcBatch } from '../rpc-utils';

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

/** Secondary indexes vote on the exact same filter, chain and terminal block.
 * The primary still supplies headers, state and receipt proofs. */
export const discoverIndexedLogs = async (
  primary: () => Promise<unknown>,
  filters: LogFilter[],
  tipHash: string,
  normalize: (raw: unknown) => IndexedLogs,
  quorum?: LogQuorum,
): Promise<IndexedLogs> => {
  if (!quorum?.peers.length) return normalize(await primary());
  const filter = filters[0];
  if (!filter) throw new Error('J_LOG_FILTER_MISSING');
  const readPeer = async (url: string) => {
    const batch = await sendRpcBatch(url, [
      { id: 1, jsonrpc: '2.0', method: 'eth_chainId', params: [] },
      { id: 2, jsonrpc: '2.0', method: 'eth_getBlockByNumber', params: [filter.toBlock, false] },
      ...filters.map((query, i) => ({
        id: 3 + i, jsonrpc: '2.0' as const, method: 'eth_getLogs', params: [query],
      })),
    ]);
    const block = batch.get(2)?.result as { hash?: string; number?: string } | undefined;
    if (batch.get(1)?.result !== ethers.toQuantity(quorum.chainId) ||
        block?.number !== filter.toBlock || block.hash?.toLowerCase() !== tipHash ||
        [...batch.values()].some(entry => entry.error)) throw new Error('J_LOG_INDEX_CHAIN_MISMATCH');
    return normalize(filters.map((_, i) => batch.get(3 + i)?.result));
  };
  const results = await Promise.allSettled([primary().then(normalize), ...quorum.peers.map(readPeer)]);
  return selectLogQuorum(results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []), quorum.min);
};
