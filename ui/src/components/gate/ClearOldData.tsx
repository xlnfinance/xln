import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { clearReplacedNetwork, RESET_CONFIRMATION } from '@xln/frontend/lib/utils/control/resetBrowserData';
import { latestBackup } from '../../runtime/backup-records';
import type { VaultMeta } from '../../runtime/store';
import { ErrorText } from '../ErrorText';
import { Icon } from '../Icons';

/** This browser holds wallets of a network that the site no longer runs. Only their owner clears it, after saving what is theirs. */
export function ClearOldData({ wallets }: { wallets: readonly VaultMeta[] }) {
  const navigate = useNavigate();
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const unsaved = wallets.filter(wallet => wallet.kind !== 'remote' && !latestBackup(wallet.id)).map(wallet => wallet.name);
  const clear = async (): Promise<void> => {
    setBusy(true);
    setError('');
    try {
      await clearReplacedNetwork(typed);
      // The open page belongs to the old data and still shows its settings.
      navigate('/', { replace: true });
      window.location.reload();
    } catch (cause) {
      setBusy(false);
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };
  return (
    <details className="gate-options" data-testid="clear-old-data">
      <summary><Icon name="trash" />Clear the old data<Icon name="chevronDown" /></summary>
      <form
        className="gate-form"
        onSubmit={event => {
          event.preventDefault();
          void clear();
        }}
      >
        <p className="note">
          <strong>Deleted here:</strong> balances, payment history and signed proofs of the old network, and your settings.
          Without a backup you cannot get back money that is still there.
        </p>
        <p className="note">
          <strong>Kept:</strong> your wallets with their names, keys and passwords. Each one starts empty on the new network.
        </p>
        {unsaved.length > 0 && (
          <p className="note st-dispute" data-testid="clear-unsaved">No backup yet: {unsaved.join(', ')}.</p>
        )}
        <label className="field">
          <span className="field-label">Type {RESET_CONFIRMATION}</span>
          <input className="input" value={typed} onChange={event => setTyped(event.target.value)}
            autoComplete="off" autoCapitalize="characters" spellCheck={false} />
        </label>
        {error && <div className="note st-dispute" role="alert"><ErrorText message={error} /></div>}
        <button type="submit" className="btn danger" disabled={busy || typed !== RESET_CONFIRMATION}>
          {busy ? 'Clearing…' : 'Clear the old data'}
        </button>
      </form>
    </details>
  );
}
