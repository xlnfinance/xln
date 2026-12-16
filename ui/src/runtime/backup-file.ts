import { useState } from 'react';
import { useTourObservations } from '../tour/observations';
import { getEmbeddedEnv } from './adapter';
import { recordFileBackup } from './backup-records';
import { encryptTip } from './recovery';
import { useApp } from './store';
import type { WalletView } from './views';
import { getXLN } from './xln-loader';

/** Saves the encrypted wallet state as a file. Home and Security both offer it, so the steps live here once. */
export function useBackupFile(wallet: Pick<WalletView, 'entityId' | 'frameHeight'>): {
	saving: boolean;
	error: string | null;
	ready: boolean;
	save: () => Promise<void>;
} {
	const activeVaultId = useApp(s => s.activeVaultId);
	const seed = useApp(s => (s.activeVaultId ? s.sessionSeeds[s.activeVaultId] : undefined));
	const toast = useApp(s => s.toast);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const save = async (): Promise<void> => {
		setError(null);
		setSaving(true);
		try {
			const env = getEmbeddedEnv();
			if (!env || !seed) throw new Error('Unlock this wallet on this device to save a backup.');
			const bundle = await encryptTip(await getXLN(), env, seed);
			if (!bundle) throw new Error('There is no committed wallet state to back up yet.');
			const url = URL.createObjectURL(new Blob([JSON.stringify({ bundles: [bundle] })], { type: 'application/json' }));
			const anchor = document.createElement('a');
			anchor.href = url;
			const fileName = `xln-backup-${wallet.entityId.slice(2, 10)}-frame-${bundle.height}.json`;
			anchor.download = fileName;
			anchor.click();
			setTimeout(() => URL.revokeObjectURL(url), 1_000);
			useTourObservations.setState({ exported: { runtimeId: String(env.runtimeId), entityId: wallet.entityId, height: wallet.frameHeight } });
			if (activeVaultId) recordFileBackup(activeVaultId, bundle.height);
			toast(`Download started: ${fileName}. Keep the file somewhere safe.`);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setSaving(false);
		}
	};
	return { saving, error, ready: Boolean(seed && getEmbeddedEnv()), save };
}
