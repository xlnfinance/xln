import { ethers } from 'ethers';
import { Depository__factory } from '../../../jurisdictions/typechain-types/index.ts';
import { getLocalSignerPrivateKey, getSignerPrivateKey } from '../../account/crypto';
import { isCrossJurisdictionTerminalStatus } from '../../extensions/cross-j';
import { crossJCarryAfter, crossJPullWindowEnd, MAX_CLOCK_SKEW_SECONDS } from '../../extensions/cross-j/deadlines';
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
 * - Before `carryFrom` (min of claim window end and `S_t + 2d + skew`), `awaitsFill` is no so we skip thousands of 30s wakes;
 *   Target Pull ends are already blocked until `S_t + 3d + 1` by `ClauseEvaluator.applyPull` / `finalize.ts`.
 *   Note: when Source dispute `S_s` is late (`S_s > S_t + 2d + skew`), `carryFrom` fires earlier so the copy still lands before `S_t + 3d + 1`.
 * - An end that reads a Target Pull is never broadcast before that later day: it can wait in the draft, but it has its
 *   first second (`submitNotBeforeTimestamp`), and `nextBroadcast` leaves it there until then. So none can be on its way
 *   when the window closes.
 * - After it the answer is yes until one look found the fill final: a final Source block of that time shows no higher
 *   ratio than a final Target block. That is a fact about every window before that Source block and never taken back. A
 *   later raise pays the hub nothing there, and a slot never falls (HashLadderRegistry.registerReveal).
 * - An end that waits says so on its dispute (`listAwaitedEnds`), also when no batch holds it yet, and why the last look failed.
 * - No news is no permission: neither a chain that cannot be read, nor a new process, nor a wake that does not name the end.
 * - Every door asks it: the wake (`listHeldEnds`), the person and the board (`assertEndMayBeAsked`), and every
 *   signature and broadcast (`findAwaitedReveal`). Two ends can still reach a batch and hold it: one that a wake
 *   named, a board approved or a batch took before the window was over, and one that a new process finds there. The
 *   person can sign again.
 * - Only the side that is paid waits, and only with this dispute.
 * - SEND ON ANY EVIDENCE, SETTLE ONLY ON FINAL EVIDENCE. A copy that was not needed costs a fee. An end that goes too
 *   early costs the fill. One address can stand for several nodes and one of them can be behind, so any two reads of
 *   one look may come from different nodes. What each may decide:
 *     final height               where to read, and which raises are final: that of a copy (settling), and on
 *                                EVM that of the last transaction (sending)
 *     final ratio, its time      settling. One block: EVM is asked for it by height, TRON names it in the answer (measured on
 *                                java-tron 4.8.2.1), and its hash is checked. Strictly after the window, so a name that is
 *                                one block ahead of the answer does no harm
 *     block of the final copy    settling. The same block, or on TRON the look tries again
 *     newest Source ratio        sending: what to copy
 *     newest Target ratio        sending: whether anything is missing there
 *     the last transaction       sending: whether it may still bring the copy
 *     block of the newest raise  a hint where its proof is. Another node may have named an older or a newer raise
 *     proof                      sending, if it is of exactly the ratio that was read, else all blocks are searched for that
 *                                one. A slot rises to a ratio once, so a refused proof settles only the raise that also
 *                                stands in the final block
 *   Neither decision takes the other away. The settling reads go first, and each read has a time limit.
 * - A route without a hub never enters a State (`route-shape.ts`). Rust holds every end of such an Entity, and here the
 *   look at it throws.
 * - A look needs no key. Only the copy does. One process does not pay again for a copy that may still
 *   land. A new one may, for one more fee.
 */
export type RevealCarrier = {
  timer?: ReturnType<typeof setInterval> | undefined;
  /** When a slot may be looked at again after a real look, by its key. */
  pauses: Map<string, number>;
  /** Lightweight poll throttle strictly before `earliestSlotWindowEnd`; never arms `pauses` so crossing fires immediately. */
  preWindowPolls: Map<string, number>;
  /** The pairs of chains it works on now. */
  busy: Set<string>;
  /** Why the last attempt for a slot failed, by its key. The person has to act on it, and only this process knows it. */
  failures: Map<string, string>;
  /** The last transaction for a slot, by its key. */
  sent: Map<string, string>;
  /** For which Source windows nothing is missing on Target: all that ended before this second, by the key of the slot. */
  settled: Map<string, number>;
  /** Why the last look could not read a final block, by the key of the slot. The person can choose another node. */
  unread: Map<string, string>;
};

const SCAN_MS = 5_000;
const RETRY_MS = 30_000;
/** The same as `RPC_TIMEOUT` in Rust. The client itself would wait five minutes for a node that never answers. */
const READ_MS = 10_000;
const REVEALED = 'HashLadderRevealRegistered';
const DEPOSITORY = Depository__factory.createInterface();

const carrierLog = createStructuredLogger('runtime.reveal-carrier');

const carrierOf = (env: RuntimeReplica): RevealCarrier =>
  (ensureRuntimeInfrastructure(env).revealCarrier ??= {
    pauses: new Map(),
    preWindowPolls: new Map(),
    busy: new Set(),
    failures: new Map(),
    sent: new Map(),
    settled: new Map(),
    unread: new Map(),
  });

type DueSlot = Readonly<{
  fullHash: string;
  partialRoot: string;
  ladderHash: string;
  source: string;
  target: string;
  signerId: string;
  earliestSlotWindowEnd: number;
  hasConfirmedSourceStart: boolean;
}>;

const slotKey = (
  { source, target }: Pick<CrossJurisdictionSwapRoute, 'source' | 'target'>,
  pull: CrossJurisdictionPullLeg,
): string => [ladderHashForPull(pull), source.jurisdiction.toLowerCase(), target.jurisdiction.toLowerCase()].join('|');

type OpenClaim = {
  route: CrossJurisdictionSwapRoute;
  targetPull: CrossJurisdictionPullLeg;
  start: number;
  claimWindowEnd: number;
  carryFrom: number;
  hasConfirmedSourceStart: boolean;
};

const resolveConfirmedSourceDisputeStart = (env: RuntimeReplica, route: CrossJurisdictionSwapRoute): number | undefined => {
  const sourceEntity = route.source.entityId.toLowerCase();
  const sourceHub = route.source.counterpartyEntityId.toLowerCase();
  const sourceStack = route.source.jurisdiction.toLowerCase();
  for (const replica of env.state.eReplicas.values()) {
    if (replica.entityId.toLowerCase() !== sourceEntity) continue;
    const { jurisdiction } = replica.state.config;
    if (getJurisdictionStackId(jurisdiction).toLowerCase() !== sourceStack) continue;
    const dispute = replica.state.accounts.get(sourceHub)?.activeDispute;
    if (dispute && dispute.observedOnChain !== false && dispute.disputeStartTimestamp && dispute.disputeStartTimestamp > 0) {
      return dispute.disputeStartTimestamp;
    }
  }
  return undefined;
};

const disputeEndHasNoTransformers = (state: EntityState, counterpartyEntityId: string): boolean => {
  const counter = counterpartyEntityId.toLowerCase();
  const batches = [state.jBatchState?.batch, state.jBatchState?.sentBatch?.batch];
  for (const batch of batches) {
    if (!batch) continue;
    const finalization = batch.disputeFinalizations.find(
      entry => entry.counterentity.toLowerCase() === counter,
    );
    if (finalization && finalization.finalProofbody.transformers.length === 0) return true;
  }
  return false;
};

/**
 * Every open swap that pays this Entity in a Target dispute. The hub pays there, so it has none: if the payer waited for
 * a copy too, a user who never copies would keep its dispute open for ever.
 *
 * Intentionally does NOT filter on `targetAccount.state.pulls?.has(targetPull.pullId)`: local pull maps can lag after
 * recovery while the Target dispute still settles against the signed Pull evidence.
 */
const listOpenClaims = (env: RuntimeReplica, { entityId, state }: EntityReplica): OpenClaim[] =>
  [...state.crossJurisdictionSwaps?.values() ?? []].flatMap(route => {
    const { target, targetPull, status } = route;
    if (
      !targetPull
      || status === 'intent'
      || isCrossJurisdictionTerminalStatus(status)
      || target.counterpartyEntityId.toLowerCase() !== entityId.toLowerCase()
    ) return [];
    const targetAccount = state.accounts.get(target.entityId.toLowerCase());
    const start = targetAccount?.activeDispute?.disputeStartTimestamp;
    if (!start) return [];
    if (disputeEndHasNoTransformers(state, target.entityId)) return [];
    const sourceStart = resolveConfirmedSourceDisputeStart(env, route);
    const unconfirmedWindowEnd = crossJCarryAfter(start) + MAX_CLOCK_SKEW_SECONDS;
    const claimWindowEnd = sourceStart !== undefined
      ? crossJPullWindowEnd(true, sourceStart)
      : unconfirmedWindowEnd;
    // Cap carryFrom at S_t + 2d + skew so a late Source dispute (S_s > S_t + 2d) still copies before S_t + 3d + 1.
    const carryFrom = Math.min(claimWindowEnd, unconfirmedWindowEnd);
    return [{ route, targetPull, start, claimWindowEnd, carryFrom, hasConfirmedSourceStart: sourceStart !== undefined }];
  });

/**
 * The one question: may the fill of this claim still be missing on Target?
 * Before `carryFrom` returns false to avoid thousands of 30s wakes (finalize.ts already blocks early ends);
 * after `carryFrom`, only finalized Source block time past `claimWindowEnd` clears it — local wall clock never does.
 */
const awaitsFill = (env: RuntimeReplica, claim: OpenClaim, nowSeconds: number): boolean => {
  if (nowSeconds <= claim.carryFrom) return false;
  return (env.infrastructure?.revealCarrier?.settled.get(slotKey(claim.route, claim.targetPull)) ?? 0) <= claim.claimWindowEnd;
};

/** All open claims regardless of local clock so lagging clocks still scan Source and retain slot state. */
const listDueSlots = (env: RuntimeReplica): ReadonlyMap<string, DueSlot> => {
  const due = new Map<string, DueSlot>();
  for (const replica of env.state.eReplicas.values()) {
    for (const claim of listOpenClaims(env, replica)) {
      const { route: { source, target }, targetPull, carryFrom } = claim;
      const key = slotKey({ source, target }, targetPull);
      // Several members of one board can live here, and one key is enough.
      const known = due.get(key);
      const earliestSlotWindowEnd = known ? Math.min(known.earliestSlotWindowEnd, carryFrom) : carryFrom;
      const hasConfirmedSourceStart = known
        ? known.hasConfirmedSourceStart && claim.hasConfirmedSourceStart
        : claim.hasConfirmedSourceStart;
      if (known && getLocalSignerPrivateKey(env, known.signerId) !== null) {
        if (earliestSlotWindowEnd !== known.earliestSlotWindowEnd || hasConfirmedSourceStart !== known.hasConfirmedSourceStart) {
          due.set(key, { ...known, earliestSlotWindowEnd, hasConfirmedSourceStart });
        }
        continue;
      }
      due.set(key, {
        fullHash: targetPull.fullHash,
        partialRoot: targetPull.partialRoot,
        ladderHash: ladderHashForPull(targetPull),
        source: source.jurisdiction.toLowerCase(),
        target: target.jurisdiction.toLowerCase(),
        signerId: replica.signerId,
        earliestSlotWindowEnd,
        hasConfirmedSourceStart,
      });
    }
  }
  return due;
};

const listAwaited = (env: RuntimeReplica, replica: EntityReplica, nowMs: number): OpenClaim[] =>
  listOpenClaims(env, replica).filter(claim => awaitsFill(env, claim, unixMsToUnixSFloor(toUnixMs(nowMs))));

const awaitsOwnReveal = ({ orderId, source, target }: CrossJurisdictionSwapRoute): string =>
  `DISPUTE_FINALIZATION_AWAITING_OWN_REVEAL:${orderId}:hub=${target.entityId}:from=${source.jurisdiction}`;

/** An end that has to wait. `unread` is there if the last look could not read a final block. */
export type AwaitedEnd = { hubId: string; message: string; unread?: string };

/** The ends that this Entity must not ask for yet. In the in-process chain of the simulator nothing carries. */
export const listAwaitedEnds = (env: RuntimeReplica, replica: EntityReplica, nowMs = getWallClockMs()): AwaitedEnd[] => {
  const awaited = listAwaited(env, replica, nowMs);
  const jurisdiction = getJurisdictionConfigName(replica.state.config.jurisdiction);
  if (awaited.length === 0 || !jurisdiction || getLiveJAdapter(env, jurisdiction)?.mode === 'browservm') return [];
  return awaited.map(({ route, targetPull }) => {
    const unread = carrierOf(env).unread.get(slotKey(route, targetPull));
    return { hubId: route.target.entityId.toLowerCase(), message: awaitsOwnReveal(route), ...(unread === undefined ? {} : { unread }) };
  });
};

/** The dispute deadlines at which this Entity must not ask for the end yet. */
export const listHeldEnds = (env: RuntimeReplica, replica: EntityReplica, nowMs: number): ReadonlySet<string> =>
  new Set(listAwaitedEnds(env, replica, nowMs).map(({ hubId }) => `dispute-deadline:${hubId}`));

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
    const awaited = listAwaitedEnds(env, replica, nowMs).find(({ hubId }) => ends.includes(hubId));
    if (awaited) throw new Error(awaited.message);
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

const inTime = async <T>(read: Promise<T>): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`REVEAL_CARRIER_NO_ANSWER_IN_TIME:${READ_MS}`)), READ_MS);
  });
  try {
    return await Promise.race([read, late]);
  } finally {
    clearTimeout(timer);
  }
};

type Raise = CrossJurisdictionRevealWitness & { block: number };

/** The proof of exactly this ratio. The slot does not keep it, but the event of the raise does. `hint` can be the block of another raise. */
const readRaise = async ({ addresses, provider }: JAdapter, ladderHash: string, ratio: number, hint: number): Promise<Raise> => {
  const topics = DEPOSITORY.encodeFilterTopics(REVEALED, [ladderHash]);
  for (const [fromBlock, toBlock] of [[hint, hint], [0, 'latest']] as const) {
    for (const log of await inTime(provider.getLogs({ address: addresses.depository, topics, fromBlock, toBlock }))) {
      const parsed = parseKnownDepositoryLog(log);
      const event = parsed && normalizeJurisdictionEvent({
        type: parsed.name, data: extractCanonicalDepositoryEventArgs(parsed),
      });
      if (event?.type !== REVEALED || event.data.fillRatio !== ratio) continue;
      const { fillRatio, fullSecret, reveals } = event.data;
      return { fillRatio, fullSecret, reveals, block: log.blockNumber };
    }
  }
  throw new Error(`CROSS_J_REVEAL_EVENT_NOT_FOUND:${ladderHash}:ratio=${ratio}`);
};

/** On TRON the adapter answers with the solid head of the solidity node, and takes no depth (`rpc-chain-io.ts`, `rpc-finality.ts`). */
const readFinalHeight = async (adapter: JAdapter): Promise<number> => {
  if (!adapter.getCurrentBlockNumber || !adapter.getFinalityDepth) throw new Error('REVEAL_CARRIER_FINALITY_UNKNOWN');
  return await inTime(adapter.getCurrentBlockNumber()) - adapter.getFinalityDepth();
};

/** The highest ratio, and what another read says about the block of its raise. On TRON also the block that both answers name, if it is one. */
type Slot = { ratio: number; block: number; refBlock?: string | undefined };

/** EVM answers from this block. TRON takes none and answers from the last solid block of that node. */
const readSlot = async (adapter: JAdapter, ladderHash: string, blockTag: number | 'latest'): Promise<Slot> => {
  if (adapter.readSolidRevealSlot) return adapter.readSolidRevealSlot(ladderHash);
  const ratio = Number(await inTime(adapter.depository.hashLadderReveals(ladderHash, ethers.MaxUint256, { blockTag })));
  return { ratio, block: Number(await inTime(adapter.depository.hashLadderRevealBlock(ladderHash, { blockTag }))) };
};

/** TRON names a block by the last two bytes of its height and eight bytes of its hash. */
const namedHeight = (refBlock: string, near: number): number =>
  near + ((Number.parseInt(refBlock.slice(0, 4), 16) - near) << 16 >> 16);

type FinalSlot = Slot & { height: number; time: number };

/** A slot in a final block, and the time of that block. The clock of this machine says nothing about what a node has seen. */
const readFinalSlot = async (adapter: JAdapter, ladderHash: string): Promise<FinalSlot> => {
  const head = await readFinalHeight(adapter);
  if (head < 0) return { height: head, time: 0, ratio: 0, block: 0 };
  const slot = await readSlot(adapter, ladderHash, head);
  const { refBlock } = slot;
  if (adapter.readSolidRevealSlot && !refBlock) throw new Error('REVEAL_CARRIER_CALL_WITHOUT_BLOCK');
  const height = refBlock ? namedHeight(refBlock, head) : head;
  const header = await inTime(adapter.provider.getBlock(height));
  if (!header || (refBlock && header.hash?.slice(18, 34) !== refBlock.slice(4))) throw new Error(`REVEAL_CARRIER_BLOCK_UNKNOWN:${height}`);
  return { ...slot, height, time: header.timestamp };
};

type Settled = { until: number; time: number; ratio: number; height: number; unread?: string };

/** Settling: for which Source windows nothing is missing on Target, all that ended before `until`, and the final Source ratio. */
const readSettled = async (source: JAdapter, target: JAdapter, ladderHash: string): Promise<Settled> => {
  const { time, ratio, height } = await readFinalSlot(source, ladderHash);
  if (ratio === 0) return { until: time, time, ratio, height };
  const copy = await readFinalSlot(target, ladderHash);
  return { until: ratio <= copy.ratio && copy.block <= copy.height ? time : 0, time, ratio, height };
};

/**
 * Whether this transaction may still raise the slot: no block holds it, or none that is final. Native TRON reports the
 * block of a pending one as "0x", which ethers refuses to decode. An expired one ends the wait: with its next block the
 * node checks every pending transaction again, drops that one, and answers null.
 */
const isOnItsWay = async (adapter: JAdapter, txHash: string, { refBlock }: Slot): Promise<boolean> => {
  const provider = adapter.provider as ethers.JsonRpcProvider;
  const transaction = await inTime(provider.send('eth_getTransactionByHash', [txHash])) as { blockNumber?: string | null } | null;
  if (!transaction) return false;
  const block = Number(transaction.blockNumber ?? 0) || 0;
  return block === 0 || block > (refBlock ? namedHeight(refBlock, block) : await readFinalHeight(adapter));
};

/** No chain takes this proof, so it can never be copied. */
class RefusedReveal extends Error {
  constructor(readonly raise: Raise, cause: unknown) {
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
 * Sending: copies the ratio that a node of Source shows, if a node of Target does not show it. The two slots are the
 * whole evidence, so a restart or a chain reorganization needs no bookkeeping.
 */
const sendCopy = async (env: RuntimeReplica, key: string, slot: DueSlot): Promise<void> => {
  const { fullHash, partialRoot, ladderHash, signerId } = slot;
  const { sent } = carrierOf(env);
  const source = requireLiveStack(env, slot.source);
  const target = requireLiveStack(env, slot.target);
  const { ratio, block } = await readSlot(source, ladderHash, 'latest');
  if (ratio === 0) return;
  const copy = await readSlot(target, ladderHash, 'latest');
  if (ratio <= copy.ratio) return;
  const last = sent.get(key);
  if (last && await isOnItsWay(target, last, copy)) return;
  const raise = await readRaise(source, ladderHash, ratio, block);
  const { block: _, ...witness } = raise;
  try {
    assertRevealOpens(slot, witness);
  } catch (error) {
    throw new RefusedReveal(raise, error);
  }
  if (getLocalSignerPrivateKey(env, signerId) === null) return;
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
};

const readLatestSourceTime = async (adapter: JAdapter): Promise<number> => {
  const block = await inTime(adapter.provider.getBlock('latest')).catch(() => null);
  return typeof block?.timestamp === 'number' ? block.timestamp : 0;
};

/** One look. Neither a failed read nor a failed copy takes the other decision away. */
const look = async (
  env: RuntimeReplica,
  key: string,
  slot: DueSlot,
  nowSeconds: number,
): Promise<{ until: number; unread?: string | undefined; preWindow?: boolean; error?: unknown }> => {
  let sourceAdapter: JAdapter;
  let targetAdapter: JAdapter;
  try {
    sourceAdapter = requireLiveStack(env, slot.source);
    targetAdapter = requireLiveStack(env, slot.target);
  } catch (error) {
    if (nowSeconds <= slot.earliestSlotWindowEnd) {
      const unread = truncateSubmitFailureMessage(
        `REVEAL_CARRIER_PREWINDOW_ADAPTER_UNREAD:${error instanceof Error ? error.message : String(error)}`,
      );
      return { until: 0, unread, preWindow: true };
    }
    throw error;
  }
  const settled = await readSettled(sourceAdapter, targetAdapter, slot.ladderHash)
    .catch((error: unknown): Settled => {
      // The end waits, and its dispute says so. Whether the copy arrives is the other decision.
      const unread = truncateSubmitFailureMessage(`REVEAL_CARRIER_FINAL_BLOCK_UNREAD:${error instanceof Error ? error.message : String(error)}`);
      carrierLog.warn('settle_later', { slot: key, error: unread });
      return { until: 0, time: 0, ratio: 0, height: 0, unread };
    });
  // Unified slot-scoped sendCopy gate: finalized Source time, local clock bound (handles halted Source),
  // or latest Source block time (handles lagging local clock).
  const canSend = settled.time > slot.earliestSlotWindowEnd
    || nowSeconds > slot.earliestSlotWindowEnd
    || (await readLatestSourceTime(sourceAdapter)) > slot.earliestSlotWindowEnd;
  if (!canSend) {
    return { until: settled.until, unread: settled.unread, preWindow: true };
  }
  try {
    await sendCopy(env, key, slot);
    return { until: settled.until, unread: settled.unread };
  } catch (error) {
    const isRefused = error instanceof RefusedReveal && error.raise.fillRatio === settled.ratio && error.raise.block <= settled.height;
    return { until: isRefused ? settled.time : settled.until, unread: settled.unread, error };
  }
};

/**
 * One pass. Slots between the same two chains go one after another, and other pairs go side by side: a chain that does
 * not answer holds up only its own swaps, and a batch that the same signer has to send waits for one reveal, not for a
 * whole row of them.
 */
export const carryDueReveals = async (env: RuntimeReplica, now = getWallClockMs()): Promise<void> => {
  const { pauses, preWindowPolls, busy, failures, sent, settled, unread } = carrierOf(env);
  const nowSeconds = unixMsToUnixSFloor(toUnixMs(now));
  for (const [key, until] of pauses) if (until <= now) pauses.delete(key);
  for (const [key, until] of preWindowPolls) if (until <= now) preWindowPolls.delete(key);
  const due = listDueSlots(env);
  for (const memory of [failures, sent, settled, unread, preWindowPolls]) {
    for (const key of memory.keys()) if (!due.has(key)) memory.delete(key);
  }
  const rows = new Map<string, [string, DueSlot][]>();
  for (const [key, slot] of due) {
    const pair = `${slot.source}|${slot.target}`;
    if (nowSeconds > slot.earliestSlotWindowEnd) preWindowPolls.delete(key);
    if (busy.has(pair) || pauses.has(key) || (nowSeconds <= slot.earliestSlotWindowEnd && preWindowPolls.has(key))) {
      continue;
    }
    const row = rows.get(pair) ?? [];
    row.push([key, slot]);
    rows.set(pair, row);
  }
  await Promise.all([...rows].map(async ([pair, row]) => {
    busy.add(pair);
    try {
      for (const [key, slot] of row) {
        const seen = await look(env, key, slot, nowSeconds).catch((error: unknown) => ({
          until: 0,
          unread: undefined,
          preWindow: false,
          error,
        }));
        if (seen.preWindow === true) {
          preWindowPolls.set(key, now + RETRY_MS);
        } else {
          pauses.set(key, now + RETRY_MS);
        }
        const { until, error } = seen;
        // Never permanently latch settled[key] from the Target-clock substitute while
        // the Source dispute start timestamp is still unconfirmed (W1-12 F1).
        if (slot.hasConfirmedSourceStart) {
          settled.set(key, Math.max(until, settled.get(key) ?? 0));
        }
        if (seen.unread === undefined) unread.delete(key);
        else unread.set(key, seen.unread);
        failures.delete(key);
        // It does not hold the other swaps of the dispute, and the person sees why.
        if (error === undefined) continue;
        const message = error instanceof Error ? error.message : String(error);
        failures.set(key, truncateSubmitFailureMessage(message));
        carrierLog.warn('retry_later', { slot: key, error: message });
      }
    } finally {
      busy.delete(pair);
    }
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
