import { useState } from 'react';
import {
  isDeployVersionMismatchError,
  RESET_CONFIRMATION_PHRASE,
  resetLocalRuntimeStorage,
} from '../../runtime/retired-testnet-reset';
import { ErrorText } from '../ErrorText';

type Props = { error: string; onRetry: () => void; onFailure: (message: string) => void };

export function DiscoveryError({ error, onRetry, onFailure }: Props) {
  const [resetting, setResetting] = useState(false);
  const replaced = isDeployVersionMismatchError(error);
  return (
    <div className="gate-error" role="alert">
      <ErrorText message={error} />
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button type="button" className="btn" onClick={onRetry}>
          Retry
        </button>
        {replaced && !resetting ? (
          <button type="button" className="btn quiet" data-testid="gate-reset-arm" onClick={() => setResetting(true)}>
            Reset local data
          </button>
        ) : null}
      </div>
      {replaced && resetting ? <ResetLocalData onDone={onRetry} onCancel={() => setResetting(false)} onFailure={onFailure} /> : null}
    </div>
  );
}

function ResetLocalData({ onDone, onCancel, onFailure }: { onDone: () => void; onCancel: () => void; onFailure: (message: string) => void }) {
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const reset = (): void => {
    setBusy(true);
    void resetLocalRuntimeStorage({ confirmPhrase: typed.trim() })
      .then(onDone)
      .catch(cause => onFailure(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(false));
  };
  return (
    <div style={{ marginTop: 10, display: 'grid', gap: 8 }} data-testid="gate-reset-confirm-box">
      <p className="note" style={{ margin: 0 }}>
        This deletes the signed account records and dispute evidence on this device. Your saved wallets stay in the list.
        Without a backup the account balances cannot be brought back. Type <code>{RESET_CONFIRMATION_PHRASE}</code> to
        confirm.
      </p>
      <input
        type="text"
        className="input mono"
        value={typed}
        onChange={event => setTyped(event.target.value)}
        placeholder={RESET_CONFIRMATION_PHRASE}
        aria-label={`Type ${RESET_CONFIRMATION_PHRASE} to confirm reset`}
        data-testid="gate-reset-input"
      />
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button type="button" className="btn danger" data-testid="gate-reset-confirm" disabled={busy || typed.trim() !== RESET_CONFIRMATION_PHRASE} onClick={reset}>
          {busy ? 'Resetting…' : 'Confirm reset'}
        </button>
        <button type="button" className="btn quiet" data-testid="gate-reset-cancel" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
