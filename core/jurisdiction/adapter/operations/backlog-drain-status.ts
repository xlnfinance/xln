import { getJScanHistory } from '../../../runtime/mempool/j-scan-carry';
import { safeStringify } from '../../../protocol/serialization';
import { calculateQuorumPower } from '../../../entity/consensus/config-validation';
import { getEntityLeaderState, getReplicaProposalLeader, isEntityActiveLeader } from '../../../entity/consensus/leader';
import { hasPendingLocalJEvent } from '../../machine/history/j-prefix-consensus';
import type { EntityReplica } from '../../../entity/types';
import type { RuntimeReplica } from '../../../runtime/types';
import type { JReplica } from '../../../types/jurisdiction-runtime';
import type { JAdapter } from '../types';
import {
  contiguousJHeight,
  findWatcherJurisdictionReplica,
  isEntityReplicaRelevantToWatcher,
} from '../watcher/observe/watcher-replica';

export const J_WATCHER_DRAIN_STALL_TIMEOUT_MS = 60_000;
export type JWatcherDrainProgress = {
  fingerprint: string;
  lastProgressAt: number;
  retrying: boolean;
};

export const observeJWatcherDrainProgress = (
  previous: JWatcherDrainProgress | null,
  fingerprint: string,
  nowMs: number,
  timeoutMs = J_WATCHER_DRAIN_STALL_TIMEOUT_MS,
): JWatcherDrainProgress => {
  if (!previous || previous.fingerprint !== fingerprint) {
    return { fingerprint, lastProgressAt: nowMs, retrying: false };
  }
  const idleMs = nowMs - previous.lastProgressAt;
  if (idleMs >= timeoutMs) {
    throw new Error(
      `J_WATCHER_DRAIN_STALLED:idleMs=${idleMs}:timeoutMs=${timeoutMs}:${fingerprint}`,
    );
  }
  return { ...previous, retrying: true };
};

export type CapturedJWatcherTarget = {
  adapter: JAdapter;
  targetBlock: number;
};

export type JWatcherDrainStatus = {
  chainId: number;
  depositoryAddress: string;
  targetBlock: number;
  committedCursor: number;
  authenticatedThrough: number;
  replicas: Array<{
    key: string;
    localScannedThrough: number;
    authenticatedThrough: number;
    entityFinalizedThrough: number;
    pendingDueFinality: boolean;
  }>;
};

/** Newer chain traffic cannot reset the deadline for a captured financial target. */
export const getJWatcherDrainProgressKey = (status: JWatcherDrainStatus): string => {
  const through = (height: number): number => Math.min(height, status.targetBlock);
  return safeStringify([
    through(status.committedCursor),
    through(status.authenticatedThrough),
    status.replicas.map(replica => [
      replica.key,
      through(replica.localScannedThrough),
      through(replica.authenticatedThrough),
      through(replica.entityFinalizedThrough),
      replica.pendingDueFinality,
    ]),
  ]);
};

export const requireSafeBlock = (value: unknown, label: string): number => {
  const block = Number(value);
  if (!Number.isSafeInteger(block) || block < 0) {
    throw new Error(`${label}:${String(value)}`);
  }
  return block;
};

export const requireWatcherReplica = (env: RuntimeReplica, adapter: JAdapter): JReplica => {
  const replica = findWatcherJurisdictionReplica(
    env,
    adapter.addresses.depository,
    Number(adapter.chainId),
  );
  if (!replica) {
    throw new Error(`J_WATCHER_DRAIN_REPLICA_MISSING:${adapter.chainId}:${adapter.addresses.depository}`);
  }
  return replica;
};

export const relevantReplicas = (
  env: RuntimeReplica,
  watcherReplica: JReplica,
): Array<[string, EntityReplica]> => [...env.state.eReplicas.entries()]
  .filter(([, replica]) => isEntityReplicaRelevantToWatcher(env, replica, watcherReplica))
  .sort(([left], [right]) => left.localeCompare(right));

/**
 * Behind the j-catchup fence inbound votes are held and leader timers are off. When a board
 * needs another device, or is between two leaders, waiting for it would never end and would keep
 * every Entity in this wallet closed. Its chain history stays due and comes first in its next
 * joint frame; its own committed submissions stay behind a fence of their own (j-submit-state.ts).
 * A held seat (member-sync.ts) signs nothing before other devices answer it, so it does not count here.
 */
export const needsAnotherDevice = (env: RuntimeReplica, replica: EntityReplica): boolean => {
  const { state } = replica;
  const id = replica.entityId.toLowerCase();
  const seats = state.config.validators.flatMap(signerId => env.state.eReplicas.get(`${id}:${signerId.toLowerCase()}`) ?? [])
    .filter(seat => !seat.memberSync);
  const leader = getEntityLeaderState(state).activeValidatorId;
  return !seats.some(isEntityActiveLeader) ||
    seats.some(seat => getReplicaProposalLeader(seat).activeValidatorId !== leader) ||
    calculateQuorumPower(state.config, seats.map(seat => seat.signerId)) < state.config.threshold;
};

const hasPendingDueFinality = (
  env: RuntimeReplica,
  replica: EntityReplica,
  entityFinalizedThrough: number,
): boolean => {
  if (needsAnotherDevice(env, replica)) return false;
  const certifiedThrough = replica.jPrefixRound?.certificate?.selected.scannedThroughHeight ?? 0;
  // A quorum-certified prefix is already authorized work. Catch-up may split
  // it across many bounded Entity frames, but the drain must not stop on a
  // final empty suffix shorter than the normal liveness interval.
  // Empty authenticated headers alone are validator-local scan progress: they
  // piggyback the next real frame and never hold the shared watcher cursor.
  return certifiedThrough > entityFinalizedThrough || hasPendingLocalJEvent(replica.state, replica.jHistory);
};

export const replicaDrainStatus = (key: string, replica: EntityReplica, env: RuntimeReplica) => {
  const localScannedThrough = contiguousJHeight(replica);
  // A carried empty tail is live evidence only. Recompute from this seat's
  // history so an import or rewind never inherits a previous scan watermark.
  const liveHistory = getJScanHistory(env, key, replica);
  const authenticatedThrough = liveHistory === replica.jHistory
    ? localScannedThrough
    : contiguousJHeight(replica, liveHistory);
  const entityFinalizedThrough = requireSafeBlock(
    replica.state.lastFinalizedJHeight,
    'J_WATCHER_ENTITY_FINALITY_HEIGHT_INVALID',
  );
  return {
    key,
    localScannedThrough,
    authenticatedThrough,
    entityFinalizedThrough,
    pendingDueFinality: hasPendingDueFinality(env, replica, entityFinalizedThrough),
  };
};

export const getJWatcherDrainStatus = (
  env: RuntimeReplica,
  target: CapturedJWatcherTarget,
): JWatcherDrainStatus => {
  const watcherReplica = requireWatcherReplica(env, target.adapter);
  const scanProgress = target.adapter.getWatcherScanProgress?.();
  if (!scanProgress) {
    throw new Error(`J_WATCHER_DRAIN_SCAN_PROGRESS_MISSING:${target.adapter.chainId}`);
  }
  const authenticatedThrough = requireSafeBlock(
    scanProgress.scannedThroughHeight,
    'J_WATCHER_AUTHENTICATED_HEIGHT_INVALID',
  );
  return {
    chainId: Number(target.adapter.chainId),
    depositoryAddress: target.adapter.addresses.depository.toLowerCase(),
    targetBlock: target.targetBlock,
    committedCursor: requireSafeBlock(watcherReplica.blockNumber, 'J_WATCHER_COMMITTED_CURSOR_INVALID'),
    authenticatedThrough,
    replicas: relevantReplicas(env, watcherReplica).map(([key, replica]) => replicaDrainStatus(key, replica, env)),
  };
};

const requiresDurableWatcherCursor = (status: JWatcherDrainStatus): boolean =>
  status.replicas.length > 0 &&
  status.replicas.every((replica) => replica.entityFinalizedThrough >= status.targetBlock);

export const isJWatcherDrainComplete = (status: JWatcherDrainStatus): boolean =>
  status.authenticatedThrough >= status.targetBlock &&
  (!requiresDurableWatcherCursor(status) || status.committedCursor >= status.targetBlock) &&
  status.replicas.every((replica) =>
    Math.max(replica.localScannedThrough, replica.authenticatedThrough) >= status.targetBlock &&
    !replica.pendingDueFinality
  );

export const needsJWatcherPoll = (status: JWatcherDrainStatus): boolean =>
  status.authenticatedThrough < status.targetBlock ||
  (requiresDurableWatcherCursor(status) && status.committedCursor < status.targetBlock) ||
  status.replicas.some((replica) =>
    Math.max(replica.localScannedThrough, replica.authenticatedThrough) < status.targetBlock
  );
