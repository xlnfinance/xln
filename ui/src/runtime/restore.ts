import { observeTourRestore } from '../tour/observations';
import type { RuntimeRecoveryCandidate } from '@xln/core/node/storage/recovery/discovery/types';
import type { XLNModule, RuntimeReplica } from '@xln/core/node/api/public/runtime-module';
import { runtimeIdForSeed } from './keys';
import { copyAtTower, defaultTowerUrl, discoverAtTower, normalizeTowerUrl, type HeldCopy } from './recovery';
import { getXLN } from './xln-loader';
import { recoveryDiscoveryError } from './recovery-failure';
import { hasLocalWalletData } from './local-wallet-data';

export type { RuntimeRecoveryCandidate };

export async function discoverFileRestore(seed: string, file: File): Promise<RuntimeRecoveryCandidate> {
	await requireFreshDevice(runtimeIdForSeed(seed).toLowerCase());
	const xln = await getXLN();
	return xln.parseRuntimeRecoveryCandidateFile(seed, await file.text(), { sourceLabel: file.name, crypto: xln });
}

export async function discoverTowerRestore(seed: string, address: string, signal?: AbortSignal): Promise<RuntimeRecoveryCandidate> {
	signal?.throwIfAborted();
	await requireFreshDevice(runtimeIdForSeed(seed).toLowerCase());
	const result = await discoverAtTower(await getXLN(), seed, normalizeTowerUrl(address || defaultTowerUrl()), signal);
	const candidate = result.candidates[0];
	if (!candidate) throw recoveryDiscoveryError(result);
	return candidate;
}

/** What the tower at this address keeps for these keys. */
export const askTower = async (seed: string, address: string, signal?: AbortSignal): Promise<HeldCopy> =>
	copyAtTower(await getXLN(), seed, normalizeTowerUrl(address), signal);

/** Any existing record blocks recovery here. Only the open wallet can say whether a copy is newer than it. */
async function requireFreshDevice(runtimeId: string): Promise<void> {
	if (await hasLocalWalletData(runtimeId)) {
		throw new Error('This browser already holds this wallet. Open it without a restore, then choose Settings, Backups, Load a newer state.');
	}
}

export async function restoreFreshRuntime(xln: XLNModule, seed: string, candidate: RuntimeRecoveryCandidate): Promise<RuntimeReplica> {
	const runtimeId = runtimeIdForSeed(seed).toLowerCase();
	if (candidate.runtimeId.toLowerCase() !== runtimeId) throw new Error('Recovery belongs to a different wallet.');
	await requireFreshDevice(runtimeId);
	const recording = xln.buildRuntimeRecording(candidate.bundles);
	if (recording.targetHeight !== candidate.runtimeHeight) throw new Error('Recovery archive does not cover the selected height.');
	const env = await xln.importRuntimeRecoveryRecording(recording, seed);
	// A recovered wallet's J state is as old as its archive: start behind the
	// same j-catchup fence as a restored Runtime; bootHostedVault opens it.
	xln.setRuntimeDeliveryReady(env, false);
	xln.resumeRuntimeAfterPersistenceQuiesce(env);
	observeTourRestore({
    runtimeId, entityIds: [...env.state.eReplicas.values()].map(replica => replica.entityId), height: candidate.runtimeHeight,
  });
	return env;
}
