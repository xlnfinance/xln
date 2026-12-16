import { committedPayment } from './outcomes';
import type { TourContext, TourGuidance, TourStep } from './steps';

const hubName = (ctx: TourContext): string => ctx.wallet.accounts.find(account => account.isHub)?.label ?? 'your hub';

/** Points at a control on Home, or at the way back there. */
const fromHome = (ctx: TourContext, target: string, text: string, waiting: string): TourGuidance =>
  ctx.pathname === '/'
    ? { target, text, waiting }
    : { target: ctx.dom.has('nav-home') ? 'nav-home' : 'back', text: 'Go to Home.', waiting };

const empty = (ctx: TourContext, field: string): boolean => !ctx.dom.value(field).trim();

const faucet = (ctx: TourContext): TourGuidance =>
  ctx.wallet.accounts.length === 0
    ? fromHome(ctx, 'home-open-account', 'Press Connect another account to open an account with a hub.', 'Waiting for an account with a hub')
    : fromHome(ctx, 'home-faucet', 'Press Get 100 test USDC. It is play money for trying the wallet.', 'Waiting for 100 test USDC');

function pay(ctx: TourContext): TourGuidance {
  const hub = hubName(ctx);
  const waiting = 'Waiting for your payment';
  if (ctx.pathname !== '/pay') return fromHome(ctx, 'home-pay', `Press Pay. You will send $25 of play money to ${hub}.`, waiting);
  if (['pay-recipient-options', 'pay-handle-unresolved'].some(ctx.dom.has) || empty(ctx, 'pay-to')) return { target: 'pay-to', text: `Type ${hub} or choose it from the list.`, waiting };
  if (empty(ctx, 'pay-amount')) return { target: 'pay-amount', text: 'Enter 25.', waiting };
  return { target: 'pay-submit', text: 'Check the amount and the fee, then press Pay.', waiting };
}

function request(ctx: TourContext): TourGuidance {
  const waiting = 'Waiting for your payment link';
  if (ctx.dom.has('receipt-done')) return { target: 'receipt-done', text: 'This is your receipt. Press Done to go on.', waiting };
  if (ctx.pathname !== '/receive') return fromHome(ctx, 'home-receive', 'Press Receive. You will ask for $5.', waiting);
  if (empty(ctx, 'receive-amount')) return { target: 'receive-amount', text: 'Enter 5.', waiting };
  return { target: 'receive-copy-link', text: 'Press Copy payment link. Whoever opens it can pay you.', waiting };
}

function trade(ctx: TourContext): TourGuidance {
  const waiting = 'Waiting for your swap to fill';
  if (ctx.pathname !== '/swap') return fromHome(ctx, 'home-swap', 'Press Swap. You will change $20 into WETH.', waiting);
  if (ctx.tradePlaced) return { target: '', text: 'Your order is placed. If nobody takes it, cancel it under Your open orders and try again at the best price.', waiting };
  if (empty(ctx, 'swap-give')) return { target: 'swap-give', text: 'Enter 20 in You pay.', waiting };
  return { target: 'swap-submit', text: 'Check what you receive and the fee, then press Swap.', waiting };
}

const history = (ctx: TourContext): TourGuidance => {
  const waiting = 'Waiting for you to open a receipt';
  if (ctx.pathname === '/activity') return { target: 'activity-row', text: 'Press your payment or your swap to see what you paid and the fee.', waiting };
  return ctx.dom.has('nav-activity')
    ? { target: 'nav-activity', text: 'Open Activity. Every payment and swap is kept there.', waiting }
    : { target: 'back', text: 'Go back, then open Activity.', waiting };
};

const backup = (ctx: TourContext): TourGuidance =>
  ctx.pathname === '/sovereignty'
    ? ctx.dom.has('backup-check-file')
      ? { target: 'backup-check-file', text: 'Choose the downloaded backup to verify it locally. Keep a copy off this device.', waiting: 'Waiting for file verification' }
      : { target: 'evidence-export', text: 'Press Save backup file and keep the file. It brings your balance back if you lose this device.', waiting: 'Waiting for your backup file' }
    : fromHome(ctx, 'home-sovereignty', 'Press the shield at the top to open Security and recovery.', 'Waiting for your backup file');

/** The path one newcomer with one wallet can finish in one sitting. Every step ends on committed state or a file, never on a click. */
export const FIRST_STEPS: [TourStep, ...TourStep[]] = [
  // Starting the guide after funding must never request another payment.
  { id: 'faucet', title: 'Get test money', guide: faucet, done: ctx => ctx.wallet.usd.sendCapacity > 0 },
  { id: 'pay', title: 'Pay your hub', guide: pay, done: ctx => committedPayment(ctx) },
  {
    id: 'request',
    title: 'Create a payment link',
    guide: request,
    done: ctx => ctx.sharedLink?.entityId === ctx.wallet.entityId && ctx.sharedLink.amount > 0n,
  },
  { id: 'trade', title: 'Swap dollars for WETH', guide: trade, done: ctx => ctx.tradeFilled },
  {
    id: 'history',
    title: 'Find the receipt',
    guide: history,
    done: ctx => ctx.pathname === '/activity' && ctx.dom.has('activity-receipt'),
  },
  {
    id: 'evidence',
    title: 'Save a backup file',
    guide: backup,
    done: ctx =>
      ctx.exported?.runtimeId === ctx.runtimeId &&
      ctx.exported.entityId === ctx.wallet.entityId &&
      ctx.exported.height >= (ctx.before?.frameHeight ?? Infinity),
  },
];

export const FINISH: TourStep = {
  id: 'finish',
  title: 'Your first steps',
  guide: ({ stepsDone }) => ({
    target: '',
    text:
      stepsDone === FIRST_STEPS.length
        ? `You completed all ${FIRST_STEPS.length} steps. You can now pay, request money, swap, check receipts and back up your wallet.`
        : `You completed ${stepsDone} of ${FIRST_STEPS.length} steps. Pick any remaining step from the list to do it now.`,
    waiting: '',
  }),
};
