import type { AccountFailedHtlcLock, AccountFailedLendingDisbursement } from '../../../account/consensus/types';
import { accountRoomReader } from '../../../account/input/mempool';
import { compareStableText } from '../../../protocol/serialization';
import type { AccountReplica, AccountTx, AccountTxBatch } from '../../../types/account';
import type { EntityRuntimeContext } from '../../runtime-context';
import { selectCrossJOpeningAccountProposalTxs } from '../../transition/cross-j-proposer-materialization';
import type { EntityState, PaybookEntry } from '../../types';
import type { BookIntentSlotWriter } from '../../books/book-intents';
import { readPaybookEntry } from '../../../books/pay/lifecycle';
import { hasInboundPayment } from '../../../books/pay/views';
import { canProcessAccountTxForDisputeStatus } from '../../../account/consensus/dispute/policy';
import { ACCOUNT_WORK_QUEUED } from '../../account/account-work-flags';
import { markProposableAccount, type ProposableAccountMap } from './canonical-worklist';
import { accountHasProposableMempool } from './mempool-eligibility';

/** Whether the failure of this forward would queue an end for its payer. */
export const failureNeedsUpstreamRoom = (
  route: PaybookEntry,
): route is PaybookEntry & Required<Pick<PaybookEntry, 'inboundEntity'>> =>
  hasInboundPayment(route) && !route.inboundSettled && !route.secret;

/**
 * HTLC Forward-Failure Resolve Capacity Invariant:
 * A forwarded `htlc_lock` in downstream Account `B`'s mempool may enter `B`'s
 * proposal window only if its upstream Account `A`
 * (`paybook.entries.get(hashlock).inboundEntity`) currently has free mempool
 * capacity (`accountMempoolHeadroom(A) >= 1`, counting both `A.mempool` and
 * `A.pendingFrame`, minus slots consumed by earlier forwarded `htlc_lock`s for
 * `A` in the same proposal window). While `A` has 0 headroom, the `htlc_lock`
 * stays queued in `B.mempool` (paybook intact, unrelated txs in `B` still
 * propose, forced ACKs still emit, no EntityTx evicted, Runtime never halts).
 * As soon as `A` frees room, `B` wakes automatically and completes the forward
 * or enqueues `htlc_resolve(error)` into `A`. Identical behavior across
 * `workers=0`, `workers>=1`, live execution, and WAL replay.
 */
const filterForwardedHtlcLocksByUpstreamRoom = (
  state: EntityState,
  txs: readonly AccountTx[],
  stagedAccountTxs?: (accountId: string) => readonly AccountTx[],
): readonly AccountTx[] | null | undefined => {
  if (!txs.some(tx => tx.type === 'htlc_lock')) return undefined;
  const roomOf = accountRoomReader(stagedAccountTxs);
  /** Rooms that earlier locks of this window have taken. */
  const taken = new Map<string, number>();
  const kept: AccountTx[] = [];
  let skipped = false;
  for (const tx of txs) {
    if (tx.type !== 'htlc_lock') {
      kept.push(tx);
      continue;
    }
    const route = state.paybook.entries.get(tx.data.hashlock);
    if (!route || !failureNeedsUpstreamRoom(route)) {
      kept.push(tx);
      continue;
    }
    const inboundId = route.inboundEntity.trim().toLowerCase();
    const inboundAccount = state.accounts.get(inboundId);
    if (!inboundAccount) {
      kept.push(tx);
      continue;
    }
    const takenBefore = taken.get(inboundId) ?? 0;
    if (roomOf(inboundId, inboundAccount) > takenBefore) {
      taken.set(inboundId, takenBefore + 1);
      kept.push(tx);
    } else {
      skipped = true;
    }
  }
  if (!skipped) return undefined;
  return kept.length === 0 ? null : kept;
};

/**
 * Unified canonical Account proposal window selector combining cross-j opening
 * cohort gating and upstream HTLC forward-failure resolve capacity gating.
 */
export const selectAccountProposalMempoolTxs = (
  env: EntityRuntimeContext,
  state: EntityState,
  account: AccountReplica,
  now?: number,
  stagedTxs?: readonly AccountTx[],
  stagedAccountTxs?: (accountId: string) => readonly AccountTx[],
): readonly AccountTx[] | null | undefined => {
  const selected = selectCrossJOpeningAccountProposalTxs(env, state, account, now, stagedTxs);
  if (selected === null) return null;
  const base = selected ?? (stagedTxs && stagedTxs.length > 0 ? [...account.mempool, ...stagedTxs] : account.mempool);
  const filtered = filterForwardedHtlcLocksByUpstreamRoom(state, base, stagedAccountTxs);
  if (filtered === undefined) return selected;
  return filtered;
};

/**
 * Wake downstream Accounts holding backpressured forwarded `htlc_lock`s once
 * their upstream Account regains mempool headroom.
 * Iterates queued Accounts instead of scanning the entire paybook (O(queued),
 * O(0) when no queued Account holds a forwarded lock).
 */
export const wakeBackpressuredHtlcDownstreamAccounts = (
  state: EntityState,
  proposableAccounts: ProposableAccountMap,
  stagedAccountTxs: (accountId: string) => readonly AccountTx[] = () => [],
): void => {
  if (state.paybook.entries.size === 0) return;
  const toWake: string[] = [];
  const roomOf = accountRoomReader(stagedAccountTxs);
  for (const outId of state.accounts.workKeys(ACCOUNT_WORK_QUEUED)) {
    if (proposableAccounts.has(outId)) continue;
    const outboundAccount = state.accounts.get(outId);
    if (!outboundAccount || !accountHasProposableMempool(outboundAccount)) continue;
    for (const tx of outboundAccount.mempool) {
      if (tx.type !== 'htlc_lock') continue;
      const entry = state.paybook.entries.get(tx.data.hashlock);
      if (!entry || !entry.inboundEntity || !entry.outboundEntity) continue;
      if (entry.outboundEntity.trim().toLowerCase() !== outId) continue;
      if (!failureNeedsUpstreamRoom(entry)) {
        toWake.push(outId);
        break;
      }
      const inId = entry.inboundEntity.trim().toLowerCase();
      const inboundAccount = state.accounts.get(inId);
      if (inboundAccount && roomOf(inId, inboundAccount) > 0) {
        toWake.push(outId);
        break;
      }
    }
  }
  for (const outId of toWake.sort(compareStableText)) {
    markProposableAccount(proposableAccounts, outId);
  }
};

export type FailedProposalHtlcFollowup =
  | Readonly<{ kind: 'absent' }>
  | Readonly<{ kind: 'inbound_settled'; hashlock: string; reason: string }>
  | Readonly<{ kind: 'secret_known'; hashlock: string; reason: string }>
  | Readonly<{ kind: 'originated'; hashlock: string; reason: string }>
  | Readonly<{
      kind: 'forwarded';
      hashlock: string;
      reason: string;
      accountId: string;
      input: AccountTxBatch;
    }>;

/** One canonical interpretation of a genuine Account proposal rejection. */
export const failedProposalHtlcFollowup = (
  state: EntityState,
  failedAccountId: string,
  failure: AccountFailedHtlcLock,
  bookIntentSlot?: BookIntentSlotWriter,
): FailedProposalHtlcFollowup => {
  const route = readPaybookEntry(state, failure.hashlock, bookIntentSlot);
  // The hashlock alone does not name the payment: only the Account that carries its outbound lock can fail it.
  if (!route || route.outboundEntity?.toLowerCase() !== failedAccountId.toLowerCase()) return { kind: 'absent' };
  if (!hasInboundPayment(route)) return { kind: 'originated', ...failure };
  const inboundAccount = state.accounts.get(route.inboundEntity);
  // We hold the secret and collect the inbound lock with it, so its payer gets nothing back.
  if (route.secret && !route.inboundSettled) return { kind: 'secret_known', ...failure };
  if (
    route.inboundSettled
    || !inboundAccount
    || !canProcessAccountTxForDisputeStatus(inboundAccount.status)
  ) {
    return { kind: 'inbound_settled', ...failure };
  }
  return {
    kind: 'forwarded',
    ...failure,
    accountId: route.inboundEntity,
    input: {
      kind: 'enqueue',
      txs: [
        {
          type: 'htlc_resolve',
          data: {
            lockId: failure.hashlock,
            outcome: 'error',
            reason: `forward_failed:${failure.reason}`,
          },
        },
      ],
    },
  };
};

/** Account validation removed this exact local draw before signing. Release
 * only its bank reservation; the committed borrower request remains consumed.
 * A duplicate rejected row must never release an already signed pending draw
 * or a committed claim. Neither elapsed time nor transport silence proves that.
 */
export const applyRejectedLendingDraws = (
  state: EntityState,
  account: AccountReplica,
  failed: readonly AccountFailedLendingDisbursement[],
): void => {
  const lending = state.lending;
  if (!lending) return;
  for (const draw of failed) {
    const loan = lending.loans.get(draw.loanId);
    if (!loan || loan.status !== 'opening') continue;
    if (
      account.state.subcontracts?.has(loan.loanId) ||
      account.pendingFrame?.accountTxs.some(
        pending => pending.type === 'lending_disburse' && pending.data.loanId === loan.loanId,
      )
    )
      continue;
    if (
      loan.hubEntityId !== state.entityId ||
      loan.hubEntityId !== draw.hubEntityId ||
      loan.borrowerEntityId !== draw.borrowerEntityId ||
      loan.requestId !== draw.requestId ||
      loan.tokenId !== draw.tokenId ||
      loan.principalAmount !== draw.amount
    ) {
      throw new Error(`LENDING_REJECTED_DRAW_BINDING:${loan.loanId}`);
    }
    lending.loans.delete(loan.loanId);
  }
};