/**
 * Durable sender-side outbox, canonical receipt evidence builder, and CLI entrypoint
 * for `POST /api/reserve-deposit` attribution-tag delivery.
 *
 * Note on wallet deposit rails:
 * - React `/ui/` browser wallets deposit to Custody via off-chain `htlcPayment` (`uid:<userId>`) and do not run
 *   `ReserveDepositOutbox` in-browser.
 * - J-level `r2r` / `r2c` transfers are auto-ingested as `pending` by `custody/server.ts` (`reserve-page`).
 * - Signed J-batch attribution tags are delivered to `POST /api/reserve-deposit` via this module.
 */
import { Database } from 'bun:sqlite';
import { isHexString, JsonRpcProvider, toQuantity, ZeroHash } from 'ethers';
import { computeBatchHankoHash, J_BATCH_CONTRACT_LIMITS } from '../../core/jurisdiction/machine/batch';
import { createCanonicalReceiptProofs, type CanonicalRpcReceipt } from '../../core/jurisdiction/machine/receipt-codec';
import { Depository__factory } from '../../jurisdictions/typechain-types/factories/Depository.sol/Depository__factory';
import type { ReserveAttribution } from './attribution';
import type { HankoReceiptEvidence } from './receipt';

const HANKO_BATCH_TOPIC = Depository__factory.createInterface().getEvent('HankoBatchProcessed').topicHash.toLowerCase();
const MAX_PROOF_DESCENDANTS = 256;
const DEFAULT_OUTBOX_HTTP_TIMEOUT_MS = 15_000;
const PERMANENT_OUTBOX_ERRORS = [
  'CUSTODY_RESERVE_BEFORE_CUTOVER',
  'CUSTODY_RESERVE_ALREADY_ASSIGNED',
  'CUSTODY_RESERVE_CONFLICT',
] as const;

const isPermanentRejection = (status: number, errorMessage: string): boolean =>
  status === 400 && PERMANENT_OUTBOX_ERRORS.some(code => errorMessage.includes(code));

export type RpcSend = (method: string, params: unknown[]) => Promise<unknown>;
export type EnqueueReserveOutboxInput = {
  chainId: number; depository: string; payer: string; nonce: bigint; batchHash: string;
  txHash: string; blockNumber: number; encodedBatch: string; tag: ReserveAttribution;
  replaceHanko?: boolean;
};
export type ReserveOutboxEntry = Readonly<EnqueueReserveOutboxInput & {
  eventKey: string; attempts: number; lastError: string | null; createdAt: number;
}>;
type OutboxRow = {
  event_key: string; chain_id: number; depository: string; payer: string; nonce: string; batch_hash: string;
  tx_hash: string; block_number: number; encoded_batch: string; tag_description: string; tag_hanko: string;
  delivered_at: number | null; failed_at: number | null;
  attempts: number; last_error: string | null; created_at: number;
};

type SendReserveTagOptions = {
  outboxPath: string;
  custodyUrl: string;
  rpcSend: RpcSend;
  tipHeight?: number;
  tipConfirmedFinalized?: boolean;
  chainId?: number;
  depository?: string;
  entry?: EnqueueReserveOutboxInput;
  fetchImpl?: typeof fetch;
  httpTimeoutMs?: number;
};

async function fetchJsonBounded(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ status: number; ok: boolean; body: Record<string, unknown> | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { ...init, signal: controller.signal });
    const raw = await response.text();
    let body: Record<string, unknown> | null = null;
    if (raw.trim()) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>;
        }
      } catch {
        body = null;
      }
    }
    return { status: response.status, ok: response.ok, body };
  } catch (error) {
    if (controller.signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
      throw new Error(`CUSTODY_OUTBOX_HTTP_TIMEOUT:${timeoutMs}`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

const compactBlockHeader = (raw: Record<string, unknown>): Record<string, unknown> => {
  const { transactions: _t, uncles: _u, withdrawals: _w, ...compact } = raw;
  return compact;
};

/**
 * Builds canonical receipt + ascending descendant headers through `tipHeight` for `/api/reserve-deposit`.
 * Proof window bound: `tipHeight - blockNumber <= 256` J blocks (~4m16s at 1s devnet, ~51m at 12s EVM, ~2h08m at 30s XLNC).
 */
export async function buildReserveEvidence(
  blockNumber: number,
  txHash: string,
  tipHeight: number,
  rpcSend: RpcSend,
  depository?: string,
  expected?: { payer: string; batchHash: string; nonce: bigint },
): Promise<HankoReceiptEvidence> {
  if (
    !Number.isSafeInteger(blockNumber) || blockNumber < 1 ||
    !Number.isSafeInteger(tipHeight) || tipHeight < blockNumber ||
    tipHeight - blockNumber > MAX_PROOF_DESCENDANTS || !isHexString(txHash, 32)
  ) {
    throw new Error('CUSTODY_OUTBOX_EVIDENCE_RANGE_INVALID');
  }
  const normalizedTx = txHash.toLowerCase();
  const normalizedDep = depository?.toLowerCase();
  const rawHeader = (await rpcSend('eth_getBlockByNumber', [toQuantity(blockNumber), false])) as Record<string, unknown> | null;
  if (!rawHeader || typeof rawHeader['receiptsRoot'] !== 'string') throw new Error(`CUSTODY_OUTBOX_HEADER_MISSING:${blockNumber}`);
  const header = compactBlockHeader(rawHeader);
  const receipts = (await rpcSend('eth_getBlockReceipts', [toQuantity(blockNumber)])) as CanonicalRpcReceipt[] | null;
  if (!Array.isArray(receipts)) throw new Error(`CUSTODY_OUTBOX_RECEIPTS_MISSING:${blockNumber}`);
  const sorted = [...receipts].sort((a, b) => Number(a.transactionIndex) - Number(b.transactionIndex));
  const receiptIndex = sorted.findIndex(r => String(r.transactionHash ?? '').toLowerCase() === normalizedTx);
  const matchedReceipt = sorted[receiptIndex];
  if (receiptIndex < 0 || !matchedReceipt) throw new Error(`CUSTODY_OUTBOX_RECEIPT_MISSING:${normalizedTx}`);
  const expectedPayer = expected?.payer.toLowerCase();
  const expectedBatchHash = expected?.batchHash.toLowerCase();
  const expectedNonce = expected?.nonce;
  const receiptLogIndex = matchedReceipt.logs.findIndex(log => {
    if (normalizedDep && String(log.address ?? '').toLowerCase() !== normalizedDep) return false;
    if (String(log.topics[0] ?? '').toLowerCase() !== HANKO_BATCH_TOPIC) return false;
    if (expected) {
      if (String(log.topics[1] ?? '').toLowerCase() !== expectedPayer) return false;
      if (String(log.topics[2] ?? '').toLowerCase() !== expectedBatchHash) return false;
      if (typeof log.data !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(log.data) || BigInt(log.data) !== expectedNonce) return false;
    }
    return true;
  });
  if (receiptLogIndex < 0) throw new Error(`CUSTODY_OUTBOX_LOG_MISSING:${normalizedTx}`);
  const proof = (await createCanonicalReceiptProofs(sorted, String(header['receiptsRoot']))).get(receiptIndex);
  if (!proof) throw new Error(`CUSTODY_OUTBOX_PROOF_MISSING:${receiptIndex}`);
  const descendants: Record<string, unknown>[] = [];
  for (let height = blockNumber + 1; height <= tipHeight; height++) {
    const child = (await rpcSend('eth_getBlockByNumber', [toQuantity(height), false])) as Record<string, unknown> | null;
    if (!child) throw new Error(`CUSTODY_OUTBOX_DESCENDANT_MISSING:${height}`);
    descendants.push(compactBlockHeader(child));
  }
  return { header, proof: { ...proof, receiptLogIndex }, ...(descendants.length > 0 ? { descendants } : {}) };
}

/** Durable sender-side outbox binding each signed tag strictly to one `(chain, depository, payer, nonce, batchHash)`. */
export class ReserveDepositOutbox {
  readonly db: Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath, { create: true, strict: true });
    this.db.exec(`PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS reserve_outbox (
        event_key TEXT PRIMARY KEY, chain_id INTEGER NOT NULL, depository TEXT NOT NULL, payer TEXT NOT NULL,
        nonce TEXT NOT NULL, batch_hash TEXT NOT NULL, tx_hash TEXT NOT NULL, block_number INTEGER NOT NULL,
        encoded_batch TEXT NOT NULL, tag_description TEXT NOT NULL, tag_hanko TEXT NOT NULL,
        delivered_at INTEGER, failed_at INTEGER, last_error TEXT, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
        CHECK (delivered_at IS NULL OR failed_at IS NULL)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS reserve_outbox_tag_hanko ON reserve_outbox(tag_hanko);`);
  }

  close(): void { this.db.close(); }

  enqueue(input: EnqueueReserveOutboxInput): string {
    const depository = input.depository.toLowerCase();
    const payer = input.payer.toLowerCase();
    const batchHash = input.batchHash.toLowerCase();
    const txHash = input.txHash.toLowerCase();
    const encodedBatch = input.encodedBatch.toLowerCase();
    const hanko = input.tag.hanko.toLowerCase();
    if (
      !Number.isSafeInteger(input.chainId) || input.chainId <= 0 || !isHexString(depository, 20) ||
      !isHexString(payer, 32) || payer === ZeroHash || input.nonce <= 0n || !isHexString(batchHash, 32) ||
      !isHexString(txHash, 32) || !Number.isSafeInteger(input.blockNumber) || input.blockNumber < 1 ||
      encodedBatch.length > 2 + J_BATCH_CONTRACT_LIMITS.maxEncodedBatchBytes * 2 || !input.tag.description || !hanko ||
      computeBatchHankoHash(BigInt(input.chainId), depository, payer, encodedBatch, input.nonce) !== batchHash
    ) throw new Error('CUSTODY_OUTBOX_ENTRY_INVALID');
    const eventKey = `reserve:${input.chainId}:${depository}:${payer}:${input.nonce.toString()}`;
    return this.db.transaction(() => {
      const reused = this.db.query<{ event_key: string }, [string]>('SELECT event_key FROM reserve_outbox WHERE tag_hanko = ?').get(hanko);
      if (reused && reused.event_key !== eventKey) throw new Error('CUSTODY_OUTBOX_TAG_REUSED');
      const existing = this.db.query<OutboxRow, [string]>('SELECT * FROM reserve_outbox WHERE event_key = ?').get(eventKey);
      if (existing) {
        if (existing.failed_at !== null) {
          throw new Error(`CUSTODY_OUTBOX_ENTRY_TERMINATED:${existing.last_error ?? 'FAILED'}`);
        }
        if (
          existing.batch_hash !== batchHash ||
          existing.encoded_batch !== encodedBatch ||
          existing.tag_description !== input.tag.description
        ) {
          throw new Error('CUSTODY_OUTBOX_BINDING_CONFLICT');
        }
        if (existing.delivered_at !== null) {
          if (
            existing.tag_hanko !== hanko ||
            existing.tx_hash !== txHash ||
            existing.block_number !== input.blockNumber
          ) {
            throw new Error('CUSTODY_OUTBOX_BINDING_CONFLICT');
          }
          return eventKey;
        }
        if (existing.tag_hanko !== hanko) {
          const canReplaceHanko =
            input.replaceHanko === true ||
            (existing.last_error ?? '').includes('CUSTODY_RESERVE_TAG_SIGNATURE');
          if (!canReplaceHanko) {
            throw new Error('CUSTODY_OUTBOX_BINDING_CONFLICT');
          }
        }
        if (
          existing.tx_hash !== txHash ||
          existing.block_number !== input.blockNumber ||
          existing.tag_hanko !== hanko
        ) {
          const nextLastError = existing.tag_hanko !== hanko ? null : existing.last_error;
          this.db.run(
            'UPDATE reserve_outbox SET tx_hash = ?, block_number = ?, tag_hanko = ?, last_error = ? WHERE event_key = ? AND delivered_at IS NULL AND failed_at IS NULL',
            [txHash, input.blockNumber, hanko, nextLastError, eventKey],
          );
        }
        return eventKey;
      }
      this.db.run(
        `INSERT INTO reserve_outbox(event_key, chain_id, depository, payer, nonce, batch_hash, tx_hash, block_number,
         encoded_batch, tag_description, tag_hanko, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [eventKey, input.chainId, depository, payer, input.nonce.toString(), batchHash, txHash, input.blockNumber, encodedBatch, input.tag.description, hanko, Date.now()],
      );
      return eventKey;
    }).immediate();
  }

  pending(): ReserveOutboxEntry[] {
    return this.db
      .query<OutboxRow, []>(
        'SELECT * FROM reserve_outbox WHERE delivered_at IS NULL AND failed_at IS NULL ORDER BY created_at, event_key',
      )
      .all()
      .map(row => ({
        eventKey: row.event_key, chainId: row.chain_id, depository: row.depository, payer: row.payer,
        nonce: BigInt(row.nonce), batchHash: row.batch_hash, txHash: row.tx_hash, blockNumber: row.block_number,
        encodedBatch: row.encoded_batch, tag: { description: row.tag_description, hanko: row.tag_hanko },
        attempts: row.attempts, lastError: row.last_error, createdAt: row.created_at,
      }));
  }

  private async reconcileCanonicalInclusionBlock(
    entry: ReserveOutboxEntry,
    tipHeight: number,
    rpcSend: RpcSend,
  ): Promise<
    | { kind: 'confirmed'; blockNumber: number }
    | { kind: 'pending_finality'; blockNumber: number }
    | { kind: 'unmatched' }
  > {
    const raw = (await rpcSend('eth_getTransactionReceipt', [entry.txHash])) as {
      status?: unknown;
      blockNumber?: unknown;
      logs?: unknown;
    } | null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { kind: 'unmatched' };
    if (typeof raw.status !== 'string' || !/^0x[0-9a-fA-F]+$/.test(raw.status) || BigInt(raw.status) !== 1n) {
      return { kind: 'unmatched' };
    }
    if (typeof raw.blockNumber !== 'string' || !/^0x[0-9a-fA-F]+$/.test(raw.blockNumber)) return { kind: 'unmatched' };
    const canonicalBlock = Number(BigInt(raw.blockNumber));
    if (!Number.isSafeInteger(canonicalBlock) || canonicalBlock < 1) return { kind: 'unmatched' };
    if (!Array.isArray(raw.logs)) return { kind: 'unmatched' };
    const expectedDep = entry.depository.toLowerCase();
    const expectedPayer = entry.payer.toLowerCase();
    const expectedBatchHash = entry.batchHash.toLowerCase();
    const matched = raw.logs.some(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
      const log = item as { address?: unknown; topics?: unknown; data?: unknown };
      if (typeof log.address !== 'string' || log.address.toLowerCase() !== expectedDep) return false;
      if (!Array.isArray(log.topics) || log.topics.length !== 3) return false;
      if (typeof log.topics[0] !== 'string' || log.topics[0].toLowerCase() !== HANKO_BATCH_TOPIC) return false;
      if (typeof log.topics[1] !== 'string' || log.topics[1].toLowerCase() !== expectedPayer) return false;
      if (typeof log.topics[2] !== 'string' || log.topics[2].toLowerCase() !== expectedBatchHash) return false;
      if (typeof log.data !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(log.data)) return false;
      return BigInt(log.data) === entry.nonce;
    });
    if (!matched) return { kind: 'unmatched' };
    if (canonicalBlock !== entry.blockNumber) {
      this.db.run(
        'UPDATE reserve_outbox SET block_number = ? WHERE event_key = ? AND delivered_at IS NULL AND failed_at IS NULL',
        [canonicalBlock, entry.eventKey],
      );
    }
    if (canonicalBlock > tipHeight) return { kind: 'pending_finality', blockNumber: canonicalBlock };
    return { kind: 'confirmed', blockNumber: canonicalBlock };
  }

  async flush(
    custodyBaseUrl: string,
    opts: {
      tipHeight: number;
      tipConfirmedFinalized?: boolean;
      chainId?: number;
      depository?: string;
      rpcSend: RpcSend;
      fetchImpl?: typeof fetch;
      httpTimeoutMs?: number;
    },
  ): Promise<{ delivered: number; failed: number }> {
    const post = opts.fetchImpl ?? fetch;
    const httpTimeoutMs = opts.httpTimeoutMs ?? DEFAULT_OUTBOX_HTTP_TIMEOUT_MS;
    const tipConfirmedFinalized = opts.tipConfirmedFinalized === true;
    const filterChainId = opts.chainId;
    const filterDepository = opts.depository?.toLowerCase();
    if (tipConfirmedFinalized && (filterChainId === undefined || filterDepository === undefined)) {
      throw new Error('CUSTODY_OUTBOX_DOMAIN_REQUIRED');
    }
    const entries = this.pending().filter(entry => {
      if (filterChainId !== undefined && entry.chainId !== filterChainId) return false;
      if (filterDepository !== undefined && entry.depository !== filterDepository) return false;
      return true;
    });
    const canExpire = tipConfirmedFinalized && filterChainId !== undefined && filterDepository !== undefined;
    const endpoint = `${custodyBaseUrl.replace(/\/+$/, '')}/api/reserve-deposit`;
    let delivered = 0;
    let failed = 0;
    for (const entry of entries) {
      try {
        let effectiveBlock = entry.blockNumber;
        let reconcileRpcFailed = false;
        if (opts.tipHeight - effectiveBlock > MAX_PROOF_DESCENDANTS) {
          let reconciled:
            | { kind: 'confirmed'; blockNumber: number }
            | { kind: 'pending_finality'; blockNumber: number }
            | { kind: 'unmatched' } = { kind: 'unmatched' };
          try {
            reconciled = await this.reconcileCanonicalInclusionBlock(entry, opts.tipHeight, opts.rpcSend);
          } catch {
            reconcileRpcFailed = true;
          }
          if (reconciled.kind === 'pending_finality') {
            this.db.run(
              'UPDATE reserve_outbox SET last_error = ?, attempts = attempts + 1 WHERE event_key = ? AND delivered_at IS NULL AND failed_at IS NULL',
              [`CUSTODY_OUTBOX_AWAITING_FINALITY:${reconciled.blockNumber}:${opts.tipHeight}`, entry.eventKey],
            );
            continue;
          }
          if (reconciled.kind === 'confirmed') effectiveBlock = reconciled.blockNumber;
          if (opts.tipHeight - effectiveBlock > MAX_PROOF_DESCENDANTS) {
            const confirmedPastWindow = reconciled.kind === 'confirmed' && !reconcileRpcFailed;
            const prunedDomainProbe = canExpire && (reconcileRpcFailed || reconciled.kind === 'unmatched');
            if (confirmedPastWindow || prunedDomainProbe) {
              // Inclusion is either positively confirmed past the 256-descendant proof
              // window, or the finalized domain is confirmed while the sender RPC pruned
              // the receipt: attempt late attribution via { eventKey, tag }. Custody
              // accepts only transfers it already recorded; unknown keys stay retryable
              // and never trigger terminal expiry during prunedDomainProbe.
              let lateRes: { status: number; ok: boolean; body: Record<string, unknown> | null };
              try {
                lateRes = await fetchJsonBounded(
                  post,
                  endpoint,
                  {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({
                      eventKey: entry.eventKey,
                      tag: entry.tag,
                    }),
                  },
                  httpTimeoutMs,
                );
              } catch (postError) {
                if (prunedDomainProbe) {
                  const msg = postError instanceof Error ? postError.message : String(postError);
                  throw new Error(`CUSTODY_OUTBOX_UNMATCHED_RECEIPT:${effectiveBlock}:${opts.tipHeight}:${msg}`);
                }
                throw postError;
              }
              const body = lateRes.body;
              if (lateRes.status === 200 && body?.['ok'] === true) {
                const updated = this.db.run(
                  'UPDATE reserve_outbox SET delivered_at = ?, last_error = NULL, attempts = attempts + 1 WHERE event_key = ? AND delivered_at IS NULL AND failed_at IS NULL',
                  [Date.now(), entry.eventKey],
                );
                if (Number(updated.changes) === 1) delivered += 1;
                continue;
              }
              const errMsg = typeof body?.['error'] === 'string'
                ? body['error']
                : `HTTP_${lateRes.status}:${lateRes.status === 200 ? 'DELIVERY_REJECTED' : 'DELIVERY_FAILED'}`;
              if (
                confirmedPastWindow &&
                lateRes.status === 400 &&
                (errMsg.startsWith('CUSTODY_RESERVE_BEFORE_CUTOVER') ||
                  errMsg.startsWith('CUSTODY_RESERVE_ALREADY_ASSIGNED') ||
                  errMsg.startsWith('CUSTODY_RESERVE_CONFLICT'))
              ) {
                const updated = this.db.run(
                  'UPDATE reserve_outbox SET failed_at = ?, last_error = ?, attempts = attempts + 1 WHERE event_key = ? AND delivered_at IS NULL AND failed_at IS NULL',
                  [Date.now(), errMsg, entry.eventKey],
                );
                if (Number(updated.changes) === 1) failed += 1;
                continue;
              }
              if (prunedDomainProbe) {
                throw new Error(`CUSTODY_OUTBOX_UNMATCHED_RECEIPT:${effectiveBlock}:${opts.tipHeight}:${errMsg}`);
              }
              throw new Error(errMsg);
            }
            if (!canExpire && reconciled.kind !== 'confirmed') {
              throw new Error(`CUSTODY_OUTBOX_EVIDENCE_EXPIRED:${effectiveBlock}:${opts.tipHeight}`);
            }
            // Unmatched receipt or transient RPC failure is never proof the tag is
            // undeliverable: throw so the outer catch records last_error, increments
            // attempts, leaves failed_at = NULL, and reports failed += 1 for retry.
            throw new Error(
              reconcileRpcFailed
                ? `CUSTODY_OUTBOX_EVIDENCE_EXPIRED:${effectiveBlock}:${opts.tipHeight}`
                : `CUSTODY_OUTBOX_UNMATCHED_RECEIPT:${effectiveBlock}:${opts.tipHeight}`,
            );
          }
        }
        let evidence: HankoReceiptEvidence;
        try {
          evidence = await buildReserveEvidence(
            effectiveBlock,
            entry.txHash,
            opts.tipHeight,
            opts.rpcSend,
            entry.depository,
            { payer: entry.payer, batchHash: entry.batchHash, nonce: entry.nonce },
          );
        } catch (evidenceError) {
          if (effectiveBlock !== entry.blockNumber) throw evidenceError;
          let reconciled:
            | { kind: 'confirmed'; blockNumber: number }
            | { kind: 'pending_finality'; blockNumber: number }
            | { kind: 'unmatched' };
          try {
            reconciled = await this.reconcileCanonicalInclusionBlock(entry, opts.tipHeight, opts.rpcSend);
          } catch {
            throw evidenceError;
          }
          if (reconciled.kind === 'pending_finality') {
            this.db.run(
              'UPDATE reserve_outbox SET last_error = ?, attempts = attempts + 1 WHERE event_key = ? AND delivered_at IS NULL AND failed_at IS NULL',
              [`CUSTODY_OUTBOX_AWAITING_FINALITY:${reconciled.blockNumber}:${opts.tipHeight}`, entry.eventKey],
            );
            continue;
          }
          if (reconciled.kind !== 'confirmed' || opts.tipHeight - reconciled.blockNumber > MAX_PROOF_DESCENDANTS) {
            throw evidenceError;
          }
          effectiveBlock = reconciled.blockNumber;
          evidence = await buildReserveEvidence(
            effectiveBlock,
            entry.txHash,
            opts.tipHeight,
            opts.rpcSend,
            entry.depository,
            { payer: entry.payer, batchHash: entry.batchHash, nonce: entry.nonce },
          );
        }
        const response = await fetchJsonBounded(
          post,
          endpoint,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ evidence, encodedBatch: entry.encodedBatch, tag: entry.tag }),
          },
          httpTimeoutMs,
        );
        const body = response.body;
        if (response.status !== 200 || body?.['ok'] !== true) {
          const message = `HTTP_${response.status}:${String(body?.['error'] ?? 'DELIVERY_REJECTED')}`;
          if (isPermanentRejection(response.status, message)) {
            const updated = this.db.run(
              'UPDATE reserve_outbox SET failed_at = ?, last_error = ?, attempts = attempts + 1 WHERE event_key = ? AND delivered_at IS NULL AND failed_at IS NULL',
              [Date.now(), message.slice(0, 500), entry.eventKey],
            );
            if (Number(updated.changes) === 1) failed += 1;
            continue;
          }
          throw new Error(message);
        }
        const updated = this.db.run(
          'UPDATE reserve_outbox SET delivered_at = ?, last_error = NULL, attempts = attempts + 1 WHERE event_key = ? AND delivered_at IS NULL AND failed_at IS NULL',
          [Date.now(), entry.eventKey],
        );
        if (Number(updated.changes) === 1) delivered += 1;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const updated = this.db.run(
          'UPDATE reserve_outbox SET last_error = ?, attempts = attempts + 1 WHERE event_key = ? AND delivered_at IS NULL AND failed_at IS NULL',
          [reason.slice(0, 500), entry.eventKey],
        );
        if (Number(updated.changes) === 1) failed += 1;
      }
    }
    return { delivered, failed };
  }
}

type CustodyFinalizedAnchor = { height: number; chainId: number | null; depository: string | null };

async function probeCustodyFinalizedAnchor(
  custodyBaseUrl: string,
  fetchImpl: typeof fetch,
  httpTimeoutMs: number,
): Promise<CustodyFinalizedAnchor | null> {
  const healthUrl = `${custodyBaseUrl.replace(/\/+$/, '')}/api/health`;
  try {
    const response = await fetchJsonBounded(fetchImpl, healthUrl, { method: 'GET' }, httpTimeoutMs);
    if (!response.ok) return null;
    const body = response.body as {
      custody?: { lastFinalizedJHeight?: unknown; chainId?: unknown; depository?: unknown };
    } | null;
    const height = body?.custody?.lastFinalizedJHeight;
    if (typeof height !== 'number' || !Number.isSafeInteger(height) || height < 1) return null;
    const rawChainId = body?.custody?.chainId;
    const chainId =
      typeof rawChainId === 'number' && Number.isSafeInteger(rawChainId) && rawChainId > 0 ? rawChainId : null;
    const rawDepository = body?.custody?.depository;
    const depository =
      typeof rawDepository === 'string' && isHexString(rawDepository.toLowerCase(), 20)
        ? rawDepository.toLowerCase()
        : null;
    return { height, chainId, depository };
  } catch {
    return null;
  }
}

export async function enqueueAndFlushReserveTag(options: SendReserveTagOptions): Promise<{
  eventKey: string | null;
  delivered: number;
  failed: number;
  pendingCount: number;
}> {
  const outbox = new ReserveDepositOutbox(options.outboxPath);
  try {
    const explicitChainId = options.chainId;
    const explicitDepository = options.depository?.toLowerCase();
    if (
      options.entry !== undefined &&
      ((explicitChainId !== undefined && options.entry.chainId !== explicitChainId) ||
        (explicitDepository !== undefined && options.entry.depository.toLowerCase() !== explicitDepository))
    ) {
      throw new Error('CUSTODY_OUTBOX_DOMAIN_CONFLICT');
    }
    const requestedChainId = explicitChainId ?? options.entry?.chainId;
    const requestedDepository = explicitDepository ?? options.entry?.depository.toLowerCase();
    if (
      options.tipHeight !== undefined &&
      options.tipConfirmedFinalized === true &&
      (requestedChainId === undefined || requestedDepository === undefined)
    ) {
      throw new Error('CUSTODY_OUTBOX_DOMAIN_REQUIRED');
    }
    const fetchImpl = options.fetchImpl ?? fetch;
    const httpTimeoutMs = options.httpTimeoutMs ?? DEFAULT_OUTBOX_HTTP_TIMEOUT_MS;
    const custodyAnchor = await probeCustodyFinalizedAnchor(options.custodyUrl, fetchImpl, httpTimeoutMs);
    if (
      custodyAnchor !== null &&
      custodyAnchor.chainId !== null &&
      requestedChainId !== undefined &&
      custodyAnchor.chainId !== requestedChainId
    ) {
      throw new Error('CUSTODY_OUTBOX_DOMAIN_CONFLICT');
    }
    if (
      custodyAnchor !== null &&
      custodyAnchor.depository !== null &&
      requestedDepository !== undefined &&
      custodyAnchor.depository !== requestedDepository
    ) {
      throw new Error('CUSTODY_OUTBOX_DOMAIN_CONFLICT');
    }
    const filterChainId = requestedChainId ?? custodyAnchor?.chainId;
    const filterDepository = (requestedDepository ?? custodyAnchor?.depository)?.toLowerCase();
    if (
      options.tipConfirmedFinalized === true &&
      (filterChainId === undefined || filterDepository === undefined)
    ) {
      throw new Error('CUSTODY_OUTBOX_DOMAIN_REQUIRED');
    }
    const eventKey = options.entry ? outbox.enqueue(options.entry) : null;
    let resolvedTip: number;
    let tipConfirmedFinalized: boolean;
    if (options.tipHeight !== undefined) {
      resolvedTip = options.tipHeight;
      tipConfirmedFinalized =
        options.tipConfirmedFinalized === true ||
        (options.tipConfirmedFinalized === undefined &&
          custodyAnchor !== null &&
          custodyAnchor.chainId !== null &&
          custodyAnchor.depository !== null &&
          custodyAnchor.chainId === filterChainId &&
          custodyAnchor.depository === filterDepository &&
          options.tipHeight <= custodyAnchor.height);
    } else if (custodyAnchor !== null) {
      resolvedTip = custodyAnchor.height;
      tipConfirmedFinalized =
        custodyAnchor.chainId !== null &&
        custodyAnchor.depository !== null &&
        custodyAnchor.chainId === filterChainId &&
        custodyAnchor.depository === filterDepository;
    } else {
      resolvedTip = Number((await options.rpcSend('eth_blockNumber', [])) as string);
      tipConfirmedFinalized = false;
    }
    if (!Number.isSafeInteger(resolvedTip) || resolvedTip < 1) {
      throw new Error(`CUSTODY_SEND_TAG_TIP_INVALID:${String(resolvedTip)}`);
    }
    const { delivered, failed } = await outbox.flush(options.custodyUrl, {
      tipHeight: resolvedTip,
      tipConfirmedFinalized,
      ...(typeof filterChainId === 'number' ? { chainId: filterChainId } : {}),
      ...(filterDepository !== undefined ? { depository: filterDepository } : {}),
      rpcSend: options.rpcSend,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.httpTimeoutMs !== undefined ? { httpTimeoutMs: options.httpTimeoutMs } : {}),
    });
    return { eventKey, delivered, failed, pendingCount: outbox.pending().length };
  } finally {
    outbox.close();
  }
}

const readFlag = (args: readonly string[], name: string): string | undefined => {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`MISSING_FLAG_VALUE:${name}`);
  return value;
};

const requireFlag = (args: readonly string[], name: string): string => {
  const value = readFlag(args, name);
  if (!value) throw new Error(`MISSING_REQUIRED_FLAG:${name}`);
  return value;
};

async function runSendReserveTagCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const outboxPath = requireFlag(argv, '--outbox');
  const custodyUrl = requireFlag(argv, '--custody-url');
  const rpcUrl = requireFlag(argv, '--rpc-url');
  const tipRaw = readFlag(argv, '--tip-height');
  const chainIdRaw = readFlag(argv, '--chain-id');
  const depositoryRaw = readFlag(argv, '--depository');
  let parsedChainId: number | undefined;
  if (chainIdRaw !== undefined) {
    parsedChainId = Number(chainIdRaw);
    if (!Number.isSafeInteger(parsedChainId) || parsedChainId <= 0) {
      throw new Error(`CUSTODY_OUTBOX_CHAIN_ID_INVALID:${chainIdRaw}`);
    }
  }
  let parsedDepository: string | undefined;
  if (depositoryRaw !== undefined) {
    parsedDepository = depositoryRaw.toLowerCase();
    if (!isHexString(parsedDepository, 20)) {
      throw new Error(`CUSTODY_OUTBOX_DEPOSITORY_INVALID:${depositoryRaw}`);
    }
  }
  const txHash = readFlag(argv, '--tx-hash');
  let entry: EnqueueReserveOutboxInput | undefined;
  if (txHash) {
    if (parsedChainId === undefined) throw new Error('MISSING_REQUIRED_FLAG:--chain-id');
    if (parsedDepository === undefined) throw new Error('MISSING_REQUIRED_FLAG:--depository');
    entry = {
      chainId: parsedChainId,
      depository: parsedDepository,
      payer: requireFlag(argv, '--payer'),
      nonce: BigInt(requireFlag(argv, '--nonce')),
      batchHash: requireFlag(argv, '--batch-hash'),
      txHash,
      blockNumber: Number(requireFlag(argv, '--block-number')),
      encodedBatch: requireFlag(argv, '--encoded-batch'),
      tag: {
        description: requireFlag(argv, '--description'),
        hanko: requireFlag(argv, '--hanko'),
      },
      ...(argv.includes('--replace-hanko') ? { replaceHanko: true } : {}),
    };
  }
  const provider = new JsonRpcProvider(rpcUrl);
  try {
    const rpcSend: RpcSend = (method, params) => provider.send(method, params);
    const result = await enqueueAndFlushReserveTag({
      outboxPath,
      custodyUrl,
      rpcSend,
      ...(parsedChainId !== undefined ? { chainId: parsedChainId } : {}),
      ...(parsedDepository !== undefined ? { depository: parsedDepository } : {}),
      ...(tipRaw ? { tipHeight: Number(tipRaw) } : {}),
      ...(argv.includes('--tip-finalized') ? { tipConfirmedFinalized: true } : {}),
      ...(entry ? { entry } : {}),
    });
    const ok = result.failed === 0 && result.pendingCount === 0;
    process.stdout.write(`${JSON.stringify({ ok, ...result, tipQuery: tipRaw ? toQuantity(Number(tipRaw)) : 'latest' })}\n`);
    if (!ok) process.exitCode = 1;
  } finally {
    provider.destroy();
  }
}

if (import.meta.main) {
  runSendReserveTagCli().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
