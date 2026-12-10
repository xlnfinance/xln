import type { DisputeView } from '../../runtime/financial/manage';

type Props = {
  dispute: Pick<DisputeView, 'timeout' | 'finalizeQueued'>;
  finalizationReady: boolean;
  commandReady: boolean;
  commandReadyReason: string | null;
  busy: boolean;
  onFinalize: () => void;
};

export function DisputeFinalization({ dispute, finalizationReady, commandReady, commandReadyReason, busy, onFinalize }: Props) {
  const label = dispute.finalizeQueued ? 'Finalize already queued' : !commandReady ? 'Wallet commands paused'
    : !finalizationReady ? 'Waiting for challenge window' : busy ? 'Queuing…' : 'Queue dispute finalize';
  return <>
    {dispute.timeout > 0 && <p className="note">Recorded challenge deadline · {new Date(dispute.timeout * 1000).toLocaleString()}</p>}
    <p className="note">
      {commandReady
        ? 'Keep this wallet unlocked, online and funded for gas so it can attempt finalization after the challenge deadline.'
        : <>
            {commandReadyReason === 'j-catchup'
              ? 'Automatic finalization from this wallet is paused until it verifies the network history.'
              : 'Automatic finalization from this wallet is paused until wallet commands resume.'}
            {' '}A transaction already submitted to the network may still confirm.
          </>}
    </p>
    <p className="note">
      When finalization confirms, your collateral-backed entitlement is paid to your reserve. Any excess is collected from the debtor’s available reserve. The unpaid remainder stays as debt.
    </p>
    <button type="button" className="btn primary danger" disabled={busy || dispute.finalizeQueued || !finalizationReady || !commandReady} onClick={onFinalize} data-testid="dispute-finalize">
      {label}
    </button>
  </>;
}
