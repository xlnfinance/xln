import { useEffect, useState } from 'react';
import {
  hasPasswordVault,
  removePasswordVault,
  savePasswordVault,
  unlockPasswordVault,
} from '../../../frontend/src/lib/security/passwordVault';
import { lockEmbeddedRuntime } from '../runtime/adapter';
import { useApp } from '../runtime/store';
import { getXLN, warmXLN } from '../runtime/xln-loader';

type Props = {
  status?: string | null;
  id: string;
  name: string;
  seed?: string;
  persistPassword?: 'before-open' | 'after-open';
  onOpen: (seed: string) => Promise<void>;
  onBack: () => void;
};
export function PasswordEntry({ status, id, name, seed, persistPassword = 'before-open', onOpen, onBack }: Props) {
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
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
      if (seed && secret !== confirmation) throw new Error('Passwords do not match.');
      if (!seed) {
        const resolvedSeed = await unlockPasswordVault(id, secret);
        await onOpen(resolvedSeed);
      } else if (persistPassword === 'after-open') {
        const hadReactVault = useApp.getState().vaults.some(v => v.id === id);
        try {
          await onOpen(seed);
          await savePasswordVault(id, seed, secret);
        } catch (openOrSaveError) {
          let cleanupError: unknown = null;
          try {
            await lockEmbeddedRuntime();
          } catch (lockError) {
            cleanupError = lockError;
          }
          await getXLN().then(xln => xln.clearSignerKeys(seed)).catch(() => undefined);
          if (!hadReactVault) {
            await useApp.getState().removeVault(id, { preservePasswordVault: true }).catch(() => undefined);
          }
          if (cleanupError) {
            const base = openOrSaveError instanceof Error ? openOrSaveError.message : String(openOrSaveError);
            const extra = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
            throw new Error(`${base} (runtime lock rollback failed: ${extra})`);
          }
          throw openOrSaveError;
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
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setConfirmation('');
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
          <p className="muted">{name}</p>
          <h1>{seed ? 'Set a local password' : 'Unlock wallet'}</h1>
          {seed && <p className="note">Encrypts this wallet on this device so you can reopen it after a reload. Save your recovery phrase in Settings to recover on another device.</p>}
          <label htmlFor="wallet-password">Password</label>
          <input
            className="input boxed"
            id="wallet-password"
            type="password"
            autoComplete={seed ? 'new-password' : 'current-password'}
            value={password}
            onChange={event => setPassword(event.target.value)}
            required
            minLength={seed ? 8 : undefined}
            disabled={busy}
          />
          {seed && (
            <>
              <label htmlFor="wallet-confirm">Confirm password</label>
              <input
                className="input boxed"
                id="wallet-confirm"
                type="password"
                autoComplete="new-password"
                value={confirmation}
                onChange={event => setConfirmation(event.target.value)}
                required
                disabled={busy}
              />
            </>
          )}
          {error && <p role="alert">{error}</p>}
          <button type="submit" className="btn primary" disabled={busy || !password}>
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
