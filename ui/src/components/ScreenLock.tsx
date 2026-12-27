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
  const passwordVaultRevision = useApp(s => s.passwordVaultRevision);
  const setUiLocked = useApp(s => s.setUiLocked);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  // Re-evaluate hasPasswordVault whenever passwordVaultRevision changes.
  const needsPassword = Boolean(vault && passwordVaultRevision >= 0 && hasPasswordVault(vault.id));
  const secretName = vault?.kind === 'brainvault' ? t('lock.passphraseLabel') : t('lock.passwordLabel');

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!busy && error) inputRef.current?.focus();
  }, [busy, error]);

  const unlock = async (): Promise<void> => {
    if (busy) return;
    if (!vault || !needsPassword) {
      setUiLocked(false);
      return;
    }
    const targetVaultId = vault.id;
    setBusy(true);
    setError('');
    const attempt = password;
    setPassword('');
    try {
      const unlockedSeed = await unlockPasswordVault(targetVaultId, attempt);
      if (runtimeIdForSeed(unlockedSeed).toLowerCase() !== targetVaultId.toLowerCase()) {
        throw new Error(t('lock.identityMismatch'));
      }
      const current = useApp.getState();
      if (current.activeVaultId !== targetVaultId || current.adapterStatus !== 'connected') {
        return;
      }
      setUiLocked(false);
    } catch (cause) {
      const current = useApp.getState();
      if (current.activeVaultId !== targetVaultId || current.adapterStatus !== 'connected') {
        return;
      }
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(
        message.startsWith('Incorrect password')
          ? t(vault.kind === 'brainvault' ? 'lock.incorrectPassphrase' : 'lock.incorrectPassword')
          : message,
      );
    } finally {
      setBusy(false);
    }
  };

  const signOut = (): void => {
    if (busy) return;
    setBusy(true);
    setError('');
    setManualGateFlag();
    void (async () => {
      const toast = useApp.getState().toast;
      let revokeError: unknown = null;
      try {
        if (vault) await useApp.getState().revokeDeviceAccess(vault.id);
      } catch (cause) {
        revokeError = cause;
      } finally {
        try {
          await lockEmbeddedRuntime(lastBackup());
          if (revokeError) toast(revokeError instanceof Error ? revokeError.message : String(revokeError), 'danger');
        } catch (cause) {
          toast(cause instanceof Error ? cause.message : String(cause), 'danger');
        } finally {
          setBusy(false);
        }
      }
    })();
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
