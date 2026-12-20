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
import { verifyHankoBatchReceipt, type HankoReceiptEvidence } from './receipt';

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
  const kind = parsed['kind'];
  if (
    parsed['eventKey'] !== eventKey ||
    !Number.isSafeInteger(chainId) ||
    chainId <= 0 ||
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
  verified: Readonly<{ userId: string; description: string; hanko: string }>,
): boolean => {
  const { userId, description, hanko } = verified;
  return store.db
    .transaction(() => {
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
    .query<{ reserve_transfer: string | null }, [string]>(
      'SELECT reserve_transfer FROM deposits WHERE event_key=? AND reserve_transfer IS NOT NULL',
    )
    .get(eventKey);
  if (!row?.reserve_transfer) throw new Error('CUSTODY_RESERVE_NOT_RECORDED');
  const recorded = parseRecordedReserveTransfer(eventKey, row.reserve_transfer);
  store.requireBound('deposit_recipient', recorded.receivingEntity);
  store.requireBound('reserve_stack', recorded.stackKey);
  const verified = await verifyRecordedReserveAttribution(recorded, tag, observer);
  return applyVerifiedAttributionRow(store, eventKey, row.reserve_transfer, verified);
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
