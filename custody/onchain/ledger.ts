import type { CustodyStore } from '../store';
import {
  assertVerifiedReserveDeposit,
  assertVerifiedReserveTransfer,
  decodeVerifiedReserveTransfer,
  verifyReserveAttribution,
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
