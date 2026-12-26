import type { JGasCheck } from '@xln/core/node/api/public/runtime-module';
import { ErrorText } from '../ErrorText';
import { PAYOUT_RULE } from './payout-rule';
import { formatMoment } from '../../runtime/format';
import type { DisputeView } from '../../runtime/financial/manage';

type Props = {
  dispute: Pick<DisputeView, 'timeout' | 'finalizeQueued'>;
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

export function DisputeFinalization({ dispute, waitsUntil, awaited, isOver, finalizationReady, commandReady, commandReadyReason, busy, onFinalize }: Props) {
  const label = dispute.finalizeQueued ? 'Already in your batch' : !commandReady ? 'The wallet is paused'
    : waitsUntil !== null ? 'The contract waits longer' : !finalizationReady ? 'The time to answer is running' : busy ? 'Sending…' : 'End the dispute';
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
        ? `You can close the wallet now. Open it after ${dispute.timeout > 0 ? formatMoment(dispute.timeout * 1000) : 'the time to answer ends'} with money for the network fee so it can end the dispute and collect your money. While closed, your watchtower (or this wallet when open) answers if the other side posts an older balance.`
        : <>
            {commandReadyReason === 'j-catchup'
              ? 'Ending it from this wallet is paused until it has checked the network history.'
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
