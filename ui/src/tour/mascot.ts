import type { TourContext } from './steps';

export type MascotMood = 'idle' | 'watching' | 'celebrate' | 'caution';
export type TourLiveStatus = 'watching' | 'caution' | 'reading' | 'complete';

export type TourMascotView = {
  mood: MascotMood;
  bubble: string;
  status: TourLiveStatus;
  statusLabel: string;
};

const COMPLETION_QUIPS: Record<string, string> = {
  faucet: "i've grabbed your 100 test USDC! ready to pay?",
  pay: 'done! zero L1 gas — ready to swap!',
  trade: 'swap filled! inspect your signed proof.',
  cross: 'cross-network route settled!',
  receive: 'payment received! balance updated.',
  hubs: 'new hub connected and co-signed!',
  limits: 'credit limit updated and co-signed!',
  move: 'collateral locked in your channel!',
  withdraw: 'withdrawn straight to your wallet!',
  lending: 'savings covenant signed!',
  borrow: 'loan funded with clear terms!',
  'savings-withdraw': 'savings returned to spendable balance!',
  repay: 'loan repaid and obligation closed!',
  protection: 'remote backup receipt verified!',
  recovery: 'wallet recovered on a fresh device!',
  cover: 'hub locked on-chain collateral!',
  evidence: 'co-signed proofs exported safely.',
  company: 'registered company is live on-chain!',
  shares: 'company share reserves released!',
  governance: 'board control handover activated!',
  dispute: 'dispute finalized and reserve settled!',
};

const STEP_QUIPS: Record<string, string> = {
  jurisdiction: 'each chain enforces its own contracts.',
  cross: 'swap across chains without bridge custody.',
  receive: 'share a link — wait for real settlement.',
  hubs: 'compare hub fees before you connect.',
  limits: 'credit limit = max trust, not free cash.',
  move: 'move reserve into enforceable collateral.',
  withdraw: 'withdraw reserve back to your L1 wallet.',
  lending: 'lend USDC for yield with visible risk.',
  borrow: 'see exact loan cost before signing.',
  'savings-withdraw': 'close savings to free spendable cash.',
  repay: 'settle principal + interest in one step.',
  protection: 'watchtowers defend you while offline.',
  recovery: 'test full recovery on a clean profile.',
  balance: 'credit is a promise; collateral is locked.',
  cover: 'ask the hub to lock real collateral.',
  evidence: 'export co-signed frames as your proof.',
  company: 'create a shared multisig entity on-chain.',
  shares: 'release CONTROL and DIVIDEND shares.',
  governance: 'inspect board control before activation.',
  dispute: 'on-chain dispute enforces your last frame.',
  finish: 'nice work! you mastered off-chain XLN.',
};

function faucetBubble(ctx: TourContext): { mood: MascotMood; bubble: string } {
  if (ctx.wallet.accounts.length === 0) {
    return { mood: 'idle', bubble: "let's open a hub channel first!" };
  }
  if (ctx.pathname !== '/') {
    return { mood: 'idle', bubble: 'head home so i can show you the faucet.' };
  }
  return { mood: 'watching', bubble: 'click Get 100 test USDC — zero L1 gas!' };
}

function payBubble(ctx: TourContext): { mood: MascotMood; bubble: string } {
  if (ctx.dom.has('receipt-open')) {
    return { mood: 'celebrate', bubble: 'done! zero L1 gas — open your receipt.' };
  }
  if (ctx.pathname !== '/pay') {
    return { mood: 'idle', bubble: 'send 25 USDC off-chain in one click.' };
  }
  if (ctx.dom.has('pay-recipient-options') || !ctx.dom.value('pay-to').trim()) {
    return { mood: 'watching', bubble: 'pick H2 below — instant channel route.' };
  }
  if (!ctx.dom.value('pay-amount').trim()) {
    return { mood: 'watching', bubble: 'type 25 — watch it settle off-chain.' };
  }
  return { mood: 'watching', bubble: 'watching your payment...' };
}

function tradeBubble(ctx: TourContext): { mood: MascotMood; bubble: string } {
  if (ctx.dom.has('receipt-done')) {
    return { mood: 'celebrate', bubble: 'paid! close the receipt to swap.' };
  }
  if (ctx.pathname !== '/swap') {
    return { mood: 'idle', bubble: 'trade inside your channel with zero gas.' };
  }
  if (!ctx.dom.value('swap-give').trim()) {
    return { mood: 'watching', bubble: 'type 25 — live quote updates here.' };
  }
  return { mood: 'watching', bubble: 'watching the orderbook for your fill...' };
}

function historyBubble(ctx: TourContext): { mood: MascotMood; bubble: string } {
  return ctx.pathname === '/activity'
    ? { mood: 'celebrate', bubble: 'every receipt is co-signed & verifiable.' }
    : { mood: 'idle', bubble: "let's inspect your signed receipts!" };
}

type MascotStep = {
  id: string;
  done?: ((ctx: TourContext) => boolean) | undefined;
  skipReason?: ((ctx: TourContext) => string) | undefined;
};

/** Derives the perched mascot expression, speech bubble, and live status badge. */
export function tourMascotState(
  step: MascotStep,
  ctx: TourContext,
  completedFrom: string | null,
): TourMascotView {
  const skipReason = step.skipReason?.(ctx) ?? '';
  const isFinish = step.id === 'finish';
  const status: TourLiveStatus = isFinish
    ? 'complete'
    : skipReason
      ? 'caution'
      : step.done
        ? 'watching'
        : 'reading';
  const statusLabel =
    status === 'complete'
      ? 'complete'
      : status === 'caution'
        ? 'needs setup'
        : status === 'watching'
          ? 'watching...'
          : 'reading';

  if (completedFrom && COMPLETION_QUIPS[completedFrom]) {
    return { mood: 'celebrate', bubble: COMPLETION_QUIPS[completedFrom], status, statusLabel };
  }
  if (skipReason) {
    return { mood: 'caution', bubble: 'quick setup needed before this step!', status, statusLabel };
  }
  if (step.id === 'faucet') return { ...faucetBubble(ctx), status, statusLabel };
  if (step.id === 'pay') return { ...payBubble(ctx), status, statusLabel };
  if (step.id === 'trade') return { ...tradeBubble(ctx), status, statusLabel };
  if (step.id === 'history') return { ...historyBubble(ctx), status, statusLabel };
  if (isFinish) return { mood: 'celebrate', bubble: STEP_QUIPS['finish'] ?? 'all done!', status, statusLabel };

  return {
    mood: step.done ? 'watching' : 'idle',
    bubble: STEP_QUIPS[step.id] ?? 'follow the highlighted target below!',
    status,
    statusLabel,
  };
}

const MILESTONE_COUNT = 6;

/** Maps the 25 chapters onto 6 compact visual stage dots (pill + dots). */
export function tourProgressDots(index: number, total: number): { count: number; active: number } {
  const safeTotal = Math.max(1, total);
  const clamped = Math.max(0, Math.min(index, safeTotal - 1));
  if (clamped >= safeTotal - 1) return { count: MILESTONE_COUNT, active: MILESTONE_COUNT - 1 };
  const active = Math.min(MILESTONE_COUNT - 1, Math.floor((clamped / safeTotal) * MILESTONE_COUNT));
  return { count: MILESTONE_COUNT, active };
}
