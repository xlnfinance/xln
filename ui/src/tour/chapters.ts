import { WALLET_LESSONS } from '@xln/frontend/lib/tutorial/curriculum';
import { formatDuration } from '../runtime/financial/sovereignty';
import type { TourContext, TourStep } from './steps';
import { walletMoney } from '../runtime/money-asset';
import { onWalletNetwork } from '../runtime/wallet-network';
import { wholeUsdToAnchoredAmount } from '@xln/core/jurisdiction/machine/config/usd-reference-rate';
import {
  claims,
  closedClaim,
  collateral,
  committed,
  core,
  creditRaised,
  crossClosed,
  formed,
  moved,
  newClaim,
  reserve,
  received,
  recovered,
  withdrawn,
} from './outcomes';

const accountRoute = (ctx: TourContext) =>
  ctx.wallet.accounts[0] ? `/accounts/${ctx.wallet.accounts[0].counterpartyId}` : '/';
type Exercise = {
  path: string | ((ctx: TourContext) => string);
  target: string;
  /** What completes the exercise; a lesson that is only read has none. */
  waiting?: string;
  instruction?: string;
  done?: (ctx: TourContext) => boolean;
  skipReason?: (ctx: TourContext) => string;
};
const noReserve = (ctx: TourContext) => {
  const money = walletMoney(ctx.wallet);
  if (money === null) return 'This network names no dollar asset, so this lesson cannot be checked here.';
  // Undefined while the state is still loading: nothing to judge yet.
  return money && reserve(ctx.wallet) < wholeUsdToAnchoredAmount(money, 5n)
    ? 'You need 5 USDC in Reserve and some test money for network fees. Get both in Assets: test money in an account does not count.'
    : '';
};
const noLoan = (ctx: TourContext) =>
  claims(ctx.wallet, 'loan').length === 0 && ctx.creditOfficerUnavailable
    ? `You have no loan yet. The credit officer of the bank does not answer: ${ctx.creditOfficerUnavailable}. Go back to Borrow when it answers or when the bank has approved you.`
    : '';

/** One exercise table. Financial completion reads committed state, never screen presence or submission toasts. */
const exercises: Record<string, Exercise> = {
  jurisdiction: { path: '/', target: 'jurisdiction-banner' },
  cross: {
    path: '/swap',
    target: 'swap-cross-mode',
    waiting: 'Waiting for the swap to end',
    done: crossClosed,
    instruction:
      'Choose Across networks and place a small order. Then take what was traded with Clear, or give up the rest with Cancel rest.',
    skipReason: ctx =>
      new Set(ctx.wallet.summaries.map(row => row.jurisdiction?.name).filter(Boolean)).size < 2
        ? 'Only one network is known here. A swap across networks needs two, and an account with a hub on each.'
        : '',
  },
  receive: {
    path: '/receive',
    target: 'receive-amount',
    waiting: 'Waiting for $5 from another wallet',
    instruction:
      'Ask for 5 USDC, copy the payment link and pay it from a second test wallet. Then wait here until your balance grows.',
    done: received,
  },
  hubs: {
    path: '/',
    target: 'home-open-account',
    waiting: 'Waiting for the new hub to accept the account',
    done: ctx =>
      committed(ctx) &&
      ctx.wallet.accounts.some(
        account =>
          account.isHub &&
          account.frameHeight > 0 &&
          !ctx.before.accounts.some(old => old.counterpartyId === account.counterpartyId),
      ),
    skipReason: ctx =>
      !ctx.wallet.summaries.some(
        row =>
          row.isHub &&
          onWalletNetwork(row, ctx.wallet) &&
          !ctx.wallet.accounts.some(account => account.counterpartyId === row.entityId),
      )
        ? 'No other hub is online on this network now.'
        : '',
  },
  limits: {
    path: accountRoute,
    target: 'account-extend-credit',
    waiting: 'Waiting for the hub to sign the new limit',
    done: creditRaised,
    instruction:
      'Press “Let … owe you more” and raise the USDC limit by 1. Wait until the hub signs it. The hub may then owe you more; your balance stays the same.',
  },
  move: {
    path: '/move',
    target: 'move-amount',
    waiting: 'Waiting for the network to confirm',
    done: moved,
    skipReason: noReserve,
    instruction:
      'Choose Reserve → Account, enter 5 USDC and press Move. Your reserve falls by 5 and the collateral of the account grows by 5.',
  },
  withdraw: {
    path: '/move?from=reserve&to=external',
    target: 'move-to-external',
    waiting: 'Waiting for the money to reach your address',
    done: withdrawn,
    skipReason: noReserve,
    instruction:
      'Choose Reserve → Jurisdiction. Enter your own address and 5 USDC and press Move. Your reserve falls by 5 and your own address gets 5.',
  },
  lending: {
    path: '/lend',
    target: 'lend-amount',
    waiting: 'Waiting for the bank to sign your savings',
    done: ctx => newClaim(ctx, 'save'),
    instruction:
      'Choose On demand and save 5 USDC. If the wallet asks, let the bank owe you that much. The money is saved when the bank has signed.',
    skipReason: ctx =>
      ctx.dom.has('lending-bank-terms') ? `The bank does not answer: ${ctx.dom.text('lending-bank-terms')}` : '',
  },
  borrow: {
    path: '/lend',
    target: 'lend-side-borrow',
    waiting: 'Waiting for the loan to be paid out',
    done: ctx => newClaim(ctx, 'loan'),
    instruction:
      'Choose Borrow, enter 2 test USDC, look at the total to repay and confirm. The wallet does a small computation for the credit officer of the bank and then shows its answer. If it refuses, you have no loan and owe nothing.',
    skipReason: ctx =>
      ctx.dom.has('lending-no-facility') && ctx.creditOfficerUnavailable
        ? `The credit officer of the bank does not answer: ${ctx.creditOfficerUnavailable}. The bank has not approved you for this term yet. Ask it to.`
        : '',
  },
  repay: {
    path: '/lend',
    target: 'lending-repay',
    waiting: 'Waiting for the loan to close',
    done: ctx => closedClaim(ctx, 'loan'),
    skipReason: noLoan,
    instruction:
      'Find your loan, look at the amount due and press Repay. If you have no loan yet, go back to Borrow first.',
  },
  protection: {
    path: '/sovereignty',
    target: 'watchtower-url',
    waiting: 'Waiting for the tower to confirm the backup',
    instruction:
      'Add a tower and press Back up now. The backup and the protection in disputes are two separate things.',
    done: ctx =>
      ctx.backup?.runtimeId === ctx.runtimeId &&
      ctx.backup.entityId === ctx.wallet.entityId &&
      ctx.backup.height >= (ctx.before?.frameHeight ?? Infinity) &&
      ctx.backup.storedBytes > 0,
    skipReason: ctx =>
      ctx.dom.has('watchtower-error') ? `The tower does not answer: ${ctx.dom.text('watchtower-error')}` : '',
  },
  recovery: {
    path: '/sovereignty',
    target: 'watchtower-backup-now',
    waiting: 'Waiting for a payment from the restored wallet',
    done: recovered,
    skipReason: () =>
      'You need another browser, your passphrase or recovery phrase, and the tower. Restore the wallet there and open this lesson again. Compare the balances and pay 1 USDC: the same keys alone do not bring the balance back.',
  },
  company: {
    path: '/ownership',
    target: 'entity-formation',
    waiting: 'Waiting for the company to be registered',
    done: formed,
    instruction:
      'Get test money for network fees in Assets. Create an organization, then switch to it by its name at the top.',
  },
  shares: {
    path: '/ownership',
    target: 'release-shares',
    waiting: 'Waiting for the shares to arrive',
    instruction:
      'In your new organization, move its shares to the reserve. Then wait until both kinds of shares are there.',
    // The fold records the emitted nonce (first release: 1), not a zero-based
    // index. Require its advance in the wallet view and both reserve credits.
    done: ctx =>
      committed(ctx) &&
      (core(ctx.wallet)?.entityRegistryActionState?.confirmedNonce ?? 0n) >
        (core(ctx.before)?.entityRegistryActionState?.confirmedNonce ?? 0n) &&
      ctx.shareTokens?.runtimeId === ctx.runtimeId &&
      ctx.shareTokens.entityId === ctx.wallet.entityId &&
      ctx.shareTokens.ids.length === 2 &&
      ctx.shareTokens.ids.every(
        id => (core(ctx.wallet)?.reserves.get(id) ?? 0n) > (core(ctx.before)?.reserves.get(id) ?? 0n),
      ),
    skipReason: ctx =>
      !/^0x0{55}[0-9a-f]{9}$/i.test(ctx.wallet.entityId)
        ? 'A personal wallet has no shares. Create an organization and switch to it first.'
        : '',
  },
  governance: {
    path: '/ownership',
    target: 'takeover',
    waiting: 'Waiting for the new board to take over',
    done: ctx =>
      ctx.governance?.runtimeId === ctx.runtimeId &&
      ctx.governance.entityId === ctx.wallet.entityId &&
      ctx.governance.oldHash !== ctx.governance.newHash,
    skipReason: ctx =>
      ctx.takeover?.runtimeId === ctx.runtimeId &&
      ctx.takeover.entityId === ctx.wallet.entityId &&
      ctx.takeover.targetId !== ctx.wallet.entityId &&
      /^0x0{55}[0-9a-f]{9}$/i.test(ctx.takeover.targetId) &&
      ctx.takeover.controlMajority &&
      (!ctx.takeover.pendingBoard || ctx.takeover.pendingBoard.now >= ctx.takeover.pendingBoard.readyAt)
        ? ''
        : 'You need a second organization made only for this, more than half of its CONTROL shares, and the waiting period. Do not do this to a company that you use. A proposal alone changes nothing: the new board takes over after the waiting period.',
  },
  dispute: {
    path: accountRoute,
    target: 'account-dispute',
    waiting: 'Waiting for the dispute to end',
    done: ctx =>
      committed(ctx) &&
      ctx.wallet.accounts.some(
        account =>
          account.dispute === 'closed' &&
          ctx.before.accounts.some(old => old.counterpartyId === account.counterpartyId && old.dispute !== 'closed'),
      ) &&
      reserve(ctx.wallet) > reserve(ctx.before),
    skipReason: ctx => {
      const account = ctx.wallet.accounts[0];
      if (!account) return 'Switch to your personal wallet: this one has no account to close.';
      if (collateral(ctx.wallet) === 0n)
        return 'This account has no collateral, so a dispute would bring nothing back. Do the lesson Request collateral first.';
      const config = account.doc.state.disputeConfig;
      const seconds = Number(config.leftResponseSeconds) + Number(config.rightResponseSeconds);
      return seconds > 120
        ? `In this account a dispute takes up to ${formatDuration(seconds)}. This lesson does not wait that long: read how it works, or start it and come back later.`
        : '';
    },
  },
};

export const FEATURE_CHAPTERS: TourStep[] = WALLET_LESSONS.slice(4).map(lesson => {
  const exercise = exercises[lesson.id];
  if (!exercise) throw new Error(`TOUR_EXERCISE_MISSING:${lesson.id}`);
  return {
    id: lesson.id,
    title: lesson.title,
    example: lesson.example,
    guide: ctx => ({
      target: lesson.id === 'shares' && !ctx.dom.has('shares') ? 'entity-formation' : exercise.target,
      text: exercise.instruction ?? lesson.exercise,
      waiting: exercise.waiting ?? '',
    }),
    route: ctx => (typeof exercise.path === 'function' ? exercise.path(ctx) : exercise.path),
    ...(exercise.done ? { done: exercise.done } : {}),
    ...(exercise.skipReason ? { skipReason: exercise.skipReason } : {}),
  };
});

FEATURE_CHAPTERS.splice(FEATURE_CHAPTERS.findIndex(step => step.id === 'repay') + 1, 0, {
  id: 'savings-withdraw',
  title: 'Withdraw your savings',
  value: 'Take your 5 USDC back, so that you can pay with them again.',
  prerequisite: 'Have the 5 USDC saved from the savings lesson.',
  example:
    'The bank pays your savings into your account. Then you can pay or swap with them.',
  outcome: 'The savings are gone from the list and your balance grew by 5 USDC and the interest.',
  route: () => '/lend',
  guide: () => ({
    target: 'lending-close',
    text: 'Take back your 5 USDC of savings. While the withdrawal waits, the bank still owes you the money.',
    waiting: 'Waiting for your savings to come back',
  }),
  done: ctx => closedClaim(ctx, 'save'),
  skipReason: ctx =>
    claims(ctx.wallet, 'save').length === 0
      ? 'You have no savings yet. Do the savings lesson first.'
      : '',
});
