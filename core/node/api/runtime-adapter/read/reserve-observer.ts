/**
 * Committed reserve observer and finalized reserve-transfer page projection for Custody J-block sync.
 *
 * Downtime bounds:
 * - Direct `/api/reserve-deposit` / `ReserveDepositOutbox` proof against current tip: <= 256 J blocks
 *   (~4m16s at 1s devnet, ~51m at 12s EVM, ~2h08m at 30s XLNC).
 * - `reserve-page` daemon sync: any downtime and any quiet time. The entity finalizes J heights only when it has a
 *   frame, so its tip can jump by thousands of blocks. A page then stands on an older block, proven from the finalized
 *   tip by parent hashes. Old Runtime state is never replayed for it, so a scan holds no lock of the store.
 */
import { toQuantity } from 'ethers';
import { accountStateDomainFromJurisdiction, sameAccountStateDomain } from '../../../../account/commitment/state-root';
import type { ConsensusConfig, EntityState } from '../../../../entity/types';
import { ANCESTOR_STEP, createAncestorWalk, type AncestorWalk } from '../../../../jurisdiction/adapter/receipt/ancestors';
import { readAuthenticatedReceiptRange } from '../../../../jurisdiction/adapter/receipt/reader';
import { batchOpCount, computeBatchHankoHash, decodeJBatch } from '../../../../jurisdiction/machine/batch';
import { createCertifiedBoardProof, getCertifiedBoardNodeStore } from '../../../../jurisdiction/machine/board-registry';
import { requireJurisdictionChainId } from '../../../../jurisdiction/machine/jurisdiction-stack';
import type { CanonicalReceiptMptProof } from '../../../../jurisdiction/machine/receipt-codec';
import { toEntityId } from '../../../../protocol/identity';
import { ensureRuntimeInfrastructure } from '../../../../runtime/envelope/replica-envelope';
import { createStructuredLogger } from '../../../../support/logger';
import { withRuntimeCommittedRead } from '../../../../runtime/frame/lifecycle/writer-lock';
import type { AccountStateDomain } from '../../../../types/account';
import type { CertifiedBoardProof, CertifiedBoardRegistryState } from '../../../../types/entity-board-registry';
import type { JHistoryFinality } from '../../../../types/jurisdiction-events';
import { Depository__factory } from '../../../../../jurisdictions/typechain-types/factories/Depository.sol/Depository__factory';
import { detachRuntimeAdapterPayload } from '../codec';
import { RuntimeAdapterError } from '../errors';
import type { RuntimeAdapterReadQuery } from '../types';
import {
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
const reserveObserverLog = createStructuredLogger('runtime.reserve_observer');

/**
 * Extracts `encodedBatch` from `processBatch(bytes32,bytes,bytes,uint256)` calldata
 * by ABI offset and length without requiring trailing 32-byte padding on `hankoData`.
 * Solidity bounds calldata `bytes` by its encoded length, so a valid mined transaction
 * with a 65-byte Hanko may omit the trailing 31 zero-padding bytes.
 */
const extractProcessBatchEncodedBytes = (input: string): string | null => {
  if (!input.startsWith('0x') && !input.startsWith('0X')) return null;
  const hex = input.slice(2);
  if (hex.length < 8 + 64 * 4 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return null;
  const argsHex = hex.slice(8);
  const readWord = (byteOffset: number): bigint | null => {
    const start = byteOffset * 2;
    if (byteOffset < 0 || start + 64 > argsHex.length) return null;
    return BigInt(`0x${argsHex.slice(start, start + 64)}`);
  };
  const batchOffset = readWord(32);
  if (batchOffset === null || batchOffset > BigInt(argsHex.length / 2)) return null;
  const offsetNum = Number(batchOffset);
  const batchLen = readWord(offsetNum);
  if (batchLen === null) return null;
  const lenNum = Number(batchLen);
  if (!Number.isSafeInteger(lenNum) || lenNum < 0) return null;
  const dataStart = (offsetNum + 32) * 2;
  const dataEnd = dataStart + lenNum * 2;
  if (dataEnd > argsHex.length) return null;
  return `0x${argsHex.slice(dataStart, dataEnd).toLowerCase()}`;
};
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
  /** The block that the evidence of every item leads to: the observer's finalized tip or a proven ancestor of it. */
  anchor: { height: number; blockHash: string };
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

/** Everybody that has an Account with this Entity on its own `(chainId, depositoryAddress)`. Accounts are never removed. */
function stackCounterparties(state: EntityState): { expected: AccountStateDomain; peers: string[] } {
  const jurisdiction = state.config.jurisdiction;
  if (!jurisdiction) throw new RuntimeAdapterError('E_BAD_QUERY', 'reserve observer requires entity jurisdiction');
  const expected: AccountStateDomain = {
    chainId: requireJurisdictionChainId(jurisdiction.chainId),
    depositoryAddress: jurisdiction.depositoryAddress.toLowerCase(),
  };
  const peers: string[] = [];
  for (const [peerId, account] of state.accounts.entries()) {
    const domain = (account as { state?: { domain?: AccountStateDomain } } | undefined)?.state?.domain;
    if (!domain) continue;
    try {
      if (sameAccountStateDomain(domain, expected)) peers.push(peerId.toLowerCase());
    } catch {
      continue;
    }
  }
  return { expected, peers };
}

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
  const { expected, peers } = stackCounterparties(state);
  const hubs: string[] = [];
  for (const peerId of peers) {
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

const ancestorWalkOf = (env: RuntimeAdapterResolveContext['env'], key: string): AncestorWalk => {
  const walks = (ensureRuntimeInfrastructure(env).reserveScanAncestors ??= new Map());
  const walk = walks.get(key) ?? createAncestorWalk();
  walks.set(key, walk);
  return walk;
};

type PageAnchor = RuntimeAdapterReservePage['anchor'];

/** The block that proves one page: the finalized tip, or an older ancestor when the tip is too far away. */
const choosePageAnchor = async (
  walk: AncestorWalk,
  send: (method: string, params: unknown[]) => Promise<unknown>,
  tip: PageAnchor,
  startHeight: number,
  limit: number,
  chainId: number,
): Promise<PageAnchor | null> => {
  if (tip.height - startHeight <= MAX_PROOF_DESCENDANTS) {
    walk.reset();
    return tip;
  }
  // Rounding up adds less than one step, so the anchor stays within the 256 blocks that a proof may span.
  const last = startHeight + Math.min(limit, MAX_PROOF_DESCENDANTS - ANCESTOR_STEP) - 1;
  const height = Math.ceil(last / ANCESTOR_STEP) * ANCESTOR_STEP;
  const blockHash = await walk.prove(send, tip, height, startHeight, chainId);
  return blockHash ? { height, blockHash } : null;
};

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
  const limit = readBoundedLimit(query?.limit, 64);
  const observerQuery = query?.hubIds !== undefined ? { hubIds: query.hubIds } : undefined;
  const { observer, send, peers } = await withRuntimeCommittedRead(ctx.env, () => {
    const snap = readReserveObserver(ctx, entityId, observerQuery);
    const replica = findReplica(ctx.env, entityId);
    const live = snap.config.jurisdiction ? ctx.env.infrastructure?.liveJAdapters?.get(snap.config.jurisdiction.name) : undefined;
    const rpc = live?.provider as { send?: (method: string, params: unknown[]) => Promise<unknown> } | undefined;
    return {
      observer: detachRuntimeAdapterPayload(snap),
      peers: new Set(replica ? stackCounterparties(replica.state).peers : []),
      send: typeof rpc?.send === 'function' ? rpc.send.bind(rpc) : null,
    };
  });
  const finalized = observer.lastFinalizedJHeight;
  if (rawFrom > finalized + 1) throw new RuntimeAdapterError('E_BAD_QUERY', `CUSTODY_RESERVE_CURSOR_AHEAD:${rawFrom}:${finalized}`);
  const finalizedHash = observer.jHistoryFinality?.tipBlockHash;
  const tip = { height: finalized, blockHash: String(finalizedHash ?? '').toLowerCase() };
  if (finalized === 0) return { observer, anchor: tip, fromHeight: rawFrom, toHeight: 0, items: [] };
  if (rawFrom === finalized + 1) return { observer, anchor: tip, fromHeight: rawFrom, toHeight: finalized, items: [] };
  if (!send || !observer.config.jurisdiction) throw new RuntimeAdapterError('E_INTERNAL', 'CUSTODY_RESERVE_RPC_UNAVAILABLE', true);
  if (observer.jHistoryFinality?.finalizedThroughHeight !== finalized || !isNonZeroBytes32Hex(finalizedHash)) {
    throw new RuntimeAdapterError('E_INTERNAL', 'CUSTODY_RESERVE_ANCHOR_MISSING');
  }

  const startHeight = rawFrom === 0 ? 1 : rawFrom;
  const chainId = requireJurisdictionChainId(observer.config.jurisdiction.chainId);
  const depository = observer.config.jurisdiction.depositoryAddress.toLowerCase();
  const walk = ancestorWalkOf(ctx.env, `${observer.entityId}:${chainId}:${depository}`);
  const anchor = await choosePageAnchor(walk, send, tip, startHeight, limit, chainId);
  // The walk down to this page is longer than one request may read. An empty page keeps the cursor where it is.
  if (!anchor) return { observer, anchor: tip, fromHeight: startHeight, toHeight: startHeight - 1, items: [] };

  const { height: tipHeight, blockHash: tipHash } = anchor;
  const toHeight = Math.min(tipHeight, startHeight + limit - 1);
  const range = await readAuthenticatedReceiptRange(send, startHeight, tipHeight, [depository], { chainId });
  const rangeTip = range.headers.at(-1);
  if (!rangeTip || rangeTip.jHeight !== tipHeight || rangeTip.jBlockHash.toLowerCase() !== tipHash) {
    walk.reset();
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
      (typeof log.transactionIndex !== 'number' && typeof log.transactionIndex !== 'string') ||
      BigInt(tx.transactionIndex) !== BigInt(log.transactionIndex) ||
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
    const encodedBatch = extractProcessBatchEncodedBytes(tx.input);
    if (encodedBatch === null) {
      throw new RuntimeAdapterError('E_INTERNAL', `CUSTODY_RESERVE_BATCH_DECODE_FAILED:${log.transactionHash}`);
    }
    const [issuer, batchHash] = [log.topics[1], log.topics[2]];
    if (!issuer || !batchHash || !log.data || log.data.length !== 66 ||
        computeBatchHankoHash(BigInt(chainId), depository, issuer, encodedBatch, BigInt(log.data)) !== batchHash.toLowerCase()) {
      throw new RuntimeAdapterError('E_INTERNAL', `CUSTODY_RESERVE_BATCH_DECODE_FAILED:${log.transactionHash}`);
    }
    let batch: ReturnType<typeof decodeJBatch>;
    try { batch = decodeJBatch(encodedBatch); }
    catch (error) {
      reserveObserverLog.warn('reserve_page.undecodable_verified_batch', {
        chainId,
        txHash: log.transactionHash,
        blockNumber: log.blockNumber,
        batchHash,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    const [reserve] = batch.reserveToReserve;
    const [collateral] = batch.reserveToCollateral;
    const op = reserve ?? collateral;
    if (batchOpCount(batch) !== 1 || !op || op.receivingEntity.toLowerCase() !== target) continue;
    if (reserve) {
      if (reserve.amount <= 0n) continue;
    } else if (collateral) {
      // Custody decides which hubs count. It has to see a payment through one that is no longer on its list.
      const firstPair = collateral.pairs[0];
      if (
        collateral.pairs.length !== 1 ||
        firstPair === undefined ||
        !peers.has(firstPair.entity.toLowerCase())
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
  return { observer, anchor, fromHeight: startHeight, toHeight, items };
}
