import { useState } from 'react';
import type { EncryptedRuntimeRecoveryBundleV1 } from '@xln/core/node/api/public/runtime-module';
import { sha256 } from 'ethers';
import { useTourObservations } from '../tour/observations';
import { getEmbeddedEnv } from './adapter';
import { latestBackup, recordFileBackup } from './backup-records';
import { encryptTip } from './recovery';
import { useApp } from './store';
import type { WalletView } from './views';
import { getXLN } from './xln-loader';

type PendingFile = {
  vaultId: string;
  fileName: string;
  digest: string;
  size: number;
  height: number;
  exported: { runtimeId: string; entityId: string; height: number };
};

/**
 * A download request can be blocked or cancelled. Only reading back the exact encrypted export confirms that the
 * person has a copy. Neither the file nor its digest is uploaded.
 */
export function backupFile(bundle: EncryptedRuntimeRecoveryBundleV1, entityId: string) {
  const bytes = new TextEncoder().encode(JSON.stringify({ bundles: [bundle] }));
  const digest = sha256(bytes);
  const fileName = `xln-backup-${entityId.slice(2, 10)}-frame-${bundle.height}.json`;
  return {
    fileName,
    digest,
    size: bytes.byteLength,
    download: (): void => {
      const url = URL.createObjectURL(new Blob([bytes], { type: 'application/json' }));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = fileName;
      anchor.click();
      // Not revoked: a phone asks the person first and reads the file only after the answer.
      // The small encrypted file leaves memory when the page closes.
    },
  };
}

/** Whether this is the file that was handed over, byte by byte. */
export const isBackupFile = async (file: File, expected: { size: number; digest: string }): Promise<boolean> =>
  file.size === expected.size && sha256(new Uint8Array(await file.arrayBuffer())) === expected.digest;

/** The notice above does not change when a tower keeps a newer copy, so the person gets the answer about the file itself. */
export function acceptBackupFile(vaultId: string, height: number): void {
  recordFileBackup(vaultId, height);
  const newer = (latestBackup(vaultId)?.height ?? 0) > height;
  useApp.getState().toast(`This backup file is good.${newer ? ' The tower keeps a newer copy.' : ''}`);
}

export const WRONG_BACKUP_FILE = 'Choose the exact backup file you just downloaded.';

export function useBackupFile(wallet: Pick<WalletView, 'entityId' | 'frameHeight'>) {
  const vaultId = useApp(s => s.activeVaultId);
  const seed = useApp(s => (s.activeVaultId ? s.sessionSeeds[s.activeVaultId] : undefined));
  const [pending, setPending] = useState<PendingFile | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = pending?.vaultId === vaultId && pending?.exported.entityId === wallet.entityId ? pending : null;
  const run = async (work: () => Promise<void>) => {
    setError(null);
    setSaving(true);
    try {
      await work();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };
  const save = () => run(async () => {
    const env = getEmbeddedEnv();
    if (!env || !seed || !vaultId) throw new Error('Unlock this wallet on this device to save a backup.');
    const bundle = await encryptTip(await getXLN(), env, seed);
    if (!bundle) throw new Error('There is no committed wallet state to back up yet.');
    if (useApp.getState().activeVaultId !== vaultId || getEmbeddedEnv() !== env) throw new Error('Wallet changed. Start again.');
    const { fileName, size, digest, download } = backupFile(bundle, wallet.entityId);
    setPending({
      vaultId, fileName, size, digest, height: bundle.height,
      exported: { runtimeId: String(env.runtimeId), entityId: wallet.entityId, height: wallet.frameHeight },
    });
    download();
  });
  const verify = (file: File) => run(async () => {
    if (!current || !(await isBackupFile(file, current))) throw new Error(WRONG_BACKUP_FILE);
    if (useApp.getState().activeVaultId !== current.vaultId || String(getEmbeddedEnv()?.runtimeId) !== current.exported.runtimeId)
      throw new Error('Wallet changed. Start again.');
    acceptBackupFile(current.vaultId, current.height);
    useTourObservations.setState({ exported: current.exported });
    setPending(null);
  });
  return { saving, error, ready: Boolean(seed && getEmbeddedEnv()), save, verify, fileName: current?.fileName };
}
