import { ethers } from 'ethers';
import { Depository__factory } from '../../../jurisdictions/typechain-types/index.ts';
import { getLocalSignerPrivateKey, getSignerPrivateKey } from '../../account/crypto';
import { isCrossJurisdictionTerminalStatus } from '../../extensions/cross-j';
import { crossJCarryAfter, crossJPullWindowEnd } from '../../extensions/cross-j/deadlines';
import type { EntityReplica, EntityState } from '../../entity/types';
import type { JAdapter } from '../../jurisdiction/adapter/types';
import type { EntityTx } from '../../types/entity-tx';
import type { JTx } from '../../types/jurisdiction-runtime';
import {
  extractCanonicalDepositoryEventArgs,
  parseKnownDepositoryLog,
} from '../../jurisdiction/machine/events/depository-event-codec';
import { normalizeJurisdictionEvent } from '../../jurisdiction/machine/events/event-normalization';
import { getJurisdictionConfigName } from '../../jurisdiction/machine/jurisdiction-runtime';
import { getJurisdictionStackId } from '../../jurisdiction/machine/jurisdiction-stack';
import { encodeHashLadderPartialBinary, HASHLADDER_MAX_FILL_RATIO, verifyHashLadderBinary } from '../../protocol/htlc/hash-ladder';
import { ladderHashForPull } from '../../protocol/htlc/registry-slot';
import { toUnixMs, toUnixS, unixMsToUnixSFloor, unixSToUnixMs, type UnixMs } from '../../protocol/units';
import { createStructuredLogger } from '../../support/logger';
import { getWallClockMs } from '../../support/time';
import type { CrossJurisdictionPullLeg, CrossJurisdictionRevealWitness, CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';
import { truncateSubmitFailureMessage } from '../command/submit-identity';
import { ensureRuntimeInfrastructure } from '../envelope/replica-envelope';
import { getLiveJAdapter, getLiveJAdapterEntries } from '../j-submit/live-jadapters';
import type { RuntimeReplica } from '../types';

/**
 * Copies the final Source ratio of a disputed cross-chain swap to the Target registry, for the Entities this Runtime
 * holds the keys of. The user must be online for it. No watchtower does it instead (see extensions/cross-j/deadlines.ts).
 *
 * It is no part of any transition. The committed Target dispute says when to look and the two registry slots say what
 * is left to do, so nothing goes through a frame or the WAL and a restart loses nothing.
 *
 * An empty Target slot pays nothing, so the end of a dispute waits for its swaps (`listHeldEnds`). INVARIANTS:
 * - "Settled" is a fact and never taken back. The Source chain has a final block after its window, so a later raise pays
 *   the hub nothing there (ClauseEvaluator.applyPull reads the slot at the end of the window). The copy is in a final
 *   Target block, and a slot never falls (HashLadderRegistry.registerReveal).
 * - The end is not asked for before that, so it enters no batch and holds nothing else. An Entity has one batch in
 *   flight, and an answer in another dispute has a deadline of its own.
 * - Only the side that is paid waits, and only with this dispute.
 * - A look needs no key. Only the copy does.
 */
export type RevealCarrier = {
  timer?: ReturnType<typeof setInterval> | undefined;
  /** When a slot may be looked at again, by its key. */
  pauses: Map<string, number>;
  /** The pairs of chains it works on now. */
  busy: Set<string>;
  /** Why the last attempt for a slot failed, by its key. The person has to act on it, and only this process knows it. */
  failures: Map<string, string>;
  /** The slots of which nothing is left to copy, for good. A new process has to look first. */
  settled: Set<string>;
};

const SCAN_MS = 5_000;
const RETRY_MS = 30_000;
/** On TRON a transaction is solid after about a minute, or it has expired. Before that the same copy is not paid for again. */
const SOLID_MS = 90_000;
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
  /** The last second in which the hub could raise its Source ratio. */
  sourceEnd: number;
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
    for (const { route: { source, target }, targetPull, start } of listOpenClaims(replica)) {
      const sourceEnd = crossJCarryAfter(start);
      if (nowSeconds <= sourceEnd) continue;
      const key = slotKey({ source, target }, targetPull);
      const slot = {
        fullHash: targetPull.fullHash,
        partialRoot: targetPull.partialRoot,
        ladderHash: ladderHashForPull(targetPull),
        source: source.jurisdiction.toLowerCase(),
        target: target.jurisdiction.toLowerCase(),
        signerId: replica.signerId,
        sourceEnd: Math.max(sourceEnd, due.get(key)?.sourceEnd ?? 0),
      };
      due.set(key, slot);
    }
  }
  return due;
};

const listAwaited = (env: RuntimeReplica, replica: EntityReplica): OpenClaim[] => {
  const settled = env.infrastructure?.revealCarrier?.settled;
  return listOpenClaims(replica).filter(({ route, targetPull }) => !settled?.has(slotKey(route, targetPull)));
};

/**
 * The dispute deadlines at which this Entity must not ask for the end yet. Before the Source window is over nothing is
 * held: the pulls keep their own clock, and a state without them may close at once. In the in-process chain of the
 * simulator nothing carries.
 */
export const listHeldEnds = (env: RuntimeReplica, replica: EntityReplica, nowMs: number): ReadonlySet<string> => {
  const now = unixMsToUnixSFloor(toUnixMs(nowMs));
  const awaited = listAwaited(env, replica).filter(({ start }) => now > crossJCarryAfter(start));
  const jurisdiction = getJurisdictionConfigName(replica.state.config.jurisdiction);
  if (awaited.length === 0 || !jurisdiction || getLiveJAdapter(env, jurisdiction)?.mode === 'browservm') return new Set();
  return new Set(awaited.map(({ route }) => `dispute-deadline:${route.target.entityId.toLowerCase()}`));
};

const awaitsOwnReveal = ({ orderId, source, target }: CrossJurisdictionSwapRoute): string =>
  `DISPUTE_FINALIZATION_AWAITING_OWN_REVEAL:${orderId}:hub=${target.entityId}:from=${source.jurisdiction}`;

/** The person who ends the dispute by hand learns here why it has to wait, before anything is queued. */
export const assertEndMayBeAsked = (
  env: RuntimeReplica, entityId: string, txs: readonly EntityTx[], nowMs = getWallClockMs(),
): void => {
  // On a board the person proposes it, and the others only approve what was final by then.
  const ends = txs.flatMap(tx => tx.type === 'propose' && tx.data.action.type === 'entity_transaction' ? tx.data.action.data.txs : [tx])
    .flatMap(tx => tx.type === 'disputeFinalize' ? [tx.data.counterpartyEntityId.toLowerCase()] : []);
  if (ends.length === 0) return;
  for (const replica of env.state.eReplicas.values()) {
    if (replica.entityId.toLowerCase() !== entityId.toLowerCase()) continue;
    const held = listHeldEnds(env, replica, nowMs);
    const hub = ends.find(end => held.has(`dispute-deadline:${end}`));
    const claim = listAwaited(env, replica).find(({ route }) => route.target.entityId.toLowerCase() === hub);
    if (claim) throw new Error(awaitsOwnReveal(claim.route));
  }
};

/**
 * The last guard, for an end that was queued by another process: the swap that holds this batch back. A body without
 * clauses reads no slot. The time is not asked, because the contract refuses an earlier end by itself.
 */
export const findAwaitedReveal = (env: RuntimeReplica, tx: JTx): string | undefined => {
  if (tx.type !== 'batch') return undefined;
  const ended = new Set(tx.data.batch.disputeFinalizations
    .filter(({ finalProofbody }) => finalProofbody.transformers.length > 0)
    .map(({ counterentity }) => counterentity.toLowerCase()));
  if (ended.size === 0) return undefined;
  const claim = [...env.state.eReplicas.values()]
    .filter(({ entityId }) => entityId.toLowerCase() === tx.entityId.toLowerCase())
    .flatMap(replica => listAwaited(env, replica))
    .find(({ route }) => ended.has(route.target.entityId.toLowerCase()));
  return claim && awaitsOwnReveal(claim.route);
};

/** A reveal that did not reach the Target registry yet, and after which moment the other side can end the dispute without it. */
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

/** The highest ratio that a block holds, and a block that is not older than its raise: the ratio is read first. */
const readSlot = async (adapter: JAdapter, ladderHash: string): Promise<{ ratio: number; block: number }> => {
  if (adapter.readSolidRevealSlot) return adapter.readSolidRevealSlot(ladderHash);
  const ratio = Number(await adapter.depository.hashLadderReveals(ladderHash, ethers.MaxUint256));
  return { ratio, block: Number(await adapter.depository.hashLadderRevealBlock(ladderHash)) };
};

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

const readFinalHeight = async (adapter: JAdapter): Promise<number> => {
  if (!adapter.getCurrentBlockNumber || !adapter.getFinalityDepth) throw new Error('REVEAL_CARRIER_FINALITY_UNKNOWN');
  return await adapter.getCurrentBlockNumber() - adapter.getFinalityDepth();
};

/** By the clock of the chain: this machine may be right while its node is days behind and still answers zero. */
const isSourceOver = async (adapter: JAdapter, sourceEnd: number): Promise<boolean> => {
  const height = await readFinalHeight(adapter);
  const block = height < 0 ? null : await adapter.provider.getBlock(height);
  return block !== null && block.timestamp > sourceEnd;
};

class RefusedReveal extends Error {}

/** The registry of every chain runs this check and has no other reason to refuse, so a proof that fails here never lands. */
const assertRevealOpens = (pull: Pick<DueSlot, 'fullHash' | 'partialRoot'>, witness: CrossJurisdictionRevealWitness): void => {
  const { fillRatio, fullSecret, reveals } = witness;
  try {
    verifyHashLadderBinary(pull, fillRatio === HASHLADDER_MAX_FILL_RATIO
      ? fullSecret : encodeHashLadderPartialBinary(fillRatio, reveals));
  } catch (error) {
    throw new Error(`CROSS_J_REVEAL_REFUSED:${error instanceof Error ? error.message : String(error)}`);
  }
};

/**
 * One look and what it says: nothing is left to copy, for good, or when to look again. The two slots are the whole
 * evidence, so a restart or a chain reorganization needs no bookkeeping.
 */
const carry = async (env: RuntimeReplica, slot: DueSlot): Promise<{ settled: boolean; pauseMs: number }> => {
  const { fullHash, partialRoot, ladderHash, signerId, sourceEnd } = slot;
  const source = requireLiveStack(env, slot.source);
  const target = requireLiveStack(env, slot.target);
  // The clock first, so that the ratio read after it holds every raise that counts.
  const isOver = await isSourceOver(source, sourceEnd);
  const { ratio, block } = await readSlot(source, ladderHash);
  if (ratio === 0) return { settled: isOver, pauseMs: RETRY_MS };
  const copy = await readSlot(target, ladderHash);
  if (ratio <= copy.ratio) {
    return { settled: isOver && copy.block <= await readFinalHeight(target), pauseMs: RETRY_MS };
  }
  const witness = await readHighestReveal(source, ladderHash, block);
  try {
    assertRevealOpens(slot, witness);
  } catch (error) {
    // Until its window is over the hub may still show a better proof.
    throw isOver ? new RefusedReveal(error instanceof Error ? error.message : String(error)) : error;
  }
  if (getLocalSignerPrivateKey(env, signerId) === null) return { settled: false, pauseMs: RETRY_MS };
  const txHash = await target.registerHashLadderReveal(
    getSignerPrivateKey(env, signerId), { fullHash, partialRoot, witness },
  );
  carrierLog.info('sent', { ladderHash, target: slot.target, fillRatio: witness.fillRatio, txHash });
  return { settled: false, pauseMs: target.readSolidRevealSlot ? SOLID_MS : RETRY_MS };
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
        const { settled: isSettled, pauseMs } = await carry(env, slot);
        pauses.set(key, now + pauseMs);
        if (isSettled) settled.add(key);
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
