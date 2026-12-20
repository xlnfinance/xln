import type { RuntimeReplica, RuntimeTx } from '../../../runtime/types';
import { enqueueRuntimeInputs } from '../../../runtime/mempool/input-queue';
import { dropCarriedJScanTips } from '../../../runtime/mempool/j-scan-carry';
import { getEntityCertifiedJAnchor } from '../../machine/local-history';
import { getJEventJurisdictionRef } from '../../machine/event-observation';
import { markLocalJAuthorityRuntimeTx } from '../../machine/registration-evidence';
import { assertJEventIngressOpen } from './event-observation';
import {
  findWatcherJurisdictionReplica,
  isEntityReplicaRelevantToWatcher,
  requireWatcherJurisdictionReplica,
} from '../watcher/observe/watcher-replica';

const PURGED_OBSERVE_J_RANGE = Symbol.for('xln.runtime.purged-observe-j-range');

export const isPurgedObserveJRangeRuntimeTx = (tx: RuntimeTx): boolean =>
  Boolean((tx as RuntimeTx & { [PURGED_OBSERVE_J_RANGE]?: boolean })[PURGED_OBSERVE_J_RANGE]);

export type JHistoryRewindSummary = {
  rewoundReplicaKeys: string[];
  purgedTransientCount: number;
};

const enqueueScopedRewind = (
  env: RuntimeReplica,
  conflictingHeight: number,
  conflictingBlockHash: string,
  requestedKeys: ReadonlySet<string> | null,
  depositoryAddress?: string,
  chainId?: number,
): JHistoryRewindSummary => {
  assertJEventIngressOpen(env, 'history-rewind');
  const watcher = depositoryAddress || chainId !== undefined
    ? requireWatcherJurisdictionReplica(
        env, depositoryAddress, chainId, 'history-rewind',
      )
    : findWatcherJurisdictionReplica(env, depositoryAddress, chainId);
  const runtimeTxs: RuntimeTx[] = [];
  const replicaKeys: string[] = [];
  const foundKeys = new Set<string>();
  const rewoundTargets = new Set<string>();
  for (const [replicaKey, replica] of env.state.eReplicas) {
    if (requestedKeys && !requestedKeys.has(replicaKey)) continue;
    if (requestedKeys) foundKeys.add(replicaKey);
    if (watcher && !isEntityReplicaRelevantToWatcher(env, replica, watcher)) {
      if (requestedKeys) {
        throw new Error(`J_HISTORY_REWIND_TARGET_JURISDICTION_MISMATCH:${replicaKey}`);
      }
      continue;
    }
    const anchor = getEntityCertifiedJAnchor(replica.state);
    if (anchor && conflictingHeight <= anchor.height) {
      throw new Error(`J_HISTORY_FINALIZED_REORG:${conflictingHeight}`);
    }
    const carried = env.infrastructure?.carriedJScanTips?.get(replicaKey);
    const entityId = String(
      replica.state.entityId || replica.entityId || '',
    ).trim().toLowerCase();
    const signerId = String(replica.signerId || '').trim().toLowerCase();
    let targetKey: string | undefined;
    if (entityId && signerId && replica.state.config.jurisdiction) {
      const carriedJurisdictionRef = getJEventJurisdictionRef(
        replica.state.config.jurisdiction,
      );
      targetKey = `${entityId}:${signerId}:${carriedJurisdictionRef.toLowerCase()}`;
      rewoundTargets.add(targetKey);
    }
    const hasQueuedObserveRange = Boolean(
      targetKey && env.runtimeMempool?.runtimeTxs?.some((tx) => {
        if (tx.type !== 'observeJRange') return false;
        const key = `${String(tx.data.entityId || '').trim().toLowerCase()}:` +
          `${String(tx.data.signerId || '').trim().toLowerCase()}:` +
          `${String(tx.data.jurisdictionRef || '').trim().toLowerCase()}`;
        return key === targetKey && Number(tx.data.scannedThroughHeight ?? 0) >= conflictingHeight;
      }),
    );
    if (!replica.jHistory) {
      if (carried || hasQueuedObserveRange) continue;
      if (requestedKeys) {
        throw new Error(`J_HISTORY_REWIND_TARGET_HISTORY_MISSING:${replicaKey}`);
      }
      continue;
    }
    if (anchor && replica.jHistory.scannedThroughHeight <= anchor.height) {
      if (carried || hasQueuedObserveRange) continue;
      if (requestedKeys) {
        throw new Error(`J_HISTORY_REWIND_TARGET_NOT_PRIVATE:${replicaKey}`);
      }
      continue;
    }
    if (!entityId || !signerId) {
      throw new Error(`J_HISTORY_REWIND_REPLICA_ID_MISSING:${replicaKey}`);
    }
    const jurisdictionRef = getJEventJurisdictionRef(
      replica.state.config.jurisdiction,
    );
    rewoundTargets.add(`${entityId}:${signerId}:${jurisdictionRef.toLowerCase()}`);
    runtimeTxs.push(markLocalJAuthorityRuntimeTx({
      type: 'rewindJHistory',
      data: {
        entityId,
        signerId,
        jurisdictionRef,
        conflictingHeight,
        conflictingBlockHash: String(conflictingBlockHash || '').trim().toLowerCase(),
      },
    }));
    replicaKeys.push(replicaKey);
  }
  for (const replicaKey of requestedKeys || []) {
    if (!foundKeys.has(replicaKey)) {
      throw new Error(`J_HISTORY_REWIND_TARGET_REPLICA_MISSING:${replicaKey}`);
    }
  }
  let purgedTransientCount = 0;
  if (rewoundTargets.size > 0 && env.runtimeMempool?.runtimeTxs?.length) {
    env.runtimeMempool.runtimeTxs = env.runtimeMempool.runtimeTxs.filter((tx) => {
      if (tx.type !== 'observeJRange') return true;
      const key = `${String(tx.data.entityId || '').trim().toLowerCase()}:` +
        `${String(tx.data.signerId || '').trim().toLowerCase()}:` +
        `${String(tx.data.jurisdictionRef || '').trim().toLowerCase()}`;
      if (rewoundTargets.has(key) && Number(tx.data.scannedThroughHeight ?? 0) >= conflictingHeight) {
        Object.defineProperty(tx, PURGED_OBSERVE_J_RANGE, { value: true, enumerable: false });
        purgedTransientCount += 1;
        return false;
      }
      return true;
    });
  }
  const carriedTips = env.infrastructure?.carriedJScanTips;
  if (carriedTips) {
    for (const key of foundKeys) {
      if (carriedTips.has(key)) purgedTransientCount += 1;
    }
  }
  if (runtimeTxs.length === 0) {
    dropCarriedJScanTips(env, foundKeys);
    return { rewoundReplicaKeys: [], purgedTransientCount };
  }
  enqueueRuntimeInputs(env, [], runtimeTxs, undefined, undefined, {
    localContinuation: true,
  });
  // Validate targets and admit the rewind before discarding transient evidence.
  dropCarriedJScanTips(env, foundKeys);
  return { rewoundReplicaKeys: replicaKeys.sort(), purgedTransientCount };
};

export const enqueueJHistoryRewindForReplicaKeysWithSummary = (
  env: RuntimeReplica,
  conflictingHeight: number,
  conflictingBlockHash: string,
  replicaKeys: readonly string[],
  depositoryAddress?: string,
  chainId?: number,
): JHistoryRewindSummary => {
  if (replicaKeys.length === 0) throw new Error('J_HISTORY_REWIND_TARGETS_EMPTY');
  const requestedKeys = new Set(replicaKeys);
  if (requestedKeys.size !== replicaKeys.length) {
    throw new Error('J_HISTORY_REWIND_TARGETS_DUPLICATE');
  }
  return enqueueScopedRewind(
    env,
    conflictingHeight,
    conflictingBlockHash,
    requestedKeys,
    depositoryAddress,
    chainId,
  );
};

export const enqueueJHistoryRewindForReplicaKeys = (
  env: RuntimeReplica,
  conflictingHeight: number,
  conflictingBlockHash: string,
  replicaKeys: readonly string[],
  depositoryAddress?: string,
  chainId?: number,
): string[] => enqueueJHistoryRewindForReplicaKeysWithSummary(
  env,
  conflictingHeight,
  conflictingBlockHash,
  replicaKeys,
  depositoryAddress,
  chainId,
).rewoundReplicaKeys;
