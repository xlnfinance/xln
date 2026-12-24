import type { EntityReplica } from '../../../../entity/types';
import type { RuntimeReplica } from '../../../../runtime/types';
import { getJScanHistory } from '../../../../runtime/mempool/j-scan-carry';
import type { JReplica } from '../../../../types/jurisdiction-runtime';
import { getValidatorJContiguousThroughHeight } from '../../../machine/local-history';
import {
  findWatcherJurisdictionReplica,
  requireWatcherJurisdictionReplica,
  watcherChainIdOf,
} from '../../../machine/events/watcher-cursor';

export {
  findWatcherJurisdictionReplica,
  requireWatcherJurisdictionReplica,
  watcherChainIdOf,
};

const normalizedLabel = (value: unknown): string =>
  String(value || '').trim().toLowerCase();

const depositoryOf = (replica: JReplica | null | undefined): string =>
  normalizedLabel(replica?.contracts?.depository);

const entityRegistryOf = (replica: JReplica | null | undefined): string =>
  normalizedLabel(replica?.contracts?.entityRegistry);

// Seats of one board agree on heights that all of them know. An incoming board
// needs none: its seats attest exactly the block that activated it.
export const needsSigningBoundaries = (replica: EntityReplica): boolean =>
  replica.state.config.validators.length > 1;

const needsChainHistory = (
  replica: Pick<EntityReplica, 'signerId' | 'state' | 'memberSync'>,
): boolean => {
  const signerId = normalizedLabel(replica.signerId);
  // The board of a held seat may be one that only this watcher can show it. An observer learns here that it was elected.
  if (replica.memberSync || replica.state.observers?.includes(signerId)) return true;
  const validatorMatches = replica.state.config.validators.filter(
    validator => normalizedLabel(validator) === signerId,
  );
  if (validatorMatches.length === 0) return false;
  if (validatorMatches.length !== 1) {
    throw new Error(`J_WATCHER_CURRENT_BOARD_VALIDATOR_DUPLICATE:${signerId}`);
  }
  const shareMatches = Object.entries(replica.state.config.shares)
    .filter(([validator]) => normalizedLabel(validator) === signerId)
    .map(([, shares]) => shares);
  if (shareMatches.length !== 1 || typeof shareMatches[0] !== 'bigint' || shareMatches[0] <= 0n) {
    throw new Error(`J_WATCHER_CURRENT_BOARD_VALIDATOR_SHARES_INVALID:${signerId}`);
  }
  return true;
};

export const isEntityReplicaRelevantToWatcher = (
  env: RuntimeReplica,
  replica: Pick<EntityReplica, 'signerId' | 'state' | 'memberSync'>,
  watcher?: JReplica,
): boolean => {
  // A replaced seat may keep the full state for audit, but it no longer votes on
  // future jurisdiction prefixes and must not hold the shared watcher cursor
  // behind the new board.
  if (!needsChainHistory(replica)) return false;
  if (!watcher) return true;
  const jurisdiction = replica.state?.config?.jurisdiction;
  if (!jurisdiction) return (env.state.jReplicas?.size ?? 0) <= 1;

  const watcherChainId = watcherChainIdOf(watcher);
  const entityChainId = Number(jurisdiction.chainId);
  const chainMatches =
    !watcherChainId ||
    !Number.isFinite(entityChainId) ||
    watcherChainId === Math.floor(entityChainId);
  if (!chainMatches) return false;

  const watcherProvider = entityRegistryOf(watcher);
  const entityRegistry = normalizedLabel(jurisdiction.entityRegistryAddress);
  if (
    (watcherProvider || entityRegistry) &&
    (!watcherProvider || !entityRegistry || watcherProvider !== entityRegistry)
  ) return false;

  const watcherDepository = depositoryOf(watcher);
  const entityDepository = normalizedLabel(jurisdiction.depositoryAddress);
  if (watcherDepository && entityDepository) {
    return watcherDepository === entityDepository;
  }
  return Boolean(
    normalizedLabel(watcher.name) &&
    normalizedLabel(watcher.name) === normalizedLabel(jurisdiction.name),
  );
};

export const getMinimumCommittedSignerJHeight = (
  env: RuntimeReplica,
  watcher?: JReplica,
): number | null => {
  let minimum: number | null = null;
  for (const replica of env.state.eReplicas?.values() || []) {
    if (!isEntityReplicaRelevantToWatcher(env, replica, watcher)) continue;
    const height = replica.state.lastFinalizedJHeight;
    if (!Number.isSafeInteger(height) || height < 0) {
      throw new Error(`J_WATCHER_ENTITY_FINALITY_HEIGHT_INVALID:${String(height)}`);
    }
    minimum = minimum === null ? height : Math.min(minimum, height);
  }
  return minimum;
};

/** A receipt can arrive ahead of the scan. Only a continuous prefix counts. */
export const contiguousJHeight = (replica: EntityReplica, history = replica.jHistory): number => {
  const height = history
    ? getValidatorJContiguousThroughHeight(replica.state, history)
    : replica.state.lastFinalizedJHeight;
  if (!Number.isSafeInteger(height) || height < 0) {
    throw new Error(`J_WATCHER_LOCAL_SCAN_HEIGHT_INVALID:${String(height)}`);
  }
  return height;
};

export const getMinimumScannedSignerJHeight = (
  env: RuntimeReplica,
  watcher?: JReplica,
): number | null => {
  let minimum: number | null = null;
  for (const [replicaKey, replica] of env.state.eReplicas) {
    if (!isEntityReplicaRelevantToWatcher(env, replica, watcher)) continue;
    const height = contiguousJHeight(replica, getJScanHistory(env, replicaKey, replica));
    minimum = minimum === null ? height : Math.min(minimum, height);
  }
  return minimum;
};
