import { getAccountPerspective } from '../../account/state/perspective';
import {
  accountBaseOutCapacity,
  accountProjectedOutRoom,
  effectiveAccountOutCapacity,
  postResolveOfferObligation,
} from '../../account/validation/lending-risk';
import type { BookIntentSlotWriter } from '../../entity/books/book-intents';
import { normalizeEntityRef } from '../../support/boundary-guards';
import { outboundDebit } from '../../entity/tx/handlers/account/orderbook/same/pass';
import type { EntityState, PaybookEntry } from '../../entity/types';
import type { AccountReplica, AccountTx } from '../../types/account';

const nonNegative = (value: bigint): bigint => (value > 0n ? value : 0n);

export const hopTokenReservationKey = (accountId: string, tokenId: number): string =>
  `${normalizeEntityRef(accountId)}:${tokenId}`;

type OutboundPosition = {
  readonly peer: string;
  readonly account: AccountReplica;
  readonly tokenId: number;
  readonly iAmLeft: boolean;
  /** Hashlocks of the committed locks this Entity sent; built on the first lookup that misses. */
  sentHashlocks?: ReadonlySet<string>;
};

/** This Entity's side of one Account and token, or nothing when no such balance is committed. */
const outboundPosition = (state: EntityState, accountId: string, tokenId: number): OutboundPosition | undefined => {
  const peer = normalizeEntityRef(accountId);
  const account = state.accounts.get(peer);
  if (!account?.state.deltas.get(tokenId)) return undefined;
  return { peer, account, tokenId, iAmLeft: getAccountPerspective(account.state, state.entityId).iAmLeft };
};

const paybookOutboundObligation = (entry: PaybookEntry): bigint =>
  entry.originated
    ? (entry.senderLockAmount ?? entry.amount ?? 0n)
    : nonNegative((entry.amount ?? 0n) - (entry.pendingFee ?? 0n));

const hasCommittedOutboundLock = (position: OutboundPosition, hashlock: string): boolean => {
  const { iAmLeft, account: { state: { locks } } } = position;
  const key = hashlock.toLowerCase();
  if ((locks.get(key) ?? locks.get(hashlock))?.senderIsLeft === iAmLeft) return true;
  position.sentHashlocks ??= new Set(Array.from(locks.values())
    .flatMap(lock => lock.senderIsLeft === iAmLeft ? [lock.hashlock.toLowerCase()] : []));
  return position.sentHashlocks.has(key);
};

const isUnsettled = (entry: PaybookEntry): boolean => entry.outboundSettled !== true && entry.secret === undefined;

/** Payments promised to this peer whose lock is not committed on the Account yet, so its balance does not show them. */
function* openObligations(
  position: OutboundPosition,
  entries: Iterable<PaybookEntry>,
): Generator<{ hashlock: string; amount: bigint }> {
  for (const entry of entries) {
    if (entry.tokenId !== position.tokenId || entry.outboundEntity?.toLowerCase() !== position.peer) continue;
    if (!isUnsettled(entry) || hasCommittedOutboundLock(position, entry.hashlock)) continue;
    yield { hashlock: entry.hashlock, amount: paybookOutboundObligation(entry) };
  }
}

const groupUnsettledPaybook = (state: EntityState): Map<string, PaybookEntry[]> => {
  const groups = new Map<string, PaybookEntry[]>();
  for (const entry of state.paybook.entries.values()) {
    if (entry.outboundEntity === undefined || entry.tokenId === undefined || !isUnsettled(entry)) continue;
    const key = hopTokenReservationKey(entry.outboundEntity, entry.tokenId);
    const group = groups.get(key);
    if (group) group.push(entry);
    else groups.set(key, [entry]);
  }
  return groups;
};

/** One synchronous inbound pass over committed state. Never share this index with a mutable BookIntent overlay. */
export const createInboundCapacityReader = (state: EntityState) => {
  let groups: Map<string, PaybookEntry[]> | undefined;
  const balances = new Map<string, { remaining: bigint; byHashlock: Map<string, bigint> }>();
  return (accountId: string, tokenId: number, reserved: bigint, excludeHashlock?: string) => {
    const key = hopTokenReservationKey(accountId, tokenId);
    let balance = balances.get(key);
    if (!balance) {
      const position = outboundPosition(state, accountId, tokenId);
      if (!position) return { available: 0n, existingObligation: 0n };
      const byHashlock = new Map<string, bigint>();
      let remaining = effectiveAccountOutCapacity(position.account, tokenId, position.iAmLeft);
      groups ??= groupUnsettledPaybook(state);
      for (const { hashlock, amount } of openObligations(position, groups.get(key) ?? [])) {
        const hash = hashlock.toLowerCase();
        remaining -= amount;
        byHashlock.set(hash, (byHashlock.get(hash) ?? 0n) + amount);
      }
      balance = { remaining, byHashlock };
      balances.set(key, balance);
    }
    // Restore the matching obligation before clamping, even when the balance is negative.
    const existingObligation = excludeHashlock ? balance.byHashlock.get(excludeHashlock.toLowerCase()) ?? 0n : 0n;
    return { available: nonNegative(balance.remaining + existingObligation - reserved), existingObligation };
  };
};

type CommittedOutboundCapacityOptions = Readonly<{
  bookIntentSlot?: BookIntentSlotWriter | undefined;
  batchReserved?: bigint | undefined;
  hasStage1SettledOutboundLock?: ((hashlock: string, iAmLeft: boolean) => boolean) | undefined;
}>;

/**
 * Tier 1 — Consensus & Replay Safe.
 *
 * Computes remaining outbound capacity for `(accountId, tokenId)` strictly from
 * committed Entity state plus optional frame-local BookIntentProgram overlay and
 * batch reservation. NEVER reads `account.mempool` or `account.pendingFrame`
 * (both excluded from `EntityStateRoot`).
 */
export const committedAvailableOutboundCapacity = (
  state: EntityState,
  accountId: string,
  tokenId: number,
  { bookIntentSlot, batchReserved = 0n, hasStage1SettledOutboundLock }: CommittedOutboundCapacityOptions = {},
): bigint => {
  const position = outboundPosition(state, accountId, tokenId);
  if (!position) return 0n;
  const { peer, account, iAmLeft } = position;
  let available = effectiveAccountOutCapacity(account, tokenId, iAmLeft)
    - (bookIntentSlot?.getFrameOutboundDebit(peer, tokenId) ?? 0n) - batchReserved;
  const entries = bookIntentSlot?.entriesOverlay(state) ?? state.paybook.entries.values();
  for (const { hashlock, amount } of openObligations(position, entries)) {
    if (!hasStage1SettledOutboundLock?.(hashlock, iAmLeft)) available -= amount;
  }
  return nonNegative(available);
};

/**
 * Tier 2 — Pre-Consensus Selection & Local Route Search ONLY.
 *
 * Extends Tier 1 with uncommitted local queues (`account.pendingFrame.accountTxs`
 * and `account.mempool`), deduplicating object identity, locks already committed
 * or covered by paybook, swap offers/resolves, and cross-pull locks.
 */
export const localAvailableOutboundCapacity = (
  state: EntityState,
  accountId: string,
  tokenId: number,
  batchReserved = 0n,
): bigint => {
  const position = outboundPosition(state, accountId, tokenId);
  if (!position) return 0n;
  const { account, iAmLeft } = position;
  const paybookHashlocks = new Set<string>();
  let obligations = batchReserved;
  for (const { hashlock, amount } of openObligations(position, state.paybook.entries.values())) {
    paybookHashlocks.add(hashlock.toLowerCase());
    obligations += amount;
  }
  // Enforce BOTH independent bounds (unclamped cash baseOut and unclamped projected
  // lending/offer room) so creditor TermLoans never hide a queued swap_resolve debit.
  let baseAvail = accountBaseOutCapacity(account, tokenId, iAmLeft) - obligations;
  let projectedAvail = accountProjectedOutRoom(account, tokenId, iAmLeft) - obligations;
  if (baseAvail <= 0n || projectedAvail <= 0n) return 0n;
  const hasSubcontracts = (account.state.subcontracts?.size ?? 0) > 0;
  /** A queued transaction counts once: by its lock or offer, else by object. */
  const seen = new Set<AccountTx | string>();

  const queues: readonly (readonly [readonly AccountTx[], boolean])[] = [
    [account.pendingFrame?.accountTxs ?? [], true],
    [account.mempool ?? [], false],
  ];
  for (const [queue, inPendingFrame] of queues) {
    for (const tx of queue) {
      if (!inPendingFrame && tx.type === 'cross_pull_lock') continue;
      const identity = tx.type === 'htlc_lock' ? `lock:${(tx.data.hashlock || tx.data.lockId).toLowerCase()}`
        : tx.type === 'swap_offer' || tx.type === 'swap_resolve' ? `${tx.type}:${tx.data.offerId}`
        : tx;
      if (seen.has(identity)) continue;
      seen.add(identity);
      let projectedSurplusOnly: bigint | null = null;
      if (tx.type === 'htlc_lock') {
        const hashlock = tx.data.hashlock || tx.data.lockId;
        if (paybookHashlocks.has(hashlock.toLowerCase()) || hasCommittedOutboundLock(position, hashlock)) continue;
      } else if (tx.type === 'swap_resolve') {
        // When TermLoans exist, accountProjectedOutRoom already reserves resting
        // offer.wantAmount; charge only any price-improvement surplus to projected
        // room while still charging the full resolve debit to baseOut.
        if (hasSubcontracts) {
          const resting = account.state.swapOffers?.get(tx.data.offerId);
          if (resting && resting.wantTokenId === tokenId && !resting.makerIsLeft === iAmLeft && tx.data.wantAmount > 0n) {
            const nextObl = postResolveOfferObligation(resting, tx.data.giveAmount, tx.data.wantAmount, tx.data.cancelRemainder);
            projectedSurplusOnly = nonNegative(nextObl - resting.wantAmount);
          }
        }
      }
      const debit = outboundDebit(tx);
      if (debit === 'all') return 0n;
      if (debit && debit.tokenId === tokenId && (debit.payerIsLeft ?? iAmLeft) === iAmLeft) {
        baseAvail -= debit.amount;
        projectedAvail -= projectedSurplusOnly ?? debit.amount;
      }
    }
  }
  return nonNegative(baseAvail < projectedAvail ? baseAvail : projectedAvail);
};
