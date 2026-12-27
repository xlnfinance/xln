import { LENDING_TERM_MS } from '../../../core/books/lend/state';
import {
  bankOfferFor, bpsFromPercent, buildLendingBorrowTx, buildLendingCloseTx, buildLendingOfferTx, buildLendingRepayTx, decodeLendingState,
  earlyCloseLoss, isLendingLoanRepayable, lendingCloseEvaluationNow, percentOf, type LendingState,
} from '../../../core/node/api/lending/wallet';
import type { EntityTx } from '../../../core/types/entity-tx';
import type { LendingTermId } from '../../../core/types/finance/lending';
import { findAccount } from '../accounts';
import { fetchLendingState } from '../api';
import type { CliSession } from '../session';
import { submitAndWait } from '../session';
import { formatAmount, parseAmount } from '../presentation/tokens';

const LENDING_OPS = ['offer', 'borrow', 'repay', 'close'] as const;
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
  savingsId?: string | undefined;
  confirmed?: boolean | undefined;
};

type BankDomain = { chainId: number; depositoryAddress: string };

const bankWords = (bank: LendingState, domain: BankDomain, args: LendingRequest, now: number): string => {
  const offers = bank.terms.filter(row => bankOfferFor([row], domain, args.tokenId, row.termId, now).kind === 'active' &&
    (args.op === 'offer' || row.termId !== 'demand'));
  return offers.length === 0 ? 'The hub offers nothing for this token now.' : `The hub offers: ${offers.map(row =>
    `--term ${row.termId} --rate ${percentOf(args.op === 'offer' ? row.savingsInterestBps : row.loanInterestBps).slice(0, -1)}`).join(', ')}.`;
};

/** The person names the term and the rate, so a rate that the bank changed meanwhile is never signed unseen. */
const savingOrLoanTx = (
  args: LendingRequest, amount: bigint, bank: LendingState, domain: BankDomain, now: number,
): EntityTx => {
  if (!args.term || !args.rate || !isTerm(args.term)) throw new Error(`lend ${args.op} needs --term and --rate. ${bankWords(bank, domain, args, now)}`);
  const offer = bankOfferFor(bank.terms, domain, args.tokenId, args.term, now);
  if (offer.kind !== 'active') throw new Error(`The hub has no such offer. ${bankWords(bank, domain, args, now)}`);
  const accepted = bpsFromPercent(args.rate);
  const common = { hubEntityId: args.hubEntityId, tokenId: args.tokenId, amount, termId: args.term };
  if (args.op === 'offer') {
    const { savingsInterestBps } = offer.terms;
    if (savingsInterestBps < accepted) throw new Error(`The hub pays only ${percentOf(savingsInterestBps)}.`);
    return buildLendingOfferTx({ ...common, interestBps: savingsInterestBps });
  }
  if (offer.terms.loanInterestBps > accepted) throw new Error(`The hub charges ${percentOf(offer.terms.loanInterestBps)}.`);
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

/** An early end costs the interest, so the person hears the amount before anything is signed. */
const closingTx = (session: CliSession, args: LendingRequest, bank: LendingState): EntityTx => {
  const open = bank.savings.filter(row => row.status === 'open' && row.tokenId === args.tokenId &&
    row.lenderEntityId.toLowerCase() === session.entityId.toLowerCase());
  const savings = args.savingsId ? open.find(row => row.positionId === args.savingsId) : open.length === 1 ? open[0] : undefined;
  if (!savings) {
    throw new Error(open.length === 0 ? 'You have no open savings of this token here.' : `Name the savings: ${open.map(row =>
      `--savings ${row.positionId} (${formatAmount(session, row.closeAmount, row.tokenId)})`).join(', ')}`);
  }
  const early = earlyCloseLoss(savings, lendingCloseEvaluationNow(Date.now(), bank.hubClock ?? bank.bankAheadMs));
  if (early && early.interest > 0n && !args.confirmed) {
    throw new Error(`The term ends on ${new Date(early.endsAt).toISOString()}. If you close now, you lose ${
      formatAmount(session, early.interest, savings.tokenId)} of interest and get your own money back. Nothing is sent. To close anyway, add --yes.`);
  }
  return buildLendingCloseTx(savings);
};

export const executeLending = async (session: CliSession, input: LendingRequest): Promise<number> => {
  const args = { ...input, hubEntityId: input.hubEntityId.toLowerCase() };
  const account = findAccount(session.env, session.entityId, args.hubEntityId);
  if (!account) throw new Error(`No account with hub ${args.hubEntityId}. Open it first.`);
  if (!args.amountText && (args.op === 'offer' || args.op === 'borrow')) throw new Error(`lend ${args.op} requires --amount`);
  const amount = args.amountText ? parseAmount(session, args.amountText, args.tokenId) : undefined;
  if (amount !== undefined && amount <= 0n) throw new Error('Lending amount must be positive');
  const bank = decodeLendingState(await readLendingState(session, args.hubEntityId, args.tokenId), args);
  const tx = args.op === 'close' ? closingTx(session, args, bank) : args.op === 'repay' || amount === undefined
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
