import { calculateQuorumPower } from '../../../entity/consensus/config-validation';
import { getOtherHolders } from '../../../entity/consensus/authority/board-seats';
import { generateLazyEntityId } from '../../../entity/factory';
import { normalizeRuntimeId } from '../../../protocol/identity/runtime-id';
import type { EntityReplica } from '../../../entity/types';
import type { RuntimeReplica } from '../../types';

const normalize = (value: string): string => value.trim().toLowerCase();

/** The one-seat Entity that every wallet runs for its own signer. */
export const boardSeatEntityId = (signerId: string): string | null => {
  const seat = normalize(signerId);
  return /^0x[0-9a-f]{40}$/.test(seat) ? generateLazyEntityId([seat], 1n).toLowerCase() : null;
};

/**
 * The verified route of one seat. A shared Entity keeps a single route, so it can name one
 * device at most. Each wallet also publishes its one-seat Entity with a route signed by that
 * very seat, and this names the seat's Runtime for every board it sits on.
 */
export const resolveBoardSeatRoute = (env: RuntimeReplica, signerId: string) => {
  const seatEntityId = boardSeatEntityId(signerId);
  const route = seatEntityId ? env.infrastructure?.verifiedProfileRoutes?.get(seatEntityId) : undefined;
  return route && normalize(route.runtimeSignerId) === normalize(signerId) ? route : null;
};

export const resolveBoardSeatRuntimeId = (env: RuntimeReplica, signerId: string): string | null =>
  normalizeRuntimeId(resolveBoardSeatRoute(env, signerId)?.runtimeId ?? '') || null;

const isLocalSeat = (env: RuntimeReplica, entityId: string, signerId: string): boolean =>
  env.state.eReplicas.has(`${normalize(entityId)}:${normalize(signerId)}`);

/** Observers, and seats of this replica's board and of the boards that its watcher saw after it, on other devices. */
export const remoteBoardSeats = (env: RuntimeReplica, replica: EntityReplica): string[] =>
  getOtherHolders(env, replica).filter(signerId => !isLocalSeat(env, replica.entityId, signerId));

/** Profiles that route this replica's messages to the other devices that hold its Entity. */
export const remoteBoardSeatEntityIds = (env: RuntimeReplica, replica: EntityReplica): string[] =>
  remoteBoardSeats(env, replica).flatMap(signerId => boardSeatEntityId(signerId) ?? []);

/** A board that the seats of this Runtime cannot commit for: every frame waits for another device. */
export const needsRemoteBoardSeats = (env: RuntimeReplica, { entityId, state }: EntityReplica): boolean =>
  calculateQuorumPower(
    state.config,
    state.config.validators.filter(signerId => isLocalSeat(env, entityId, signerId)),
  ) < state.config.threshold;
