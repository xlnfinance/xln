import { BackupFileCheck } from './BackupFileCheck';
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ErrorText } from '../ErrorText';
import { Icon } from '../Icons';
import { getEmbeddedEnv } from '../../runtime/adapter';
import { RECOVERY_CHANGED } from '../../runtime/backup-records';
import { useBackupFile } from '../../runtime/backup-file';
import { useBackupState, useTowerFindings, type BackupState } from '../../runtime/backup-state';
import { TowerNotices } from '../NewerState';
import { peekXLN } from '../../runtime/xln-loader';
import { useApp } from '../../runtime/store';
import { activeTowers, readTowerCoverage, recoveryLookupKey, type TowerCoverage } from '../../runtime/recovery';
import type { WalletView } from '../../runtime/views';

const MEANING: Record<BackupState['state'], string> = {
  none: 'Keep the encrypted file and your recovery details to restore balances on another device.',
  behind: 'Newer changes are on this device only until the next backup.',
  current: 'On another device it brings back your account balances.',
};

/** Towers that do not answer right now. The last confirmed backup still counts, but it will not be renewed. */
function useSilentTowers(): TowerCoverage[] {
  const vaultId = useApp(s => s.activeVaultId);
  const seed = useApp(s => (s.activeVaultId ? s.sessionSeeds[s.activeVaultId] : undefined));
  const [silent, setSilent] = useState<TowerCoverage[]>([]);
  useEffect(() => {
    let current = true;
    const check = async (): Promise<void> => {
      const xln = peekXLN();
      const env = getEmbeddedEnv();
      if (!xln || !env || !seed) return;
      const lookupKey = recoveryLookupKey(xln, String(env.runtimeId), seed);
      const rows = await Promise.all(activeTowers(vaultId).map(url => readTowerCoverage(url, lookupKey)));
      if (current) setSilent(rows.filter(row => row.error));
    };
    const recheck = (): void => void check();
    recheck();
    window.addEventListener(RECOVERY_CHANGED, recheck);
    return () => {
      current = false;
      window.removeEventListener(RECOVERY_CHANGED, recheck);
    };
  }, [vaultId, seed]);
  return silent;
}

/** Whether the browser promised to keep the data of this site. Without the promise it may delete the wallet by itself. */
function useKeptByBrowser(): boolean {
  const [kept, setKept] = useState(true);
  useEffect(() => {
    navigator.storage.persisted().then(setKept, error => console.error('[xln] the browser did not say whether it keeps the data', error));
  }, []);
  return kept;
}

export function RecoveryCoverageCard({ wallet, disputedCount }: { wallet: Pick<WalletView, 'entityId' | 'frameHeight'>; disputedCount: number }) {
  const navigate = useNavigate();
  const backup = useBackupState();
  const silent = useSilentTowers();
  const kept = useKeptByBrowser();
  const findings = useTowerFindings();
  const backupFile = useBackupFile(wallet);
  if (!backup) return null;
  const tone = disputedCount > 0 ? 'danger' : backup.state === 'current' && silent.length + findings.length === 0 ? 'protected' : 'warn';
  return (
    <section
      className={`side-card recovery-coverage-card tone-${tone}`}
      aria-label="Backup and disputes"
      data-testid="home-recovery-coverage"
    >
      <div className="recovery-coverage-head">
        <span className={`recovery-pill ${tone}`}>
          <Icon name="shield" size={13} />
          {disputedCount > 0 ? `${disputedCount} active ${disputedCount === 1 ? 'dispute' : 'disputes'}` : 'Backup'}
        </span>
        <button type="button" className="more" onClick={() => navigate('/sovereignty')} data-testid="home-recovery-manage">
          Security →
        </button>
      </div>
      <div className="side-box recovery-coverage-body">
        <strong data-testid="home-backup-state">{backup.label}</strong>
        <p className="note security-foot">{MEANING[backup.state]}</p>
        {backup.state === 'current' || kept ? null : (
          <p className="note security-foot" data-testid="home-backup-browser">
            This browser may delete the wallet data by itself, when space runs short or after a week without a visit. Only a
            backup brings your balance back then.
          </p>
        )}
        <TowerNotices />
        {backup.state === 'current' ? null : (
          <button
            type="button"
            className="btn primary sm"
            onClick={() => void backupFile.save()}
            disabled={backupFile.saving || !backupFile.ready}
            data-testid="home-backup-save"
          >
            {backupFile.saving ? 'Saving…' : 'Save backup file'}
          </button>
        )}
        <BackupFileCheck backup={backupFile} />
        {silent.map(row => (
          <div key={row.url} className="note security-foot" role="alert">
            <span className="mono">{new URL(row.url).host}</span>
            <ErrorText message={row.error ?? ''} />
          </div>
        ))}
      </div>
    </section>
  );
}
