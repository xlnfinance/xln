import type { AccountLendingIntentKind, AccountReplica, AccountTx } from '../../../../types/account';
import type { AccountDraftReplica } from '../../../state/account-state-draft';
import { LENDING_TERM_MS, normalizeInterestBps, normalizeLendingTerm } from '../../../../books/lend/state';
import { UINT256_MAX } from '../../../../protocol/boundary/integer-ranges';
import { getAccountPerspective } from '../../../state/perspective';
import { handleDirectPayment } from './direct-payment';
import type { ApplyAccountTxResult } from '../../apply-types';
import { accountTxApplied, accountTxValidationRejected } from '../../apply-result';
import { deriveDelta } from '../../../utils';
import { keccakTextHash } from '../../../../protocol/crypto/keccak-text';
import { safeStringify } from '../../../../protocol/serialization';
import { assertLendingCovenant, lendingCovenantHash, lendingMaximumAmount, settleLendingPayment, renewDemandSavings, lendingExitAmount } from '../../../../protocol/dispute/lending-covenant';
import { rejectFailure } from '../../../../protocol/errors/failure-taxonomy';
import { normalizeEntityRef } from '../../../../support/boundary-guards';

type LendingAccountTx = Extract<AccountTx, {
  type:
    | 'lending_rate'
    | 'lending_fund'
    | 'lending_borrow_request'
    | 'lending_repay'
    | 'lending_disburse'
    | 'lending_close_request'
    | 'lending_close_payout';
}>;

type LendingPaymentTx = Extract<LendingAccountTx, {
  type: 'lending_fund' | 'lending_disburse' | 'lending_repay' | 'lending_close_payout';
}>;

const ENTITY_ID_RE = /^0x[0-9a-f]{64}$/;
const INTENT_ID_RE = /^(?:lend|borrow|loan)-[0-9a-f]{16}$/;

/** The proposer acts in the named role, and the other party it names is the other side of this Account. */
const requireParties = (
  { state: { leftEntity, rightEntity } }: AccountReplica,
  byLeft: boolean,
  role: 'lender' | 'borrower' | 'hub',
  claimed: string,
  counterparty: string,
): void => {
  const name = `LENDING_${role.toUpperCase()}`;
  if (!ENTITY_ID_RE.test(claimed)) throw rejectFailure(`${name}_INVALID`, `${name}_INVALID:${claimed}`);
  const [proposer, expected] = byLeft ? [leftEntity, rightEntity] : [rightEntity, leftEntity];
  if (claimed !== proposer) {
    throw rejectFailure(`${name}_NOT_PROPOSER`, `${name}_NOT_PROPOSER: claimed=${claimed} proposer=${proposer}`);
  }
  if (counterparty !== expected) {
    throw rejectFailure(
      'LENDING_COUNTERPARTY_INVALID',
      `LENDING_COUNTERPARTY_INVALID: expected=${expected} got=${counterparty}`,
    );
  }
};

const requireIntentId = (value: string, prefix: 'lend' | 'borrow' | 'loan'): void => {
  const id = normalizeEntityRef(value);
  if (!INTENT_ID_RE.test(id) || !id.startsWith(`${prefix}-`)) {
    throw rejectFailure('LENDING_INTENT_ID_INVALID', `LENDING_INTENT_ID_INVALID:${value}`);
  }
};

const requireUnusedIntent = (account: AccountDraftReplica, key: string): void => {
  if (account.state.lendingIntents.has(key)) throw rejectFailure('LENDING_INTENT_REPLAY', `LENDING_INTENT_REPLAY:${key}`);
};

/** The one Account intent ledger: lending and credit requests share it. */
const consumeIntent = (account: AccountDraftReplica, key: string, kind: AccountLendingIntentKind): void => {
  requireUnusedIntent(account, key);
  account.state.lendingIntents.put(key, kind);
};

/** The live covenant under this id, when the named side is its creditor. */
const findCovenant = (account: AccountDraftReplica, id: string, creditorIsLeft: boolean) => {
  const covenant = account.state.subcontracts.get(id);
  return covenant && 'kind' in covenant && covenant.creditorIsLeft === creditorIsLeft ? covenant : undefined;
};

const positiveAmount = (value: bigint, context: string): void => {
  if (value <= 0n) throw rejectFailure(`${context}_AMOUNT_MUST_BE_POSITIVE`);
};

/** Lending covenants are Account-row claims: token 0 is never a delta row. */
const requireLendingTokenId = (tokenId: number): void => {
  if (!Number.isSafeInteger(tokenId) || tokenId < 1) {
    throw rejectFailure('LENDING_TOKEN_INVALID', `LENDING_TOKEN_INVALID:${String(tokenId)}`);
  }
};

/** Author-chosen clock fields; an unsafe sum is the author's input fault. */
const requireLendingClock = (value: number, code: string): void => {
  if (!Number.isSafeInteger(value) || value < 0) throw rejectFailure(code, `${code}:${String(value)}`);
};

const borrowAuthorizationKey = (
  account: AccountReplica,
  data: Extract<AccountTx, { type: 'lending_borrow_request' }>['data'],
): string => `authorize:${keccakTextHash(safeStringify([
  // Depository packs jNonce as (disputeEpoch << 40) | cooperativeSettlementSeq;
  // shifting right by 40 binds authorization strictly to the dispute epoch.
  'xln:borrow', account.state.domain.chainId, account.state.domain.depositoryAddress,
  Number(BigInt(account.state.jNonce) >> 40n),
  data.requestId, data.hubEntityId, data.borrowerEntityId, data.tokenId,
  data.amount, data.termId, data.maxInterestBps, data.maxLateMs, data.expiresAt,
]))}`;

/** The proposer pays the other side. */
const applyPayment = (
  account: AccountDraftReplica,
  { type, data }: LendingPaymentTx,
  amount: bigint,
  byLeft: boolean,
): ApplyAccountTxResult => {
  const { leftEntity, rightEntity } = account.state;
  const [payer, recipient] = byLeft ? [leftEntity, rightEntity] : [rightEntity, leftEntity];
  const { tokenId, hubEntityId } = data;
  const result = handleDirectPayment(account, {
    type: 'direct_payment',
    data: {
      tokenId,
      amount,
      route: [recipient],
      fromEntityId: payer,
      toEntityId: recipient,
      deliveryMode: 'direct',
      description: `xln:${type}`,
    },
  }, byLeft);
  const { fromEntity } = account.proofHeader;
  if (!result.ok || hubEntityId === fromEntity) return result;
  // The frame settles interest and early exits itself, so its transaction names only a limit. The person sees what moved.
  return accountTxApplied(result.events, [{ kind: 'runtimeEvent', eventName: 'LendingSettled', data: {
    entityId: fromEntity,
    counterpartyId: getAccountPerspective(account.state, fromEntity).counterparty,
    txType: type,
    orderId: 'loanId' in data ? data.loanId : data.positionId,
    tokenId,
    amount,
  } }]);
};

const applyTermLoanFunding = (
  account: AccountDraftReplica,
  tx: Extract<LendingAccountTx, { type: 'lending_fund' | 'lending_disburse' }>,
  byLeft: boolean,
  timestamp: number,
): ApplyAccountTxResult => {
  const { tokenId, amount, termId, interestBps, hubEntityId } = tx.data;
  const loan = tx.type === 'lending_disburse' ? tx.data : undefined;
  const id = tx.type === 'lending_fund' ? tx.data.positionId : tx.data.loanId;
  if (id !== normalizeEntityRef(id)) return accountTxValidationRejected('LENDING_POSITION_ID_NON_CANONICAL');
  requireIntentId(id, loan ? 'loan' : 'lend');
  if (tx.type === 'lending_fund') requireParties(account, byLeft, 'lender', tx.data.lenderEntityId, hubEntityId);
  else requireParties(account, byLeft, 'hub', hubEntityId, tx.data.borrowerEntityId);
  requireLendingTokenId(tokenId);
  positiveAmount(amount, 'LENDING_FUND');
  normalizeLendingTerm(termId);
  normalizeInterestBps(interestBps);
  const intentKind = loan ? 'disburse' : 'fund';
  const intentKey = `${intentKind}:${id}`;
  requireUnusedIntent(account, intentKey);
  if (loan) {
    requireLendingClock(loan.lateMs, 'LENDING_LATE_WINDOW_INVALID');
    requireLendingClock(loan.maxLateMs, 'LENDING_MAX_LATE_WINDOW_INVALID');
    if (timestamp >= loan.expiresAt || interestBps > loan.maxInterestBps || loan.lateMs > loan.maxLateMs ||
      account.state.lendingIntents.get(borrowAuthorizationKey(account, loan)) !== 'borrow') {
      return accountTxValidationRejected('LENDING_BORROW_AUTHORIZATION_MISMATCH');
    }
    if (termId === 'demand') return accountTxValidationRejected('LENDING_LOAN_TERM_REQUIRED');
  } else {
    // Only the certified lender's existing assets may fund the pool. Subtract
    // unused borrowing permission; outCapacity already excludes allowances/holds.
    // Otherwise own=0, credit=100 would create a 100 deposit backed by new debt.
    const delta = account.state.deltas.get(tokenId);
    const funds = delta && deriveDelta(delta, byLeft);
    if (!funds || amount + funds.outOwnCredit > funds.outCapacity) {
      return accountTxValidationRejected('LENDING_FUND_OWNED_BALANCE_INSUFFICIENT');
    }
  }
  const covenant = {
    kind: loan ? 'loan' as const : termId === 'demand' ? 'demand' as const : 'savings' as const,
    tokenId, creditorIsLeft: byLeft, principal: amount, interestBps,
    accruedAt: timestamp, accruedInterest: 0n, interestRemainder: 0n,
    openedAt: timestamp, termMs: LENDING_TERM_MS[termId], lateMs: loan?.lateMs ?? 0,
  };
  if (!Number.isSafeInteger(covenant.openedAt + covenant.termMs)) {
    return accountTxValidationRejected('LENDING_SAVINGS_MATURITY_OVERFLOW');
  }
  if (lendingMaximumAmount(covenant) > UINT256_MAX) return accountTxValidationRejected('LENDING_SAVINGS_AMOUNT_OVERFLOW');
  assertLendingCovenant(covenant);
  const result = applyPayment(account, tx, amount, byLeft);
  if (result.ok) {
    consumeIntent(account, intentKey, intentKind);
    // Only the borrower's earlier signed request authorizes debt. Bind its exact
    // terms and J epoch; consume atomically so another loan id cannot draw twice.
    if (loan) account.state.lendingIntents.del(borrowAuthorizationKey(account, loan));
    account.state.subcontracts.put(id, covenant);
  }
  return result;
};

const applySavingsRate = (
  account: AccountDraftReplica,
  { data }: Extract<LendingAccountTx, { type: 'lending_rate' }>,
  byLeft: boolean,
  timestamp: number,
): ApplyAccountTxResult => {
  const { positionId } = data;
  requireIntentId(positionId, 'lend');
  requireParties(account, byLeft, 'hub', data.hubEntityId, data.lenderEntityId);
  const claim = findCovenant(account, positionId, !byLeft);
  // Only the bank may propose a new prospective rate. The exact preceding
  // signed claim prevents replay/repricing; pending withdrawal has priority.
  if (claim?.kind !== 'demand' || claim.tokenId !== data.tokenId || account.state.lendingIntents.has(`close:${positionId}`)) {
    return accountTxValidationRejected('LENDING_RATE_COVENANT_MISMATCH');
  }
  if (data.claimHash !== lendingCovenantHash(claim)) return accountTxValidationRejected('LENDING_RATE_COVENANT_CHANGED');
  const renewed = renewDemandSavings(claim, data.interestBps, timestamp);
  if (!renewed.ok) return accountTxValidationRejected(renewed.reason);
  account.state.subcontracts.put(positionId, renewed.claim);
  return accountTxApplied(['Demand savings rate renewed']);
};

const applySavingsCloseRequest = (
  account: AccountDraftReplica,
  { data }: Extract<LendingAccountTx, { type: 'lending_close_request' }>,
  byLeft: boolean,
  timestamp: number,
): ApplyAccountTxResult => {
  const { positionId } = data;
  requireIntentId(positionId, 'lend');
  requireParties(account, byLeft, 'lender', data.lenderEntityId, data.hubEntityId);
  const covenant = findCovenant(account, positionId, byLeft);
  if (!covenant || covenant.kind === 'loan') return accountTxValidationRejected('LENDING_CLOSE_COVENANT_MISMATCH');
  // The lender's first signed Account clock fixes cancellation versus full
  // coupon. Commit that choice in the existing intent root: later retries,
  // ACK delivery or restored payment clocks cannot reprice the authorization.
  // The separate payout nonce still permits exactly one atomic extinguishment.
  const intentKey = `close:${normalizeEntityRef(positionId)}`;
  const prior = account.state.lendingIntents.get(intentKey);
  if (prior !== undefined) {
    const valid = covenant.kind === 'demand' ? prior === 'close-request' : prior === 'close-early' || prior === 'close-mature';
    if (!valid) throw new Error(`LENDING_CLOSE_INTENT_INVALID:${intentKey}`);
  } else if (covenant.kind === 'demand') {
    consumeIntent(account, intentKey, 'close-request');
  } else {
    const matureAt = covenant.openedAt + covenant.termMs;
    const early = timestamp < matureAt;
    consumeIntent(account, intentKey, early ? 'close-early' : 'close-mature');
    // Fold the committed cancellation (principal only) or the full coupon directly into ProofBody
    // so a later unilateral dispute cannot overturn the cooperative exit.
    account.state.subcontracts.put(positionId, {
      ...covenant,
      interestBps: 0,
      accruedAt: early ? Math.max(covenant.accruedAt, timestamp) : matureAt,
      accruedInterest: early ? 0n : lendingMaximumAmount(covenant) - covenant.principal,
      interestRemainder: 0n,
    });
  }
  return accountTxApplied([`Lending close request ${positionId} committed`]);
};

const applyBorrowRequest = (
  account: AccountDraftReplica,
  { data }: Extract<LendingAccountTx, { type: 'lending_borrow_request' }>,
  byLeft: boolean,
  timestamp: number,
): ApplyAccountTxResult => {
  const { requestId, termId, expiresAt, maxLateMs } = data;
  if (termId === 'demand') return accountTxValidationRejected('LENDING_LOAN_TERM_REQUIRED');
  requireIntentId(requestId, 'borrow');
  requireParties(account, byLeft, 'borrower', data.borrowerEntityId, data.hubEntityId);
  requireLendingTokenId(data.tokenId);
  positiveAmount(data.amount, 'LENDING_BORROW');
  normalizeLendingTerm(termId);
  normalizeInterestBps(data.maxInterestBps);
  requireLendingClock(maxLateMs, 'LENDING_MAX_LATE_WINDOW_INVALID');
  requireLendingClock(expiresAt + LENDING_TERM_MS[termId] + maxLateMs, 'LENDING_BORROW_CLOCK_OVERFLOW');
  if (requestId !== normalizeEntityRef(requestId) || !Number.isSafeInteger(expiresAt) || timestamp >= expiresAt) {
    return accountTxValidationRejected('LENDING_BORROW_AUTHORIZATION_EXPIRED_OR_INVALID');
  }
  const intentKey = `borrow:${requestId}`;
  // A separately signed reuse of a consumed request is sender-caused. Reject
  // exactly this transaction before recording another authorization or draw.
  if (account.state.lendingIntents.has(intentKey)) return accountTxValidationRejected(`LENDING_INTENT_REPLAY:${intentKey}`);
  consumeIntent(account, intentKey, 'borrow');
  consumeIntent(account, borrowAuthorizationKey(account, data), 'borrow');
  return accountTxApplied([`Lending borrow request ${requestId} committed`]);
};

const applyLoanRepayment = (
  account: AccountDraftReplica,
  tx: Extract<LendingAccountTx, { type: 'lending_repay' }>,
  byLeft: boolean,
  timestamp: number,
): ApplyAccountTxResult => {
  const { loanId, amount, tokenId, claimHash } = tx.data;
  requireIntentId(loanId, 'loan');
  requireParties(account, byLeft, 'borrower', tx.data.borrowerEntityId, tx.data.hubEntityId);
  positiveAmount(amount, 'LENDING_REPAY');
  const intentKey = `repay:${normalizeEntityRef(loanId)}`;
  requireUnusedIntent(account, intentKey);
  const covenant = findCovenant(account, loanId, !byLeft);
  // The debtor's frame authorizes a debit of this exact claim revision. A
  // replayed partial payment cannot debit a second time or reset its clock.
  if (covenant?.kind !== 'loan' || covenant.tokenId !== tokenId) {
    return accountTxValidationRejected('LENDING_REPAY_COVENANT_MISMATCH');
  }
  if (claimHash !== lendingCovenantHash(covenant)) return accountTxValidationRejected('LENDING_REPAY_COVENANT_CHANGED');
  const paid = settleLendingPayment(covenant, amount, timestamp);
  const result = applyPayment(account, tx, paid.amount, byLeft);
  if (!result.ok) return result;
  if (paid.clock.principal === 0n) {
    consumeIntent(account, intentKey, 'repay');
    account.state.subcontracts.del(loanId);
  } else {
    account.state.subcontracts.put(loanId, { ...covenant, ...paid.clock });
  }
  return result;
};

const applySavingsPayout = (
  account: AccountDraftReplica,
  tx: Extract<LendingAccountTx, { type: 'lending_close_payout' }>,
  byLeft: boolean,
  timestamp: number,
): ApplyAccountTxResult => {
  const { positionId, tokenId, amount: maximum } = tx.data;
  requireIntentId(positionId, 'lend');
  requireParties(account, byLeft, 'hub', tx.data.hubEntityId, tx.data.lenderEntityId);
  positiveAmount(maximum, 'LENDING_CLOSE_PAYOUT');
  const intentKey = `payout:${normalizeEntityRef(positionId)}`;
  requireUnusedIntent(account, intentKey);
  const covenant = findCovenant(account, positionId, !byLeft);
  // Both parties certify the payout and extinguishment together. A token swap,
  // another saver, or a one-unit payout must never erase the funded principal.
  if (!covenant || covenant.kind === 'loan' || covenant.tokenId !== tokenId ||
    maximum < covenant.principal || maximum > lendingMaximumAmount(covenant)) {
    return accountTxValidationRejected('LENDING_PAYOUT_COVENANT_MISMATCH');
  }
  const closeIntent = account.state.lendingIntents.get(`close:${positionId}`);
  let amount: bigint;
  if (covenant.kind === 'demand') {
    amount = lendingExitAmount(covenant, timestamp);
    if (maximum < amount || closeIntent !== 'close-request') {
      return accountTxValidationRejected('LENDING_DEMAND_PAYOUT_INCOMPLETE');
    }
  } else {
    if (closeIntent !== 'close-early' && closeIntent !== 'close-mature') {
      return accountTxValidationRejected('LENDING_SAVINGS_CLOSE_AUTHORIZATION_REQUIRED');
    }
    amount = closeIntent === 'close-early' ? covenant.principal : lendingMaximumAmount(covenant);
    if (maximum !== amount) return accountTxValidationRejected('LENDING_SAVINGS_PAYOUT_AMOUNT_MISMATCH');
  }
  const result = applyPayment(account, tx, amount, byLeft);
  if (result.ok) {
    consumeIntent(account, intentKey, 'close-payout');
    account.state.subcontracts.del(positionId);
  }
  return result;
};

export const handleLendingAccountTx = (
  account: AccountDraftReplica, tx: LendingAccountTx, byLeft: boolean, timestamp: number,
): ApplyAccountTxResult => {
  switch (tx.type) {
    case 'lending_fund':
    case 'lending_disburse': return applyTermLoanFunding(account, tx, byLeft, timestamp);
    case 'lending_rate': return applySavingsRate(account, tx, byLeft, timestamp);
    case 'lending_borrow_request': return applyBorrowRequest(account, tx, byLeft, timestamp);
    case 'lending_repay': return applyLoanRepayment(account, tx, byLeft, timestamp);
    case 'lending_close_request': return applySavingsCloseRequest(account, tx, byLeft, timestamp);
    case 'lending_close_payout': return applySavingsPayout(account, tx, byLeft, timestamp);
  }
};
