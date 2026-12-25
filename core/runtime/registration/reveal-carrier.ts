import { ethers } from 'ethers';
import { Depository__factory } from '../../../jurisdictions/typechain-types/index.ts';
import { getLocalSignerPrivateKey, getSignerPrivateKey } from '../../account/crypto';
import { isCrossJurisdictionTerminalStatus } from '../../extensions/cross-j';
import { crossJCarryAfter, crossJPullWindowEnd } from '../../extensions/cross-j/deadlines';
import type { EntityReplica, EntityState } from '../../entity/types';
import type { JAdapter } from '../../jurisdiction/adapter/types';
import type { JTx } from '../../types/jurisdiction-runtime';
import {
  extractCanonicalDepositoryEventArgs,
  parseKnownDepositoryLog,
} from '../../jurisdiction/machine/events/depository-event-codec';
import { normalizeJurisdictionEvent } from '../../jurisdiction/machine/events/event-normalization';
import { getJurisdictionStackId } from '../../jurisdiction/machine/jurisdiction-stack';
import { encodeHashLadderPartialBinary, HASHLADDER_MAX_FILL_RATIO, verifyHashLadderBinary } from '../../protocol/htlc/hash-ladder';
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
 * and delays only that swap and the end of its own dispute: an empty Target slot pays nothing, so this Runtime sends
 * no such end before the look says that nothing is left to copy (`findAwaitedReveal`).
 */
export type RevealCarrier = {
  timer?: ReturnType<typeof setInterval> | undefined;
  /** When a slot may be looked at again, by its key. */
  pauses: Map<string, number>;
  /** The pairs of chains it works on now. */
  busy: Set<string>;
  /** Why the last attempt for a slot failed, by its key. The person has to act on it, and only this process knows it. */
  failures: Map<string, string>;
  /** The slots of which the last look says that nothing is left to copy. A new process has to look first. */
  settled: Set<string>;
};

const SCAN_MS = 5_000;
const RETRY_MS = 30_000;
const REVEALED = 'HashLadderRevealRegistered';
const DEPOSITORY = Depository__factory.createInterface();

const carrierLog = createStructuredLogger('runtime.reveal-carrier');

const carrierOf = (env: RuntimeReplica): RevealCarrier =>
  (ensureRuntimeInfrastructure(env).revealCarrier ??= { pauses: new Map(), busy: new Set(), failures: new Map(), settled: new Set() });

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

type OpenClaim = { route: CrossJurisdictionSwapRoute; targetPull: CrossJurisdictionPullLeg; start: number };

/**
 * Every open swap that pays this Entity in a Target dispute. The hub pays there, so it has none: if the payer waited for
 * a copy too, a user who never copies would keep its dispute open for ever.
 */
const listOpenClaims = ({ entityId, state }: EntityReplica): OpenClaim[] =>
  [...state.crossJurisdictionSwaps?.values() ?? []].flatMap(route => {
    const { target, targetPull, status } = route;
    if (
      !targetPull
      || isCrossJurisdictionTerminalStatus(status)
      || target.counterpartyEntityId.toLowerCase() !== entityId.toLowerCase()
    ) return [];
    const start = state.accounts.get(target.entityId.toLowerCase())?.activeDispute?.disputeStartTimestamp;
    return start ? [{ route, targetPull, start }] : [];
  });

/** The claims whose Source ratio is final. Two routes with one slot are one entry. */
const listDueSlots = (env: RuntimeReplica, nowSeconds: number): ReadonlyMap<string, DueSlot> => {
  const due = new Map<string, DueSlot>();
  for (const replica of env.state.eReplicas.values()) {
    if (getLocalSignerPrivateKey(env, replica.signerId) === null) continue;
    for (const { route: { source, target }, targetPull, start } of listOpenClaims(replica)) {
      if (nowSeconds <= crossJCarryAfter(start)) continue;
      const slot = {
        fullHash: targetPull.fullHash,
        partialRoot: targetPull.partialRoot,
        ladderHash: ladderHashForPull(targetPull),
        source: source.jurisdiction.toLowerCase(),
        target: target.jurisdiction.toLowerCase(),
        signerId: replica.signerId,
      };
      due.set(slotKey({ source, target }, targetPull), slot);
    }
  }
  return due;
};

/**
 * The swap that holds this batch back: the batch ends its Target dispute, and what the swap pays there does not stand
 * in a final block yet. A body without clauses reads no slot. The time is not asked, because the contract refuses an
 * earlier end by itself. A slot only rises (HashLadderRegistry.sol), so what was settled once stays enough until the
 * batch is mined.
 *
 * No key is asked for either. A signer on another machine is protected there: only the machine with the key sends this
 * batch, and it runs this check and the carrier. One that would send it without the key waits, because it cannot copy.
 */
export const findAwaitedReveal = (env: RuntimeReplica, tx: JTx): CrossJurisdictionSwapRoute | undefined => {
  if (tx.type !== 'batch') return undefined;
  const ended = new Set(tx.data.batch.disputeFinalizations
    .filter(({ finalProofbody }) => finalProofbody.transformers.length > 0)
    .map(({ counterentity }) => counterentity.toLowerCase()));
  if (ended.size === 0) return undefined;
  const settled = env.infrastructure?.revealCarrier?.settled;
  return [...env.state.eReplicas.values()]
    .filter(({ entityId }) => entityId.toLowerCase() === tx.entityId.toLowerCase())
    .flatMap(listOpenClaims)
    .find(({ route, targetPull }) =>
      ended.has(route.target.entityId.toLowerCase()) && !settled?.has(slotKey(route, targetPull)))?.route;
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
  { addresses, provider }: JAdapter,
  ladderHash: string,
  block: number,
): Promise<CrossJurisdictionRevealWitness> => {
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

const readRevealBlock = async ({ depository }: JAdapter, ladderHash: string): Promise<number> =>
  Number(await depository.hashLadderRevealBlock(ladderHash));

/**
 * Whether the slot has this ratio in a block that stays, by the finality of the watcher. A TRON node answers a call from
 * its pending state, and a pending reveal can still expire, so the event in the final block decides.
 */
const isRatioFinal = async (adapter: JAdapter, ladderHash: string, ratio: number): Promise<boolean> => {
  if (!adapter.getCurrentBlockNumber || !adapter.getFinalityDepth) throw new Error('REVEAL_CARRIER_FINALITY_UNKNOWN');
  const block = await readRevealBlock(adapter, ladderHash);
  if (block > await adapter.getCurrentBlockNumber() - adapter.getFinalityDepth()) return false;
  return (await readHighestReveal(adapter, ladderHash, block)).fillRatio >= ratio;
};

class RefusedReveal extends Error {}

/** The registry of every chain runs this check and has no other reason to refuse, so a proof that fails here never lands. */
const assertRevealOpens = (pull: Pick<DueSlot, 'fullHash' | 'partialRoot'>, witness: CrossJurisdictionRevealWitness): void => {
  const { fillRatio, fullSecret, reveals } = witness;
  try {
    verifyHashLadderBinary(pull, fillRatio === HASHLADDER_MAX_FILL_RATIO
      ? fullSecret : encodeHashLadderPartialBinary(fillRatio, reveals));
  } catch (error) {
    throw new RefusedReveal(`CROSS_J_REVEAL_REFUSED:${error instanceof Error ? error.message : String(error)}`);
  }
};

/**
 * Whether nothing is left to copy. The two slots are the whole evidence, so a restart or a chain reorganization needs
 * no bookkeeping.
 */
const carry = async (env: RuntimeReplica, slot: DueSlot): Promise<boolean> => {
  const { fullHash, partialRoot, ladderHash, signerId } = slot;
  const source = requireLiveStack(env, slot.source);
  const target = requireLiveStack(env, slot.target);
  const ratio = await readRatio(source, ladderHash);
  if (ratio === 0) return true;
  if (ratio <= await readRatio(target, ladderHash)) return isRatioFinal(target, ladderHash, ratio);
  const witness = await readHighestReveal(source, ladderHash, await readRevealBlock(source, ladderHash));
  assertRevealOpens(slot, witness);
  const txHash = await target.registerHashLadderReveal(
    getSignerPrivateKey(env, signerId), { fullHash, partialRoot, witness },
  );
  carrierLog.info('sent', { ladderHash, target: slot.target, fillRatio: witness.fillRatio, txHash });
  return false;
};

/**
 * One pass. Slots between the same two chains go one after another, and other pairs go side by side: a chain that does
 * not answer holds up only its own swaps, and a batch that the same signer has to send waits for one reveal, not for a
 * whole row of them.
 */
export const carryDueReveals = async (env: RuntimeReplica, now = getWallClockMs()): Promise<void> => {
  const { pauses, busy, failures, settled } = carrierOf(env);
  for (const [key, until] of pauses) if (until <= now) pauses.delete(key);
  const due = listDueSlots(env, unixMsToUnixSFloor(toUnixMs(now)));
  for (const key of failures.keys()) if (!due.has(key)) failures.delete(key);
  for (const key of settled) if (!due.has(key)) settled.delete(key);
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
        if (await carry(env, slot)) settled.add(key);
        else settled.delete(key);
        failures.delete(key);
      } catch (error) {
        // What no chain takes can never be copied, so it does not hold the other swaps of the dispute. The person sees why.
        if (error instanceof RefusedReveal) settled.add(key);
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
