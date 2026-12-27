import { useEffect, useRef, useState } from 'react';
import { hasPasswordVault, unlockPasswordVault } from '../../../frontend/src/lib/security/passwordVault';
import { lockEmbeddedRuntime } from '../runtime/adapter';
import { setManualGateFlag } from '../runtime/hosted';
import { runtimeIdForSeed } from '../runtime/keys';
import { lastBackup } from '../runtime/recovery-sync';
import { useApp } from '../runtime/store';
import { useI18n } from '../i18n/useI18n';
import { Icon } from './Icons';
import { Logo } from './Logo';

export function ScreenLock() {
  const { t } = useI18n();
  const vault = useApp(s => s.vaults.find(entry => entry.id === s.activeVaultId) ?? null);
  const setUiLocked = useApp(s => s.setUiLocked);
  const toast = useApp(s => s.toast);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  const needsPassword = Boolean(vault && hasPasswordVault(vault.id));
  const secretName = vault?.kind === 'brainvault' ? 'Passphrase' : 'Password';

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const unlock = async (): Promise<void> => {
    if (busy) return;
    if (!vault || !needsPassword) {
      setUiLocked(false);
      return;
    }
    setBusy(true);
    setError('');
    const attempt = password;
    setPassword('');
    try {
      const unlockedSeed = await unlockPasswordVault(vault.id, attempt);
      if (runtimeIdForSeed(unlockedSeed).toLowerCase() !== vault.id.toLowerCase()) {
        throw new Error(t('lock.identityMismatch'));
      }
      setUiLocked(false);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message.replace('Incorrect password', `Incorrect ${secretName.toLowerCase()}`));
      inputRef.current?.focus();
    } finally {
      setBusy(false);
    }
  };

  const signOut = (): void => {
    setManualGateFlag();
    void lockEmbeddedRuntime(lastBackup()).catch(cause =>
      toast(cause instanceof Error ? cause.message : String(cause), 'danger'),
    );
  };

  return (
    <div className="gate" data-testid="screen-lock">
      <div className="gate-sheet">
        <form
          className="gate-form password-form"
          onSubmit={event => {
            event.preventDefault();
            void unlock();
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Logo size={28} />
            <h2 style={{ margin: 0 }}>{t('lock.title')}</h2>
          </div>
          {vault && <p className="muted" style={{ margin: 0 }} data-testid="screen-lock-vault">{vault.name}</p>}
          <p
            className="note"
            data-testid="screen-lock-status"
            style={{ display: 'flex', alignItems: 'center', gap: 8, margin: 0 }}
          >
            <span
              aria-hidden
              style={{
                width: 8,
                height: 8,
                borderRadius: '50%',
                background: 'var(--own, #16a34a)',
                flex: 'none',
              }}
            />
            {t('lock.backgroundActive')}
          </p>
          {needsPassword ? (
            <>
              <label htmlFor="screen-lock-password">{secretName}</label>
              <input
                ref={inputRef}
                className="input boxed"
                id="screen-lock-password"
                data-testid="screen-lock-password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={event => setPassword(event.target.value)}
                required
                disabled={busy}
              />
            </>
          ) : (
            <p className="note" style={{ margin: 0 }}>{t('lock.noPasswordNote')}</p>
          )}
          {error && (
            <p className="note issue" role="alert" data-testid="screen-lock-error" style={{ margin: 0 }}>
              {error}
            </p>
          )}
          <button
            type="submit"
            className="btn primary"
            data-testid="screen-lock-unlock"
            disabled={busy || (needsPassword && !password)}
          >
            <Icon name="lock" size={15} /> {busy ? t('lock.unlocking') : t('lock.unlock')}
          </button>
          <button
            type="button"
            className="btn quiet"
            data-testid="screen-lock-signout"
            onClick={signOut}
            disabled={busy}
          >
            {t('lock.signOutFull')}
          </button>
        </form>
      </div>
    </div>
  );
}
