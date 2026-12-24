import type { DisputeView } from '../../runtime/financial/manage';

type Props = {
  dispute: Pick<DisputeView, 'timeout' | 'finalizeQueued'>;
  /** Unix milliseconds until which the contract refuses our finalization, once the challenge window is over. */
  waitsUntil: number | null;
  finalizationReady: boolean;
  commandReady: boolean;
  commandReadyReason: string | null;
  busy: boolean;
  onFinalize: () => void;
};

export function DisputeFinalization({ dispute, waitsUntil, finalizationReady, commandReady, commandReadyReason, busy, onFinalize }: Props) {
  const label = dispute.finalizeQueued ? 'Already in your batch' : !commandReady ? 'The wallet is paused'
    : waitsUntil !== null ? 'The contract waits longer' : !finalizationReady ? 'The time to answer is running' : busy ? 'Sending…' : 'End the dispute';
  return <>
    {dispute.timeout > 0 && <p className="note">The time to answer ends · {new Date(dispute.timeout * 1000).toLocaleString()}</p>}
    {waitsUntil !== null && !dispute.finalizeQueued && <p className="note" data-testid="dispute-waits-until">
      The time to answer is over, but the contract waits longer: the other side may still end the dispute, or a
      locked payment or swap may still be claimed. You can end it from{' '}
      {new Date(waitsUntil).toLocaleString()}. Your money stays safe in the contract until then.
    </p>}
    <p className="note">
      {commandReady
        ? 'Keep this wallet open and online, with money for the network fee, so that it can end the dispute by itself after that.'
        : <>
            {commandReadyReason === 'j-catchup'
              ? 'Ending it from this wallet is paused until it has checked the network history.'
              : 'Ending it from this wallet is paused until the wallet accepts commands again.'}
            {' '}A transaction that was already sent may still confirm.
          </>}
    </p>
    <p className="note">
      At the end your collateral is paid to your reserve. What it does not cover is taken from the reserve of the side that owes, and the rest stays a debt.
    </p>
    <button type="button" className="btn primary danger" disabled={busy || dispute.finalizeQueued || !finalizationReady || !commandReady} onClick={onFinalize} data-testid="dispute-finalize">
      {label}
    </button>
  </>;
}
