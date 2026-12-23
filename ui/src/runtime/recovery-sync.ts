import { useEffect } from 'react';
import { getEmbeddedEnv } from './adapter';
import { getDesktopBridge } from './desktop';
import { checkProtectionScope, stopProtection, syncProtection } from './protection-session';
import { announceRecoveryChange, backUpToTowers, RECOVERY_CHANGED } from './backup-records';
import { activeTowers, encryptTip } from './recovery';
import { clearRevealCoverage, syncRevealPorts } from './reveal-ports';
import { useApp } from './store';
import { peekXLN } from './xln-loader';

/** Backup lifetime follows the unlocked wallet: auto-syncs Mac Electron local Merkle bundles and watchtowers. */
export function useRecoverySync(): void {
	const vaultId = useApp(state => state.activeVaultId);
	const seed = useApp(state => (vaultId ? state.sessionSeeds[vaultId] : undefined));
	useEffect(() => {
		// Synchronous invalidation also covers lock and unlock in a single render.
		const unsubscribe = useApp.subscribe((next, previous) => {
			if (next.sessionSeeds !== previous.sessionSeeds || next.activeVaultId !== previous.activeVaultId ||
				next.activeEntityId !== previous.activeEntityId) stopProtection();
		});
		window.addEventListener(RECOVERY_CHANGED, checkProtectionScope);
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
		let savedTowerKey = '';
		let savedDesktopHeight = 0;
		let lastError = '';
		const sync = async (): Promise<void> => {
			try {
				const towers = activeTowers(vaultId);
				const height = useApp.getState().height;
				const towerKey = `${height}:${towers.join(',')}`;
				const desktop = getDesktopBridge();
				const xln = peekXLN();
				const env = getEmbeddedEnv();
				if (xln && env && height > 0) {
					const needsTower = towers.length > 0 && towerKey !== savedTowerKey;
					const needsDesktop = Boolean(desktop?.saveRecoveryBundle) && height > savedDesktopHeight;
					const errors: string[] = [];
					// A failed order read must not skip either backup.
					try {
						await syncRevealPorts(env, towers);
					} catch (error) {
						errors.push(error instanceof Error ? error.message : String(error));
					}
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
					if (needsTower) {
						try {
							const results = await backUpToTowers(vaultId, xln, env, seed, towers);
							const towerErrors = results.filter(row => row.error).map(row => `${row.url}: ${row.error}`);
							if (towerErrors.length) throw new Error(towerErrors.join(' · '));
							savedTowerKey = towerKey;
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
			clearRevealCoverage();
			clearTimeout(timer);
		};
	}, [vaultId, seed]);
}
