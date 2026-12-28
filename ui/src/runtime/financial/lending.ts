import type { TokenDecimals } from '@xln/core/account/tx/units';
/**
 * Hub lending: offer liquidity to a hub's pool, borrow from it, repay. Entity
 * txs are the frontend's exact shapes; the pool and loan state is served by
 * the hub runtime's HTTP API, so it is live only against a hosted runtime.
 */
import { LENDING_TERM_MS, computeLendingInterest, normalizeInterestBps, lendingLoanMaximumAmount } from '@xln/core/books/lend/state';
import { bpsFromPercent } from '@xln/core/node/api/lending/wallet';
import type { LendingRisk } from '@xln/core/account/validation/lending-risk';
import type { DerivedDelta } from '@xln/core/types/account';
import { formatLimit, parseAmount } from '../format';
import type { LendingTermId, LendingBankTerms } from '@xln/core/types/finance/lending';

export { bpsFromPercent };
export {
  BORROW_REQUEST_MS, bankOfferFor, buildLendingBorrowTx, buildLendingCloseTx, buildLendingOfferTx, buildLendingRepayTx, decodeLendingState,
  earlyCloseLoss, isLendingLoanRepayable, lendingCloseEvaluationNow, percentOf, type HubClockAnchor, type LendingLoan, type LendingSavings, type LendingState,
} from '@xln/core/node/api/lending/wallet';

/** Only an untouched ceiling may receive the bank's initial suggestion. An explicit zero is valid. */
export function borrowRateCeiling(text: string | undefined) {
  if (text === undefined) return null;
  try {
    return { ok: true as const, bps: bpsFromPercent(text) };
  } catch (error) {
    return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
  }
}

export function previewLendingTerms(amount: string, rate: string, decimals: TokenDecimals, late?: { termMs: number; lateMs: number }) {
  if (!amount.trim()) return null;
  try {
    const principal = parseAmount(amount, decimals);
    if (principal <= 0n) throw new Error('Enter a positive amount');
    const trimmedRate = rate.trim();
    if (!/^\d+$/.test(trimmedRate)) throw new Error(`LENDING_INVALID_INTEREST_BPS: ${rate}`);
    const interestBps = normalizeInterestBps(Number(trimmedRate));
    const coupon = computeLendingInterest(principal, interestBps);
    const maximum = late ? lendingLoanMaximumAmount({ principalAmount: principal, interestBps, openedAt: 0,
      accruedAt: 0, accruedInterest: 0n, interestRemainder: 0n, ...late }) : principal + coupon;
    return { ok: true as const, principal, coupon, repayment: principal + coupon, maximum };
  } catch (error) {
    return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
  }
}

/** What a person can save. The signed rule never takes credit from the bank as a deposit with the same bank. */
export const ownMoney = (derived: Pick<DerivedDelta, 'outCapacity' | 'outOwnCredit'> | undefined): bigint =>
  derived && derived.outCapacity > derived.outOwnCredit ? derived.outCapacity - derived.outOwnCredit : 0n;

export function previewSavingsRisk(hub: { doc: { lendingRisk: LendingRisk }; isLeft: boolean }, tokenId: number, amount: string, rate: string, decimals: TokenDecimals, own: bigint) {
  const quote = previewLendingTerms(amount, rate, decimals);
  if (!quote || !quote.ok) return quote;
  if (quote.principal > own) return { ok: false as const, error: `You can save only your own money: ${formatLimit(own, decimals)} in this account. Credit from the hub does not count.` };
  const risk = hub.doc.lendingRisk.get(tokenId);
  if (!risk) return { ok: false as const, error: 'Hub risk projection is unavailable' };
  const currentLimit = hub.isLeft ? risk.rightLimit : risk.leftLimit;
  const capacity = hub.isLeft ? risk.rightCouponCapacity : risk.leftCouponCapacity;
  const shortfall = quote.coupon > 0n && quote.coupon > capacity ? quote.coupon - capacity : 0n;
  return { ok: true as const, currentLimit, requiredLimit: currentLimit + shortfall };
}

/**
 * The bank can pay out a loan only when its largest interest fits in the own money of the borrower
 * and the credit limit the bank gave. The loan itself never counts. Returns what is still missing.
 */
export function loanInterestCover(
  hub: { doc: { lendingRisk: LendingRisk }; isLeft: boolean },
  bank: Pick<LendingBankTerms, 'tokenId' | 'termId' | 'loanInterestBps' | 'loanLateMs'>,
  principal: bigint,
): { interest: bigint; missing: bigint } {
  const interest = lendingLoanMaximumAmount({
    principalAmount: principal, interestBps: bank.loanInterestBps, openedAt: 0, accruedAt: 0,
    accruedInterest: 0n, interestRemainder: 0n, termMs: LENDING_TERM_MS[bank.termId], lateMs: bank.loanLateMs,
  }) - principal;
  const risk = hub.doc.lendingRisk.get(bank.tokenId);
  const cover = risk ? hub.isLeft ? risk.leftCouponCapacity : risk.rightCouponCapacity : 0n;
  return { interest, missing: interest > 0n && interest > cover ? interest - cover : 0n };
}

export type TermId = LendingTermId;

export const LENDING_TERMS: Array<{ id: TermId; label: string }> = [
	{ id: 'demand', label: 'On demand' },
	{ id: '1h', label: '1 hour' },
	{ id: '1d', label: '1 day' },
	{ id: '1m', label: '1 month' },
];

export const termLabel = (id: TermId): string => LENDING_TERMS.find(entry => entry.id === id)?.label ?? id;
