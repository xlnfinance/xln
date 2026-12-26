import type { JGasCheck } from '@xln/core/node/api/public/runtime-module';
import { ErrorText } from '../ErrorText';
import { PAYOUT_RULE } from './payout-rule';
import { formatMoment } from '../../runtime/format';
import type { DisputeView } from '../../runtime/financial/manage';

type Props = {
  dispute: Pick<DisputeView, 'timeout' | 'finalizeQueued' | 'startedByUs'>;
  /** True when this Account or any other wallet obligation requires keeping the wallet online. */
  hasOpenClauses: boolean;
  /** True when an active swap result still requires staying online even if the notice banner is shown elsewhere. */
  mustKeepOpenForSwap?: boolean;
  /** Unix milliseconds until which the contract refuses our finalization, once the challenge window is over. */
  waitsUntil: number | null;
  /** The end waits for the result of a swap that this dispute pays. */
  awaited: JGasCheck['awaitedEnds'][number] | undefined;
  /** The time to answer is over. */
  isOver: boolean;
  finalizationReady: boolean;
  commandReady: boolean;
  commandReadyReason: string | null;
  busy: boolean;
  onFinalize: () => void;
};

export function DisputeFinalization({
  dispute,
  hasOpenClauses,
  mustKeepOpenForSwap = false,
  waitsUntil,
  awaited,
  isOver,
  finalizationReady,
  commandReady,
  commandReadyReason,
  busy,
  onFinalize,
}: Props) {
  const label = dispute.finalizeQueued ? 'Already in your batch' : !commandReady ? 'The wallet is paused'
    : waitsUntil !== null ? 'The contract waits longer' : !finalizationReady ? 'The time to answer is running' : busy ? 'Sending…' : 'End the dispute';
  const keepOpenForSwap = Boolean(awaited) || mustKeepOpenForSwap;
  const mayCloseBeforeTimeout = !dispute.finalizeQueued && dispute.startedByUs && !hasOpenClauses && !keepOpenForSwap && !isOver && waitsUntil === null && dispute.timeout > 0;
  const mayCloseUntilWaits = !dispute.finalizeQueued && dispute.startedByUs && !hasOpenClauses && !keepOpenForSwap && waitsUntil !== null;
  const readyGuidance = keepOpenForSwap
    ? 'Keep this wallet open and online, with money for the Jurisdiction fee, until the swap result is confirmed and the dispute ends.'
    : dispute.finalizeQueued
      ? 'The end of the dispute is already queued in your J-batch. Open the J-batch page to check its status.'
      : finalizationReady
        ? 'The time to answer is over. End the dispute now with money for the Jurisdiction fee to collect your money.'
        : mayCloseUntilWaits
          ? `You can close the wallet until ${formatMoment(waitsUntil)}. Open it after that with money for the Jurisdiction fee so it can end the dispute.`
          : mayCloseBeforeTimeout
            ? `You can close the wallet now. Open it after ${formatMoment(dispute.timeout * 1000)} with money for the Jurisdiction fee so it can end the dispute.`
            : 'Keep this wallet open and online, with money for the Jurisdiction fee, so that it can answer and end the dispute by itself.';
  return <>
    {awaited && <div className="notice" role="status" data-testid="dispute-awaits-swap">
      <ErrorText message={awaited.message} cause={awaited.unread} />
    </div>}
    {dispute.timeout > 0 && <p className="note">The time to answer {isOver ? 'ended' : 'ends'} · {formatMoment(dispute.timeout * 1000)}</p>}
    {waitsUntil !== null && !dispute.finalizeQueued && <p className="note" data-testid="dispute-waits-until">
      The time to answer is over, but the contract waits longer: the other side may still end the dispute, or a
      locked payment or swap may still be claimed. You can end it from{' '}
      {formatMoment(waitsUntil)}. Your money stays safe in the contract until then.
    </p>}
    <p className="note">
      {commandReady
        ? readyGuidance
        : <>
            {commandReadyReason === 'j-catchup'
              ? 'Ending it from this wallet is paused until it has checked the Jurisdiction history.'
              : 'Ending it from this wallet is paused until the wallet accepts commands again.'}
            {' '}A transaction that was already sent may still confirm.
          </>}
    </p>
    <p className="note">
      At the end the contract pays. {PAYOUT_RULE}
    </p>
    <button type="button" className="btn" disabled={busy || dispute.finalizeQueued || !finalizationReady || !commandReady} onClick={onFinalize} data-testid="dispute-finalize">
      {label}
    </button>
  </>;
}
