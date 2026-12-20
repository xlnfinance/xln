import type { EntityState } from '../../core/entity/types';
import { J_BATCH_CONTRACT_LIMITS } from '../../core/jurisdiction/machine/batch';
import type { CustodyStore } from '../store';
import {
  assertVerifiedReserveDeposit,
  assertVerifiedReserveTransfer,
  decodeVerifiedReserveTransfer,
  verifyRecordedReserveAttribution,
  verifyReserveAttribution,
  type RecordedReserveTransfer,
  type ReserveAttribution,
  type VerifiedReserveDeposit,
  type VerifiedReserveTransfer,
} from './attribution';
import { localAnchor, peekReceiptBatchIssuer, verifyHankoBatchReceipt, type HankoReceiptEvidence } from './receipt';

const RESERVE_CURSOR_KEY = 'reserve_j_height';
const RESERVE_CUTOVER_KEY = 'reserve_cutover_j_height';
const POSITIVE_INT_PATTERN = /^[1-9][0-9]*$/;

export const reserveCursorHeight = (store: CustodyStore): number => store.getStateNumber(RESERVE_CURSOR_KEY, 0);

export const reserveCutoverHeight = (store: CustodyStore): number | null => {
  const row = store.db
    .query<{ value: string }, [string]>('SELECT value FROM service_state WHERE key = ?1')
    .get(RESERVE_CUTOVER_KEY);
  if (!row) return null;
  if (!POSITIVE_INT_PATTERN.test(row.value)) {
    throw new Error(`CUSTODY_RESERVE_CUTOVER_INVALID:${row.value}`);
  }
  const value = Number(row.value);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`CUSTODY_RESERVE_CUTOVER_INVALID:${row.value}`);
  }
  return value;
};

/** Permanently binds this ledger to the observer entity and reserve jurisdiction stack. */
export function bindReserveObserverDomain(store: CustodyStore, observerState: EntityState): string {
  const anchor = localAnchor(observerState);
  const recipient = observerState.entityId.toLowerCase();
  return store.db
    .transaction(() => {
      const normalizedStack = anchor.stackKey.toLowerCase();
      store.bind('deposit_recipient', recipient);
      store.bind('reserve_stack', normalizedStack);
      return normalizedStack;
    })
    .immediate();
}

/**
 * Pins the one-time finalized J cutover height for reserve auto-accounting.
 * Never deletes existing rows from the ledger; cleanup of retired testnet rows is a separate backup-gated step.
 */
export function ensureReserveCutoverHeight(
  store: CustodyStore,
  finalizedJHeight: number,
): { cutoverHeight: number; pinnedNow: boolean } {
  if (!Number.isSafeInteger(finalizedJHeight) || finalizedJHeight < 1) {
    throw new Error(`CUSTODY_RESERVE_CUTOVER_INVALID:${String(finalizedJHeight)}`);
  }
  return store.db
    .transaction(() => {
      const existing = reserveCutoverHeight(store);
      if (existing !== null) {
        return { cutoverHeight: existing, pinnedNow: false };
      }
      store.setStateNumber(RESERVE_CUTOVER_KEY, finalizedJHeight);
      if (reserveCursorHeight(store) < finalizedJHeight) {
        store.setStateNumber(RESERVE_CURSOR_KEY, finalizedJHeight);
      }
      return { cutoverHeight: finalizedJHeight, pinnedNow: true };
    })
    .immediate();
}

export const advanceReserveCursorHeight = (store: CustodyStore, toHeight: number): void => {
  if (!Number.isSafeInteger(toHeight) || toHeight < 0) {
    throw new Error(`CUSTODY_RESERVE_CURSOR_INVALID:${String(toHeight)}`);
  }
  store.db
    .transaction(() => {
      const current = reserveCursorHeight(store);
      if (toHeight < current) throw new Error(`CUSTODY_RESERVE_CURSOR_REGRESSED:${current}->${toHeight}`);
      if (toHeight > current) store.setStateNumber(RESERVE_CURSOR_KEY, toHeight);
    })
    .immediate();
};

function transferRecord(transfer: VerifiedReserveTransfer) {
  // The signature can arrive later and must not affect the original transfer's identity.
  return JSON.stringify(transfer, (key, value: unknown) => {
    if (key === 'userId' || key === 'description' || key === 'hanko') return undefined;
    return typeof value === 'bigint' ? value.toString() : value;
  });
}

// Persist the executed operation first. An absent or invalid signature must never roll this back.
export function recordReserveTransfer(store: CustodyStore, transfer: VerifiedReserveTransfer) {
  assertVerifiedReserveTransfer(transfer);
  const record = transferRecord(transfer);
  const { eventKey, receivingEntity, stackKey, tokenId, amountMinor, payer, height, timestamp } = transfer;
  return store.db
    .transaction(() => {
      const cutover = reserveCutoverHeight(store);
      if (store.requireReserveCutover && cutover === null) {
        throw new Error('CUSTODY_RESERVE_CUTOVER_REQUIRED');
      }
      if (cutover !== null && height <= cutover) {
        throw new Error(`CUSTODY_RESERVE_BEFORE_CUTOVER:${height}:${cutover}`);
      }
      store.bind('deposit_recipient', receivingEntity);
      store.bind('reserve_stack', stackKey);
      const result = store.db.run(
        `INSERT INTO deposits(event_key, token_id, amount_minor, from_entity_id, frame_height, created_at,
       description, reserve_transfer) VALUES (?,?,?,?,?,?,'',?) ON CONFLICT(event_key) DO NOTHING`,
        [eventKey, tokenId, amountMinor.toString(), payer, height, timestamp * 1000, record],
      );
      if (
        !result.changes &&
        !store.db.query('SELECT 1 FROM deposits WHERE event_key=? AND reserve_transfer=?').get(eventKey, record)
      )
        throw new Error('CUSTODY_RESERVE_CONFLICT');
      return result.changes === 1;
    })
    .immediate();
}

// Claim exactly once, even after a restart or a second signature naming another customer.
// An operator's prior manual assignment also wins over a late signature.
export function assignSignedReserve(store: CustodyStore, deposit: VerifiedReserveDeposit) {
  assertVerifiedReserveDeposit(deposit);
  const { description, userId, hanko, eventKey } = deposit;
  return store.db
    .transaction(() => {
      const cutover = reserveCutoverHeight(store);
      if (store.requireReserveCutover && cutover === null) {
        throw new Error('CUSTODY_RESERVE_CUTOVER_REQUIRED');
      }
      if (cutover !== null && deposit.height <= cutover) {
        throw new Error(`CUSTODY_RESERVE_BEFORE_CUTOVER:${deposit.height}:${cutover}`);
      }
      const existing = store.db
        .query<{ user_id: string | null; description: string; attribution_hanko: string | null }, [string, string]>(
          'SELECT user_id, description, attribution_hanko FROM deposits WHERE event_key=? AND reserve_transfer=?',
        )
        .get(eventKey, transferRecord(deposit));
      if (!existing) throw new Error('CUSTODY_RESERVE_NOT_RECORDED');
      if (existing.user_id !== null) {
        if (existing.user_id !== userId || existing.description !== description)
          throw new Error('CUSTODY_RESERVE_ALREADY_ASSIGNED');
        return false;
      }
      if (existing.attribution_hanko !== null && existing.description !== description)
        throw new Error('CUSTODY_RESERVE_ALREADY_ASSIGNED');
      // Persist the verified payer intent before the owner check so operators
      // see who the transfer was tagged for even if that account does not exist yet.
      // Compare description (which binds userId), not raw hanko bytes, so a
      // re-signed valid proof for the same intent stays idempotent.
      if (existing.attribution_hanko === null)
        store.db.run('UPDATE deposits SET description=?,attribution_hanko=? WHERE event_key=?', [
          description,
          hanko,
          eventKey,
        ]);
      if (!store.userExists(userId)) return false;
      store.assignDeposit(eventKey, userId);
      return true;
    })
    .immediate();
}

const parseRecordedReserveTransfer = (eventKey: string, rawJson: string): RecordedReserveTransfer => {
  const parsed = JSON.parse(rawJson) as Record<string, unknown>;
  const chainId = Number(parsed['chainId']);
  const height = Number(parsed['height']);
  const kind = parsed['kind'];
  if (
    parsed['eventKey'] !== eventKey ||
    !Number.isSafeInteger(chainId) ||
    chainId <= 0 ||
    !Number.isSafeInteger(height) ||
    height < 1 ||
    typeof parsed['depository'] !== 'string' ||
    typeof parsed['stackKey'] !== 'string' ||
    typeof parsed['payer'] !== 'string' ||
    typeof parsed['receivingEntity'] !== 'string' ||
    typeof parsed['batchHash'] !== 'string' ||
    (kind !== 'r2r' && kind !== 'r2c') ||
    (parsed['hubEntityId'] !== null && typeof parsed['hubEntityId'] !== 'string')
  ) {
    throw new Error('CUSTODY_RESERVE_RECORD_INVALID');
  }
  const rawNonce = parsed['nonce'];
  if (typeof rawNonce !== 'string' || !/^\d+$/.test(rawNonce)) {
    throw new Error('CUSTODY_RESERVE_RECORD_INVALID');
  }
  const nonce = BigInt(rawNonce);
  return {
    eventKey,
    chainId,
    height,
    depository: parsed['depository'].toLowerCase(),
    stackKey: parsed['stackKey'].toLowerCase(),
    payer: parsed['payer'].toLowerCase(),
    receivingEntity: parsed['receivingEntity'].toLowerCase(),
    batchHash: parsed['batchHash'].toLowerCase(),
    nonce,
    kind,
    hubEntityId: parsed['hubEntityId'] ? parsed['hubEntityId'].toLowerCase() : null,
  };
};

const applyVerifiedAttributionRow = (
  store: CustodyStore,
  eventKey: string,
  expectedReserveTransfer: string,
  recordedHeight: number,
  verified: Readonly<{ userId: string; description: string; hanko: string }>,
): boolean => {
  const { userId, description, hanko } = verified;
  return store.db
    .transaction(() => {
      const cutover = reserveCutoverHeight(store);
      if (store.requireReserveCutover && cutover === null) {
        throw new Error('CUSTODY_RESERVE_CUTOVER_REQUIRED');
      }
      if (cutover !== null && recordedHeight <= cutover) {
        throw new Error(`CUSTODY_RESERVE_BEFORE_CUTOVER:${recordedHeight}:${cutover}`);
      }
      const existing = store.db
        .query<{ user_id: string | null; description: string; attribution_hanko: string | null }, [string, string]>(
          'SELECT user_id, description, attribution_hanko FROM deposits WHERE event_key=? AND reserve_transfer=?',
        )
        .get(eventKey, expectedReserveTransfer);
      if (!existing) throw new Error('CUSTODY_RESERVE_NOT_RECORDED');
      if (existing.user_id !== null) {
        if (existing.user_id !== userId || existing.description !== description)
          throw new Error('CUSTODY_RESERVE_ALREADY_ASSIGNED');
        return false;
      }
      if (existing.attribution_hanko !== null && existing.description !== description)
        throw new Error('CUSTODY_RESERVE_ALREADY_ASSIGNED');
      if (existing.attribution_hanko === null)
        store.db.run('UPDATE deposits SET description=?,attribution_hanko=? WHERE event_key=?', [
          description,
          hanko,
          eventKey,
        ]);
      if (!store.userExists(userId)) return false;
      store.assignDeposit(eventKey, userId);
      return true;
    })
    .immediate();
};

/**
 * Attribute an already-recorded on-chain reserve deposit after >256 J blocks
 * without re-proving its historical receipt chain.
 */
export async function attributeRecordedReservePayment(
  store: CustodyStore,
  observer: Parameters<typeof verifyRecordedReserveAttribution>[2],
  eventKey: string,
  tag: ReserveAttribution,
): Promise<boolean> {
  const row = store.db
    .query<{ reserve_transfer: string | null; frame_height: number }, [string]>(
      'SELECT reserve_transfer, frame_height FROM deposits WHERE event_key=? AND reserve_transfer IS NOT NULL',
    )
    .get(eventKey);
  if (!row?.reserve_transfer) throw new Error('CUSTODY_RESERVE_NOT_RECORDED');
  const recorded = parseRecordedReserveTransfer(eventKey, row.reserve_transfer);
  if (recorded.height !== row.frame_height) {
    throw new Error('CUSTODY_RESERVE_RECORD_INVALID');
  }
  store.requireBound('deposit_recipient', recorded.receivingEntity);
  store.requireBound('reserve_stack', recorded.stackKey);
  const verified = await verifyRecordedReserveAttribution(recorded, tag, observer);
  return applyVerifiedAttributionRow(store, eventKey, row.reserve_transfer, row.frame_height, verified);
}

/** Only the local committed replica supplies the observer. The sender supplies a batch and an optional tag. */
export async function receiveReservePayment(
  store: CustodyStore,
  observer: Parameters<typeof verifyReserveAttribution>[2],
  evidence: HankoReceiptEvidence,
  encodedBatch: string,
  tag?: ReserveAttribution,
) {
  const batch = await verifyHankoBatchReceipt(observer.observerState, evidence);
  const transfer = decodeVerifiedReserveTransfer(batch, encodedBatch, observer);
  recordReserveTransfer(store, transfer);
  if (tag) assignSignedReserve(store, await verifyReserveAttribution(transfer, tag, observer));
  return transfer.eventKey;
}

export type ReserveObserverResolver = (
  payerEntityId?: string,
) => Promise<Parameters<typeof verifyReserveAttribution>[2]>;

export type IngestReservePaymentResult = {
  ok: true;
  eventKey: string;
  rail: 'r2r' | 'r2c';
  status: 'credited' | 'held' | 'pending';
  userId: string | null;
  credited: boolean;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isHexBytes = (value: unknown): value is string =>
  typeof value === 'string' && /^0x(?:[0-9a-fA-F]{2})+$/.test(value);

const isSafeNonNegInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function assertAllowedKeys(obj: Record<string, unknown>, required: readonly string[], optional: readonly string[]) {
  const allowed = new Set([...required, ...optional]);
  for (const key of required) {
    if (!Object.hasOwn(obj, key)) throw new Error('CUSTODY_RESERVE_PAYLOAD_INVALID');
  }
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new Error('CUSTODY_RESERVE_PAYLOAD_INVALID');
  }
}

function parseReservePaymentPayload(payload: unknown): {
  evidence: HankoReceiptEvidence;
  encodedBatch: string;
  tag?: ReserveAttribution;
} {
  if (!isPlainObject(payload)) throw new Error('CUSTODY_RESERVE_PAYLOAD_INVALID');
  assertAllowedKeys(payload, ['evidence', 'encodedBatch'], ['tag']);
  const { evidence, encodedBatch, tag } = payload;
  if (!isHexBytes(encodedBatch) || encodedBatch.length > 2 + J_BATCH_CONTRACT_LIMITS.maxEncodedBatchBytes * 2) {
    throw new Error('CUSTODY_RESERVE_PAYLOAD_INVALID');
  }
  if (!isPlainObject(evidence)) throw new Error('CUSTODY_RESERVE_PAYLOAD_INVALID');
  assertAllowedKeys(evidence, ['header', 'proof'], ['descendants']);
  if (!isPlainObject(evidence['header']) || !isPlainObject(evidence['proof'])) {
    throw new Error('CUSTODY_RESERVE_PAYLOAD_INVALID');
  }
  const proof = evidence['proof'];
  assertAllowedKeys(proof, ['transactionIndex', 'receiptLogIndex', 'encodedReceipt', 'receiptsRoot', 'proofNodes'], []);
  if (
    !isSafeNonNegInt(proof['transactionIndex']) ||
    !isSafeNonNegInt(proof['receiptLogIndex']) ||
    !isHexBytes(proof['encodedReceipt']) ||
    typeof proof['receiptsRoot'] !== 'string' ||
    !Array.isArray(proof['proofNodes']) ||
    !proof['proofNodes'].every(node => typeof node === 'string')
  ) {
    throw new Error('CUSTODY_RESERVE_PAYLOAD_INVALID');
  }
  if (evidence['descendants'] !== undefined) {
    const descendants = evidence['descendants'];
    if (!Array.isArray(descendants) || descendants.length > 256 || !descendants.every(entry => isPlainObject(entry))) {
      throw new Error('CUSTODY_RESERVE_PAYLOAD_INVALID');
    }
  }
  let parsedTag: ReserveAttribution | undefined;
  if (tag !== undefined) {
    if (!isPlainObject(tag)) throw new Error('CUSTODY_RESERVE_PAYLOAD_INVALID');
    assertAllowedKeys(tag, ['description', 'hanko'], []);
    if (typeof tag['description'] !== 'string' || typeof tag['hanko'] !== 'string') {
      throw new Error('CUSTODY_RESERVE_PAYLOAD_INVALID');
    }
    parsedTag = { description: tag['description'], hanko: tag['hanko'] };
  }
  return {
    evidence: evidence as HankoReceiptEvidence,
    encodedBatch,
    ...(parsedTag ? { tag: parsedTag } : {}),
  };
}

/** Validates an external reserve-payment proof payload, persists it, applies optional signed tag, and auto-credits. */
export async function ingestReservePayment(
  store: CustodyStore,
  resolveObserver: ReserveObserverResolver,
  payload: unknown,
): Promise<IngestReservePaymentResult> {
  const { evidence, encodedBatch, tag } = parseReservePaymentPayload(payload);
  const payerHint = tag
    ? peekReceiptBatchIssuer(evidence.proof.encodedReceipt, evidence.proof.receiptLogIndex)
    : undefined;
  const observer = await resolveObserver(payerHint);
  const eventKey = await receiveReservePayment(store, observer, evidence, encodedBatch, tag);
  store.claimTaggedPendingDeposits();
  store.creditWaitingDeposits();
  const row = store.db
    .query<{ user_id: string | null; credited: number; rail: string | null }, [string]>(
      `SELECT user_id, credited, json_extract(reserve_transfer, '$.kind') AS rail
       FROM deposits WHERE event_key = ?`,
    )
    .get(eventKey);
  if (!row || (row.rail !== 'r2r' && row.rail !== 'r2c')) throw new Error('CUSTODY_RESERVE_NOT_RECORDED');
  const credited = row.credited === 1;
  const status = credited ? 'credited' : row.user_id !== null ? 'held' : 'pending';
  return { ok: true, eventKey, rail: row.rail, status, userId: row.user_id, credited };
}
