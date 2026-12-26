import { useEffect, useReducer, useSyncExternalStore } from 'react';
import { firstBackupPending, latestBackup, RECOVERY_CHANGED, towerFindings } from './backup-records';
import { timeAgo } from './format';
import { useApp } from './store';

const subscribe = (changed: () => void): (() => void) => {
  window.addEventListener(RECOVERY_CHANGED, changed);
  return () => window.removeEventListener(RECOVERY_CHANGED, changed);
};

const MINUTE_MS = 60_000;
/** `first`: a new wallet sends its first copy to the chosen tower. `behind`: newer wallet state exists on this device only. */
export type BackupState = { label: string; state: 'none' | 'first' | 'behind' | 'current' };

/** What this device knows about the backup of a wallet at this height. */
export function backupStateOf(vaultId: string | null, height: number): BackupState {
  const backup = latestBackup(vaultId);
  // The copy leaves by itself a few seconds after the opening. Only a failed one leaves the balance on this device alone.
  if (!backup) return firstBackupPending(vaultId)
    ? { label: 'The first backup is on its way to your tower', state: 'first' }
    : { label: 'Not backed up: your balance is on this device only', state: 'none' };
  // The time of confirmation says nothing about which changes the snapshot contains.
  const current = height <= backup.height;
  const source = backup.source === 'file' ? 'File' : 'Watchtower';
  return {
    label: `${current ? 'Backed up' : 'Last backup'} ${timeAgo(backup.at)} · ${source}`,
    state: current ? 'current' : 'behind',
  };
}

/** Towers that keep another copy than this device has. The answer follows the newest comparison. */
export function useTowerFindings(): ReturnType<typeof towerFindings> {
  const vaultId = useApp(s => s.activeVaultId);
  const version = (): string => JSON.stringify(towerFindings(vaultId));
  useSyncExternalStore(subscribe, version, version);
  return towerFindings(vaultId);
}

/** Null for a wallet whose keys and state live in another runtime: this device has nothing to back up. */
export function useBackupState(): BackupState | null {
  const vaultId = useApp(s => s.activeVaultId);
  const local = useApp(s => Boolean(vaultId && s.sessionSeeds[vaultId]));
  const version = (): string => JSON.stringify([latestBackup(vaultId), firstBackupPending(vaultId)]);
  useSyncExternalStore(subscribe, version, version);
  const height = useApp(s => s.height);
  const [, tick] = useReducer((minutes: number) => minutes + 1, 0);
  useEffect(() => {
    const timer = setInterval(tick, MINUTE_MS);
    return () => clearInterval(timer);
  }, []);
  return local ? backupStateOf(vaultId, height) : null;
}
