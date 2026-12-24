import { useState } from 'react';
import { sha256 } from 'ethers';
import { useTourObservations } from '../tour/observations';
import { getEmbeddedEnv } from './adapter';
import { recordFileBackup } from './backup-records';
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

// A download request can be cancelled. Only reading back the exact encrypted
// export confirms a local copy. Neither the file nor its digest is uploaded.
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
    const bytes = new TextEncoder().encode(JSON.stringify({ bundles: [bundle] }));
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/json' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    const fileName = `xln-backup-${wallet.entityId.slice(2, 10)}-frame-${bundle.height}.json`;
    anchor.download = fileName;
    setPending({
      vaultId, fileName, size: bytes.byteLength, digest: sha256(bytes), height: bundle.height,
      exported: { runtimeId: String(env.runtimeId), entityId: wallet.entityId, height: wallet.frameHeight },
    });
    // Not revoked: a phone asks the person first and reads the file only after the answer.
    // The small encrypted file leaves memory when the page closes.
    anchor.click();
  });
  const verify = (file: File) => run(async () => {
    if (!current || file.size !== current.size || sha256(new Uint8Array(await file.arrayBuffer())) !== current.digest)
      throw new Error('Choose the exact backup file you just downloaded.');
    if (useApp.getState().activeVaultId !== current.vaultId || String(getEmbeddedEnv()?.runtimeId) !== current.exported.runtimeId)
      throw new Error('Wallet changed. Start again.');
    recordFileBackup(current.vaultId, current.height);
    useTourObservations.setState({ exported: current.exported });
    setPending(null);
  });
  return { saving, error, ready: Boolean(seed && getEmbeddedEnv()), save, verify, fileName: current?.fileName };
}
