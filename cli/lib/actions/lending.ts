import { LENDING_TERM_MS } from '../../../core/books/lend/state';
import {
  bankOfferFor, bpsFromPercent, buildLendingBorrowTx, buildLendingOfferTx, buildLendingRepayTx, decodeLendingState,
  isLendingLoanRepayable, percentOf, type LendingState,
} from '../../../core/node/api/lending/wallet';
import type { EntityTx } from '../../../core/types/entity-tx';
import type { LendingTermId } from '../../../core/types/finance/lending';
import { findAccount } from '../accounts';
import { fetchLendingState } from '../api';
import type { CliSession } from '../session';
import { submitAndWait } from '../session';
import { formatAmount, parseAmount } from '../presentation/tokens';

const LENDING_OPS = ['offer', 'borrow', 'repay'] as const;
export type LendingOp = (typeof LENDING_OPS)[number];

export const parseLendingOp = (value: string): LendingOp => {
  const op = LENDING_OPS.find(known => known === value);
  if (!op) throw new Error(`Unknown lending command: ${value || 'none'}. Use ${LENDING_OPS.join('|')}|state`);
  return op;
};

const isTerm = (value: string): value is LendingTermId => value in LENDING_TERM_MS;

type LendingRequest = {
  op: LendingOp;
  hubEntityId: string;
  tokenId: number;
  /** A repayment without an amount pays everything that is due. */
  amountText?: string | undefined;
  term?: string | undefined;
  /** In percent: the lowest that a saver takes, the highest that a borrower pays. */
  rate?: string | undefined;
  loanId?: string | undefined;
};

type BankDomain = { chainId: number; depositoryAddress: string };

const bankWords = (bank: LendingState, domain: BankDomain, args: LendingRequest, now: number): string => {
  const offers = bank.terms.filter(row => bankOfferFor([row], domain, args.tokenId, row.termId, now).kind === 'active' &&
    (args.op === 'offer' || row.termId !== 'demand'));
  return offers.length === 0 ? 'The bank offers nothing for this token now.' : `The bank offers: ${offers.map(row =>
    `--term ${row.termId} --rate ${percentOf(args.op === 'offer' ? row.savingsInterestBps : row.loanInterestBps).slice(0, -1)}`).join(', ')}.`;
};

/** The person names the term and the rate, so a rate that the bank changed meanwhile is never signed unseen. */
const savingOrLoanTx = (
  args: LendingRequest, amount: bigint, bank: LendingState, domain: BankDomain, now: number,
): EntityTx => {
  if (!args.term || !args.rate || !isTerm(args.term)) throw new Error(`lend ${args.op} needs --term and --rate. ${bankWords(bank, domain, args, now)}`);
  const offer = bankOfferFor(bank.terms, domain, args.tokenId, args.term, now);
  if (offer.kind !== 'active') throw new Error(`The bank has no such offer. ${bankWords(bank, domain, args, now)}`);
  const accepted = bpsFromPercent(args.rate);
  const common = { hubEntityId: args.hubEntityId, tokenId: args.tokenId, amount, termId: args.term };
  if (args.op === 'offer') {
    const { savingsInterestBps } = offer.terms;
    if (savingsInterestBps < accepted) throw new Error(`The bank pays only ${percentOf(savingsInterestBps)}.`);
    return buildLendingOfferTx({ ...common, interestBps: savingsInterestBps });
  }
  if (offer.terms.loanInterestBps > accepted) throw new Error(`The bank charges ${percentOf(offer.terms.loanInterestBps)}.`);
  return buildLendingBorrowTx({ ...common, maxInterestBps: accepted, maxLateMs: offer.terms.loanLateMs });
};

const repaymentTx = (session: CliSession, args: LendingRequest, amount: bigint | undefined, bank: LendingState): EntityTx => {
  const loans = bank.loans.filter(loan => isLendingLoanRepayable(loan) && loan.tokenId === args.tokenId &&
    loan.borrowerEntityId.toLowerCase() === session.entityId.toLowerCase());
  const loan = args.loanId ? loans.find(row => row.loanId === args.loanId) : loans.length === 1 ? loans[0] : undefined;
  if (!loan) {
    throw new Error(loans.length === 0 ? 'You have no loan of this token to repay here.' : `Name the loan: ${loans.map(row =>
      `--loan ${row.loanId} (${formatAmount(session, row.repaymentAmount - row.repaidAmount, row.tokenId)} due)`).join(', ')}`);
  }
  return buildLendingRepayTx(loan, session.entityId.toLowerCase(), amount);
};

export const executeLending = async (session: CliSession, input: LendingRequest): Promise<number> => {
  const args = { ...input, hubEntityId: input.hubEntityId.toLowerCase() };
  const account = findAccount(session.env, session.entityId, args.hubEntityId);
  if (!account) throw new Error(`No account with hub ${args.hubEntityId}. Open it first.`);
  if (!args.amountText && args.op !== 'repay') throw new Error(`lend ${args.op} requires --amount`);
  const amount = args.amountText ? parseAmount(session, args.amountText, args.tokenId) : undefined;
  if (amount !== undefined && amount <= 0n) throw new Error('Lending amount must be positive');
  const bank = decodeLendingState(await readLendingState(session, args.hubEntityId, args.tokenId), args);
  const tx = args.op === 'repay' || amount === undefined
    ? repaymentTx(session, args, amount, bank)
    : savingOrLoanTx(args, amount, bank, account.state.domain, Date.now());
  return submitAndWait(session.env, {
    runtimeTxs: [],
    entityInputs: [{ entityId: session.entityId.toLowerCase(), signerId: session.signerId, entityTxs: [tx] }],
  }, () => true, `lend:${args.op}`, 45_000);
};

export const readLendingState = async (
  session: CliSession,
  hubEntityId: string,
  tokenId: number,
): Promise<Record<string, unknown>> =>
  fetchLendingState(session.settings, {
    hubEntityId,
    userEntityId: session.entityId,
    tokenId,
  });
