import { useEffect, useState } from 'react';
import {
  hasPasswordVault,
  removePasswordVault,
  savePasswordVault,
  unlockPasswordVault,
} from '../../../frontend/src/lib/security/passwordVault';
import { warmXLN } from '../runtime/xln-loader';
import { OpenFailure } from './gate/OpenFailure';

type Props = {
  status?: string | null;
  id: string;
  name: string;
  seed?: string;
  /** A wallet made from a passphrase is also unlocked with it; "Password" is only a secret of this device. */
  secretName?: 'Password' | 'Passphrase';
  persistPassword?: 'before-open' | 'after-open';
  onOpen: (seed: string, afterOpen?: (isSessionOwned: () => boolean) => Promise<void>) => Promise<void>;
  onBack: () => void;
};
export function PasswordEntry({ status, id, name, seed, secretName = 'Password', persistPassword = 'before-open', onOpen, onBack }: Props) {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // The Runtime opens right after this form; evaluate its bundle while the password is typed.
  useEffect(warmXLN, []);
  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    const secret = password;
    setPassword('');
    try {
      if (seed && secret.length < 8) throw new Error('Use at least 8 characters.');
      if (!seed) {
        const resolvedSeed = await unlockPasswordVault(id, secret);
        await onOpen(resolvedSeed);
      } else if (persistPassword === 'after-open') {
        let saved = false;
        await onOpen(seed, async isSessionOwned => {
          await savePasswordVault(id, seed, secret, isSessionOwned);
          saved = true;
        });
        if (!saved) {
          throw new Error('PASSWORD_VAULT_SAVE_SKIPPED');
        }
      } else {
        const hadPasswordBefore = hasPasswordVault(id);
        await savePasswordVault(id, seed, secret);
        try {
          await onOpen(seed);
        } catch (openError) {
          if (!hadPasswordBefore) removePasswordVault(id);
          throw openError;
        }
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message.replace('Incorrect password', `Incorrect ${secretName.toLowerCase()}`));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="gate">
      <div className="gate-sheet">
        <form
          className="gate-form password-form"
          onSubmit={event => {
            event.preventDefault();
            void submit();
          }}
        >
          <h2>{seed ? 'Set a local password' : 'Unlock wallet'}</h2>
          <p className="muted">{name}</p>
          {seed && <p className="note">On another device, use your recovery phrase and backup.</p>}
          {/* Keep setup and unlock to one password field. */}
          <label htmlFor="wallet-password">{secretName}</label>
          <input
            className="input boxed"
            id="wallet-password"
            data-testid="wallet-password"
            type="password"
            autoComplete={seed ? 'new-password' : 'current-password'}
            value={password}
            onChange={event => setPassword(event.target.value)}
            required
            minLength={seed ? 8 : undefined}
            disabled={busy}
          />
          {error && <div className="note issue" role="alert"><OpenFailure message={error} /></div>}
          <button type="submit" className="btn primary" data-testid="password-submit" disabled={busy || !password}>
            {busy ? status || 'Opening…' : seed ? 'Save and open' : 'Unlock'}
          </button>
          <button type="button" className="btn quiet" onClick={onBack} disabled={busy}>
            Back
          </button>
        </form>
      </div>
    </div>
  );
}
