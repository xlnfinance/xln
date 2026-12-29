import { hasQueuedWork, payeeRefusedLast } from '../../account/consensus/held-forward';
import type { AccountRefusedTransaction } from '../../account/consensus/types';
import type { AccountTx } from '../../types/account';
import type { EntityState } from '../../entity/types';
import type { AccountTxTarget } from '../../entity/tx/handlers/account/orderbook/queue';
import { accountLendingRisk } from '../../account/validation/lending-risk';
import { lendingCovenantHash, lendingMaximumAmount, renewDemandSavings } from '../../protocol/dispute/lending-covenant';
import { demandSavingsClaim } from './state';
import { lendingTermsKey } from './policy';

const RENEW_BEFORE_MS = 24 * 60 * 60 * 1000;
export const RENEW_RETRY_BACKOFF_MS = 60 * 60 * 1000;

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Record the refusal timestamp on open demand savings so retries back off cleanly without freezing idle Accounts. */
export const recordRefusedLendingRates = (
  state: EntityState,
  refusedTransactions: readonly AccountRefusedTransaction[] | undefined,
): void => {
  for (const { tx } of refusedTransactions ?? []) {
    if (tx.type !== 'lending_rate') continue;
    const position = state.lending?.savings.get(tx.data.positionId);
    if (position && position.termId === 'demand' && position.status === 'open') {
      position.updatedAt = Math.max(position.updatedAt, state.timestamp);
    }
  }
};

/** Derive both wakeup and admission from the same Account-owned claim. No
 * persisted rate queue/checkpoint, no history scan, and no renewal above risk.
 * Withdrawal and existing in-flight work have priority over new rate coverage. */
export const demandSavingsRenewals = (
  state: EntityState,
  stagedAccountTxs?: (accountId: string) => readonly AccountTx[],
): Array<AccountTxTarget & { triggerAt: number }> => {
  const latestDemandUpdatedAt = new Map<string, number>();
  for (const position of state.lending?.savings.values() ?? []) {
    if (position.termId !== 'demand' || position.status !== 'open') continue;
    const prev = latestDemandUpdatedAt.get(position.lenderEntityId);
    if (prev === undefined || position.updatedAt > prev) {
      latestDemandUpdatedAt.set(position.lenderEntityId, position.updatedAt);
    }
  }
  const candidates: Array<AccountTxTarget & { triggerAt: number; positionId: string }> = [];
  for (const position of state.lending?.savings.values() ?? []) {
    if (position.termId !== 'demand' || position.status !== 'open') continue;
    const accountId = position.lenderEntityId;
    const account = state.accounts.get(accountId);
    if (!account) throw new Error(`LENDING_DEMAND_ACCOUNT_MISSING:${position.positionId}`);
    if (
      account.status !== 'active'
      || account.pendingFrame
      || hasQueuedWork(account, stagedAccountTxs?.(accountId))
    ) continue;
    const claim = demandSavingsClaim(position, account.state);
    const effectiveNow = Math.max(state.timestamp, account.currentFrame?.timestamp ?? 0);
    const terms = state.lending?.terms?.get(
      lendingTermsKey({ ...account.state.domain, tokenId: position.tokenId, termId: 'demand' }),
    );
    if (!terms || terms.expiresAt <= effectiveNow) continue;
    const baseTriggerAt =
      claim.interestBps !== terms.savingsInterestBps
        ? Math.max(state.timestamp, claim.accruedAt + 1)
        : claim.openedAt + claim.termMs - RENEW_BEFORE_MS;
    // payeeRefusedLast is Account-level, so share the latest open-demand refusal
    // timestamp across sibling open demand positions on the same Account.
    const accountUpdatedAt = latestDemandUpdatedAt.get(accountId) ?? position.updatedAt;
    const triggerAt = payeeRefusedLast(account)
      ? Math.max(baseTriggerAt, accountUpdatedAt + RENEW_RETRY_BACKOFF_MS)
      : baseTriggerAt;
    if (!Number.isSafeInteger(triggerAt)) continue;
    const quoteAt = Math.max(triggerAt, effectiveNow);
    if (quoteAt >= terms.expiresAt) continue;
    const renewed = renewDemandSavings(claim, terms.savingsInterestBps, quoteAt);
    if (!renewed.ok) continue;
    const risk = accountLendingRisk(account).get(position.tokenId);
    if (!risk) throw new Error('LENDING_DEMAND_RISK_MISSING');
    const capacity = claim.creditorIsLeft ? risk.rightCouponCapacity : risk.leftCouponCapacity;
    const extra = lendingMaximumAmount(renewed.claim) - lendingMaximumAmount(claim);
    if (extra > 0n && extra > capacity) continue;
    candidates.push({
      accountId,
      triggerAt,
      positionId: position.positionId,
      tx: {
        type: 'lending_rate',
        data: {
          positionId: position.positionId,
          hubEntityId: state.entityId,
          lenderEntityId: accountId,
          tokenId: position.tokenId,
          claimHash: lendingCovenantHash(claim),
          interestBps: terms.savingsInterestBps,
        },
      },
    });
  }
  // Sort deterministically by (triggerAt, positionId) before claiming the single
  // due slot per Account so live Map insertion order and sorted checkpoint restores
  // always emit the exact same lending_rate proposal.
  candidates.sort((a, b) => (a.triggerAt - b.triggerAt) || compareText(a.positionId, b.positionId));
  const work: Array<AccountTxTarget & { triggerAt: number }> = [];
  const accounts = new Set<string>();
  for (const { positionId: _positionId, ...item } of candidates) {
    if (accounts.has(item.accountId)) continue;
    if (item.triggerAt <= state.timestamp) accounts.add(item.accountId);
    work.push(item);
  }
  return work;
};
