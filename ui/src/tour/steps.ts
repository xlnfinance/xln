import { FEATURE_CHAPTERS } from './chapters';
import { WALLET_LESSONS } from '@xln/frontend/lib/tutorial/curriculum';
import type { PaymentTerminalEvent } from '@xln/frontend/lib/stores/network/paymentTerminalMonitor';
import { collateral, committed, committedPayment } from './outcomes';
import type { WalletView } from '../runtime/views';

export type TourContext = {
  wallet: WalletView;
  pathname: string;
  tradeFilled: boolean;
  runtimeId: string;
  before?: WalletView | undefined;
  creditOfficerUnavailable?: string | undefined;
  invoice?:
    | {
        runtimeId: string;
        entityId: string;
        tokenId: number;
        amount: bigint;
        description: string;
        fromHeight: number;
        id?: string;
        hashlock?: string;
      }
    | undefined;
  incoming?: PaymentTerminalEvent | undefined;
  outgoing?: PaymentTerminalEvent | undefined;
  openedReceipt?: PaymentTerminalEvent | null | undefined;
  initiations?: Array<Omit<PaymentTerminalEvent, 'name'> & { name: 'HtlcInitiated' }> | undefined;
  takeover?:
    | {
        runtimeId: string;
        entityId: string;
        targetId: string;
        controlMajority: boolean;
        proposedBoardHash: string;
        activateAt: bigint;
        currentUnix: bigint;
      }
    | undefined;
  backup?: { runtimeId: string; entityId: string; height: number; storedBytes: number };
  exported?: { runtimeId: string; entityId: string; height: number };
  restored?: { runtimeId: string; entityIds: string[]; height: number };
  shareTokens?: { runtimeId: string; entityId: string; ids: number[] };
  governance?: { runtimeId: string; entityId: string; targetId: string; oldHash: string; newHash: string };
  dom: { has(id: string): boolean; value(id: string): string; text(id: string): string };
};
export type TourStep = {
  id: string;
  title: string;
  instruction(ctx: TourContext): string;
  target(ctx: TourContext): string;
  example?: string;
  value?: string;
  outcome?: string;
  prerequisite?: string;
  route?(ctx: TourContext): string;
  done?(ctx: TourContext): boolean;
  skipReason?(ctx: TourContext): string;
};
const home = (ctx: TourContext, target: string) =>
  ctx.pathname === '/' ? target : ctx.dom.has('nav-home') ? 'nav-home' : 'back';

/** Each step watches the result of a real action. No acknowledgement pages or automatic financial actions. */
const steps: TourStep[] = [
  {
    id: 'faucet',
    title: 'Get test money',
    instruction: ctx =>
      ctx.pathname === '/'
        ? ctx.wallet.accounts.length === 0
          ? 'Click Open account below to connect to a hub first -> then grab 100 test tokens.'
          : 'Click Get 100 test USDC below -> opens your channel without touching Ethereum.'
        : 'Open Home to grab your 100 test tokens.',
    target: ctx => home(ctx, ctx.wallet.accounts.length === 0 ? 'home-open-account' : 'home-faucet'),
    // Starting the guide after funding must never request another payment.
    done: ctx => ctx.wallet.usd.sendCapacity > 0,
  },
  {
    id: 'pay',
    title: 'Send your first payment',
    target: ctx =>
      ctx.dom.has('receipt-open')
        ? 'receipt-open'
        : ctx.pathname !== '/pay'
          ? home(ctx, 'home-pay')
          : ctx.dom.has('pay-recipient-options') || !ctx.dom.value('pay-to').trim()
            ? 'pay-to'
            : !ctx.dom.value('pay-amount').trim()
              ? 'pay-amount'
              : 'pay-submit',
    instruction: ctx =>
      ctx.dom.has('receipt-open')
        ? 'Payment settled off-chain -> click Open receipt to check your co-signed proof.'
        : ctx.pathname !== '/pay'
          ? 'Click Pay below your balance -> pick a connected hub (like H2) and send 25 test USDC.'
          : ctx.dom.has('pay-recipient-options') || !ctx.dom.value('pay-to').trim()
            ? 'Pick a connected recipient (e.g. H2) from the suggestions.'
            : !ctx.dom.value('pay-amount').trim()
              ? 'Select your funded USDC asset and enter 25.'
              : 'Review the amount and zero-L1-gas route fee, then confirm the payment.',
    done: ctx =>
      committedPayment({ ...ctx, outgoing: ctx.openedReceipt ?? undefined }) &&
      ctx.dom.has('payment-receipt') &&
      ctx.dom.text('receipt-kicker') === 'Paid',
  },
  {
    id: 'trade',
    title: 'Try a swap',
    target: ctx =>
      ctx.dom.has('receipt-done')
        ? 'receipt-done'
        : ctx.pathname !== '/swap'
          ? home(ctx, 'home-swap')
          : !ctx.dom.value('swap-give').trim()
            ? 'swap-give'
            : 'swap-submit',
    instruction: ctx =>
      ctx.dom.has('receipt-done')
        ? 'Payment confirmed -> close the receipt to continue to Swap.'
        : ctx.pathname !== '/swap'
          ? 'Click Swap below your balance -> trade inside your channel.'
          : !ctx.dom.value('swap-give').trim()
            ? 'Enter 25 in You pay -> leave You receive empty for the live quote and review before signing.'
            : 'Review both amounts and the incoming credit notice, then place the order. Completes when your order executes, fully or partially.',
    done: ctx => ctx.tradeFilled,
  },
  {
    id: 'history',
    title: 'Find your payment and swap',
    instruction: ctx =>
      ctx.pathname === '/activity'
        ? 'Click your payment or filled swap to read its signed receipt -> compare amount and status, then click Next.'
        : ctx.dom.has('nav-activity')
          ? 'Open Activity -> select a record to inspect its amount, status, and hashes.'
          : 'Return Home, then open Activity -> select your payment or filled swap to read its receipt.',
    target: ctx =>
      ctx.pathname === '/activity' ? 'activity-row' : ctx.dom.has('nav-activity') ? 'nav-activity' : 'back',
    // Reading a receipt is user-paced; entering Activity must not immediately navigate away.
  },
  ...FEATURE_CHAPTERS.filter(step => step.id !== 'dispute'),
  {
    id: 'balance',
    title: 'Credit and collateral',
    value: 'See how your balance splits between unsecured hub credit and enforceable on-chain collateral.',
    prerequisite: 'Open Home with an active hub account.',
    example:
      'Credit lets you pay instantly on trust; locked collateral in the Depository backs your balance on-chain.',
    outcome: 'You can see how much of your balance is hub credit versus locked collateral.',
    instruction: () =>
      'Review how your balance is held. Unsecured credit depends on repayment; collateral backs an enforceable claim.',
    target: () => 'home-balance-breakdown',
    route: () => '/',
  },
  {
    id: 'cover',
    title: 'Request collateral',
    value: 'Convert unsecured hub credit into on-chain collateral so your balance is enforceable even if the hub goes offline.',
    prerequisite: 'Use a personal wallet with an active hub account.',
    example:
      'Cover it asks the hub to lock matching collateral in the Depository against your signed channel balance.',
    outcome: 'Your account displays increased confirmed collateral in the balance breakdown.',
    instruction: () =>
      'Open Cover it on your hub account -> review the amount and on-chain fee before asking the hub to lock collateral.',
    target: () => 'account-cover',
    route: ctx => (ctx.wallet.accounts[0] ? `/accounts/${ctx.wallet.accounts[0].counterpartyId}` : '/'),
    done: ctx => committed(ctx) && collateral(ctx.wallet) > collateral(ctx.before),
    skipReason: ctx =>
      ctx.wallet.accounts.some(account => account.isHub)
        ? ''
        : 'Select your original personal wallet: this entity has no hub account.',
  },
  {
    id: 'evidence',
    title: 'Keep your signed proofs',
    value: 'Export your co-signed account frames so you can prove and enforce your balance independently.',
    prerequisite: 'Have an active account with at least one committed frame.',
    example:
      'Your evidence archive contains the latest cryptographic states co-signed by both you and your hub.',
    outcome: 'An evidence bundle is downloaded for your current committed frame height.',
    instruction: () =>
      'Export your evidence bundle from Security and recovery -> keep the co-signed frames needed to enforce your claim.',
    target: () => 'evidence-export',
    route: () => '/sovereignty',
    done: ctx =>
      ctx.exported?.runtimeId === ctx.runtimeId &&
      ctx.exported.entityId === ctx.wallet.entityId &&
      ctx.exported.height >= (ctx.before?.frameHeight ?? Infinity),
  },
  ...FEATURE_CHAPTERS.filter(step => step.id === 'dispute'),
  {
    id: 'finish',
    title: 'Keep practising',
    value: 'You have toured how XLN channels move money off-chain with cryptographic proofs instead of L1 gas per payment.',
    prerequisite: 'Revisit any chapter anytime from the chapter selector or Settings.',
    example:
      'Every payment, swap, and loan updates co-signed state you can inspect in Activity or enforce on-chain via Dispute.',
    outcome: 'Click Finish to close the tutorial, or choose any chapter to practice again.',
    instruction: () =>
      'You have reached the end of the guide. Revisit any exercise you skipped: payments, both kinds of swap, lending, recovery and company control. Each chapter explains the result to verify. Reading a chapter does not prove its transaction completed.',
    target: () => '',
  },
];

export const TOUR_STEPS = steps.map(step => {
  const lesson = WALLET_LESSONS.find(lesson => lesson.id === step.id);
  return {
    ...step,
    example: step.example ?? lesson?.example,
    value: step.value ?? lesson?.value,
    outcome: step.outcome ?? lesson?.outcome,
    prerequisite: step.prerequisite ?? lesson?.prerequisite,
  };
});
