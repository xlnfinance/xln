import { useEffect, useReducer, useSyncExternalStore } from 'react';
import { latestBackup, RECOVERY_CHANGED, type BackupRecord } from './backup-records';
import { timeAgo } from './format';
import { useApp } from './store';

const subscribe = (changed: () => void): (() => void) => {
  window.addEventListener(RECOVERY_CHANGED, changed);
  return () => window.removeEventListener(RECOVERY_CHANGED, changed);
};

const MINUTE_MS = 60_000;
/** `behind`: newer wallet state exists on this device only. */
export type BackupState = { label: string; state: 'none' | 'behind' | 'current' };

/** Null for a wallet whose keys and state live in another runtime: this device has nothing to back up. */
export function useBackupState(): BackupState | null {
  const vaultId = useApp(s => s.activeVaultId);
  const local = useApp(s => Boolean(vaultId && s.sessionSeeds[vaultId]));
  const read = (): string => JSON.stringify(latestBackup(vaultId));
  const stored = useSyncExternalStore(subscribe, read, read);
  const height = useApp(s => s.height);
  const [, tick] = useReducer((minutes: number) => minutes + 1, 0);
  useEffect(() => {
    const timer = setInterval(tick, MINUTE_MS);
    return () => clearInterval(timer);
  }, []);
  if (!local) return null;
  const backup = JSON.parse(stored) as BackupRecord | null;
  if (!backup) return { label: 'Not backed up: your balance is on this device only', state: 'none' };
  // The automatic backup follows each change within seconds; only a lasting gap is worth a warning.
  const current = height <= backup.height || Date.now() - backup.at < MINUTE_MS;
  return { label: `Backed up ${timeAgo(backup.at)}`, state: current ? 'current' : 'behind' };
}
