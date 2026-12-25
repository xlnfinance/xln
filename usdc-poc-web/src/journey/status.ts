import { bindDepositView, hosted, HostedError } from '../hosted';
import type { DepositView, HostedSession } from '../hosted';
import type { CrossStatus } from './cross-j';
import type { PayoutPlan } from './payout';
import { bindTargets } from './terms';
import type { HostedTargets, R2CStatus, Targets } from './terms';

export type ChainReceipt = {
  hash: string;
  status: number;
  blockNumber: number;
  runtimeHeight?: number;
  certified?: boolean;
};

type HostedProgress = {
  runId: string;
  runtimeId: string;
  runtimeHeight: number;
  targets: HostedTargets;
  r2c: R2CStatus;
  cross: CrossStatus;
  prefixes: [DepositView, DepositView];
  savedStep: string;
  nextAction:
    | 'cover'
    | 'withdrawal'
    | 'certify-source'
    | 'certify-target'
    | 'publish-source-route'
    | 'publish-target-route'
    | 'authorize-payout'
    | 'wait'
    | 'complete';
  withdrawalAction: 'prepare' | 'transaction' | null;
  authorization: { status: string; expiresAt: number | null };
  receipts: Record<'approval' | 'deposit' | 'r2c' | 'cover' | 'withdrawal', ChainReceipt | null>;
  payout: { recipient: string; amount: bigint; balanceIncrease: bigint } | null;
  payoutPlan: PayoutPlan | null;
};

export type JourneyProgress = Omit<HostedProgress, 'targets'> & { targets: Targets };

type Preparing = { runId: string; runtimeId: string; status: 'preparing-market' };
export async function readJourneyProgress(session: HostedSession, signal?: AbortSignal): Promise<JourneyProgress | Preparing> {
  const view = await hosted<HostedProgress | Preparing>('journey/status', {}, signal);
  if ('status' in view) {
    if (view.status !== 'preparing-market' || view.runId !== session.runId || view.runtimeId !== session.runtimeId)
      throw new Error('Unexpected hosted market status.');
    return view;
  }
  if (
    view.runId !== session.runId ||
    view.runtimeId !== session.runtimeId ||
    view.cross.runId !== session.runId ||
    view.r2c.runId !== session.runId ||
    (view.payoutPlan &&
      (view.payoutPlan.recipient.toLowerCase() !== session.walletAddress || view.payoutPlan.amount < 850_000n)) ||
    (view.payout &&
      (view.payout.recipient.toLowerCase() !== session.walletAddress ||
        view.payout.amount < 850_000n ||
        view.payout.amount !== view.payout.balanceIncrease))
  )
    throw new Error('The hosted state does not match the authorized run or payout.');
  const targets = bindTargets(session, view.targets);
  return {
    ...view,
    targets,
    prefixes: [
      bindDepositView(session, targets.source, view.prefixes[0]),
      bindDepositView(session, targets.target, view.prefixes[1]),
    ],
  };
}

export function assertProgressOrder(previous: JourneyProgress | null, next: JourneyProgress): void {
  if (previous?.runId !== next.runId) return;
  if (next.runtimeHeight < previous.runtimeHeight) {
    throw new HostedError(409, 'The hosted Runtime is restoring its saved frame.');
  }
  for (const index of [0, 1] as const) {
    const old = previous.prefixes[index];
    const current = next.prefixes[index];
    if (
      current.scannedThroughHeight < old.scannedThroughHeight ||
      current.certifiedThroughHeight < old.certifiedThroughHeight
    ) {
      throw new HostedError(409, 'The hosted stack is reconciling its saved J heights.');
    }
  }
  for (const key of ['approval', 'deposit', 'r2c', 'cover', 'withdrawal'] as const) {
    const old = previous.receipts[key];
    if (old && next.receipts[key]?.hash !== old.hash)
      throw new HostedError(409, 'The hosted Runtime is reconciling a previously observed receipt.');
  }
}
