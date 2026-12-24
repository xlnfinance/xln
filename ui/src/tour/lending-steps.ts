import { MONEY_WORDS } from '../components/money-words';
import { signedLendingPositions } from '../runtime/financial/lending-balance';
import type { WalletView } from '../runtime/views';
import { empty, hubName, inToken, wayTo, type Guidance, type TourContext, type TourStep } from './step';

/** Both sides signed these, so they prove the lesson without a word of the bank. */
const positions = (wallet: WalletView, saved: boolean): bigint => BigInt(wallet.accounts.flatMap(account =>
  account.tokens.flatMap(token => signedLendingPositions(account, token.tokenId))).filter(position => position.saved === saved).length);
const amount = (ctx: TourContext, units: string): string => inToken(ctx, 'lend-token', units);

/** The side of the form, and why it cannot be used. */
function form(ctx: TourContext, side: 'lend' | 'borrow', waiting: string): Guidance | null {
  if (ctx.dom.has('loan-done')) return { target: 'loan-done', text: 'It is done. Close this window yourself with Done.', waiting };
  const way = wayTo(ctx, '/lend');
  if (way) return { ...way, waiting };
  if (!ctx.dom.pressed(`lend-side-${side}`)) return { target: `lend-side-${side}`, text: side === 'lend' ? 'Choose Lend.' : 'Choose Borrow.', waiting };
  if (ctx.dom.has('lending-bank-terms')) return { target: 'lending-bank-terms', text: 'The wallet says here why this bank offers nothing now. Try another token or term above, or press Skip.', waiting, look: true };
  return null;
}

function lend(ctx: TourContext): Guidance {
  const waiting = 'Waiting for the bank to sign your savings';
  const other = form(ctx, 'lend', waiting);
  if (other) return other;
  if (empty(ctx, 'lend-amount')) return ctx.dom.has('credit-officer-decision')
    ? { target: 'credit-officer-decision', text: 'The bank has your offer. The wallet says here how it stands.', waiting, look: true }
    : { target: 'lend-amount', text: `Enter ${amount(ctx, '5')}. That is what you lend to the bank.`, waiting };
  if (ctx.dom.has('lending-risk-authorize')) return ctx.dom.ready('lending-risk-authorize')
    ? { target: 'lending-risk-authorize', text: `While it is lent, your money is ${MONEY_WORDS.unsecured}: the bank owes it to you. If the bank may owe you a little more, agree yourself here.`, waiting }
    : { target: '', text: 'The bank signs the new limit. This takes a moment.', waiting };
  return ctx.dom.ready('lend-submit')
    ? { target: 'lend-submit', text: 'Check the amount and the rate. Then press this button yourself.', waiting }
    : { target: '', text: 'The bank answers in a moment.', waiting };
}

function takeBack(ctx: TourContext): Guidance {
  const waiting = 'Waiting for the bank to pay your savings back';
  const way = wayTo(ctx, '/lend');
  if (way) return { ...way, waiting };
  if (ctx.dom.has('lending-withdrawal-queued')) return { target: 'lending-withdrawal-queued', text: 'The bank pays as soon as your Account has room for it.', waiting, look: true };
  return { target: 'lending-close', text: 'You can take the money back at any time. Do it yourself with this button.', waiting };
}

function borrow(ctx: TourContext): Guidance {
  const waiting = 'Waiting for the bank to pay out the loan';
  if (ctx.dom.has('loan-confirm')) return ctx.dom.ready('loan-confirm')
    ? { target: 'loan-confirm', text: 'Check what you pay back and until when. If you agree, borrow yourself with this button.', waiting }
    : { target: '', text: 'The bank decides. The first time your device also solves a small puzzle, which can take a minute.', waiting };
  if (ctx.dom.has('loan-done')) return { target: '', text: 'The bank has your request and pays the loan into your Account.', waiting };
  const other = form(ctx, 'borrow', waiting);
  if (other) return other;
  if (empty(ctx, 'lend-amount')) return { target: 'lend-amount', text: `Enter ${amount(ctx, '2')}. That is what you borrow.`, waiting };
  if (ctx.dom.has('lending-rate-too-low')) return { target: 'lend-rate', text: 'The bank asks for more than you accept. Its price stands above this field. You can put that number in here.', waiting };
  if (ctx.dom.has('lending-needs-own-money')) return { target: 'lending-needs-own-money', text: 'The wallet says here what is still missing.', waiting, look: true };
  if (ctx.dom.has('receive-spectrum-confirm')) return ctx.dom.ready('receive-spectrum-confirm')
    ? { target: 'receive-spectrum-confirm', text: `Your Account has no room for this money yet. If ${hubName(ctx)} may owe you more, agree yourself here.`, waiting }
    : { target: 'receive-spectrum', text: 'Your Account has no room for this money yet. Choose here how to make room.', waiting, look: true };
  return ctx.dom.ready('lend-submit')
    ? { target: 'lend-submit', text: 'Open the review of the loan. Nothing is signed yet.', waiting }
    : { target: '', text: 'The bank answers in a moment.', waiting };
}

function repay(ctx: TourContext): Guidance {
  const waiting = 'Waiting for the bank to confirm the repayment';
  if (ctx.dom.has('loan-done')) return { target: 'loan-done', text: 'The money is in your Account. Close this window yourself with Done.', waiting };
  const way = wayTo(ctx, '/lend');
  if (way) return { ...way, waiting };
  return ctx.dom.ready('lending-repay')
    ? { target: 'lending-repay', text: 'Leave the amount empty to pay everything back. Then press Repay yourself.', waiting }
    : { target: '', text: 'The repayment is on its way.', waiting };
}

export const LENDING_STEPS: TourStep[] = [
  {
    id: 'lend', chapter: 'Lending', title: 'Lend', guide: lend,
    more: () => 'Your hub also works as a bank. Your balance becomes savings in the same Account, signed by both of you. The bank owes you the money and the interest. If the bank fails, only collateral covers it.',
    measure: wallet => positions(wallet, true),
    done: ctx => positions(ctx.wallet, true) > ctx.before,
    result: () => 'Your savings are signed and earn interest.',
  },
  {
    id: 'take-back', chapter: 'Lending', title: 'Take it back', guide: takeBack,
    more: () => 'The bank pays into the same Account. Without a fixed term you keep the interest earned so far. With a fixed term you lose the interest if you leave early.',
    measure: wallet => positions(wallet, true),
    done: ctx => positions(ctx.wallet, true) < ctx.before,
    result: () => 'The savings are back in your balance.',
    hurdle: ctx => positions(ctx.wallet, true) > 0n ? '' : 'You have no savings to take back. Go back one step, or press Skip.',
  },
  {
    id: 'borrow', chapter: 'Lending', title: 'Borrow', guide: borrow,
    more: () => 'The bank pays the loan into your Account, and the debt is signed there too. You see the most that it can ever cost before you agree. Interest counts only for the time you use.',
    measure: wallet => positions(wallet, false),
    done: ctx => positions(ctx.wallet, false) > ctx.before,
    result: () => 'The borrowed money is in your Account.',
  },
  {
    id: 'repay', chapter: 'Lending', title: 'Pay it back', guide: repay,
    more: () => 'First the interest is paid, then the loan. When everything is paid, the debt leaves the Account and nobody owes anybody.',
    measure: wallet => positions(wallet, false),
    done: ctx => positions(ctx.wallet, false) < ctx.before,
    result: () => 'The loan is paid back.',
    hurdle: ctx => positions(ctx.wallet, false) > 0n ? '' : 'You have no loan to pay back. Go back one step, or press Skip.',
  },
];
