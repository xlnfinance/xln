import { FEATURE_CHAPTERS } from './chapters';
import { FINISH, FIRST_STEPS } from './first-steps';
import { WALLET_LESSONS } from '@xln/frontend/lib/tutorial/curriculum';
import type { PaymentTerminalEvent } from '@xln/frontend/lib/stores/network/paymentTerminalMonitor';
import { collateral, committed } from './outcomes';
import type { WalletView } from '../runtime/views';
import type { PendingBoard } from '@xln/frontend/lib/components/Entity/ownership/ownership-flow';

export type TourContext = {
  wallet: WalletView;
  /** The hub chosen with the wallet is still being connected. */
  openingHub: boolean;
  pathname: string;
  tradePlaced: boolean;
  tradeFilled: boolean;
  /** How many of the first steps this wallet has completed. */
  stepsDone: number;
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
  initiations?: Array<Omit<PaymentTerminalEvent, 'name'> & { name: 'HtlcInitiated' }> | undefined;
  takeover?:
    | {
        runtimeId: string;
        entityId: string;
        targetId: string;
        controlMajority: boolean;
        pendingBoard: Pick<PendingBoard, 'now' | 'readyAt'> | null;
      }
    | undefined;
  backup?: { runtimeId: string; entityId: string; height: number; storedBytes: number };
  exported?: { runtimeId: string; entityId: string; height: number } | undefined;
  /** The payment link this wallet copied since the step opened. */
  sharedLink?: { entityId: string; amount: bigint } | undefined;
  restored?: { runtimeId: string; entityIds: string[]; height: number };
  shareTokens?: { runtimeId: string; entityId: string; ids: number[] };
  governance?: { runtimeId: string; entityId: string; targetId: string; oldHash: string; newHash: string };
  dom: { has(id: string): boolean; value(id: string): string; text(id: string): string };
};
export type TourGuidance = {
  /** The test id of the next control. */
  target: string;
  text: string;
  /** What completes the step; empty for a lesson that is only read. */
  waiting: string;
};
export type TourStep = {
  id: string;
  title: string;
  /** Target, words and wait are one decision, so none of them can lag behind the others. */
  guide(ctx: TourContext): TourGuidance;
  example?: string | undefined;
  value?: string | undefined;
  outcome?: string | undefined;
  prerequisite?: string | undefined;
  route?(ctx: TourContext): string;
  done?(ctx: TourContext): boolean;
  skipReason?(ctx: TourContext): string;
};

const lessons: TourStep[] = [
  ...FEATURE_CHAPTERS.filter(step => step.id !== 'dispute'),
  {
    id: 'balance',
    title: 'Credit and collateral',
    value: 'See how much of your balance is a promise of the hub and how much is locked for you.',
    prerequisite: 'Have an account with a hub.',
    example:
      'Credit is a promise of the hub: you can pay with it at once. Collateral is money locked in the XLN contract: it stays yours even if the hub fails.',
    outcome: 'You can say how much of your balance is a promise and how much is locked.',
    guide: () => ({
      target: 'home-balance-breakdown',
      text: 'Switch Home to Pro and look at how your balance is held. Credit depends on the hub paying you. Collateral is locked for you on the network.',
      waiting: '',
    }),
    route: () => '/',
  },
  {
    id: 'cover',
    title: 'Request collateral',
    value: 'Turn a promise of the hub into locked money, so that it stays yours even if the hub fails.',
    prerequisite: 'Use your personal wallet. It needs an account with a hub.',
    example:
      'Cover it asks the hub to lock as much money in the XLN contract as it owes you.',
    outcome: 'Your account shows more money secured by collateral.',
    guide: () => ({
      target: 'account-cover',
      text: 'Press Cover it in your account with the hub. Look at the amount and the fee before you ask.',
      waiting: 'Waiting for the network to confirm the collateral',
    }),
    route: ctx => (ctx.wallet.accounts[0] ? `/accounts/${ctx.wallet.accounts[0].counterpartyId}` : '/'),
    done: ctx => committed(ctx) && collateral(ctx.wallet) > collateral(ctx.before),
    skipReason: ctx =>
      ctx.wallet.accounts.some(account => account.isHub)
        ? ''
        : 'Switch to your personal wallet: this entity has no account with a hub.',
  },
  ...FEATURE_CHAPTERS.filter(step => step.id === 'dispute'),
];

export const MORE_LESSONS = lessons.map(step => {
  const lesson = WALLET_LESSONS.find(lesson => lesson.id === step.id);
  return {
    ...step,
    example: step.example ?? lesson?.example,
    value: step.value ?? lesson?.value,
    outcome: step.outcome ?? lesson?.outcome,
    prerequisite: step.prerequisite ?? lesson?.prerequisite,
  };
});
/** Only the first steps count as progress; every other lesson stays one choice away. */
export const TOUR_STEPS: TourStep[] = [...FIRST_STEPS, FINISH, ...MORE_LESSONS];
