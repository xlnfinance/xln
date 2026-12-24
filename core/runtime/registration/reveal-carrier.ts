import { ethers } from 'ethers';
import { Depository__factory } from '../../../jurisdictions/typechain-types/index.ts';
import { getLocalSignerPrivateKey, getSignerPrivateKey } from '../../account/crypto';
import { isCrossJurisdictionTerminalStatus } from '../../extensions/cross-j';
import { crossJCarryAfter, crossJPullWindowEnd } from '../../extensions/cross-j/deadlines';
import type { EntityState } from '../../entity/types';
import type { JAdapter } from '../../jurisdiction/adapter/types';
import {
  extractCanonicalDepositoryEventArgs,
  parseKnownDepositoryLog,
} from '../../jurisdiction/machine/events/depository-event-codec';
import { normalizeJurisdictionEvent } from '../../jurisdiction/machine/events/event-normalization';
import { getJurisdictionStackId } from '../../jurisdiction/machine/jurisdiction-stack';
import { ladderHashForPull } from '../../protocol/htlc/registry-slot';
import { toUnixMs, toUnixS, unixMsToUnixSFloor, unixSToUnixMs, type UnixMs } from '../../protocol/units';
import { createStructuredLogger } from '../../support/logger';
import { getWallClockMs } from '../../support/time';
import type { CrossJurisdictionPullLeg, CrossJurisdictionRevealWitness, CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';
import { truncateSubmitFailureMessage } from '../command/submit-identity';
import { ensureRuntimeInfrastructure } from '../envelope/replica-envelope';
import { getLiveJAdapterEntries } from '../j-submit/live-jadapters';
import type { RuntimeReplica } from '../types';

/**
 * Copies the final Source ratio of a disputed cross-chain swap to the Target registry, for the Entities this Runtime
 * holds the keys of. The user must be online for it. No watchtower does it instead (see extensions/cross-j/deadlines.ts).
 *
 * It is no part of any transition. The committed Target dispute says when to look and the two registry slots say what
 * is left to do, so nothing goes through a frame or the WAL and a restart loses nothing. A failure belongs to one swap
 * and only delays it.
 */
export type RevealCarrier = {
  timer?: ReturnType<typeof setInterval> | undefined;
  /** When a slot may be looked at again, by its key. */
  pauses: Map<string, number>;
  /** The pairs of chains it works on now. */
  busy: Set<string>;
  /** Why the last attempt for a slot failed, by its key. The person has to act on it, and only this process knows it. */
  failures: Map<string, string>;
};

const SCAN_MS = 5_000;
const RETRY_MS = 30_000;
const REVEALED = 'HashLadderRevealRegistered';
const DEPOSITORY = Depository__factory.createInterface();

const carrierLog = createStructuredLogger('runtime.reveal-carrier');

const carrierOf = (env: RuntimeReplica): RevealCarrier =>
  (ensureRuntimeInfrastructure(env).revealCarrier ??= { pauses: new Map(), busy: new Set(), failures: new Map() });

type DueSlot = Readonly<{
  fullHash: string;
  partialRoot: string;
  ladderHash: string;
  source: string;
  target: string;
  signerId: string;
}>;

const slotKey = (
  { source, target }: Pick<CrossJurisdictionSwapRoute, 'source' | 'target'>,
  pull: CrossJurisdictionPullLeg,
): string => [ladderHashForPull(pull), source.jurisdiction.toLowerCase(), target.jurisdiction.toLowerCase()].join('|');

/**
 * Every open swap that pays a local Entity in a Target dispute, once its Source ratio is final. Two routes with one
 * slot are one entry.
 */
const listDueSlots = (env: RuntimeReplica, nowSeconds: number): ReadonlyMap<string, DueSlot> => {
  const due = new Map<string, DueSlot>();
  for (const { entityId, signerId, state } of env.state.eReplicas.values()) {
    if (!state.crossJurisdictionSwaps || getLocalSignerPrivateKey(env, signerId) === null) continue;
    for (const { source, target, targetPull, status } of state.crossJurisdictionSwaps.values()) {
      if (
        !targetPull
        || isCrossJurisdictionTerminalStatus(status)
        || target.counterpartyEntityId.toLowerCase() !== entityId.toLowerCase()
      ) continue;
      const start = state.accounts.get(target.entityId.toLowerCase())?.activeDispute?.disputeStartTimestamp;
      if (!start || nowSeconds <= crossJCarryAfter(start)) continue;
      const slot = {
        fullHash: targetPull.fullHash,
        partialRoot: targetPull.partialRoot,
        ladderHash: ladderHashForPull(targetPull),
        source: source.jurisdiction.toLowerCase(),
        target: target.jurisdiction.toLowerCase(),
        signerId,
      };
      due.set(slotKey({ source, target }, targetPull), slot);
    }
  }
  return due;
};

/** A reveal that did not reach the Target registry yet, and until when it still counts there. */
export type FailedReveal = { orderId: string; message: string; deadline: UnixMs };

export const listFailedReveals = (
  env: RuntimeReplica,
  { entityId, accounts, crossJurisdictionSwaps }: EntityState,
): FailedReveal[] => {
  const failures = env.infrastructure?.revealCarrier?.failures;
  if (!failures?.size) return [];
  return [...crossJurisdictionSwaps?.values() ?? []].flatMap(({ orderId, source, target, targetPull }) => {
    if (!targetPull || target.counterpartyEntityId.toLowerCase() !== entityId.toLowerCase()) return [];
    const message = failures.get(slotKey({ source, target }, targetPull));
    const start = accounts.get(target.entityId.toLowerCase())?.activeDispute?.disputeStartTimestamp;
    if (message === undefined || !start) return [];
    return [{ orderId, message, deadline: unixSToUnixMs(toUnixS(crossJPullWindowEnd(false, start))) }];
  });
};

const requireLiveStack = (env: RuntimeReplica, stackId: string): JAdapter => {
  const live = getLiveJAdapterEntries(env).find(({ adapter: { chainId, addresses } }) =>
    getJurisdictionStackId({ chainId, depositoryAddress: addresses.depository }) === stackId);
  if (!live) throw new Error(`REVEAL_CARRIER_CHAIN_NOT_CONNECTED:${stackId}`);
  return live.adapter;
};

const readRatio = async ({ depository }: JAdapter, ladderHash: string): Promise<number> =>
  Number(await depository.hashLadderReveals(ladderHash, ethers.MaxUint256));

/** The slot keeps a ratio, and the event in the block that raised it keeps the witness. */
const readHighestReveal = async (
  { addresses, depository, provider }: JAdapter,
  ladderHash: string,
): Promise<CrossJurisdictionRevealWitness> => {
  const block = Number(await depository.hashLadderRevealBlock(ladderHash));
  const topics = DEPOSITORY.encodeFilterTopics(REVEALED, [ladderHash]);
  let highest: CrossJurisdictionRevealWitness | undefined;
  for (const log of await provider.getLogs({ address: addresses.depository, topics, fromBlock: block, toBlock: block })) {
    const parsed = parseKnownDepositoryLog(log);
    const event = parsed && normalizeJurisdictionEvent({
      type: parsed.name, data: extractCanonicalDepositoryEventArgs(parsed),
    });
    if (event?.type !== REVEALED || event.data.fillRatio <= (highest?.fillRatio ?? 0)) continue;
    const { fillRatio, fullSecret, reveals } = event.data;
    highest = { fillRatio, fullSecret, reveals };
  }
  if (!highest) throw new Error(`CROSS_J_REVEAL_EVENT_NOT_FOUND:${ladderHash}:block=${block}`);
  return highest;
};

/** The two slots are the whole evidence, so a restart or a chain reorganization needs no bookkeeping. */
const carry = async (env: RuntimeReplica, slot: DueSlot): Promise<void> => {
  const { fullHash, partialRoot, ladderHash, signerId } = slot;
  const source = requireLiveStack(env, slot.source);
  const target = requireLiveStack(env, slot.target);
  if (await readRatio(source, ladderHash) <= await readRatio(target, ladderHash)) return;
  const witness = await readHighestReveal(source, ladderHash);
  const txHash = await target.registerHashLadderReveal(
    getSignerPrivateKey(env, signerId), { fullHash, partialRoot, witness },
  );
  carrierLog.info('sent', { ladderHash, target: slot.target, fillRatio: witness.fillRatio, txHash });
};

/**
 * One pass. Slots between the same two chains go one after another, and other pairs go side by side: a chain that does
 * not answer holds up only its own swaps, and a batch that the same signer has to send waits for one reveal, not for a
 * whole row of them.
 */
export const carryDueReveals = async (env: RuntimeReplica, now = getWallClockMs()): Promise<void> => {
  const { pauses, busy, failures } = carrierOf(env);
  for (const [key, until] of pauses) if (until <= now) pauses.delete(key);
  const due = listDueSlots(env, unixMsToUnixSFloor(toUnixMs(now)));
  for (const key of failures.keys()) if (!due.has(key)) failures.delete(key);
  const rows = new Map<string, [string, DueSlot][]>();
  for (const [key, slot] of due) {
    const pair = `${slot.source}|${slot.target}`;
    if (pauses.has(key) || busy.has(pair)) continue;
    const row = rows.get(pair) ?? [];
    row.push([key, slot]);
    rows.set(pair, row);
  }
  await Promise.all([...rows].map(async ([pair, row]) => {
    busy.add(pair);
    for (const [key, slot] of row) {
      pauses.set(key, now + RETRY_MS);
      try {
        await carry(env, slot);
        failures.delete(key);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failures.set(key, truncateSubmitFailureMessage(message));
        carrierLog.warn('retry_later', { slot: key, error: message });
      }
    }
    busy.delete(pair);
  }));
};

export const startRevealCarrier = (env: RuntimeReplica): void => {
  const carrier = carrierOf(env);
  if (carrier.timer !== undefined) return;
  const pass = (): void => void carryDueReveals(env).catch(error => {
    carrierLog.error('pass_failed', { error: error instanceof Error ? error.message : String(error) });
  });
  carrier.timer = setInterval(pass, SCAN_MS);
  pass();
};

/** An attempt that already left is not waited for: its transaction needs no Runtime, and the next one reads the slot. */
export const stopRevealCarrier = (env: RuntimeReplica): void => {
  const carrier = env.infrastructure?.revealCarrier;
  clearInterval(carrier?.timer);
  if (carrier) carrier.timer = undefined;
};
