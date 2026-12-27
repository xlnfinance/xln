import { hasPasswordVault } from '../../../../frontend/src/lib/security/passwordVault';
import { Icon } from '../Icons';
import { lockEmbeddedRuntime } from '../../runtime/adapter';
import { opensWithoutPassword, setManualGateFlag } from '../../runtime/hosted';
import { lastBackup } from '../../runtime/recovery-sync';
import { useApp } from '../../runtime/store';
import { useI18n } from '../../i18n/useI18n';

export function LockButton() {
  const { t } = useI18n();
  const vault = useApp(s => s.vaults.find(entry => entry.id === s.activeVaultId));
  const passwordVaultRevision = useApp(s => s.passwordVaultRevision);
  const setUiLocked = useApp(s => s.setUiLocked);
  const toast = useApp(s => s.toast);
  const canScreenLock = Boolean(vault && passwordVaultRevision >= 0 && hasPasswordVault(vault.id));
  const signOut = (): void => {
    setManualGateFlag();
    void (async () => {
      let revokeError: unknown = null;
      try {
        if (vault) await useApp.getState().revokeDeviceAccess(vault.id);
      } catch (error) {
        revokeError = error;
      } finally {
        try {
          await lockEmbeddedRuntime(lastBackup());
          if (revokeError) toast(revokeError instanceof Error ? revokeError.message : String(revokeError), 'danger');
        } catch (error) {
          toast(error instanceof Error ? error.message : String(error), 'danger');
        }
      }
    })();
  };
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
      {canScreenLock && (
        <button type="button" className="btn" onClick={() => setUiLocked(true)} data-testid="settings-lock-screen">
          <Icon name="lock" size={15} /> {t('lock.lockScreen')}
        </button>
      )}
      <button type="button" className="btn ghost" onClick={signOut} data-testid="settings-lock">
        {vault && opensWithoutPassword(vault) ? 'Close demo (no password)' : t('lock.signOut')}
      </button>
    </div>
  );
}
