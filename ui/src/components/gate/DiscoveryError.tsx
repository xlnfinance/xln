import { walletErrorParts } from '@xln/frontend/lib/utils/ui/walletError';
import { ErrorText } from '../ErrorText';

type Props = { error: string; onRetry: () => void; restart: boolean; networkChanged: boolean };

export function DiscoveryError({ error, onRetry, restart, networkChanged }: Props) {
  if (restart) {
    return (
      <div className="gate-reset">
        <p className="note" role="status">{error}</p>
        <button type="button" className="btn primary" data-testid="gate-reset" onClick={onRetry}>
          Reset testnet
        </button>
      </div>
    );
  }
  if (networkChanged) {
    return (
      <div className="gate-reset">
        <p className="muted" role="status">{walletErrorParts(error).sentence}</p>
      </div>
    );
  }
  return (
    <div className="notice gate-error" role="alert">
      <ErrorText message={error} />
      <button type="button" className="btn" onClick={onRetry}>Retry</button>
    </div>
  );
}
