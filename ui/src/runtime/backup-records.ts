import { isRecord } from '@xln/core/support/boundary-guards';
import { activeTowers, backupToTowers, type BackupResult } from './recovery';

/**
 * The one answer to "is this wallet backed up?". Only two facts count: a
 * receipt that a tower returned for these exact bytes, or a downloaded file
 * read back and matched on this device. A configured tower that never confirmed anything is no backup.
 */
export type BackupRecord = { at: number; height: number };
type VerifiedBackup = BackupRecord & { source: 'file' | 'tower' };
type VaultBackups = { verifiedFile?: BackupRecord; towers: Record<string, BackupRecord> };

const KEY = 'xln-ui-backups';
export const RECOVERY_CHANGED = 'xln-recovery-updated';

const isBackup = (value: unknown): value is BackupRecord =>
  isRecord(value) && Number.isSafeInteger(value['at']) && Number.isSafeInteger(value['height']);
const isVaultBackups = (value: unknown): value is VaultBackups =>
  isRecord(value) && (value['verifiedFile'] === undefined || isBackup(value['verifiedFile'])) &&
  isRecord(value['towers']) && Object.values(value['towers']).every(isBackup);
const isBackupsByVault = (value: unknown): value is Record<string, VaultBackups> =>
  isRecord(value) && Object.values(value).every(isVaultBackups);

function readAll(): Record<string, VaultBackups> {
  const stored: unknown = JSON.parse(localStorage.getItem(KEY) ?? '{}');
  if (!isBackupsByVault(stored)) throw new Error('BACKUP_RECORD_INVALID');
  return stored;
}

function write(vaultId: string, change: (backups: VaultBackups) => VaultBackups): void {
  const all = readAll();
  localStorage.setItem(KEY, JSON.stringify({ ...all, [vaultId]: change(all[vaultId] ?? { towers: {} }) }));
  announceRecoveryChange();
}

export const announceRecoveryChange = (): void => void window.dispatchEvent(new Event(RECOVERY_CHANGED));

export const recordFileBackup = (vaultId: string, height: number): void =>
  write(vaultId, backups => ({ ...backups, verifiedFile: { at: Date.now(), height } }));

export const recordTowerBackup = (vaultId: string, url: string, height: number): void =>
  write(vaultId, backups => ({ ...backups, towers: { ...backups.towers, [url]: { at: Date.now(), height } } }));

/** Upload to each tower and remember every verified receipt; the caller still reports each refusal. */
export async function backUpToTowers(vaultId: string, ...upload: Parameters<typeof backupToTowers>): Promise<BackupResult[]> {
  const results = await backupToTowers(...upload);
  for (const { url, receipt } of results) {
    if (receipt) recordTowerBackup(vaultId, url, receipt.height);
  }
  return results;
}

/** A forgotten wallet starts over: an old file belongs to a timeline this device no longer has. */
export function forgetBackups(vaultId: string): void {
  const { [vaultId]: _forgotten, ...rest } = readAll();
  localStorage.setItem(KEY, JSON.stringify(rest));
}

/** A late confirmation of an older snapshot must not hide a more complete backup. */
export function latestBackup(vaultId: string | null): VerifiedBackup | null {
  if (!vaultId) return null;
  const { verifiedFile, towers } = readAll()[vaultId] ?? { towers: {} };
  const held = activeTowers(vaultId).flatMap(url => towers[url] ?? []);
  if (verifiedFile) held.push(verifiedFile);
  const [latest] = held.sort((left, right) => right.height - left.height || right.at - left.at);
  if (!latest) return null;
  return { at: latest.at, height: latest.height, source: latest === verifiedFile ? 'file' : 'tower' };
}
