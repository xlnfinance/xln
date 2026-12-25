import type { EntityReplica } from '../../../../entity/types';
import type { RuntimeReplica } from '../../../../runtime/types';
import { getJScanHistory } from '../../../../runtime/mempool/j-scan-carry';
import type { JReplica } from '../../../../types/jurisdiction-runtime';
import { getValidatorJContiguousThroughHeight } from '../../../machine/local-history';

const normalizedLabel = (value: unknown): string =>
  String(value || '').trim().toLowerCase();

const depositoryOf = (replica: JReplica | null | undefined): string =>
  normalizedLabel(replica?.contracts?.depository);

const entityProviderOf = (replica: JReplica | null | undefined): string =>
  normalizedLabel(replica?.contracts?.entityProvider);

export const watcherChainIdOf = (
  replica: JReplica | null | undefined,
): number | null => {
  const chainId = Number(replica?.chainId);
  return Number.isFinite(chainId) && chainId > 0 ? Math.floor(chainId) : null;
};

export const findWatcherJurisdictionReplica = (
  env: RuntimeReplica,
  depositoryAddress?: string,
  chainId?: number,
): JReplica | null => {
  const replicas = [...(env.state.jReplicas?.values() || [])];
  if (replicas.length === 0) return null;

  const depository = normalizedLabel(depositoryAddress);
  const normalizedChainId =
    Number.isFinite(chainId) && Number(chainId) > 0
      ? Math.floor(Number(chainId))
      : null;
  if (depository || normalizedChainId !== null) {
    const addressMatches = replicas.filter(replica =>
      !depository || depositoryOf(replica) === depository);
    const exact = normalizedChainId === null
      ? addressMatches
      : addressMatches.filter(replica => watcherChainIdOf(replica) === normalizedChainId);
    if (exact.length === 1) return exact[0]!;
    if (exact.length > 1) {
      throw new Error(
        `J_WATCHER_JURISDICTION_AMBIGUOUS:${normalizedChainId ?? 'any'}:${depository || 'any'}`,
      );
    }

    return null;
  }

  const active = env.activeJurisdiction
    ? env.state.jReplicas?.get(env.activeJurisdiction)
    : undefined;
  return active ?? replicas[0] ?? null;
};

export const requireWatcherJurisdictionReplica = (
  env: RuntimeReplica,
  depositoryAddress: string | undefined,
  chainId: number | undefined,
  context: string,
): JReplica => {
  const replica = findWatcherJurisdictionReplica(env, depositoryAddress, chainId);
  if (replica) return replica;
  const available = [...(env.state.jReplicas?.values() || [])]
    .map(candidate => {
      const address = normalizedLabel(candidate.contracts?.depository);
      return `${candidate.name || 'unnamed'}/${String(candidate.chainId ?? 'missing')}/${address || 'missing'}`;
    })
    .join(',');
  throw new Error(
    `J_WATCHER_JURISDICTION_NOT_FOUND:${context}` +
    `:chain=${String(chainId ?? 'any')}` +
    `:depository=${normalizedLabel(depositoryAddress) || 'any'}` +
    `:available=${available || 'none'}`,
  );
};
// A handover vote can need the incoming board's common heights before
// that board is active. This only requests evidence, never voting rights.
export const needsSigningBoundaries = (replica: EntityReplica): boolean =>
  replica.state.config.validators.length > 1 ||
  // The canonical restore projection omits the volatile mempool.
  (replica.mempool ?? []).some(tx => tx.type === 'boardHandover' && tx.data.board.validators.length > 1);

const isCurrentBoardWatcherReplica = (
  replica: Pick<EntityReplica, 'signerId' | 'state'>,
): boolean => {
  const signerId = normalizedLabel(replica.signerId);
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
  replica: Pick<EntityReplica, 'signerId' | 'state'>,
  watcher: JReplica,
): boolean => {
  // A retired or observer replica may retain the complete Entity state for
  // audit/synchronization, but it no longer votes on future jurisdiction
  // prefixes and must not hold the shared watcher cursor behind the new board.
  if (!isCurrentBoardWatcherReplica(replica)) return false;
  const jurisdiction = replica.state?.config?.jurisdiction;
  if (!jurisdiction) return (env.state.jReplicas?.size ?? 0) <= 1;

  const watcherChainId = watcherChainIdOf(watcher);
  const entityChainId = Number(jurisdiction.chainId);
  const chainMatches =
    !watcherChainId ||
    !Number.isFinite(entityChainId) ||
    watcherChainId === Math.floor(entityChainId);
  if (!chainMatches) return false;

  const watcherProvider = entityProviderOf(watcher);
  const entityProvider = normalizedLabel(jurisdiction.entityProviderAddress);
  if (
    (watcherProvider || entityProvider) &&
    (!watcherProvider || !entityProvider || watcherProvider !== entityProvider)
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
    if (!isCurrentBoardWatcherReplica(replica)) continue;
    if (watcher && !isEntityReplicaRelevantToWatcher(env, replica, watcher)) continue;
    const height = Number(replica.state?.lastFinalizedJHeight ?? 0);
    if (!Number.isFinite(height) || height < 0) continue;
    minimum = minimum === null ? Math.floor(height) : Math.min(minimum, Math.floor(height));
  }
  return minimum;
};

export const getMinimumScannedSignerJHeight = (
  env: RuntimeReplica,
  watcher?: JReplica,
): number | null => {
  let minimum: number | null = null;
  for (const [replicaKey, replica] of env.state.eReplicas) {
    if (!isCurrentBoardWatcherReplica(replica)) continue;
    if (watcher && !isEntityReplicaRelevantToWatcher(env, replica, watcher)) continue;
    const history = getJScanHistory(env, replicaKey, replica);
    const height = Number(
      history
        ? getValidatorJContiguousThroughHeight(replica.state, history)
        : replica.state?.lastFinalizedJHeight ?? 0,
    );
    if (!Number.isSafeInteger(height) || height < 0) {
      throw new Error(`J_WATCHER_LOCAL_SCAN_HEIGHT_INVALID:${String(height)}`);
    }
    minimum = minimum === null ? height : Math.min(minimum, height);
  }
  return minimum;
};
