import { useEffect } from 'react';
import type { RuntimeReplica } from '@xln/core/node/api/public/runtime-module';
import { getEmbeddedEnv } from './adapter';
import { getDesktopBridge } from './desktop';
import { checkProtectionScope, stopProtection, syncProtection } from './protection-session';
import { announceRecoveryChange, backedUpHeight, backUpToTowers, RECOVERY_CHANGED } from './backup-records';
import { activeTowers, encryptTip } from './recovery';
import { useApp } from './store';
import { peekXLN } from './xln-loader';

/** Backup lifetime follows the unlocked wallet: auto-syncs Mac Electron local Merkle bundles and watchtowers. */
export function useRecoverySync(): void {
	const vaultId = useApp(state => state.activeVaultId);
	const seed = useApp(state => (vaultId ? state.sessionSeeds[vaultId] : undefined));
	useEffect(() => {
		// Synchronous invalidation also covers lock and unlock in a single render. The appointments stay saved.
		const unsubscribe = useApp.subscribe((next, previous) => {
			if (next.sessionSeeds !== previous.sessionSeeds || next.activeVaultId !== previous.activeVaultId) stopProtection();
		});
		window.addEventListener(RECOVERY_CHANGED, checkProtectionScope);
		void syncProtection();
		const timer = setInterval(() => void syncProtection(), 5_000);
		return () => {
			unsubscribe();
			clearInterval(timer);
			window.removeEventListener(RECOVERY_CHANGED, checkProtectionScope);
			stopProtection();
		};
	}, []);
	useEffect(() => {
		if (!vaultId || !seed) return;
		let stopped = false;
		let timer: ReturnType<typeof setTimeout>;
		/** The height that each tower has answered for, with a receipt or with a copy that it keeps instead. */
		const answered = new Map<string, number>();
		let savedDesktopHeight = 0;
		let lastError = '';
		const sync = async (): Promise<void> => {
			try {
				const height = useApp.getState().height;
				const towers = activeTowers(vaultId).filter(url => answered.get(url) !== height);
				const desktop = getDesktopBridge();
				const xln = peekXLN();
				const env = getEmbeddedEnv();
				if (xln && env && height > 0) {
					const needsDesktop = Boolean(desktop?.saveRecoveryBundle) && height > savedDesktopHeight;
					const errors: string[] = [];
					if (needsDesktop && desktop?.saveRecoveryBundle) {
						try {
							const encrypted = await encryptTip(xln, env, seed);
							if (encrypted) {
								await desktop.saveRecoveryBundle({
									lookupKey: encrypted.lookupKey,
									height,
									bundleJson: JSON.stringify({ bundles: [encrypted] }),
								});
								savedDesktopHeight = height;
								announceRecoveryChange();
							}
						} catch (desktopErr) {
							errors.push(desktopErr instanceof Error ? desktopErr.message : String(desktopErr));
						}
					}
					if (towers.length > 0) {
						try {
							for (const { url, error } of await backUpToTowers(vaultId, xln, env, seed, towers)) {
								if (error === null) answered.set(url, height);
								else errors.push(`${url}: ${error}`);
							}
						} catch (towerErr) {
							errors.push(towerErr instanceof Error ? towerErr.message : String(towerErr));
						}
					}
					if (errors.length === 0) lastError = '';
					else throw new Error(errors.join(' · '));
				}
			} catch (failure) {
				const message = failure instanceof Error ? failure.message : String(failure);
				if (!stopped && message !== lastError) useApp.getState().toast(`Backup failed: ${message}`, 'danger', 'automatic-backup');
				lastError = message;
			} finally {
				if (!stopped) timer = setTimeout(() => void sync(), lastError ? 60_000 : 5_000);
			}
		};
		timer = setTimeout(() => void sync(), 2_000);
		return () => {
			stopped = true;
			clearTimeout(timer);
		};
	}, [vaultId, seed]);
}

/** A silent tower may not keep a locked wallet from opening again. */
const LAST_BACKUP_MS = 5_000;

/**
 * The changes since the last automatic backup would reach a tower only at the next opening of this wallet, here and
 * nowhere else. So the lock sends them once nothing moves any more, just before the databases close.
 */
export function lastBackup(): ((env: RuntimeReplica) => Promise<void>) | undefined {
	const { activeVaultId: vaultId, sessionSeeds, toast } = useApp.getState();
	const seed = vaultId ? sessionSeeds[vaultId] : undefined;
	const xln = peekXLN();
	if (!vaultId || !seed || !xln) return undefined;
	return async env => {
		const towers = activeTowers(vaultId).filter(url => backedUpHeight(vaultId, url) !== env.state.height);
		if (!towers.length) return;
		const silence = new Promise<string>(resolve => setTimeout(resolve, LAST_BACKUP_MS, 'The tower did not answer in time.'));
		const sent = backUpToTowers(vaultId, xln, env, seed, towers).then(
			results => results.flatMap(row => row.error ?? []).join(' · '),
			(cause: unknown) => cause instanceof Error ? cause.message : String(cause),
		);
		const failure = await Promise.race([sent, silence]);
		if (failure) toast(`Your last changes are not backed up yet. They are safe on this device. ${failure}`, 'danger', 'automatic-backup');
	};
}
