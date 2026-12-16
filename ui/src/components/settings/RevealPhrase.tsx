import { useState } from 'react';
import { hasPasswordVault, unlockPasswordVault } from '../../../../frontend/src/lib/security/passwordVault';
import { useApp, type VaultMeta } from '../../runtime/store';
import { ErrorText } from '../ErrorText';
import { Icon } from '../Icons';
import { Sheet } from '../Sheet';

/** An unlocked wallet left open must not be enough to take the keys: the secret is asked again where one exists. */
export function RevealPhrase({ vault, seed, onClose }: { vault: VaultMeta; seed: string; onClose: () => void }) {
  const toast = useApp(s => s.toast);
  const [words, setWords] = useState('');
  const copy = (): void => {
    void navigator.clipboard.writeText(words).then(
      () => toast('Copied. Clear your clipboard after use.'),
      () => toast('Could not copy the recovery phrase.', 'danger'),
    );
  };
  return (
    <Sheet title="Recovery phrase" onClose={onClose}>
      <p className="note">
        Anyone with these words controls the money. They bring back your keys; your account balances need a backup too.
      </p>
      {words ? (
        <>
          <p className="mono" style={{ fontSize: 14, lineHeight: 1.9, userSelect: 'all' }} data-testid="reveal-words">
            {words}
          </p>
          <button type="button" className="btn ghost" onClick={copy}>
            <Icon name="copy" size={14} /> Copy
          </button>
        </>
      ) : hasPasswordVault(vault.id) ? (
        <ConfirmSecret vault={vault} onConfirmed={setWords} />
      ) : (
        <button type="button" className="btn" onClick={() => setWords(seed)} data-testid="reveal-confirm">
          <Icon name="eye" size={14} /> I am alone, show the words
        </button>
      )}
    </Sheet>
  );
}

function ConfirmSecret({ vault, onConfirmed }: { vault: VaultMeta; onConfirmed: (seed: string) => void }) {
  const secretName = vault.kind === 'brainvault' ? 'passphrase' : 'password';
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const confirm = async (): Promise<void> => {
    setBusy(true);
    setError('');
    try {
      onConfirmed(await unlockPasswordVault(vault.id, secret));
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message.replace('Incorrect password', `Incorrect ${secretName}`));
      setBusy(false);
    }
  };
  return (
    <form
      className="stack"
      onSubmit={event => {
        event.preventDefault();
        void confirm();
      }}
    >
      <label className="field">
        <span className="field-label">Enter your {secretName} to see the words</span>
        <input className="input" type="password" autoComplete="current-password" value={secret} onChange={event => setSecret(event.target.value)} disabled={busy} data-testid="reveal-secret" />
      </label>
      {error && <div className="note st-dispute" role="alert"><ErrorText message={error} /></div>}
      <button type="submit" className="btn" disabled={busy || !secret} data-testid="reveal-submit">
        <Icon name="eye" size={14} /> {busy ? 'Checking…' : 'Show the words'}
      </button>
    </form>
  );
}
