/**
 * The seats of a shared board live on devices that come and go, and a relay loses what it
 * cannot deliver. When another seat's Runtime becomes reachable, every replica that shares a
 * board with it sends what it still holds and asks for the same in return. The order is an
 * ordinary committed input, so a restart replays it, and nothing here is durable state.
 */
import type { EntityInput } from '../../../entity/types';
import type { RuntimeReplica } from '../../types';
import { normalizeRuntimeId } from '../../../protocol/identity/runtime-id';
import { remoteBoardSeats, resolveBoardSeatRuntimeId } from './board-seat';
import { acceptsPeerReadyWork, enqueueLocalMarkers } from '../../mempool/propose-accounts-now';

export const boardSyncInput = (entityId: string, signerId: string, seat: string): EntityInput =>
  ({ entityId, signerId, bftMessage: { kind: 'sync', signerId: seat, ask: true } });

const isQueued = (env: RuntimeReplica, { entityId, signerId }: EntityInput, seat: string): boolean =>
  (env.runtimeMempool?.entityInputs ?? []).some(input =>
    input.entityId === entityId && input.signerId === signerId &&
    input.bftMessage?.kind === 'sync' && input.bftMessage.ask && input.bftMessage.signerId === seat);

export const enqueuePeerReadyBoardSync = (env: RuntimeReplica, peerRuntimeId: string, ready: boolean): void => {
  if (!ready || !acceptsPeerReadyWork(env)) return;
  const peer = normalizeRuntimeId(peerRuntimeId);
  const inputs = [...env.state.eReplicas.values()].flatMap(replica =>
    remoteBoardSeats(env, replica)
      .filter(seat => resolveBoardSeatRuntimeId(env, seat) === peer)
      .filter(seat => !isQueued(env, replica, seat))
      .map(seat => boardSyncInput(replica.entityId, replica.signerId, seat)));
  if (inputs.length > 0) enqueueLocalMarkers(env, inputs);
};
