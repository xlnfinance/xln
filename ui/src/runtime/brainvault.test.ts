import { expect, test } from 'bun:test';
import {
	BRAINVAULT_V1,
	BRAINVAULT_V1_CUSTOM_ALG_ID,
	combineShardsWithParams,
	createShardSalt,
	deriveKey,
	deriveShardWithParams,
	entropyToMnemonic,
	factorForShardCount,
} from '../../../brainvault/src/core/index';
import { customWork, deriveBrainvaultMnemonic, WORK_PRESETS } from './brainvault';

// Frozen V1 vectors (brainvault/tests/data/vectors-v1.json): the React wallet must
// recover the exact wallet the CLI and native backend derive.
const VECTORS = (await Bun.file(new URL('../../../brainvault/tests/data/vectors-v1.json', import.meta.url)).json()) as {
	vectors: Array<{ id: string; input: { name: string; passphrase: string; shardCount: number; factor: number }; expected: { mnemonic24: string } }>;
};

async function coreOracleMnemonic(name: string, passphrase: string, shardCount: number, multiplier = 1): Promise<string> {
	const shardMemoryKb = BRAINVAULT_V1.SHARD_MEMORY_KB * multiplier;
	const algId = multiplier === 1 ? BRAINVAULT_V1.ALG_ID : BRAINVAULT_V1_CUSTOM_ALG_ID;
	const shards: Uint8Array[] = [];
	for (let i = 0; i < shardCount; i += 1) {
		const salt = await createShardSalt(name, i, shardCount, algId);
		shards.push(await deriveShardWithParams(passphrase, salt, { algId, shardMemoryKb }));
	}
	const root = await combineShardsWithParams(shards, factorForShardCount(shardCount), { algId, shardMemoryKb });
	const entropy = await deriveKey(root, 'bip39/entropy/v1.0', 32);
	return entropyToMnemonic(entropy);
}

// One single-shard preset and one ten-shard custom vector cover both shard-collector paths.
for (const shardCount of [1, 10]) {
	const vector = VECTORS.vectors.find(entry => entry.input.shardCount === shardCount)!;
	test(`browser-worker derivation matches frozen vector ${vector.id}`, async () => {
		const work =
			WORK_PRESETS.find(preset => preset.factor === vector.input.factor && preset.shardCount === vector.input.shardCount) ??
			customWork(vector.input.shardCount);
		const result = await deriveBrainvaultMnemonic(vector.input.name, vector.input.passphrase, work);
		expect(result.mnemonic).toBe(vector.expected.mnemonic24);
	}, 120_000);
}

test('a device with little memory runs fewer workers and recovers the same wallet', async () => {
	const fields = { hardwareConcurrency: 8, deviceMemory: 2 };
	const own = Object.keys(fields).map(key => [key, Object.getOwnPropertyDescriptor(navigator, key)] as const);
	for (const [key, value] of Object.entries(fields)) Object.defineProperty(navigator, key, { configurable: true, value });
	try {
		const workers = new Set<number>();
		const result = await deriveBrainvaultMnemonic('alice', 'secret123456', customWork(4), progress => workers.add(progress.workers));
		expect([...workers]).toEqual([2]);
		expect(result.mnemonic).toBe(await coreOracleMnemonic('alice', 'secret123456', 4));
	} finally {
		for (const [key, descriptor] of own) {
			if (descriptor) Object.defineProperty(navigator, key, descriptor);
			else Reflect.deleteProperty(navigator, key);
		}
	}
}, 120_000);

test('browser-worker supports exact 2-shard custom work, multiplier > 1, and preserves exact name whitespace', async () => {
	const twoShards = await deriveBrainvaultMnemonic('alice', 'secret123456', customWork(2));
	expect(twoShards.mnemonic).toBe(await coreOracleMnemonic('alice', 'secret123456', 2));

	const customMem = await deriveBrainvaultMnemonic('alice', 'secret123456', customWork(1, 2));
	expect(customMem.multiplier).toBe(2);
	expect(customMem.mnemonic).toBe(await coreOracleMnemonic('alice', 'secret123456', 1, 2));

	const padded = await deriveBrainvaultMnemonic(' alice ', 'secret123456', customWork(1));
	const trimmed = await deriveBrainvaultMnemonic('alice', 'secret123456', customWork(1));
	expect(padded.mnemonic).not.toBe(trimmed.mnemonic);
	expect(padded.mnemonic).toBe(await coreOracleMnemonic(' alice ', 'secret123456', 1));
}, 120_000);
