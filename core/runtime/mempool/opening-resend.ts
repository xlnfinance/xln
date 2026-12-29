/**
 * Sends an unanswered Account opening again while both sides stay online.
 *
 * A peer refuses an opening that it cannot check yet, for example from a registered Entity whose registration it has
 * not read from the chain. It never says so, and no reconnect follows, so the Account would stay unopened for ever.
 *
 * INVARIANTS:
 * - Only the first frame of an Account: nothing is committed in it, and the peer answers a repeat with the same ACK.
 * - The signed bytes never change. The marker is an ordinary committed input, so replay needs no clock.
 * - Only the Runtime loop calls this, between frames. A frame candidate, which may roll back, never moves the timing.
 * - The timing lives in this process. A restart starts it anew; an absent peer is served by the readiness edge.
 * - One signed opening is repeated a bounded number of times while its peer stays reachable, each pause twice the last.
 */
import { compareStableText } from '../../protocol/serialization';
import { getWallClockMs } from '../../support/time';
import { isCrossJOpeningAccountTx } from '../../account/consensus/dispute/deadline-policy';
import { openAccountProposal } from '../../account/consensus/dispute/policy';
import { accountInputProposal } from '../../account/consensus/flush';
import { ACCOUNT_WORK_PENDING } from '../../entity/account/account-work-flags';
import { MAX_PROPOSE_ACCOUNTS_NOW_COUNTERPARTIES } from '../../entity/consensus/account/propose-accounts-now-validation';
import { getNextAuthority } from '../../entity/consensus/authority/board-activation';
import { isReplicaProposalLeader } from '../../entity/consensus/leader';
import type { EntityInput, EntityReplica } from '../../entity/types';
import { canDeliverCommittedOutput } from '../delivery/readiness';
import { silentEntityIds } from '../replica/lifecycle';
import type { RuntimeReplica } from '../types';
import {
  acceptsPeerReadyWork, alreadyQueuedCounterparties, enqueueLocalMarkers, proposeAccountsNowInput,
} from './propose-accounts-now';

type OpeningResends = NonNullable<NonNullable<RuntimeReplica['infrastructure']>['openingResends']>;
type Waits = NonNullable<ReturnType<OpeningResends['tracks']['get']>>['waits'];

/** Just above one idle poll of a chain watcher (`J_WATCHER_POLL_INTERVAL_MS`). */
export const OPENING_RESEND_FIRST_MS = 6_000;
export const MAX_OPENING_RESENDS = 8;
/** A busy loop turns many times a second. It looks for openings at most this often. */
const LOOK_INTERVAL_MS = 1_000;
/** Their profiles go to the relay together. It drops a session after 1,000 in one message or 10,000 in a minute. */
const MAX_ENTITIES_PER_LOOK = 100;

const pauseAfter = (attempts: number): number => OPENING_RESEND_FIRST_MS * 2 ** attempts;

/** The signature of the opening that waits for this peer. The legs of a swap between networks recover as a pair. */
const unansweredOpening = ({ state }: EntityReplica, counterpartyId: string): string | undefined => {
  const account = state.accounts.get(counterpartyId);
  if (!account || account.currentHeight !== 0) return undefined;
  const input = openAccountProposal(account);
  const proposal = input && accountInputProposal(input);
  return proposal && !proposal.frame.accountTxs.some(isCrossJOpeningAccountTx) ? proposal.frameHanko : undefined;
};

/** Reads the Accounts of a replica once per frame of it. */
const waitsOf = ({ tracks }: OpeningResends, key: string, replica: EntityReplica): Waits => {
  const frameHash = replica.state.prevFrameHash;
  const track = tracks.get(key);
  if (track && track.frameHash === frameHash) return track.waits;
  const waits: Waits = new Map();
  for (const counterpartyId of replica.state.accounts.workKeys(ACCOUNT_WORK_PENDING)) {
    const frameHanko = unansweredOpening(replica, counterpartyId);
    if (frameHanko === undefined) continue;
    const known = track?.waits.get(counterpartyId);
    waits.set(counterpartyId, known?.frameHanko === frameHanko ? known : { frameHanko, attempts: 0, dueAt: null });
  }
  tracks.set(key, { frameHash, waits });
  return waits;
};

const reachablePeer = ({ infrastructure }: RuntimeReplica, counterpartyId: string): string | null => {
  const route = infrastructure?.verifiedProfileRoutes?.get(counterpartyId.toLowerCase());
  return infrastructure && route && canDeliverCommittedOutput(infrastructure, route.runtimeId) ? route.runtimeId : null;
};

/** Only the seat that leads the next frame, and only when no frame or marker of this board is still open. */
const canPropose = (env: RuntimeReplica, silent: ReadonlySet<string>, replica: EntityReplica): boolean => {
  if (replica.proposal || replica.lockedFrame || silent.has(replica.entityId.toLowerCase())) return false;
  if (replica.mempool.some(tx => tx.type === 'proposeAccountsNow')) return false;
  const authority = getNextAuthority(env, replica);
  return !authority.stalled && isReplicaProposalLeader(authority.replica);
};

type ReadyReplica = Readonly<{ key: string; replica: EntityReplica; waits: Waits }>;

/** Every replica that may send an opening again, with the time of each reachable peer set. */
const armOpenings = (env: RuntimeReplica, resends: OpeningResends, now: number): ReadyReplica[] => {
  const { tracks } = resends;
  for (const key of tracks.keys()) if (!env.state.eReplicas.has(key)) tracks.delete(key);
  const silent = silentEntityIds(env);
  const ready: ReadyReplica[] = [];
  for (const [key, replica] of env.state.eReplicas) {
    const waits = waitsOf(resends, key, replica);
    if (waits.size === 0 || !canPropose(env, silent, replica)) continue;
    for (const [counterpartyId, wait] of waits) {
      if (reachablePeer(env, counterpartyId) === null) {
        // The readiness edge sends the opening when this peer returns, and the pauses begin anew after it.
        wait.attempts = 0;
        wait.dueAt = null;
      } else if (wait.attempts < MAX_OPENING_RESENDS) wait.dueAt ??= now + pauseAfter(wait.attempts);
    }
    ready.push({ key, replica, waits });
  }
  return ready;
};

const openResends = (env: RuntimeReplica): OpeningResends | null => {
  const { infrastructure } = env;
  if (env.scenarioMode || !infrastructure || infrastructure.entityInputsReady === false || !acceptsPeerReadyWork(env)) return null;
  return infrastructure.openingResends ??= { lookedAt: 0, tracks: new Map() };
};

/** When the sleeping loop has to look again. Never before the end of the look interval, so it cannot spin. */
export const getNextOpeningResendAt = (env: RuntimeReplica, now = getWallClockMs()): number | null => {
  const resends = openResends(env);
  if (!resends) return null;
  let next = Infinity;
  for (const { waits } of armOpenings(env, resends, now)) {
    for (const { dueAt } of waits.values()) next = Math.min(next, dueAt ?? Infinity);
  }
  return next === Infinity ? null : Math.max(next, resends.lookedAt + LOOK_INTERVAL_MS);
};

/** A loop that was told to stop while the profiles went out takes no new input, and it does not open the timing again. */
const sendAgain = async (
  env: RuntimeReplica, isRunning: () => boolean, profiles: { entityId: string; runtimeId: string }[], inputs: EntityInput[],
): Promise<void> => {
  await env.infrastructure?.p2p?.republishProfiles(profiles);
  if (isRunning() && openResends(env)) enqueueLocalMarkers(env, inputs);
};

/**
 * One marker per replica for all its openings that are due. The profile of the sender goes first: the peer may have
 * refused it for the same reason, and it needs the route for later messages. Null when nothing is due, so that an
 * ordinary turn of the loop does not wait.
 */
export const resendDueOpenings = (
  env: RuntimeReplica, isRunning: () => boolean, now = getWallClockMs(),
): Promise<void> | null => {
  const resends = openResends(env);
  if (!resends || (now >= resends.lookedAt && now - resends.lookedAt < LOOK_INTERVAL_MS)) return null;
  resends.lookedAt = now;
  const inputs: EntityInput[] = [];
  const profiles: { entityId: string; runtimeId: string }[] = [];
  const queued = alreadyQueuedCounterparties(env);
  for (const { key, replica, waits } of armOpenings(env, resends, now)) {
    if (inputs.length === MAX_ENTITIES_PER_LOOK) break;
    const covered = queued.get(`${replica.entityId.toLowerCase()}:${replica.signerId.toLowerCase()}`);
    const due = [...waits].filter(([counterpartyId, { dueAt }]) =>
      dueAt !== null && dueAt <= now && !covered?.has(counterpartyId.toLowerCase()));
    if (due.some(([counterpartyId, { frameHanko }]) => unansweredOpening(replica, counterpartyId) !== frameHanko)) {
      resends.tracks.delete(key);
      continue;
    }
    if (due.length === 0) continue;
    const sent = due.sort(([left], [right]) => compareStableText(left, right)).slice(0, MAX_PROPOSE_ACCOUNTS_NOW_COUNTERPARTIES);
    for (const [counterpartyId, wait] of sent) {
      wait.attempts += 1;
      wait.dueAt = wait.attempts < MAX_OPENING_RESENDS ? now + pauseAfter(wait.attempts) : null;
      const runtimeId = reachablePeer(env, counterpartyId);
      if (runtimeId) profiles.push({ entityId: replica.entityId, runtimeId });
    }
    inputs.push(proposeAccountsNowInput(replica, sent.map(([counterpartyId]) => counterpartyId)));
  }
  return inputs.length === 0 ? null : sendAgain(env, isRunning, profiles, inputs);
};
