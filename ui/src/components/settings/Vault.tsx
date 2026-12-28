import { useState, useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router-dom';
import { Sheet } from '../Sheet';
import { Icon } from '../Icons';
import { useApp, type VaultKind, type VaultMeta } from '../../runtime/store';
import { lockEmbeddedRuntime } from '../../runtime/adapter';
import { workLabel } from '../../runtime/brainvault';
import { forgetBackups, latestBackup, RECOVERY_CHANGED, towerFindings } from '../../runtime/backup-records';
import { clearCopilotVaultThreads } from '../../copilot/store';
import { forgetProtection } from '../../runtime/protection-session';
import { setManualGateFlag } from '../../runtime/hosted';
import { hasPasswordVault } from '../../../../frontend/src/lib/security/passwordVault';
import { clearWalletState } from '../../../../frontend/src/lib/utils/control/resetBrowserData';
import { Identicon } from '../Identicon';
import { PasswordEntry } from '../PasswordEntry';
import { NodeVault } from './NodeVault';
import { Part } from './Part';
import { RevealPhrase } from './RevealPhrase';

const KIND_LABEL: Record<VaultKind, string> = {
  brainvault: 'Opens with name, passphrase and level',
  mnemonic: 'Opens with a recovery phrase',
  test: 'Demo',
  sandbox: 'Offline sandbox',
  remote: 'Remote runtime',
};

export function Vault() {
  const vault = useApp(s => s.vaults.find(entry => entry.id === s.activeVaultId) ?? null);
  const seed = useApp(s => (s.activeVaultId ? s.sessionSeeds[s.activeVaultId] : undefined));
  const toast = useApp(s => s.toast);
  const [revealing, setRevealing] = useState(false);
  const [enrolling, setEnrolling] = useState(false);

  if (enrolling && vault && seed)
    return (
      <PasswordEntry
        id={vault.id}
        name={vault.name}
        seed={seed}
        onBack={() => setEnrolling(false)}
        onOpen={async () => {
          await useApp.getState().finishPasswordEnrollment(vault.id);
          setEnrolling(false);
          toast('Local password saved.');
        }}
      />
    );

  return (
    <>
      {vault && <VaultIdentity vault={vault} />}
      <div className="vault-actions">
        <NodeVault />
        {seed && vault && vault.kind !== 'sandbox' && !hasPasswordVault(vault.id) && (
          <button type="button" className="btn ghost sm" onClick={() => setEnrolling(true)}>
            <Icon name="lock" size={14} /> Set a local password
          </button>
        )}
        {seed && (
          <button type="button" className="btn ghost sm" onClick={() => setRevealing(true)} data-testid="vault-reveal">
            <Icon name="eye" size={14} /> Reveal recovery phrase
          </button>
        )}
      </div>
      {revealing && vault && seed && <RevealPhrase vault={vault} seed={seed} onClose={() => setRevealing(false)} />}
    </>
  );
}

function VaultIdentity({ vault }: { vault: VaultMeta }) {
  return (
    <>
      <div className="setting">
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <Identicon id={vault.id} />
          <div>
            <div className="t">{vault.name}</div>
            <div className="s">
              {KIND_LABEL[vault.kind]} · {vault.id.slice(0, 10)}…{vault.id.slice(-6)}
            </div>
          </div>
        </div>
      </div>
      {vault.kind === 'brainvault' && (
        <div className="setting" data-testid="vault-level">
          <div>
            <div className="t">Level</div>
            <div className="s">You need it, with your exact name and passphrase, to open this wallet on another device.</div>
          </div>
          <span className="num" style={{ whiteSpace: 'nowrap' }}>{vault.brainvault ? workLabel(vault.brainvault) : 'not recorded on this device'}</span>
        </div>
      )}
    </>
  );
}

const subscribeRecovery = (changed: () => void): (() => void) => {
  window.addEventListener(RECOVERY_CHANGED, changed);
  return () => window.removeEventListener(RECOVERY_CHANGED, changed);
};

/** Warning shown before forgetting a local vault whose latest verified backup lags the current frame. */
export function forgetBackupWarning(vault: Pick<VaultMeta, 'id' | 'kind'>, currentHeight: number): string | null {
  if (vault.kind === 'remote' || vault.kind === 'sandbox' || currentHeight <= 0) return null;
  const latest = latestBackup(vault.id);
  if (latest && latest.height >= currentHeight) return null;
  if (towerFindings(vault.id).some(finding => finding.state !== 'newer')) {
    return `A configured backup tower holds a different copy of this wallet, and no verified backup covers frame #${currentHeight} yet. Resolve the conflict or save a backup file before forgetting this wallet.`;
  }
  if (!latest) {
    return `No verified backup exists for frame #${currentHeight} yet. Save a backup file or wait for watchtower sync before forgetting this wallet.`;
  }
  return `Your latest verified backup covers frame #${latest.height}, not frame #${currentHeight} yet. Save a fresh backup file or wait for watchtower sync before forgetting this wallet.`;
}

/** Forgetting destroys the only local copy of the keys, so it never sits next to Lock. */
export function ForgetVault() {
  const vault = useApp(s => s.vaults.find(entry => entry.id === s.activeVaultId));
  const currentHeight = useApp(s => s.height);
  const removeVault = useApp(s => s.removeVault);
  const toast = useApp(s => s.toast);
  const navigate = useNavigate();
  const [asking, setAsking] = useState(false);
  const recoveryVersion = (): string =>
    vault ? JSON.stringify([latestBackup(vault.id), towerFindings(vault.id)]) : '';
  useSyncExternalStore(subscribeRecovery, recoveryVersion, recoveryVersion);
  if (!vault || vault.kind === 'sandbox') return null;
  const backupWarning = forgetBackupWarning(vault, currentHeight);
  const backupMissingOrStale = backupWarning !== null;
  const forget = async (): Promise<void> => {
    setManualGateFlag();
    try {
      await lockEmbeddedRuntime(async () => () => clearWalletState(vault.id));
      await removeVault(vault.id);
      forgetBackups(vault.id);
      forgetProtection(vault.id);
      clearCopilotVaultThreads(vault.id);
      navigate('/', { replace: true });
      toast('Wallet forgotten on this device.');
    } catch (error) {
      toast(`Could not forget wallet: ${error instanceof Error ? error.message : String(error)}`, 'danger');
    }
  };
  return (
    <Part title="Forget this wallet" note="Removes its key and its data from this device. Only your recovery details and a backup bring it back.">
      <div className="setting">
        <span className="identity"><Identicon id={vault.id} />{vault.name}</span>
        <button type="button" className="btn danger sm" onClick={() => setAsking(true)} data-testid="vault-forget">
          <Icon name="trash" size={14} /> Forget
        </button>
      </div>
      {asking && (
        <Sheet title="Forget this wallet?" onClose={() => setAsking(false)}>
          <p className="note">
            This removes its key and its data from this device. Save your recovery phrase and a backup first; you need both
            to get your balances back.
          </p>
          {backupMissingOrStale && (
            <p className="note issue" data-testid="vault-forget-backup-warning">
              {backupWarning}
            </p>
          )}
          <button type="button" className="btn danger" onClick={() => void forget()} data-testid="vault-forget-confirm">
            I saved my recovery details · Forget wallet
          </button>
        </Sheet>
      )}
    </Part>
  );
}
