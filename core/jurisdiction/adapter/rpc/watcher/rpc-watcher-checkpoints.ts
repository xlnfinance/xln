import { RpcTransportUnavailableError } from '../../../../protocol/errors/j-adapter-failure';
import type { RuntimeReplica, RuntimeTx } from '../../../../runtime/types';
import type { JReplica } from '../../../../types/jurisdiction-runtime';
import { enqueueRuntimeInput } from '../../../../runtime/mempool/input-queue';
import { heartbeat } from '../../../machine/history/j-prefix-anchors';
import { markLocalJAuthorityRuntimeTx } from '../../../machine/registration-evidence';
import { isEntityReplicaRelevantToWatcher, needsSigningBoundaries } from '../../watcher/observe/watcher-replica';
import type { RpcWatcherServices } from './rpc-watcher-types';

/** A new Entity base may split an already covered empty interval. Restore
 * the two common signing boundaries without scanning that interval again.
 * These point reads never grant range coverage or touch the watcher cursor. */
export const refillSigningBoundaries = async (
  env: RuntimeReplica,
  watcher: JReplica,
  services: Pick<RpcWatcherServices, 'readBlockHeaders'>,
  cancelled: () => boolean,
): Promise<boolean> => {
  const missing = new Map<string, number[]>();
  const heights = new Set<number>();
  for (const [key, replica] of env.state.eReplicas) {
    const history = replica.jHistory;
    if (!history || !needsSigningBoundaries(replica) ||
        !isEntityReplicaRelevantToWatcher(env, replica, watcher)) continue;
    const base = replica.state.lastFinalizedJHeight;
    const needed = [base + 1, base + heartbeat].filter(height =>
      height < history.contiguousThroughHeight && !history.blockHashes.has(height));
    if (!needed.length) continue;
    missing.set(key, needed);
    for (const height of needed) heights.add(height);
    heights.add(history.contiguousThroughHeight);
  }
  if (!heights.size) return false;
  const hashes = new Map((await services.readBlockHeaders([...heights])).map(h => [h.jHeight, h.jBlockHash]));
  if (cancelled()) return true;
  const runtimeTxs: RuntimeTx[] = [];
  for (const [key, needed] of missing) {
    const replica = env.state.eReplicas.get(key);
    const history = replica?.jHistory;
    if (!replica || !history || !isEntityReplicaRelevantToWatcher(env, replica, watcher)) continue;
    const tip = history.contiguousThroughHeight;
    if (!hashes.has(tip)) return true;
    if (hashes.get(tip) !== history.blockHashes.get(tip)) {
      throw new RpcTransportUnavailableError(`J_RECEIPT_RANGE_REORG:height=${tip}`);
    }
    for (const height of needed) {
      if (height <= replica.state.lastFinalizedJHeight || height >= tip || history.blockHashes.has(height)) continue;
      const hash = hashes.get(height);
      if (!hash) throw new Error(`J_HISTORY_HEADER_MISSING:${height}`);
      runtimeTxs.push(markLocalJAuthorityRuntimeTx({
        type: 'observeJRange',
        data: {
          entityId: replica.entityId, signerId: replica.signerId, jurisdictionRef: history.jurisdictionRef,
          scannedThroughHeight: height, tipBlockHash: hash, blocks: [],
        },
      }));
    }
  }
  if (runtimeTxs.length) enqueueRuntimeInput(env, { runtimeTxs, entityInputs: [] });
  return runtimeTxs.length > 0;
};
