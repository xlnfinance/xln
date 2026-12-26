import { getAccountPerspective } from '../../account/state/perspective';
import {
  accountBaseOutCapacity,
  accountProjectedOutRoom,
  effectiveAccountOutCapacity,
  postResolveOfferObligation,
} from '../../account/validation/lending-risk';
import type { BookIntentSlotWriter } from '../../entity/books/book-intents';
import { findAccountKey } from '../../entity/tx/account-key';
import { outboundDebit } from '../../entity/tx/handlers/account/orderbook/same/pass';
import type { EntityState, PaybookEntry } from '../../entity/types';
import type { AccountReplica, AccountTx } from '../../types/account';

const nonNegative = (value: bigint): bigint => (value > 0n ? value : 0n);

export const hopTokenReservationKey = (accountId: string, tokenId: number): string =>
  `${accountId.trim().toLowerCase()}:${tokenId}`;

const isUnsettledOutboundPaybookEntry = (
  entry: PaybookEntry,
  normalizedAccountId: string,
  tokenId: number,
): boolean =>
  entry.outboundEntity?.toLowerCase() === normalizedAccountId
  && entry.tokenId === tokenId
  && entry.outboundSettled !== true
  && entry.secret === undefined;

const paybookOutboundObligation = (entry: PaybookEntry): bigint =>
  entry.originated
    ? (entry.senderLockAmount ?? entry.amount ?? 0n)
    : nonNegative((entry.amount ?? 0n) - (entry.pendingFee ?? 0n));

const hasCommittedOutboundLock = (
  account: AccountReplica,
  hashlock: string,
  iAmLeft: boolean,
  outboundHashes?: ReadonlySet<string>,
): boolean => {
  const key = hashlock.toLowerCase();
  const direct = account.state.locks.get(key) ?? account.state.locks.get(hashlock);
  if (direct !== undefined && direct.senderIsLeft === iAmLeft) return true;
  if (outboundHashes) return outboundHashes.has(key);
  for (const lock of account.state.locks.values()) {
    if (lock.hashlock.toLowerCase() === key && lock.senderIsLeft === iAmLeft) {
      return true;
    }
  }
  return false;
};

const groupUnsettledPaybook = (state: EntityState): Map<string, PaybookEntry[]> => {
  const groups = new Map<string, PaybookEntry[]>();
  for (const entry of state.paybook.entries.values()) {
    if (entry.outboundEntity === undefined || entry.tokenId === undefined) continue;
    if (entry.outboundSettled === true || entry.secret !== undefined) continue;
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
  const outboundLocks = new Map<string, Set<string>>();
  return (accountId: string, tokenId: number, reserved: bigint, excludeHashlock?: string) => {
    const peer = accountId.trim().toLowerCase();
    const key = hopTokenReservationKey(peer, tokenId);
    let balance = balances.get(key);
    if (!balance) {
      const accountKey = findAccountKey(state, peer);
      const account = accountKey === null ? undefined : state.accounts.get(accountKey);
      const delta = account?.state.deltas.get(tokenId);
      if (!account || !delta) return { available: 0n, existingObligation: 0n };
      const { iAmLeft } = getAccountPerspective(account.state, state.entityId);
      const byHashlock = new Map<string, bigint>();
      let remaining = effectiveAccountOutCapacity(account, tokenId, iAmLeft);
      groups ??= groupUnsettledPaybook(state);
      for (const entry of groups.get(key) ?? []) {
        if (!isUnsettledOutboundPaybookEntry(entry, peer, tokenId)) continue;
        let hashes = outboundLocks.get(peer);
        if (!hashes) {
          hashes = new Set<string>();
          for (const lock of account.state.locks.values()) {
            if (lock.senderIsLeft === iAmLeft) hashes.add(lock.hashlock.toLowerCase());
          }
          outboundLocks.set(peer, hashes);
        }
        if (hasCommittedOutboundLock(account, entry.hashlock, iAmLeft, hashes)) continue;
        const hash = entry.hashlock.toLowerCase();
        const amount = paybookOutboundObligation(entry);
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

export type CommittedOutboundCapacityOptions = Readonly<{
  bookIntentSlot?: BookIntentSlotWriter | undefined;
  batchReserved?: bigint | undefined;
  excludePaybookHashlock?: string | undefined;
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
const committedOutboundObligations = (
  state: EntityState,
  account: AccountReplica,
  normalizedAccountId: string,
  tokenId: number,
  iAmLeft: boolean,
  options?: CommittedOutboundCapacityOptions,
): bigint => {
  const entries = options?.bookIntentSlot
    ? options.bookIntentSlot.entriesOverlay(state)
    : state.paybook.entries.values();
  const excludePaybookHashlock = options?.excludePaybookHashlock?.toLowerCase();
  let uncommittedPaybookLocks = 0n;
  for (const entry of entries) {
    if (!isUnsettledOutboundPaybookEntry(entry, normalizedAccountId, tokenId)) continue;
    if (excludePaybookHashlock !== undefined && entry.hashlock.toLowerCase() === excludePaybookHashlock) continue;
    if (hasCommittedOutboundLock(account, entry.hashlock, iAmLeft)) continue;
    if (options?.hasStage1SettledOutboundLock?.(entry.hashlock, iAmLeft)) continue;
    uncommittedPaybookLocks += paybookOutboundObligation(entry);
  }
  const frameDebit = options?.bookIntentSlot?.getFrameOutboundDebit(normalizedAccountId, tokenId) ?? 0n;
  const batchReserved = options?.batchReserved ?? 0n;
  return uncommittedPaybookLocks + frameDebit + batchReserved;
};

export const committedAvailableOutboundCapacity = (
  state: EntityState,
  accountId: string,
  tokenId: number,
  options?: CommittedOutboundCapacityOptions,
): bigint => {
  const normalizedAccountId = accountId.trim().toLowerCase();
  const accountKey = findAccountKey(state, normalizedAccountId);
  const account = accountKey === null ? undefined : state.accounts.get(accountKey);
  if (!account) return 0n;
  const delta = account.state.deltas.get(tokenId);
  if (!delta) return 0n;
  const { iAmLeft } = getAccountPerspective(account.state, state.entityId);
  const base = effectiveAccountOutCapacity(account, tokenId, iAmLeft);
  const obligations = committedOutboundObligations(state, account, normalizedAccountId, tokenId, iAmLeft, options);
  return nonNegative(base - obligations);
};

const collectCoveredPaybookHashlocks = (
  state: EntityState,
  normalizedAccountId: string,
  tokenId: number,
): Set<string> => {
  const covered = new Set<string>();
  for (const entry of state.paybook.entries.values()) {
    if (isUnsettledOutboundPaybookEntry(entry, normalizedAccountId, tokenId)) {
      covered.add(entry.hashlock.toLowerCase());
    }
  }
  return covered;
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
  const normalizedAccountId = accountId.trim().toLowerCase();
  const accountKey = findAccountKey(state, normalizedAccountId);
  const account = accountKey === null ? undefined : state.accounts.get(accountKey);
  if (!account || !account.state.deltas.get(tokenId)) return 0n;
  const { iAmLeft } = getAccountPerspective(account.state, state.entityId);
  const obligations = committedOutboundObligations(state, account, normalizedAccountId, tokenId, iAmLeft, {
    batchReserved,
  });
  // Enforce BOTH independent bounds (unclamped cash baseOut and unclamped projected
  // lending/offer room) so creditor TermLoans never hide a queued swap_resolve debit.
  const baseCommittedAvail = nonNegative(accountBaseOutCapacity(account, tokenId, iAmLeft) - obligations);
  const projectedCommittedAvail = nonNegative(accountProjectedOutRoom(account, tokenId, iAmLeft) - obligations);
  if (baseCommittedAvail <= 0n || projectedCommittedAvail <= 0n) return 0n;
  const coveredPaybookHashlocks = collectCoveredPaybookHashlocks(state, normalizedAccountId, tokenId);
  const hasSubcontracts = (account.state.subcontracts?.size ?? 0) > 0;
  const seenTxs = new Set<AccountTx>();
  const seenLocks = new Set<string>();
  const seenSwapOffers = new Set<string>();
  const seenSwapResolves = new Set<string>();
  let localBaseDebit = 0n;
  let localProjectedDebit = 0n;

  const queues: readonly (readonly [readonly AccountTx[], boolean])[] = [
    [account.pendingFrame?.accountTxs ?? [], true],
    [account.mempool ?? [], false],
  ];
  for (const [queue, inPendingFrame] of queues) {
    for (const tx of queue) {
      if (!inPendingFrame && tx.type === 'cross_pull_lock') continue;
      if (seenTxs.has(tx)) continue;
      seenTxs.add(tx);
      let projectedSurplusOnly: bigint | null = null;
      if (tx.type === 'htlc_lock') {
        const hashlock = tx.data.hashlock || tx.data.lockId;
        const lockKey = hashlock.toLowerCase();
        if (seenLocks.has(lockKey)) continue;
        seenLocks.add(lockKey);
        if (coveredPaybookHashlocks.has(lockKey)) continue;
        if (hasCommittedOutboundLock(account, hashlock, iAmLeft)) continue;
      } else if (tx.type === 'swap_offer') {
        if (seenSwapOffers.has(tx.data.offerId)) continue;
        seenSwapOffers.add(tx.data.offerId);
      } else if (tx.type === 'swap_resolve') {
        if (seenSwapResolves.has(tx.data.offerId)) continue;
        seenSwapResolves.add(tx.data.offerId);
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
        localBaseDebit += debit.amount;
        localProjectedDebit += projectedSurplusOnly ?? debit.amount;
      }
    }
  }
  const baseAvail = nonNegative(baseCommittedAvail - localBaseDebit);
  const projectedAvail = nonNegative(projectedCommittedAvail - localProjectedDebit);
  return baseAvail < projectedAvail ? baseAvail : projectedAvail;
};
