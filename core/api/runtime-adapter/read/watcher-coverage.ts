import {
  getJWatcherDrainStatus,
  isJWatcherDrainComplete,
} from '../../../jurisdiction/adapter/operations/backlog-drain-status';
import { getLiveJAdapterEntries } from '../../../runtime/j-submit/live-jadapters';
import type { RuntimeReplica } from '../../../runtime/types';
import { RuntimeAdapterError } from '../errors';

// The caller pins a sampled head. Do no network I/O under the committed read
// lease. A queued observation or rewind has not yet reached the Runtime WAL.
function resolveTarget(env: RuntimeReplica, parts: readonly string[]) {
  const [, chain, address, block] = parts;
  if (
    parts.length !== 4 ||
    !/^[1-9]\d*$/.test(chain ?? '') ||
    !/^0x[0-9a-f]{40}$/.test(address ?? '') ||
    !/^[1-9]\d*$/.test(block ?? '') ||
    !Number.isSafeInteger(Number(block))
  ) {
    throw new RuntimeAdapterError('E_BAD_PATH', 'Expected watcher-coverage/chain/depository/head');
  }
  const matches = getLiveJAdapterEntries(env).filter(
    ({ adapter }) => String(adapter.chainId) === chain && adapter.addresses.depository.toLowerCase() === address,
  );
  const adapter = matches[0]?.adapter;
  if (matches.length !== 1 || !adapter?.getFinalityDepth) {
    throw new RuntimeAdapterError('E_NOT_FOUND', 'Expected one active watcher for this stack');
  }
  const depth = adapter.getFinalityDepth();
  if (!Number.isSafeInteger(depth) || depth < 0) throw new Error('J_WATCHER_FINALITY_DEPTH_INVALID');
  return { adapter, targetBlock: Math.max(0, Number(block) - depth) };
}

export function readWatcherCoverage(env: RuntimeReplica, parts: readonly string[]) {
  const status = getJWatcherDrainStatus(env, resolveTarget(env, parts));
  const queued = env.runtimeMempool.runtimeTxs.some(
    tx =>
      (tx.type === 'observeJRange' || tx.type === 'rewindJHistory') &&
      status.replicas.some(r => r.key === tx.data.entityId + ':' + tx.data.signerId),
  );
  const { chainId, depositoryAddress, targetBlock, committedCursor, authenticatedThrough } = status;
  return {
    chainId,
    depositoryAddress,
    targetBlock,
    committedCursor,
    authenticatedThrough,
    observationOnly: env.infrastructure?.supervisedObservation === true && env.infrastructure.entityInputsReady === false,
    complete: !queued && status.replicas.length > 0 && isJWatcherDrainComplete(status),
  };
}
