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
import { JBroadcastReceiptError } from '../../protocol/errors/j-adapter-failure';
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
 * An empty Target slot pays nothing, so the end of a dispute waits for its swaps. INVARIANTS:
 * - There is one question, `awaitsFill`: may the fill of this claim still be missing on Target? It is asked for a claim,
 *   which has the window of its own dispute, and never for a slot, which claims with other windows can share.
 * - Before the Source window of the claim is over the answer is no. A Target Pull pays a day later at the earliest
 *   (ClauseEvaluator.applyPull), and a state without one may close at once.
 * - An end that reads a Target Pull enters no batch before that later day: every end is queued with its first second
 *   (`submitNotBeforeTimestamp`), and `nextBroadcast` leaves it in the draft until then. So none can be on its way when
 *   the window closes.
 * - After it the answer is yes until one look found the fill final: a final Source block of that time shows no higher
 *   ratio than a final Target block. That is a fact about every window before that Source block and never taken back. A
 *   later raise pays the hub nothing there, and a slot never falls (HashLadderRegistry.registerReveal).
 * - No news is no permission: neither a chain that cannot be read, nor a new process, nor a wake that does not name the end.
 * - Every door asks it: the wake (`listHeldEnds`), the person and the board (`assertEndMayBeAsked`), and every
 *   signature and broadcast (`findAwaitedReveal`). Two ends can still reach a batch and hold it: one that a wake
 *   named, a board approved or a batch took before the window was over, and one that a new process finds there. The
 *   person can sign again.
 * - Only the side that is paid waits, and only with this dispute.
 * - A look reads a slot in the block whose time it takes, and a node without that block settles nothing. TRON takes no
 *   block in a call, so there its solidity node says first the time and then the ratio. That address must be one
 *   node: of several, one may be behind the time that another one gave, and its zero would let the end go too early.
 * - A route without a hub never enters a State (`route-shape.ts`). Rust holds every end of such an Entity, and here the
 *   look at it throws.
 * - A look needs no key. Only the copy does. One process does not pay again for a copy that may still
 *   land. A new one may, for one more fee.
 */
export type RevealCarrier = {
  timer?: ReturnType<typeof setInterval> | undefined;
  /** When a slot may be looked at again, by its key. */
  pauses: Map<string, number>;
  /** The pairs of chains it works on now. */
  busy: Set<string>;
  /** Why the last attempt for a slot failed, by its key. The person has to act on it, and only this process knows it. */
  failures: Map<string, string>;
  /** The last transaction for a slot, by its key. */
  sent: Map<string, string>;
  /** For which Source windows nothing is missing on Target: all that ended before this second, by the key of the slot. */
  settled: Map<string, number>;
};

const SCAN_MS = 5_000;
const RETRY_MS = 30_000;
const REVEALED = 'HashLadderRevealRegistered';
const DEPOSITORY = Depository__factory.createInterface();

const carrierLog = createStructuredLogger('runtime.reveal-carrier');

const carrierOf = (env: RuntimeReplica): RevealCarrier =>
  (ensureRuntimeInfrastructure(env).revealCarrier ??= { pauses: new Map(), busy: new Set(), failures: new Map(), sent: new Map(), settled: new Map() });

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

const isWindowOver = ({ start }: OpenClaim, nowSeconds: number): boolean => nowSeconds > crossJCarryAfter(start);

/** The one question: may the fill of this claim still be missing on Target? */
const awaitsFill = (env: RuntimeReplica, claim: OpenClaim, nowSeconds: number): boolean => isWindowOver(claim, nowSeconds)
  && (env.infrastructure?.revealCarrier?.settled.get(slotKey(claim.route, claim.targetPull)) ?? 0) <= crossJCarryAfter(claim.start);

/** The claims whose Source window is over. Two routes with one slot are one entry. */
const listDueSlots = (env: RuntimeReplica, nowSeconds: number): ReadonlyMap<string, DueSlot> => {
  const due = new Map<string, DueSlot>();
  for (const replica of env.state.eReplicas.values()) {
    for (const claim of listOpenClaims(replica)) {
      if (!isWindowOver(claim, nowSeconds)) continue;
      const { route: { source, target }, targetPull } = claim;
      const key = slotKey({ source, target }, targetPull);
      // Several members of one board can live here, and one key is enough.
      const known = due.get(key);
      if (known && getLocalSignerPrivateKey(env, known.signerId) !== null) continue;
      due.set(key, {
        fullHash: targetPull.fullHash,
        partialRoot: targetPull.partialRoot,
        ladderHash: ladderHashForPull(targetPull),
        source: source.jurisdiction.toLowerCase(),
        target: target.jurisdiction.toLowerCase(),
        signerId: replica.signerId,
      });
    }
  }
  return due;
};

const listAwaited = (env: RuntimeReplica, replica: EntityReplica, nowMs: number): OpenClaim[] =>
  listOpenClaims(replica).filter(claim => awaitsFill(env, claim, unixMsToUnixSFloor(toUnixMs(nowMs))));

/** The dispute deadlines at which this Entity must not ask for the end yet. In the in-process chain of the simulator nothing carries. */
export const listHeldEnds = (env: RuntimeReplica, replica: EntityReplica, nowMs: number): ReadonlySet<string> => {
  const awaited = listAwaited(env, replica, nowMs);
  const jurisdiction = getJurisdictionConfigName(replica.state.config.jurisdiction);
  if (awaited.length === 0 || !jurisdiction || getLiveJAdapter(env, jurisdiction)?.mode === 'browservm') return new Set();
  return new Set(awaited.map(({ route }) => `dispute-deadline:${route.target.entityId.toLowerCase()}`));
};

const awaitsOwnReveal = ({ orderId, source, target }: CrossJurisdictionSwapRoute): string =>
  `DISPUTE_FINALIZATION_AWAITING_OWN_REVEAL:${orderId}:hub=${target.entityId}:from=${source.jurisdiction}`;

/** The disputes that a request ends. On a board the person proposes it, and the others only approve what was final by then. */
const listAskedEnds = (tx: EntityTx): string[] => {
  if (tx.type === 'entityCommand') return tx.data.txs.flatMap(listAskedEnds);
  if (tx.type === 'propose' && tx.data.action.type === 'entity_transaction') return tx.data.action.data.txs.flatMap(listAskedEnds);
  return tx.type === 'disputeFinalize' ? [tx.data.counterpartyEntityId.toLowerCase()] : [];
};

/** The person who ends the dispute by hand learns here why it has to wait, before anything is queued. */
export const assertEndMayBeAsked = (
  env: RuntimeReplica, entityId: string, txs: readonly EntityTx[], nowMs = getWallClockMs(),
): void => {
  const ends = txs.flatMap(listAskedEnds);
  if (ends.length === 0) return;
  for (const replica of env.state.eReplicas.values()) {
    if (replica.entityId.toLowerCase() !== entityId.toLowerCase()) continue;
    const held = listHeldEnds(env, replica, nowMs);
    const hub = ends.find(end => held.has(`dispute-deadline:${end}`));
    const claim = listAwaited(env, replica, nowMs).find(({ route }) => route.target.entityId.toLowerCase() === hub);
    if (claim) throw new Error(awaitsOwnReveal(claim.route));
  }
};

/**
 * The last guard: the swap that holds this batch back. A body without clauses reads no slot. The time is the one that the
 * batch was made at, so an end that reads the slot is never taken for one inside the window.
 */
export const findAwaitedReveal = (env: RuntimeReplica, tx: JTx): string | undefined => {
  if (tx.type !== 'batch') return undefined;
  const ended = new Set(tx.data.batch.disputeFinalizations
    .filter(({ finalProofbody }) => finalProofbody.transformers.length > 0)
    .map(({ counterentity }) => counterentity.toLowerCase()));
  if (ended.size === 0) return undefined;
  const claim = [...env.state.eReplicas.values()]
    .filter(({ entityId }) => entityId.toLowerCase() === tx.entityId.toLowerCase())
    .flatMap(replica => listAwaited(env, replica, env.state.timestamp))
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

type FinalSlot = { height: number; time: number; ratio: number; block: number };

/**
 * The last final block, its time, and the highest ratio of this slot in it with the block of that raise. The time is the
 * one of the chain: this machine may be right while its node is days behind and still answers zero. Every read names
 * the block, because one address can stand for several nodes, and one of them may be older than that block.
 */
const readFinalSlot = async (adapter: JAdapter, ladderHash: string): Promise<FinalSlot> => {
  const height = await readFinalHeight(adapter);
  if (height < 0) return { height, time: 0, ratio: 0, block: 0 };
  const header = await adapter.provider.getBlock(height);
  if (!header) throw new Error(`REVEAL_CARRIER_BLOCK_UNKNOWN:${height}`);
  const { timestamp: time } = header;
  if (adapter.readSolidRevealSlot) return { height, time, ...await adapter.readSolidRevealSlot(ladderHash) };
  const at = { blockTag: height };
  const ratio = Number(await adapter.depository.hashLadderReveals(ladderHash, ethers.MaxUint256, at));
  return { height, time, ratio, block: Number(await adapter.depository.hashLadderRevealBlock(ladderHash, at)) };
};

/**
 * Whether this transaction may still raise the slot: no block holds it, or none that is final. Native TRON reports the
 * block of a pending one as "0x", which ethers refuses to decode.
 */
const isOnItsWay = async (adapter: JAdapter, txHash: string, finalHeight: number): Promise<boolean> => {
  const provider = adapter.provider as ethers.JsonRpcProvider;
  const transaction = await provider.send('eth_getTransactionByHash', [txHash]) as { blockNumber?: string | null } | null;
  if (!transaction) return false;
  const block = Number(transaction.blockNumber ?? 0) || 0;
  return block === 0 || block > finalHeight;
};

/** Whether a copy, of this process or another one, only waits for its block to be final. A call on TRON shows pending ones too. */
const isCopied = async (target: JAdapter, ladderHash: string, ratio: number): Promise<boolean> =>
  !target.readSolidRevealSlot && ratio <= Number(await target.depository.hashLadderReveals(ladderHash, ethers.MaxUint256));

/** No chain takes this proof, so it can never be copied. */
class RefusedReveal extends Error {
  constructor(readonly settledUntil: number, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
  }
}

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
 * One look. It says for which Source windows nothing is missing on Target: all that ended before this second. The two
 * slots are the whole evidence, so a restart or a chain reorganization needs no bookkeeping.
 */
const carry = async (env: RuntimeReplica, key: string, slot: DueSlot): Promise<number> => {
  const { fullHash, partialRoot, ladderHash, signerId } = slot;
  const { sent } = carrierOf(env);
  const source = requireLiveStack(env, slot.source);
  const target = requireLiveStack(env, slot.target);
  const { time: finalTime, ratio, block } = await readFinalSlot(source, ladderHash);
  if (ratio === 0) return finalTime;
  const copy = await readFinalSlot(target, ladderHash);
  if (ratio <= copy.ratio) return finalTime;
  const last = sent.get(key);
  if ((last && await isOnItsWay(target, last, copy.height)) || await isCopied(target, ladderHash, ratio)) return 0;
  const witness = await readHighestReveal(source, ladderHash, block);
  try {
    assertRevealOpens(slot, witness);
  } catch (error) {
    throw new RefusedReveal(finalTime, error);
  }
  if (getLocalSignerPrivateKey(env, signerId) === null) return 0;
  try {
    const txHash = await target.registerHashLadderReveal(
      getSignerPrivateKey(env, signerId), { fullHash, partialRoot, witness },
    );
    sent.set(key, txHash);
    carrierLog.info('sent', { ladderHash, target: slot.target, fillRatio: witness.fillRatio, txHash });
  } catch (error) {
    if (error instanceof JBroadcastReceiptError) sent.set(key, error.transactionHash);
    throw error;
  }
  return 0;
};

/**
 * One pass. Slots between the same two chains go one after another, and other pairs go side by side: a chain that does
 * not answer holds up only its own swaps, and a batch that the same signer has to send waits for one reveal, not for a
 * whole row of them.
 */
export const carryDueReveals = async (env: RuntimeReplica, now = getWallClockMs()): Promise<void> => {
  const { pauses, busy, failures, sent, settled } = carrierOf(env);
  for (const [key, until] of pauses) if (until <= now) pauses.delete(key);
  const due = listDueSlots(env, unixMsToUnixSFloor(toUnixMs(now)));
  for (const memory of [failures, sent, settled]) for (const key of memory.keys()) if (!due.has(key)) memory.delete(key);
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
        const settledUntil = await carry(env, key, slot);
        settled.set(key, Math.max(settledUntil, settled.get(key) ?? 0));
        failures.delete(key);
      } catch (error) {
        // It does not hold the other swaps of the dispute, and the person sees why.
        if (error instanceof RefusedReveal) settled.set(key, Math.max(error.settledUntil, settled.get(key) ?? 0));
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
