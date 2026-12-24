import { ErrorText } from '../ErrorText';

type Props = { error: string; onRetry: () => void; restart: boolean };

export function DiscoveryError({ error, onRetry, restart }: Props) {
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
  if (error.startsWith('DEPLOY_VERSION_CHANGED_REQUIRES_RECOVERY:')) {
    return (
      <div className="gate-reset">
        <p className="note">This wallet belongs to another network. Back it up before resetting.</p>
        <a className="btn" href="/app?observer=1">Manage local data</a>
      </div>
    );
  }
  return (
    <div className="gate-error" role="alert">
      <ErrorText message={error} />
      <button type="button" className="btn" onClick={onRetry}>Retry</button>
    </div>
  );
}
