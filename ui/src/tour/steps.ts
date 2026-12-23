import { FEATURE_CHAPTERS } from './chapters';
import { FINISH, FIRST_STEPS } from './first-steps';
import { WALLET_LESSONS } from '@xln/frontend/lib/tutorial/curriculum';
import type { PaymentTerminalEvent } from '@xln/frontend/lib/stores/network/paymentTerminalMonitor';
import { collateral, committed } from './outcomes';
import type { WalletView } from '../runtime/views';
import type { PendingBoard } from '@xln/frontend/lib/components/Entity/ownership/ownership-flow';

export type TourContext = {
  wallet: WalletView;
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
    value: 'See how your balance splits between unsecured hub credit and enforceable on-chain collateral.',
    prerequisite: 'Open Home with an active hub account.',
    example:
      'Credit lets you pay instantly on trust; locked collateral in the Depository backs your balance on-chain.',
    outcome: 'You can see how much of your balance is hub credit versus locked collateral.',
    guide: () => ({
      target: 'home-balance-breakdown',
      text: 'Switch Home to Pro and look at how your balance is held. Credit depends on the hub paying you; collateral is locked on chain for you.',
      waiting: '',
    }),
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
    guide: () => ({
      target: 'account-cover',
      text: 'Open Cover it on your hub account. Review the amount and the on-chain fee before asking the hub to lock collateral.',
      waiting: 'Waiting for the collateral to be confirmed on chain',
    }),
    route: ctx => (ctx.wallet.accounts[0] ? `/accounts/${ctx.wallet.accounts[0].counterpartyId}` : '/'),
    done: ctx => committed(ctx) && collateral(ctx.wallet) > collateral(ctx.before),
    skipReason: ctx =>
      ctx.wallet.accounts.some(account => account.isHub)
        ? ''
        : 'Select your original personal wallet: this entity has no hub account.',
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
