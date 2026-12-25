import { isRecord } from '@xln/core/support/boundary-guards';
import type { RuntimeReplica, XLNModule } from '@xln/core/node/api/public/runtime-module';
import { ZeroHash } from 'ethers';
import { activeTowers, backupToTowers, type BackupResult, type TowerFinding } from './recovery';

/**
 * The one answer to "is this wallet backed up?". Only two facts count: a
 * receipt that a tower returned for these exact bytes, or a downloaded file
 * read back and matched on this device. A configured tower that never confirmed anything is no backup.
 */
export type BackupRecord = { at: number; height: number };
type VerifiedBackup = BackupRecord & { source: 'file' | 'tower' };
/** `hash` names the confirmed copy. The next backup replaces that one and no other. */
type TowerBackup = BackupRecord & { hash: string };
type VaultBackups = { verifiedFile?: BackupRecord; towers: Record<string, TowerBackup> };

const KEY = 'xln-ui-backups';
export const RECOVERY_CHANGED = 'xln-recovery-updated';

const isBackup = (value: unknown): value is BackupRecord =>
  isRecord(value) && Number.isSafeInteger(value['at']) && Number.isSafeInteger(value['height']);
const isTowerBackup = (value: unknown): value is TowerBackup =>
  isRecord(value) && typeof value['hash'] === 'string' && isBackup(value);
const isVaultBackups = (value: unknown): value is VaultBackups =>
  isRecord(value) && (value['verifiedFile'] === undefined || isBackup(value['verifiedFile'])) &&
  isRecord(value['towers']) && Object.values(value['towers']).every(isTowerBackup);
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

export const recordTowerBackup = (vaultId: string, url: string, height: number, hash: string): void =>
  write(vaultId, backups => ({ ...backups, towers: { ...backups.towers, [url]: { at: Date.now(), height, hash } } }));

/** What the last comparison with a tower found. It is made again right after every opening, so it is not stored. */
const findings = new Map<string, TowerFinding>();
const findingKey = (vaultId: string, url: string): string => `${vaultId} ${url}`;

/** Towers whose last upload did not come through. Every opening tries again within seconds, so it is not stored. */
const failed = new Set<string>();

/** No copy exists yet and a chosen tower has not answered: the wallet sends the first one by itself. */
export const firstBackupPending = (vaultId: string | null): boolean =>
  vaultId !== null && !latestBackup(vaultId) && activeTowers(vaultId).some(url => {
    const key = findingKey(vaultId, url);
    return !findings.has(key) && !failed.has(key);
  });

function markFailed(vaultId: string, urls: string[]): void {
  const keys = urls.map(url => findingKey(vaultId, url)).filter(key => !failed.has(key));
  for (const key of keys) failed.add(key);
  if (keys.length) announceRecoveryChange();
}

/** Towers that keep another copy than the state of this device, with the reason. */
export const towerFindings = (vaultId: string | null): Array<TowerFinding & { url: string }> =>
  vaultId ? activeTowers(vaultId).flatMap(url => {
    const finding = findings.get(findingKey(vaultId, url));
    return finding ? [{ ...finding, url }] : [];
  }) : [];

/** The height of the copy that this tower confirmed last. */
export const backedUpHeight = (vaultId: string, url: string): number | undefined => readAll()[vaultId]?.towers[url]?.height;

/** A saved file counts only after this device has read it back. */
export const hasBackupFile = (vaultId: string): boolean => readAll()[vaultId]?.verifiedFile !== undefined;

/** The tower whose confirmed copy of this wallet is as new as `height`. */
export const towerWithState = (vaultId: string, height: number): string | undefined =>
  activeTowers(vaultId).find(url => !findings.has(findingKey(vaultId, url)) && (backedUpHeight(vaultId, url) ?? -1) >= height);

/** Upload to each tower and remember every answer; the caller still reports each refusal. */
export async function backUpToTowers(
  vaultId: string, xln: XLNModule, env: RuntimeReplica, seed: string, towers: string[],
): Promise<BackupResult[]> {
  const known = readAll()[vaultId]?.towers ?? {};
  // A state below its own last copy did not grow out of it: a crash can take back the newest changes of this device.
  const results = await backupToTowers(xln, env, seed, towers, (url, height) => {
    const copy = known[url];
    return copy && copy.height <= height ? copy.hash : ZeroHash;
  }).catch((cause: unknown) => {
    markFailed(vaultId, towers);
    throw cause;
  });
  markFailed(vaultId, results.filter(result => result.error !== null).map(result => result.url));
  for (const { url, receipt, finding, error } of results) {
    // Without an answer the last comparison still stands.
    if (error !== null) continue;
    failed.delete(findingKey(vaultId, url));
    if (finding) findings.set(findingKey(vaultId, url), finding);
    else findings.delete(findingKey(vaultId, url));
    if (receipt) recordTowerBackup(vaultId, url, receipt.height, receipt.bundleHash);
  }
  if (results.some(result => result.finding)) announceRecoveryChange();
  return results;
}

/**
 * The state on this device did not grow out of any earlier backup: the wallet was forgotten, starts empty, or was
 * restored. Its next backup names no copy, so the tower's copy is compared before it is replaced.
 */
export function forgetBackups(vaultId: string): void {
  for (const known of [findings, failed])
    for (const key of known.keys()) if (key.startsWith(findingKey(vaultId, ''))) known.delete(key);
  const { [vaultId]: _forgotten, ...rest } = readAll();
  localStorage.setItem(KEY, JSON.stringify(rest));
  announceRecoveryChange();
}

/** A late confirmation of an older snapshot must not hide a more complete backup. */
export function latestBackup(vaultId: string | null): VerifiedBackup | null {
  if (!vaultId) return null;
  const { verifiedFile, towers } = readAll()[vaultId] ?? { towers: {} };
  // A tower that keeps another copy has a backup of this device only when that copy is ahead of it everywhere.
  const held: BackupRecord[] = activeTowers(vaultId).flatMap(url => {
    const finding = findings.get(findingKey(vaultId, url));
    return finding && finding.state !== 'newer' ? [] : (towers[url] ?? []);
  });
  if (verifiedFile) held.push(verifiedFile);
  const [latest] = held.sort((left, right) => right.height - left.height || right.at - left.at);
  if (!latest) return null;
  return { at: latest.at, height: latest.height, source: latest === verifiedFile ? 'file' : 'tower' };
}
