import type { AccountTx, HtlcLock } from '../../types/account';
import type { EntityCandidateEffect, EntityState, PaybookEntry } from '../../entity/types';
import { hasInboundPayment, isForwardingPayment } from './views';
import type { BookIntentSlotWriter } from '../../entity/books/book-intents';
import { canProcessAccountTxForDisputeStatus } from '../../account/consensus/dispute/policy';

export const HTLC_SECRET_ACK_TIMEOUT_MS = 120_000;

export const readPaybookEntry = (
  state: EntityState,
  hashlock: string,
  bookIntentSlot: BookIntentSlotWriter | undefined,
): PaybookEntry | undefined =>
  bookIntentSlot ? bookIntentSlot.getPaybookEntry(state, hashlock) : state.paybook.entries.get(hashlock);

/** Refunding an inbound routed lock must not race a hidden downstream reveal. */
export function inboundPaymentTimeoutError(
  state: EntityState,
  counterpartyId: string,
  hashlock: string,
  bookIntentSlot?: BookIntentSlotWriter,
): string | undefined {
  const route = readPaybookEntry(state, hashlock, bookIntentSlot);
  if (route?.inboundEntity?.toLowerCase() !== counterpartyId.toLowerCase()) return undefined;
  if (route.secret) return `HTLC_INBOUND_TIMEOUT_SECRET_KNOWN:${hashlock}`;
  const outbound = route.outboundEntity ? state.accounts.get(route.outboundEntity) : undefined;
  // Our retained proposal may already be committed by Bob even when his ACK
  // is lost. Refunding Alice then would leave two enforceable obligations.
  const pendingLock = outbound?.pendingAccountInput?.proposal?.frame.accountTxs.some(
    tx => tx.type === 'htlc_lock' && tx.data.lockId === hashlock && tx.data.hashlock === hashlock,
  );
  // L1's registry cutoff is a timestamp; the certified J head has only height.
  // Height alone cannot exclude a timely reveal on a faster-than-planned chain.
  // Resolve the downstream obligation first instead of guessing chain time.
  const disputeOpen = Boolean(outbound?.activeDispute) || outbound?.status === 'dispute_preparing';
  return outbound?.state.locks.has(hashlock) || pendingLock || disputeOpen
    ? `HTLC_INBOUND_TIMEOUT_AWAITING_DOWNSTREAM_RESOLUTION:${hashlock}`
    : undefined;
}

/**
 * Why this Entity must not sign a timeout for the lock now, if it must not.
 *
 * The payer of a lock never signs one, neither the originator nor a hub that
 * forwards. Its peer may still wait for a silent recipient and must then refuse,
 * so the frame would stay pending and no other payment on the Account could
 * commit. Waiting gives nothing away: only that peer can ACK a timeout, and it
 * cancels by its own wake once it owes nothing downstream. The hub refunds its
 * own payer when that cancel commits. A peer that never cancels is answered by
 * a dispute, where the lock returns to the payer after `timelock`.
 */
export function paymentTimeoutHoldReason(
  state: EntityState,
  counterpartyId: string,
  hashlock: string,
  bookIntentSlot?: BookIntentSlotWriter,
): string | undefined {
  const route = readPaybookEntry(state, hashlock, bookIntentSlot);
  return route?.outboundEntity?.toLowerCase() === counterpartyId.toLowerCase()
    ? `HTLC_SENT_TIMEOUT_AWAITING_PEER_CANCEL:${hashlock}`
    : inboundPaymentTimeoutError(state, counterpartyId, hashlock, bookIntentSlot);
}

/** Callers can refuse conflicting input before the Book slot stages a write. */
export function paymentSecretConflict(
  entry: PaybookEntry,
  counterpartyId: string,
  lock: HtlcLock,
  secret: string,
  localSentLock: boolean,
): string | undefined {
  if (entry.secret && entry.secret.toLowerCase() !== secret.toLowerCase()) {
    return `PAYBOOK_SECRET_CONFLICT:${lock.hashlock}`;
  }
  if (entry.tokenId !== undefined && entry.tokenId !== lock.tokenId) {
    return `PAYBOOK_TOKEN_CONFLICT:${lock.hashlock}`;
  }
  // An outbound lock includes route fees at the origin and excludes the
  // forwarding fee at a hub. Only an inbound lock must match entry.amount.
  if (!localSentLock && entry.amount !== undefined && entry.amount !== lock.amount) {
    return `PAYBOOK_AMOUNT_CONFLICT:${lock.hashlock}`;
  }
  const known = localSentLock ? entry.outboundEntity : entry.inboundEntity;
  if (known && known.toLowerCase() !== counterpartyId.toLowerCase()) {
    return `PAYBOOK_ENTITY_CONFLICT:${lock.hashlock}`;
  }
  return undefined;
}

/** Every reveal path earns a forwarding fee once, on first learning the secret. */
export function recordPaymentSecret(
  state: EntityState,
  entry: PaybookEntry,
  secret: string,
  bookIntentSlot: BookIntentSlotWriter,
): void {
  if (!entry.secret && entry.pendingFee) {
    bookIntentSlot.addPaybookFees(state, entry.pendingFee);
    delete entry.pendingFee;
  }
  entry.secret = secret.toLowerCase();
}

export function persistVerifiedPaymentSecret(
  state: EntityState,
  counterpartyId: string,
  lock: HtlcLock,
  secret: string,
  bookIntentSlot: BookIntentSlotWriter,
): PaybookEntry {
  if (lock.lockId.toLowerCase() !== lock.hashlock.toLowerCase()) {
    throw new Error(`PAYBOOK_LOCK_ID_MUST_EQUAL_HASHLOCK:${lock.lockId}:${lock.hashlock}`);
  }
  const account = state.accounts.get(counterpartyId);
  if (!account) throw new Error(`PAYBOOK_COUNTERPARTY_ACCOUNT_MISSING:${counterpartyId}`);
  const localSentLock = lock.senderIsLeft === (account.state.leftEntity.toLowerCase() === state.entityId.toLowerCase());
  const existing = bookIntentSlot.getPaybookEntry(state, lock.hashlock);
  if (existing) {
    const conflict = paymentSecretConflict(existing, counterpartyId, lock, secret, localSentLock);
    if (conflict) throw new Error(conflict);
  }
  const entry: PaybookEntry | undefined = existing
    ? bookIntentSlot.getPaybookEntryForWrite(state, lock.hashlock)
    : {
        hashlock: lock.hashlock,
        tokenId: lock.tokenId,
        amount: lock.amount,
        createdTimestamp: state.timestamp,
      };
  if (!entry) throw new Error(`PAYBOOK_ENTRY_WRITE_MISSING:${lock.hashlock}`);
  recordPaymentSecret(state, entry, secret, bookIntentSlot);
  entry[localSentLock ? 'outboundEntity' : 'inboundEntity'] = counterpartyId;
  if (!existing) bookIntentSlot.putPaybookEntry(state, lock.hashlock, entry);
  return entry;
}

export function armPaymentSecretAckTimeout(
  state: EntityState,
  entry: PaybookEntry,
): void {
  if (!hasInboundPayment(entry)) {
    throw new Error(`PAYBOOK_SECRET_ACK_INBOUND_REQUIRED:${entry.hashlock}`);
  }
  // The deadline lives on the entry; the scheduler derives the wake from it.
  entry.secretAckPending = true;
  entry.secretAckStartedAt = state.timestamp;
  entry.secretAckDeadlineAt = state.timestamp + HTLC_SECRET_ACK_TIMEOUT_MS;
}

export function programPaymentTermination(
  state: EntityState,
  hashlock: string,
  bookIntentSlot: BookIntentSlotWriter,
): void {
  bookIntentSlot.deletePaybookEntry(state, hashlock);
}

/**
 * INVARIANT: one payment has one entry, from the lock that we accept until both of its legs have ended, or until the
 * forward has failed and our end for the payer is queued: that waiting end keeps the hashlock taken in the payer's
 * Account. While the entry stands no other payment can take the hashlock. A leg ends only by an event of its own Account,
 * which marks it here. Never read the other Account to guess whether its lock is still open: a forward that is queued or
 * not acknowledged is alive, and the two engines see that Account at different moments of one Entity frame.
 *
 * Ends the inbound leg. Returns the entry while the outbound leg is still open.
 */
export function endInboundLeg(
  state: EntityState,
  hashlock: string,
  bookIntentSlot: BookIntentSlotWriter,
): PaybookEntry | undefined {
  const entry = bookIntentSlot.getPaybookEntry(state, hashlock);
  if (!entry || !isForwardingPayment(entry) || entry.outboundSettled) {
    programPaymentTermination(state, hashlock, bookIntentSlot);
    return undefined;
  }
  const open = bookIntentSlot.getPaybookEntryForWrite(state, hashlock);
  if (!open) throw new Error(`PAYBOOK_ENTRY_WRITE_MISSING:${hashlock}`);
  open.inboundSettled = true;
  delete open.secretAckPending;
  delete open.secretAckStartedAt;
  delete open.secretAckDeadlineAt;
  return open;
}

/** Existing Stage-3 proposal-rejection cleanup, which is discovered after Books. */
export function terminatePayment(
  state: EntityState,
  hashlock: string,
): void {
  if (state.paybook.entries.has(hashlock)) state.paybook.entries.delete(hashlock);
}

/** The same Stage-3 cleanup when we hold the secret: the forward is over, and the payer still owes its ACK. */
export function markOutboundEnded(state: EntityState, hashlock: string): void {
  const entry = state.paybook.entries.get(hashlock);
  if (entry) state.paybook.entries.set(hashlock, { ...entry, outboundSettled: true });
}

export const htlcFailedEvent = (
  entityId: string,
  { hashlock, description }: PaybookEntry,
  reason: string,
): Extract<EntityCandidateEffect, { kind: 'runtimeEvent' }> => ({
  kind: 'runtimeEvent',
  eventName: 'HtlcFailed',
  data: { hashlock, lockId: hashlock, reason, entityId, ...(description ? { description } : {}) },
});

export function failOriginatedPayment(
  state: EntityState,
  candidateEffects: EntityCandidateEffect[],
  hashlock: string,
  reason: string,
): boolean {
  const entry = state.paybook.entries.get(hashlock);
  if (!entry || hasInboundPayment(entry)) return false;
  candidateEffects.push(htlcFailedEvent(state.entityId, entry, reason));
  terminatePayment(state, hashlock);
  return true;
}

const compareHashlocks = (a: PaybookEntry, b: PaybookEntry): number =>
  a.hashlock < b.hashlock ? -1 : a.hashlock > b.hashlock ? 1 : 0;

/**
 * Retire or unwind paybook entries touching a counterparty whose dispute just
 * finalized on chain (after Account finality has cleared `account.state.locks`).
 */
export function retireDisputedPaybookEntries(
  state: EntityState,
  counterpartyId: string,
  accountTxs: Array<{ accountId: string; tx: AccountTx }>,
  bookIntentSlot: BookIntentSlotWriter,
): void {
  const counterparty = counterpartyId.toLowerCase();
  // Stage updates only after the overlay walk. The order of any upstream
  // cancellations must be independent of the underlying map's insertion order.
  const entries: PaybookEntry[] = [];
  for (const entry of bookIntentSlot.entriesOverlay(state)) {
    if (entry.inboundEntity?.toLowerCase() === counterparty || entry.outboundEntity?.toLowerCase() === counterparty) {
      entries.push(entry);
    }
  }
  const writable = (hashlock: string): PaybookEntry => {
    const entry = bookIntentSlot.getPaybookEntryForWrite(state, hashlock);
    if (!entry) throw new Error(`PAYBOOK_ENTRY_WRITE_MISSING:${hashlock}`);
    return entry;
  };

  for (const entry of entries.sort(compareHashlocks)) {
    const { hashlock } = entry;
    if (entry.outboundEntity?.toLowerCase() !== counterparty) {
      // Only the inbound side closed. Its peer owes no ACK, but the outbound
      // Account may still commit or settle the forwarded lock.
      const open = endInboundLeg(state, hashlock, bookIntentSlot);
      // A later outbound reveal cannot collect a fee from an unpaid, closed inbound lock.
      if (open && !open.secret) delete open.pendingFee;
      continue;
    }

    if (hasInboundPayment(entry) && !entry.inboundSettled && entry.inboundEntity.toLowerCase() !== counterparty) {
      if (entry.secret) {
        writable(hashlock).outboundSettled = true;
        continue;
      }
      const inbound = state.accounts.get(entry.inboundEntity);
      if (inbound && canProcessAccountTxForDisputeStatus(inbound.status) && inbound.state.locks.has(hashlock)) {
        accountTxs.push({
          accountId: entry.inboundEntity,
          tx: { type: 'htlc_resolve', data: { lockId: hashlock, outcome: 'error', reason: 'downstream_error' } },
        });
      }
    }
    programPaymentTermination(state, hashlock, bookIntentSlot);
  }
}
