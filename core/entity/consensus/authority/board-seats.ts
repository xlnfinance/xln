/**
 * Who may hold the full state of a company, as one replica sees it: the seats of the board that the chain names, and
 * the observers that its board named (`setObservers`). An observer follows every frame, so a future director already
 * holds everything on the day of his election, and no old device has to help him then.
 */
import type { EntityRuntimeContext } from '../../runtime-context';
import type { ConsensusConfig, EntityReplica } from '../../types';
import { normalizeEntityRef } from '../../../support/boundary-guards';
import { getObservedBoards, isOnLatestBoard } from './board-activation';

const names = ({ validators }: ConsensusConfig, signerId: string): boolean =>
  validators.some(seat => normalizeEntityRef(seat) === normalizeEntityRef(signerId));

const withoutSelf = ({ signerId }: EntityReplica, seats: readonly string[]): string[] => {
  const local = normalizeEntityRef(signerId);
  return [...new Set(seats.map(normalizeEntityRef))].filter(seat => seat !== local);
};

/**
 * Every other seat of the boards since the last frame of this replica. A held seat waits for these. An observer is not
 * one of them: a phone that only reads the company must not keep its board from signing.
 */
export const getOtherSeats = (env: EntityRuntimeContext, replica: EntityReplica): string[] =>
  withoutSelf(replica, [replica.state.config, ...getObservedBoards(env, replica)].flatMap(({ validators }) => validators));

/** Every other signer whose device may hold frames of this company. */
export const getOtherHolders = (env: EntityRuntimeContext, replica: EntityReplica): string[] =>
  withoutSelf(replica, [...getOtherSeats(env, replica), ...replica.state.observers ?? []]);

/** Invited, and without a frame yet: the board that this device starts from does not name it. */
export const waitsForFirstState = ({ memberSync, signerId, state }: EntityReplica): boolean =>
  memberSync !== undefined && state.height === 0 && !names(state.config, signerId);

/** Does this device only follow the company? It then takes no commands for it: those go to a member of the board. */
export const isObserver = (env: EntityRuntimeContext, replica: EntityReplica): boolean =>
  (waitsForFirstState(replica) || (replica.state.observers?.includes(normalizeEntityRef(replica.signerId)) ?? false)) &&
  ![replica.state.config, ...getObservedBoards(env, replica)].some(board => names(board, replica.signerId));

/**
 * May this signer get certified frames and the full state? Nothing is asked of the giver. Counterexample: the chain
 * replaced the whole board, and the devices of the new one are empty. Only a replaced seat can hand over the state.
 */
export const mayReceive = (env: EntityRuntimeContext, replica: EntityReplica, signerId: string): boolean =>
  isOnLatestBoard(env, replica, signerId) || (replica.state.observers?.includes(normalizeEntityRef(signerId)) ?? false);

/** How long an answer of an observer stays recent. */
const CONFIRMED_FOR_MS = 24 * 60 * 60 * 1_000;

/** The observers whose devices had the same state as this one within the last day. A wallet offers them for a new board. */
export const getConfirmedObservers = ({ confirmedObservers, state }: EntityReplica, now: number): string[] =>
  (state.observers ?? []).filter(signerId => (confirmedObservers?.get(signerId) ?? -Infinity) >= now - CONFIRMED_FOR_MS);
