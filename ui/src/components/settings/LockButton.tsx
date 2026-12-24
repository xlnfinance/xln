import { Icon } from '../Icons';
import { lockEmbeddedRuntime } from '../../runtime/adapter';
import { opensWithoutPassword, setManualGateFlag } from '../../runtime/hosted';
import { lastBackup } from '../../runtime/recovery-sync';
import { useApp } from '../../runtime/store';

export function LockButton() {
  const vault = useApp(s => s.vaults.find(entry => entry.id === s.activeVaultId));
  const toast = useApp(s => s.toast);
  const lock = (): void => {
    setManualGateFlag();
    void lockEmbeddedRuntime(lastBackup()).catch(error => toast(error instanceof Error ? error.message : String(error), 'danger'));
  };
  return (
    <button type="button" className="btn" onClick={lock} data-testid="settings-lock">
      <Icon name="lock" size={15} /> {vault && opensWithoutPassword(vault) ? 'Close demo (no password)' : 'Lock'}
    </button>
  );
}
