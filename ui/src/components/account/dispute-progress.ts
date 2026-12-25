import type { JGasCheck } from '@xln/core/node/api/public/runtime-module';
import { disputeView, finalizeWaitsUntil } from '../../runtime/financial/manage';
import { formatMoment } from '../../runtime/format';
import type { AccountView, WalletView } from '../../runtime/views';

type Awaited = JGasCheck['awaitedEnds'][number];

/** Why the end of the dispute of this Account waits for a swap, if it does. */
export const awaitedEnd = (gas: Pick<JGasCheck, 'awaitedEnds'> | null, { counterpartyId }: Pick<AccountView, 'counterpartyId'>): Awaited | undefined =>
  gas?.awaitedEnds.find(({ hubId }) => hubId === counterpartyId.toLowerCase());

const MINUTE_MS = 60_000;

const timeLeft = (ms: number): string => {
  const minutes = Math.ceil(ms / MINUTE_MS);
  const days = Math.floor(minutes / 1_440);
  const hours = Math.floor((minutes % 1_440) / 60);
  return days > 0 ? `${days} d ${hours} h` : hours > 0 ? `${hours} h ${minutes % 60} min` : `${minutes} min`;
};

/** How far the dispute of this Account is, or null while there is none. Security and Manage say the same words. */
export function disputeProgress(account: AccountView, wallet: WalletView, now: number, awaited: Awaited | undefined): string | null {
  const core = wallet.frame?.activeEntity?.core;
  const { phase, startedByUs, timeout, finalizeQueued } = disputeView(account.doc, account.isLeft, core?.jBatchState?.batch ?? null);
  if (phase === 'none') return null;
  if (phase === 'closed') return 'Closed for good after a dispute.';
  if (phase === 'preparing') return 'Dispute starting. Your open orders here are being withdrawn.';
  if (phase === 'queued') return 'The dispute waits in your J-batch for your signature.';
  if (phase === 'sent') return 'Dispute sent. The network has not confirmed it yet.';
  const opened = `Dispute open, started by ${startedByUs ? 'you' : account.label}`;
  const deadline = timeout * 1000;
  if (now < deadline) return `${opened} · ${timeLeft(deadline - now)} left to answer, until ${formatMoment(deadline)}`;
  const waitsUntil = finalizeWaitsUntil(core, account.counterpartyId, timeout);
  const next = finalizeQueued ? 'its end waits in your batch'
    : waitsUntil !== null ? `the contract waits until ${formatMoment(waitsUntil)}`
    : awaited ? 'its end waits for the result of a swap'
    : Number(core?.timestamp ?? 0) >= deadline ? 'you can end it now' : null;
  return [opened, 'the time to answer is over', next].filter(Boolean).join(' · ');
}
