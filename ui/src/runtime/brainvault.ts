import {
	BRAINVAULT_DEFAULT_SHARDS,
	BRAINVAULT_V1,
	BRAINVAULT_V1_CUSTOM_ALG_ID,
	BRAINVAULT_V1_SPEC_ID,
	BRAINVAULT_WORK_PRESETS,
	combineShardsWithParams,
	deriveKey,
	entropyToMnemonic,
	factorForShardCount,
	validateInputs,
} from '../../../brainvault/src/core/index.ts';
import { BRAINVAULT_MAX_SHARD_COUNT, shardRequestFingerprint } from '../../../brainvault/src/core/primitives/spec.ts';
import { acceptShard, createShardSlots, finalizeShards } from '../../../brainvault/src/native/shard-collector.ts';

export type BrainvaultWork = {
	factor: number;
	shardCount: number;
	multiplier?: number;
	tier: string;
	doNotFund?: boolean;
};

/** Canonical V1 presets imported directly from BrainVault core (single source of truth). */
export const WORK_PRESETS: readonly BrainvaultWork[] = BRAINVAULT_WORK_PRESETS.map(preset => ({
	factor: preset.factor,
	shardCount: preset.shardCount,
	tier: preset.label,
	doNotFund: preset.doNotFund,
}));

export const DEFAULT_BRAINVAULT_SHARDS = BRAINVAULT_DEFAULT_SHARDS;

/** Exact shard recovery (1..4,294,967,295) with optional V1 memory multiplier (1..7 in browser WASM). */
export function customWork(shardCount: number, multiplier = 1): BrainvaultWork {
	if (!Number.isSafeInteger(shardCount) || shardCount < 1 || shardCount > BRAINVAULT_MAX_SHARD_COUNT) {
		throw new Error('Shard count must be a whole number of at least 1');
	}
	if (!Number.isSafeInteger(multiplier) || multiplier < 1 || multiplier > 7) {
		throw new Error('Browser multiplier must be a whole number from 1 to 7');
	}
	return {
		factor: factorForShardCount(shardCount),
		shardCount,
		multiplier,
		tier: 'Custom',
		doNotFund: shardCount <= 100,
	};
}

export type BrainvaultProgress = {
	completed: number;
	total: number;
	elapsedMs: number;
	lastShardMs: number;
	workers: number;
};

export type BrainvaultResult = {
	mnemonic: string;
	factor: number;
	shardCount: number;
	multiplier: number;
	derivationTimeMs: number;
};

type WorkerMessage = {
	type: 'ready' | 'probe_result' | 'shard_complete' | 'error';
	id: number;
	data: Record<string, unknown>;
};

function createBrainvaultWorker(): Worker {
	return new Worker(new URL('../../../brainvault/src/native/workers/browser.ts', import.meta.url), { type: 'module' });
}

/**
 * Derive the canonical BrainVault V1 24-word mnemonic in browser workers.
 *
 * Same shard/combine/`bip39/entropy/v1.0` pipeline the CLI and the native
 * node backend use — identical inputs recover the identical wallet anywhere.
 * Passphrase is transferred once during worker init and wiped on shutdown.
 */
export async function deriveBrainvaultMnemonic(
	name: string,
	passphrase: string,
	work: BrainvaultWork,
	onProgress?: (progress: BrainvaultProgress) => void,
	signal?: AbortSignal,
): Promise<BrainvaultResult> {
	const { factor, shardCount } = work;
	const multiplier = work.multiplier ?? 1;
	if (!Number.isSafeInteger(multiplier) || multiplier < 1 || multiplier > 7) {
		throw new Error(`BRAINVAULT_MULTIPLIER_INVALID:${multiplier}`);
	}
	const validation = validateInputs(name, passphrase, factor);
	if (!validation.valid) throw new Error(validation.errors.join('; '));
	const expectedFactor = factorForShardCount(shardCount);
	if (factor !== expectedFactor) {
		throw new Error(`BRAINVAULT_FACTOR_SHARD_MISMATCH:${factor}:${expectedFactor}:${shardCount}`);
	}
	const shardMemoryKb = BRAINVAULT_V1.SHARD_MEMORY_KB * multiplier;
	const algId = multiplier === 1 ? BRAINVAULT_V1.ALG_ID : BRAINVAULT_V1_CUSTOM_ALG_ID;
	const workerCount = Math.max(
		1,
		Math.min(navigator.hardwareConcurrency ? navigator.hardwareConcurrency - 1 : 2, shardCount, multiplier > 1 ? 2 : 4),
	);
	const startedAt = performance.now();

	const shards = createShardSlots(shardCount);
	let completed = 0;
	let nextShard = 0;
	let messageSeq = 0;

	const workers: Worker[] = [];
	const terminateAll = (): void => {
		for (const worker of workers) {
			try {
				worker.postMessage({ type: 'wipe', id: ++messageSeq, data: {} });
			} catch {
				// Worker may already be terminated.
			}
			worker.terminate();
		}
	};

	try {
		await new Promise<void>((resolve, reject) => {
			let settled = false;
			const fail = (error: Error): void => {
				if (settled) return;
				settled = true;
				reject(error);
			};
			const succeed = (): void => {
				if (settled) return;
				settled = true;
				resolve();
			};

			if (signal) {
				if (signal.aborted) return fail(new Error('BRAINVAULT_ABORTED'));
				signal.addEventListener('abort', () => fail(new Error('BRAINVAULT_ABORTED')), { once: true });
			}

			const dispatch = (worker: Worker): void => {
				if (nextShard >= shardCount) return;
				const shardIndex = nextShard++;
				worker.postMessage({
					type: 'derive_shard',
					id: ++messageSeq,
					data: { shardIndex },
				});
			};

			for (let i = 0; i < workerCount; i++) {
				const worker = createBrainvaultWorker();
				workers.push(worker);
				worker.onerror = event =>
					fail(new Error(event.message ? `BRAINVAULT_WORKER_ERROR: ${event.message}` : 'BRAINVAULT_WORKER_LOAD_FAILED'));
				worker.onmessage = (event: MessageEvent<WorkerMessage>) => {
					const message = event.data;
					if (message.type === 'error') {
						return fail(new Error(String(message.data['message'] ?? 'BRAINVAULT_WORKER_FAILED')));
					}
					if (message.type === 'ready') {
						// A stale cached worker must fail loudly, never derive a different wallet.
						if (message.data['specId'] !== BRAINVAULT_V1_SPEC_ID)
							return fail(new Error('BRAINVAULT_WORKER_SPEC_MISMATCH'));
						return dispatch(worker);
					}
					if (message.type === 'shard_complete') {
						try {
							acceptShard(
								shards,
								{
									specId: message.data['specId'],
									shardIndex: message.data['shardIndex'],
									requestId: message.data['requestId'],
									result: message.data['resultHex'],
								},
								BRAINVAULT_V1_SPEC_ID,
								BRAINVAULT_V1.SHARD_OUTPUT_BYTES,
								index => shardRequestFingerprint(index, shardCount, algId, shardMemoryKb),
							);
						} catch (error) {
							return fail(error instanceof Error ? error : new Error(String(error)));
						}
						completed += 1;
						onProgress?.({
							completed,
							total: shardCount,
							elapsedMs: performance.now() - startedAt,
							lastShardMs: Number(message.data['elapsedMs'] ?? 0),
							workers: workerCount,
						});
						if (completed >= shardCount) return succeed();
						return dispatch(worker);
					}
				};
				worker.postMessage({
					type: 'init',
					id: ++messageSeq,
					data: { name, passphrase, shardCount, shardMemoryKb, algId },
				});
			}
		});
		const masterKey = await combineShardsWithParams(finalizeShards(shards), factor, { algId, shardMemoryKb });
		try {
			const entropy = await deriveKey(masterKey, 'bip39/entropy/v1.0', 32);
			try {
				const mnemonic = await entropyToMnemonic(entropy);
				return { mnemonic, factor, shardCount, multiplier, derivationTimeMs: performance.now() - startedAt };
			} finally {
				entropy.fill(0);
			}
		} finally {
			masterKey.fill(0);
		}
	} finally {
		terminateAll();
		for (const shard of shards) shard?.fill(0);
	}
}
