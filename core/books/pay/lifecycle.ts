import type { AccountTx, HtlcLock } from '../../types/account';
import type { EntityCandidateEffect, EntityState, PaybookEntry } from '../../entity/types';
import { hasInboundPayment } from './views';
import type { BookIntentSlotWriter } from '../../entity/books/book-intents';
import { canProcessAccountTxForDisputeStatus } from '../../account/consensus/dispute/policy';

export const HTLC_SECRET_ACK_TIMEOUT_MS = 120_000;

const assertCanonicalPaymentId = (lock: HtlcLock): void => {
  if (lock.lockId.toLowerCase() !== lock.hashlock.toLowerCase()) {
    throw new Error(`PAYBOOK_LOCK_ID_MUST_EQUAL_HASHLOCK:${lock.lockId}:${lock.hashlock}`);
  }
};

const assertEndpoint = (
  actual: string | undefined,
  expected: string,
  hashlock: string,
): void => {
  if (actual && actual.toLowerCase() !== expected.toLowerCase()) {
    throw new Error(`PAYBOOK_ENTITY_CONFLICT:${hashlock}`);
  }
};

/** Refunding an inbound routed lock must not race a hidden downstream reveal. */
export function inboundPaymentTimeoutError(
  state: EntityState,
  counterpartyId: string,
  hashlock: string,
  bookIntentSlot?: BookIntentSlotWriter,
): string | undefined {
  const route = bookIntentSlot ? bookIntentSlot.getPaybookEntry(state, hashlock) : state.paybook.entries.get(hashlock);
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
  const route = bookIntentSlot ? bookIntentSlot.getPaybookEntry(state, hashlock) : state.paybook.entries.get(hashlock);
  return route?.outboundEntity?.toLowerCase() === counterpartyId.toLowerCase()
    ? `HTLC_SENT_TIMEOUT_AWAITING_PEER_CANCEL:${hashlock}`
    : inboundPaymentTimeoutError(state, counterpartyId, hashlock, bookIntentSlot);
}

export function persistVerifiedPaymentSecret(
  state: EntityState,
  counterpartyId: string,
  lock: HtlcLock,
  secret: string,
  bookIntentSlot: BookIntentSlotWriter,
): PaybookEntry {
  assertCanonicalPaymentId(lock);
  secret = secret.toLowerCase();
  const existing = bookIntentSlot.getPaybookEntry(state, lock.hashlock);
  const entry = existing
    ? bookIntentSlot.getPaybookEntryForWrite(state, lock.hashlock)
    : {
        hashlock: lock.hashlock,
        tokenId: lock.tokenId,
        amount: lock.amount,
        createdTimestamp: state.timestamp,
      };
  if (!entry) throw new Error(`PAYBOOK_ENTRY_WRITE_MISSING:${lock.hashlock}`);
  if (entry.secret && entry.secret.toLowerCase() !== secret.toLowerCase()) {
    throw new Error(`PAYBOOK_SECRET_CONFLICT:${lock.hashlock}`);
  }
  if (entry.tokenId !== undefined && entry.tokenId !== lock.tokenId) {
    throw new Error(`PAYBOOK_TOKEN_CONFLICT:${lock.hashlock}`);
  }
  const account = state.accounts.get(counterpartyId);
  if (!account) throw new Error(`PAYBOOK_COUNTERPARTY_ACCOUNT_MISSING:${counterpartyId}`);
  const localSentLock = lock.senderIsLeft === (account.state.leftEntity.toLowerCase() === state.entityId.toLowerCase());
  // entry.amount is the inbound lock amount (forwarder, final recipient) or the
  // recipient amount (originator). Our own outbound lock carries that minus
  // the forwarding fee, or plus the route fees, so only an inbound lock must
  // match it. Checking the outbound leg let a next hop that revealed late,
  // inside the enforcement reserve, halt every fee-charging forwarder.
  if (!localSentLock && entry.amount !== undefined && entry.amount !== lock.amount) {
    throw new Error(`PAYBOOK_AMOUNT_CONFLICT:${lock.hashlock}`);
  }
  assertEndpoint(
    localSentLock ? entry.outboundEntity : entry.inboundEntity,
    counterpartyId,
    lock.hashlock,
  );
  Object.assign(entry, localSentLock
    ? { secret, outboundEntity: counterpartyId }
    : { secret, inboundEntity: counterpartyId });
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
  const entry = bookIntentSlot.getPaybookEntry(state, hashlock);
  if (!entry) return;
  bookIntentSlot.deletePaybookEntry(state, hashlock);
}

/** Existing Stage-3 proposal-rejection cleanup, which is discovered after Books. */
export function terminatePayment(
  state: EntityState,
  hashlock: string,
): void {
  if (!state.paybook.entries.has(hashlock)) return;
  state.paybook.entries.delete(hashlock);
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
  bookIntentSlot?: BookIntentSlotWriter,
): void {
  const counterparty = counterpartyId.toLowerCase();
  const entries = (bookIntentSlot ? [...bookIntentSlot.entriesOverlay(state)] : [...state.paybook.entries.values()])
    .sort(compareHashlocks);
  const remove = (hashlock: string): void => {
    if (bookIntentSlot) programPaymentTermination(state, hashlock, bookIntentSlot);
    else terminatePayment(state, hashlock);
  };
  const getWritable = (hashlock: string): PaybookEntry | undefined =>
    bookIntentSlot ? bookIntentSlot.getPaybookEntryForWrite(state, hashlock) : state.paybook.entries.get(hashlock);

  for (const entry of entries) {
    const matchesInbound = entry.inboundEntity?.toLowerCase() === counterparty;
    const matchesOutbound = entry.outboundEntity?.toLowerCase() === counterparty;
    if (!matchesInbound && !matchesOutbound) continue;
    if (matchesInbound && !matchesOutbound) {
      const outboundAccount = entry.outboundEntity ? state.accounts.get(entry.outboundEntity) : undefined;
      const outboundLive = Boolean(
        entry.outboundEntity
        && entry.outboundSettled !== true
        && outboundAccount
        && (
          outboundAccount.state.locks.has(entry.hashlock)
          || (!entry.secret && outboundAccount.status === 'active')
          || Boolean(outboundAccount.activeDispute)
          || outboundAccount.status === 'dispute_preparing'
        ),
      );
      if (outboundLive) {
        const w = getWritable(entry.hashlock);
        if (w) {
          w.inboundSettled = true;
          delete w.secretAckPending;
          delete w.secretAckStartedAt;
          delete w.secretAckDeadlineAt;
        }
      } else {
        remove(entry.hashlock);
      }
      continue;
    }
    if (matchesOutbound) {
      if (entry.secret) {
        if (!hasInboundPayment(entry) || entry.inboundSettled || matchesInbound) {
          remove(entry.hashlock);
        } else {
          const w = getWritable(entry.hashlock);
          if (w) w.outboundSettled = true;
        }
      } else {
        if (hasInboundPayment(entry) && !entry.inboundSettled && !matchesInbound) {
          const inboundAcc = state.accounts.get(entry.inboundEntity);
          if (
            inboundAcc
            && canProcessAccountTxForDisputeStatus(inboundAcc.status)
            && inboundAcc.state.locks.has(entry.hashlock)
          ) {
            accountTxs.push({
              accountId: entry.inboundEntity,
              tx: { type: 'htlc_resolve', data: { lockId: entry.hashlock, outcome: 'error', reason: 'downstream_error' } },
            });
          }
        }
        remove(entry.hashlock);
      }
    }
  }
}
