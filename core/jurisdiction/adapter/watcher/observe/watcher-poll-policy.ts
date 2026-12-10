import { BLOCKCHAIN } from '../../../../config/constants';
import type { JAdapterMode } from '../../types';

const MAX_WATCHER_RPC_BACKOFF_MS = 30_000;
const MIN_WATCHER_RPC_BACKOFF_MS = 1_000;

export const watcherPollWindowLimit = (mode: JAdapterMode): number =>
  mode === 'tron' ? BLOCKCHAIN.J_WATCHER_TRON_MAX_BLOCKS_PER_POLL : BLOCKCHAIN.J_WATCHER_MAX_BLOCKS_PER_POLL;

export const J_WATCHER_IDLE_CANONICAL_AUDIT_MS = 30_000;

export const shouldAuditCanonicalWatcherState = (input: {
  currentHead: number;
  lastObservedHead: number;
  nowMs: number;
  lastAuditAtMs: number;
  hasRangeWork: boolean;
  hasPendingHistory: boolean;
  hasPendingReorg: boolean;
}): boolean => {
  if (!input || typeof input !== 'object') return true;
  if (
    !Number.isFinite(input.currentHead) ||
    !Number.isFinite(input.lastObservedHead) ||
    !Number.isFinite(input.nowMs) ||
    !Number.isFinite(input.lastAuditAtMs) ||
    input.nowMs < input.lastAuditAtMs
  ) {
    return true;
  }
  return (
    input.currentHead !== input.lastObservedHead ||
    input.hasRangeWork === true ||
    input.hasPendingHistory === true ||
    input.hasPendingReorg === true ||
    input.nowMs - input.lastAuditAtMs >= J_WATCHER_IDLE_CANONICAL_AUDIT_MS
  );
};

/**
 * The poll window halves under RPC or Runtime mempool pressure and doubles
 * back only after a complete authenticated window is admitted.
 */
export const nextWatcherPollWindow = (
  current: number,
  committed: boolean,
  limit: number = BLOCKCHAIN.J_WATCHER_MAX_BLOCKS_PER_POLL,
): number => {
  const safeLimit = Number.isFinite(limit) && limit >= 1
    ? Math.floor(limit)
    : BLOCKCHAIN.J_WATCHER_MAX_BLOCKS_PER_POLL;
  const safeCurrent = Number.isFinite(current) && current >= 1
    ? Math.min(safeLimit, Math.floor(current))
    : 1;
  return committed === true
    ? Math.min(safeLimit, safeCurrent * 2)
    : Math.max(1, Math.floor(safeCurrent / 2));
};

// Local transport policy, not finality or a promise of upstream capacity.
// One success retains pressure: alternating success/429 must increase pacing
// instead of repeatedly restoring the burst that exceeded the provider quota.
export const nextWatcherRpcBackoffMs = (current: number, committed: boolean): number => {
  const isCommitted = committed === true;
  if (!Number.isFinite(current) || current < 0) {
    return isCommitted ? 0 : MIN_WATCHER_RPC_BACKOFF_MS;
  }
  const bounded = Math.min(MAX_WATCHER_RPC_BACKOFF_MS, current);
  return isCommitted
    ? Math.floor(bounded * 0.75)
    : Math.min(MAX_WATCHER_RPC_BACKOFF_MS, Math.max(MIN_WATCHER_RPC_BACKOFF_MS, bounded * 2));
};
