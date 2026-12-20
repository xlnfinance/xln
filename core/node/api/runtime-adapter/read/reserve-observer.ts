/**
 * Committed reserve observer and finalized reserve-transfer page projection for Custody J-block sync.
 *
 * Downtime bounds:
 * - Direct `/api/reserve-deposit` / `ReserveDepositOutbox` proof against current tip: <= 256 J blocks
 *   (~4m16s at 1s devnet, ~51m at 12s EVM, ~2h08m at 30s XLNC).
 * - `reserve-page` daemon sync: arbitrary downtime (> 256 blocks) when daemon Runtime history holds
 *   intermediate committed J anchors <= 256 blocks apart; fails closed with `CUSTODY_RESERVE_CURSOR_GAP` otherwise.
 */
import { toQuantity } from 'ethers';
import { accountStateDomainFromJurisdiction, sameAccountStateDomain } from '../../../../account/commitment/state-root';
import type { ConsensusConfig, EntityState } from '../../../../entity/types';
import { readAuthenticatedReceiptRange } from '../../../../jurisdiction/adapter/receipt/reader';
import { batchOpCount, computeBatchHankoHash, decodeJBatch } from '../../../../jurisdiction/machine/batch';
import { createCertifiedBoardProof, getCertifiedBoardNodeStore } from '../../../../jurisdiction/machine/board-registry';
import { requireJurisdictionChainId } from '../../../../jurisdiction/machine/jurisdiction-stack';
import type { CanonicalReceiptMptProof } from '../../../../jurisdiction/machine/receipt-codec';
import { toEntityId } from '../../../../protocol/identity';
import { withRuntimeCommittedRead } from '../../../../runtime/frame/lifecycle/writer-lock';
import type { AccountStateDomain } from '../../../../types/account';
import type { CertifiedBoardProof, CertifiedBoardRegistryState } from '../../../../types/entity-board-registry';
import type { JHistoryFinality } from '../../../../types/jurisdiction-events';
import { Depository__factory } from '../../../../../jurisdictions/typechain-types/factories/Depository.sol/Depository__factory';
import { detachRuntimeAdapterPayload } from '../codec';
import { RuntimeAdapterError } from '../errors';
import type { RuntimeAdapterReadQuery } from '../types';
import {
  envHeight,
  findReplica,
  isHubState,
  readAtHeight,
  readBoundedLimit,
  readEntityIdParam,
  type RuntimeAdapterResolveContext,
} from './context';

const DEPOSITORY_IFACE = Depository__factory.createInterface();
const HANKO_BATCH_TOPIC = DEPOSITORY_IFACE.getEvent('HankoBatchProcessed').topicHash.toLowerCase();
const processBatch = DEPOSITORY_IFACE.getFunction('processBatch');
if (!processBatch) throw new Error('DEPOSITORY_PROCESS_BATCH_ABI_MISSING');
const PROCESS_BATCH_SELECTOR = processBatch.selector.toLowerCase();
const MAX_PROOF_DESCENDANTS = 256;
const HUB_ENTITY_ID_PATTERN = /^0x[0-9a-f]{64}$/;
const NON_ZERO_BYTES32_PATTERN = /^0x[0-9a-fA-F]{64}$/;
const ZERO_BYTES32_PATTERN = /^0x0{64}$/;

const isNonZeroBytes32Hex = (value: unknown): value is string =>
  typeof value === 'string' && NON_ZERO_BYTES32_PATTERN.test(value) && !ZERO_BYTES32_PATTERN.test(value);

export type RuntimeAdapterReserveObserverSnapshot = {
  entityId: string;
  timestamp: number;
  config: {
    mode: ConsensusConfig['mode'];
    jurisdiction?: ConsensusConfig['jurisdiction'];
    validators: string[];
    shares: Record<string, bigint>;
    threshold: bigint;
  };
  lastFinalizedJHeight: number;
  jHistoryFinality: JHistoryFinality | null;
  certifiedBoardState: CertifiedBoardRegistryState | null;
  hubEntityIds: string[];
  certifiedBoardProof: CertifiedBoardProof | null;
};

type RuntimeAdapterReservePageItem = {
  evidence: { header: Record<string, unknown>; proof: CanonicalReceiptMptProof; descendants?: Record<string, unknown>[] };
  encodedBatch: string;
};

export type RuntimeAdapterReservePage = {
  observer: RuntimeAdapterReserveObserverSnapshot;
  fromHeight: number;
  toHeight: number;
  items: RuntimeAdapterReservePageItem[];
};

const matchesDomain = (jurisdiction: unknown, expected: AccountStateDomain): boolean => {
  if (!jurisdiction || typeof jurisdiction !== 'object') return false;
  try {
    return sameAccountStateDomain(accountStateDomainFromJurisdiction(jurisdiction as NonNullable<ConsensusConfig['jurisdiction']>), expected);
  } catch {
    return false;
  }
};

export const parseConfiguredHubIds = (raw?: string): ReadonlySet<string> | null => {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return new Set<string>();
  const ids = trimmed
    .split(',')
    .map(entry => entry.trim().toLowerCase())
    .filter(Boolean);
  if (ids.length === 0) return new Set<string>();
  for (const id of ids) {
    if (!HUB_ENTITY_ID_PATTERN.test(id)) {
      throw new RuntimeAdapterError('E_BAD_QUERY', `reserve hubIds entry invalid: ${id}`);
    }
  }
  return new Set(ids);
};

/**
 * Returns only counterparties sharing the exact `(chainId, depositoryAddress)` domain that are
 * authorized Hubs there. Peer-gossiped `isHub` claims are never trusted: local replicas require
 * committed Hub state (intersected with `configuredHubIds` when provided), and remote peers
 * require explicit membership in `configuredHubIds`.
 */
function resolveAuthorizedHubEntityIds(
  ctx: RuntimeAdapterResolveContext,
  state: EntityState,
  configuredHubIds: ReadonlySet<string> | null = null,
): string[] {
  const jurisdiction = state.config.jurisdiction;
  if (!jurisdiction) throw new RuntimeAdapterError('E_BAD_QUERY', 'reserve observer requires entity jurisdiction');
  const expected: AccountStateDomain = {
    chainId: requireJurisdictionChainId(jurisdiction.chainId),
    depositoryAddress: jurisdiction.depositoryAddress.toLowerCase(),
  };
  const hubs: string[] = [];
  for (const [rawPeerId, account] of state.accounts.entries()) {
    const peerId = rawPeerId.toLowerCase();
    const domain = (account as { state?: { domain?: AccountStateDomain } } | undefined)?.state?.domain;
    if (!domain) continue;
    try {
      if (!sameAccountStateDomain(domain, expected)) continue;
    } catch {
      continue;
    }
    const localPeer = findReplica(ctx.env, peerId);
    if (localPeer) {
      if (
        isHubState(localPeer.state) &&
        matchesDomain(localPeer.state.config.jurisdiction, expected) &&
        (configuredHubIds === null || configuredHubIds.has(peerId))
      ) {
        hubs.push(peerId);
      }
      continue;
    }
    if (configuredHubIds !== null && configuredHubIds.has(peerId)) {
      hubs.push(peerId);
    }
  }
  return hubs;
}

const snapshotFromState = (
  ctx: RuntimeAdapterResolveContext,
  state: EntityState,
  configuredHubIds: ReadonlySet<string> | null,
): RuntimeAdapterReserveObserverSnapshot => ({
  entityId: state.entityId.toLowerCase(),
  timestamp: state.timestamp,
  config: {
    mode: state.config.mode,
    ...(state.config.jurisdiction ? { jurisdiction: { ...state.config.jurisdiction } } : {}),
    validators: [...state.config.validators],
    shares: { ...state.config.shares },
    threshold: state.config.threshold,
  },
  lastFinalizedJHeight: state.lastFinalizedJHeight,
  jHistoryFinality: state.jHistoryFinality ? { ...state.jHistoryFinality } : null,
  certifiedBoardState: state.certifiedBoardState ? { ...state.certifiedBoardState } : null,
  hubEntityIds: resolveAuthorizedHubEntityIds(ctx, state, configuredHubIds),
  certifiedBoardProof: null,
});

const SPARSE_PROBE_LINEAR_LIMIT = 4_096;
const INTERMEDIATE_ANCHOR_PROBE_BUDGET = 256;

const isValidAnchorState = (
  state: EntityState,
  expected: { chainId: number; depositoryAddress: string },
): boolean => {
  const jur = state.config.jurisdiction;
  const sameStack = Boolean(
    jur
      && requireJurisdictionChainId(jur.chainId) === expected.chainId
      && jur.depositoryAddress.toLowerCase() === expected.depositoryAddress,
  );
  return (
    sameStack
    && state.jHistoryFinality?.finalizedThroughHeight === state.lastFinalizedJHeight
    && isNonZeroBytes32Hex(state.jHistoryFinality.tipBlockHash)
  );
};

async function findIntermediateAnchor(
  ctx: RuntimeAdapterResolveContext,
  entityId: string,
  startHeight: number,
  currentRuntimeHeight: number,
  expected: { chainId: number; depositoryAddress: string },
  configuredHubIds: ReadonlySet<string> | null,
): Promise<RuntimeAdapterReserveObserverSnapshot | null> {
  const load = ctx.loadEntityState;
  if (!load || currentRuntimeHeight < 1) return null;
  let probes = 0;
  const searchRange = async (
    rangeLo: number,
    rangeHi: number,
    checkpoints?: number[],
    probeCap = INTERMEDIATE_ANCHOR_PROBE_BUDGET,
  ): Promise<EntityState | null> => {
    if (rangeLo > rangeHi || probes >= probeCap) return null;
    probes += 1;
    const mid = rangeLo + Math.floor((rangeHi - rangeLo) / 2);
    // Exact-height availability is sparse, so a miss says nothing about
    // earlier checkpoints. Only a real J height can bound the other side.
    const floor = checkpoints ? mid : Math.max(rangeLo, mid - SPARSE_PROBE_LINEAR_LIMIT + 1);
    let probe = mid;
    let state: EntityState | null = null;
    for (; probe >= floor; probe -= 1) {
      const height = checkpoints ? checkpoints[probe] : probe;
      if (height === undefined) return null;
      state = await load(entityId, height);
      if (state) break;
    }
    if (!state) {
      // Preserve enough probes for one descent to the newest checkpoint.
      // Halving the remaining budget alone strands observers created near
      // the tip after only eight empty midpoints, regardless of history size.
      const tip = checkpoints ? checkpoints.length - 1 : currentRuntimeHeight;
      const depth = rangeHi === tip ? Math.ceil(Math.log2(rangeHi - mid + 1)) : 0;
      const rightBudget = Math.max(depth, Math.ceil((probeCap - probes) / 2));
      const rightCap = Math.min(probeCap, probes + rightBudget);
      const later = await searchRange(mid + 1, rangeHi, checkpoints, rightCap);
      if (later) return later;
      return searchRange(rangeLo, floor - 1, checkpoints, probeCap);
    }
    if (state.lastFinalizedJHeight < startHeight) {
      return mid < rangeHi ? searchRange(mid + 1, rangeHi, checkpoints, probeCap) : null;
    }
    if (state.lastFinalizedJHeight > startHeight + MAX_PROOF_DESCENDANTS) {
      return probe > rangeLo ? searchRange(rangeLo, probe - 1, checkpoints, probeCap) : null;
    }
    const rightBest = mid < rangeHi ? await searchRange(mid + 1, rangeHi, checkpoints, probeCap) : null;
    if (rightBest) return rightBest;
    if (isValidAnchorState(state, expected)) return state;
    return probe > rangeLo ? searchRange(rangeLo, probe - 1, checkpoints, probeCap) : null;
  };
  // Prefer persisted snapshots to walking holes in a pruned journal.
  // Other heights may still be recoverable by replaying the WAL.
  const checkpoints = (await ctx.listCheckpoints?.() ?? [])
    .filter(h => Number.isSafeInteger(h) && h >= 1 && h <= currentRuntimeHeight)
    .sort((a, b) => a - b);
  const indexed = await searchRange(0, checkpoints.length - 1, checkpoints);
  probes = 0;
  const best = indexed ?? await searchRange(1, currentRuntimeHeight);
  return best ? detachRuntimeAdapterPayload(snapshotFromState(ctx, best, configuredHubIds)) : null;
}

/** Detached committed-read snapshot for reserve verification with finality anchor, authorized Hubs, and optional payer proof. */
export function readReserveObserver(
  ctx: RuntimeAdapterResolveContext,
  entityId: string,
  query?: RuntimeAdapterReadQuery,
): RuntimeAdapterReserveObserverSnapshot {
  if (readAtHeight(query) !== null) throw new RuntimeAdapterError('E_BAD_QUERY', 'reserve observer requires current committed state');
  const configuredHubIds = parseConfiguredHubIds(query?.hubIds);
  const replica = findReplica(ctx.env, entityId);
  if (!replica) throw new RuntimeAdapterError('E_NOT_FOUND', `entity not found: ${toEntityId(entityId)}`);
  const payer = query?.q ? readEntityIdParam(query.q, 'E_BAD_QUERY', 'payer entityId') : null;
  const { state } = replica;
  const certifiedBoardState = state.certifiedBoardState ? { ...state.certifiedBoardState } : null;
  const certifiedBoardProof =
    payer && certifiedBoardState ? createCertifiedBoardProof(getCertifiedBoardNodeStore(ctx.env), certifiedBoardState, payer) : null;
  return {
    entityId: state.entityId.toLowerCase(),
    timestamp: state.timestamp,
    config: {
      mode: state.config.mode,
      ...(state.config.jurisdiction ? { jurisdiction: { ...state.config.jurisdiction } } : {}),
      validators: [...state.config.validators],
      shares: { ...state.config.shares },
      threshold: state.config.threshold,
    },
    lastFinalizedJHeight: state.lastFinalizedJHeight,
    jHistoryFinality: state.jHistoryFinality ? { ...state.jHistoryFinality } : null,
    certifiedBoardState,
    hubEntityIds: resolveAuthorizedHubEntityIds(ctx, state, configuredHubIds),
    certifiedBoardProof,
  };
}

/**
 * Reads one finalized reserve-transfer page anchored to committed J finality.
 *
 * Continuous page sync indexes direct `Depository.processBatch` transactions (`tx.to === depository`).
 * Indirect wrapper calls can submit `encodedBatch` + canonical receipt proof via `POST /api/reserve-deposit`.
 */
export async function readReservePage(
  ctx: RuntimeAdapterResolveContext,
  entityId: string,
  query?: RuntimeAdapterReadQuery,
): Promise<RuntimeAdapterReservePage> {
  if (readAtHeight(query) !== null) throw new RuntimeAdapterError('E_BAD_QUERY', 'reserve page requires current committed finality');
  const rawFrom = query?.fromHeight ?? 0;
  if (!Number.isSafeInteger(rawFrom) || rawFrom < 0) throw new RuntimeAdapterError('E_BAD_QUERY', 'reserve page fromHeight invalid');
  const configuredHubIds = parseConfiguredHubIds(query?.hubIds);
  const limit = readBoundedLimit(query?.limit, 64);
  const observerQuery = query?.hubIds !== undefined ? { hubIds: query.hubIds } : undefined;
  const { currentObserver, send, currentRuntimeHeight } = await withRuntimeCommittedRead(ctx.env, () => {
    const snap = readReserveObserver(ctx, entityId, observerQuery);
    const live = snap.config.jurisdiction ? ctx.env.infrastructure?.liveJAdapters?.get(snap.config.jurisdiction.name) : undefined;
    const rpc = live?.provider as { send?: (method: string, params: unknown[]) => Promise<unknown> } | undefined;
    return {
      currentObserver: detachRuntimeAdapterPayload(snap),
      send: typeof rpc?.send === 'function' ? rpc.send.bind(rpc) : null,
      currentRuntimeHeight: envHeight(ctx.env),
    };
  });
  const latestAnchor = currentObserver.lastFinalizedJHeight;
  if (rawFrom > latestAnchor + 1) throw new RuntimeAdapterError('E_BAD_QUERY', `CUSTODY_RESERVE_CURSOR_AHEAD:${rawFrom}:${latestAnchor}`);
  if (latestAnchor === 0) return { observer: currentObserver, fromHeight: rawFrom, toHeight: 0, items: [] };
  if (rawFrom === latestAnchor + 1) return { observer: currentObserver, fromHeight: rawFrom, toHeight: latestAnchor, items: [] };
  if (!send || !currentObserver.config.jurisdiction) throw new RuntimeAdapterError('E_INTERNAL', 'CUSTODY_RESERVE_RPC_UNAVAILABLE', true);

  const startHeight = rawFrom === 0 ? 1 : rawFrom;
  const chainId = requireJurisdictionChainId(currentObserver.config.jurisdiction.chainId);
  const depository = currentObserver.config.jurisdiction.depositoryAddress.toLowerCase();
  let observer = currentObserver;
  if (latestAnchor - startHeight > MAX_PROOF_DESCENDANTS) {
    const intermediate = await findIntermediateAnchor(
      ctx,
      entityId,
      startHeight,
      currentRuntimeHeight,
      { chainId, depositoryAddress: depository },
      configuredHubIds,
    );
    if (!intermediate) throw new RuntimeAdapterError('E_INTERNAL', `CUSTODY_RESERVE_CURSOR_GAP:${startHeight}:${latestAnchor}`);
    observer = {
      ...intermediate,
      hubEntityIds: [...new Set([...intermediate.hubEntityIds, ...currentObserver.hubEntityIds])],
    };
  }

  const tipHeight = observer.lastFinalizedJHeight;
  const tipHash = observer.jHistoryFinality?.tipBlockHash;
  if (
    observer.jHistoryFinality?.finalizedThroughHeight !== tipHeight ||
    !isNonZeroBytes32Hex(tipHash)
  ) {
    throw new RuntimeAdapterError('E_INTERNAL', 'CUSTODY_RESERVE_ANCHOR_MISSING');
  }
  const toHeight = Math.min(tipHeight, startHeight + limit - 1);
  const range = await readAuthenticatedReceiptRange(send, startHeight, tipHeight, [depository], { chainId });
  const rangeTip = range.headers.at(-1);
  if (!rangeTip || rangeTip.jHeight !== tipHeight || rangeTip.jBlockHash.toLowerCase() !== tipHash.toLowerCase()) {
    throw new RuntimeAdapterError('E_INTERNAL', 'RESERVE_TIP_ANCHOR_MISMATCH');
  }
  const expectedHash = new Map(range.headers.map(h => [h.jHeight, h.jBlockHash.toLowerCase()]));
  const rawHeaders = new Map<number, Record<string, unknown>>();
  const loadHeader = async (height: number): Promise<Record<string, unknown>> => {
    const cached = rawHeaders.get(height);
    if (cached) return cached;
    const raw = (await send('eth_getBlockByNumber', [toQuantity(height), false])) as Record<string, unknown> | null;
    if (!raw || String(raw['hash'] ?? '').toLowerCase() !== expectedHash.get(height)) {
      throw new RuntimeAdapterError('E_INTERNAL', `RESERVE_HEADER_MISMATCH:${height}`, true);
    }
    const { transactions: _t, uncles: _u, withdrawals: _w, ...compactHeader } = raw;
    rawHeaders.set(height, compactHeader);
    return compactHeader;
  };

  const allowedHubs = new Set(observer.hubEntityIds.map(id => id.toLowerCase()));
  const target = observer.entityId.toLowerCase();
  const items: RuntimeAdapterReservePageItem[] = [];
  for (const log of range.logs) {
    if (log.blockNumber > toHeight || String(log.topics[0] ?? '').toLowerCase() !== HANKO_BATCH_TOPIC) continue;
    const tx = (await send('eth_getTransactionByHash', [log.transactionHash])) as {
      hash?: unknown;
      transactionIndex?: unknown;
      to?: unknown;
      input?: unknown;
      blockHash?: unknown;
    } | null;
    if (
      !tx ||
      typeof tx.hash !== 'string' ||
      tx.hash.toLowerCase() !== log.transactionHash.toLowerCase() ||
      typeof tx.transactionIndex !== 'string' ||
      !/^0x[0-9a-fA-F]+$/.test(tx.transactionIndex) ||
      Number(BigInt(tx.transactionIndex)) !== log.transactionIndex ||
      typeof tx.input !== 'string' ||
      typeof tx.blockHash !== 'string' ||
      tx.blockHash.toLowerCase() !== log.blockHash.toLowerCase() ||
      !(tx.to === null || (typeof tx.to === 'string' && /^0x[0-9a-fA-F]{40}$/.test(tx.to)))
    ) {
      throw new RuntimeAdapterError('E_INTERNAL', `CUSTODY_RESERVE_TX_UNAVAILABLE:${log.transactionHash}`, true);
    }
    const direct = typeof tx.to === 'string' && tx.to.toLowerCase() === depository;
    if (!direct) continue;
    // A direct Depository tx emitting HankoBatchProcessed must carry full processBatch calldata;
    // truncated '0x' input fails page read so the custody cursor never skips a confirmed deposit.
    if (!tx.input || tx.input === '0x' || tx.input.length < 10) {
      throw new RuntimeAdapterError('E_INTERNAL', `CUSTODY_RESERVE_TX_UNAVAILABLE:${log.transactionHash}`, true);
    }
    if (!tx.input.toLowerCase().startsWith(PROCESS_BATCH_SELECTOR)) {
      throw new RuntimeAdapterError('E_INTERNAL', `CUSTODY_RESERVE_TX_UNAVAILABLE:${log.transactionHash}`, true);
    }
    let encodedBatch: string;
    try { encodedBatch = String(DEPOSITORY_IFACE.decodeFunctionData('processBatch', tx.input)[1]).toLowerCase(); }
    catch { throw new RuntimeAdapterError('E_INTERNAL', `CUSTODY_RESERVE_BATCH_DECODE_FAILED:${log.transactionHash}`); }
    let batch: ReturnType<typeof decodeJBatch>;
    try { batch = decodeJBatch(encodedBatch); }
    catch { throw new RuntimeAdapterError('E_INTERNAL', `CUSTODY_RESERVE_BATCH_DECODE_FAILED:${log.transactionHash}`); }
    const [issuer, batchHash] = [log.topics[1], log.topics[2]];
    if (!issuer || !batchHash || !log.data || log.data.length !== 66 ||
        computeBatchHankoHash(BigInt(chainId), depository, issuer, encodedBatch, BigInt(log.data)) !== batchHash.toLowerCase()) {
      throw new RuntimeAdapterError('E_INTERNAL', `CUSTODY_RESERVE_BATCH_DECODE_FAILED:${log.transactionHash}`);
    }
    const [reserve] = batch.reserveToReserve;
    const [collateral] = batch.reserveToCollateral;
    const op = reserve ?? collateral;
    if (batchOpCount(batch) !== 1 || !op || op.receivingEntity.toLowerCase() !== target) continue;
    if (reserve) {
      if (reserve.amount <= 0n) continue;
    } else if (collateral) {
      const firstPair = collateral.pairs[0];
      if (
        collateral.pairs.length !== 1 ||
        firstPair === undefined ||
        !allowedHubs.has(firstPair.entity.toLowerCase())
      ) {
        continue;
      }
      if (firstPair.amount <= 0n) continue;
    } else {
      continue;
    }
    if (!log.receiptProof) throw new RuntimeAdapterError('E_INTERNAL', `RESERVE_PROOF_MISSING:${log.transactionHash}`);
    const header = await loadHeader(log.blockNumber);
    const descendants: Record<string, unknown>[] = [];
    for (let d = log.blockNumber + 1; d <= tipHeight; d++) descendants.push(await loadHeader(d));
    items.push({ evidence: { header, proof: log.receiptProof, ...(descendants.length ? { descendants } : {}) }, encodedBatch });
  }
  return { observer, fromHeight: startHeight, toHeight, items };
}
