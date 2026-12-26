/**
 * Canonical node-side BrainVault derivation.
 *
 * This is the only orchestration path allowed for a Runtime hosted by Bun. It
 * deliberately consumes the same salts, factor mapping, domain tag and BIP-39
 * encoder as the browser path; the only substitution is the audited native
 * Argon2 implementation. A backend is an execution choice, never a wallet
 * format choice: identical V1 inputs must produce identical bytes everywhere.
 *
 * Secrets returned here are intentionally short-lived. Callers own persistence
 * and disclosure policy and must never log this result or place it in Runtime
 * inputs/WAL. The radapter server persists the mnemonic for its local signer;
 * ordinary derivation returns only public identity, while a separate explicit
 * admin action may reveal that mnemonic to the connected browser.
 *
 * AUDITOR NOTE — worker isolation is part of correctness, not an optimization.
 * Concurrent `hashRaw` calls inside one Bun isolate were observed to corrupt
 * later shard results. Every parallel Argon2 call therefore runs in its own
 * worker-thread isolate. Do not "simplify" this pool to `Promise.all`: the
 * multi-worker frozen vector exists specifically to catch that regression.
 */

import { hashRaw as argon2Native } from '@node-rs/argon2';
import { Worker } from 'node:worker_threads';
import { cpus, totalmem } from 'node:os';
import {
  combineShardsWithParams,
  deriveEthereumAddress,
  deriveKey,
  entropyToMnemonic,
  factorForShardCount,
  getShardCount,
} from '../core/index.ts';
import {
  assertBrainVaultName,
  assertBrainVaultPassphrase,
  BRAINVAULT_MAX_SHARD_COUNT,
  BRAINVAULT_V1,
  BRAINVAULT_V1_CUSTOM_ALG_ID,
  BRAINVAULT_V1_SPEC_ID,
  createShardSalt,
  shardRequestFingerprint,
} from '../core/primitives/spec.ts';
import { copyAndWipe } from '../core/primitives/encoding.ts';
import { acceptShard, createShardSlots, finalizeShards, type ShardMessage } from './shard-collector.ts';

type BrainVaultNativeInput = Readonly<{
  name: string;
  passphrase: string;
  /** Legacy input: presets 1..5 map to 10^(factor-1); values >=6 are literal shard counts. */
  shardInput?: number;
  /** Explicit exact shard count (1..4294967295, including 2..5); overrides shardInput when set. */
  shardCount?: number;
  /** V1 memory multiplier (default 1 => 256 MiB/shard). */
  multiplier?: number;
  workers: number;
}>;

export type BrainVaultNativeProgress = Readonly<{
  completed: number;
  total: number;
  elapsedMs: number;
  lastShardMs: number;
  workers: number;
}>;

type BrainVaultNativeResult = Readonly<{
  specId: typeof BRAINVAULT_V1_SPEC_ID;
  backend: 'native-node';
  shardCount: number;
  factor: number;
  multiplier: number;
  workers: number;
  derivationTimeMs: number;
  mnemonic24: string;
  ethereumAddress: string;
}>;

type BrainVaultNativeOptions = Readonly<{
  signal?: AbortSignal;
  onProgress?: (progress: BrainVaultNativeProgress) => void;
  /** Optional synchronous zero-copy access to the 32-byte Argon2id root before wipe (W1-08 PQ-01). */
  onMasterKey?: (masterKey: Uint8Array) => void;
  /** Bundled distributions pass their built worker; source runs use the TS file. */
  workerPath?: string;
}>;

const abortError = (): Error => new Error('BRAINVAULT_DERIVATION_ABORTED');

const requireNotAborted = (signal: AbortSignal | undefined): void => {
  if (signal?.aborted) throw abortError();
};

const resolveNativeKdfParams = (multiplierInput: number | undefined): {
  multiplier: number;
  shardMemoryKb: number;
  algId: string;
} => {
  const multiplier = multiplierInput ?? 1;
  if (!Number.isSafeInteger(multiplier) || multiplier < 1) {
    throw new Error(`BRAINVAULT_MULTIPLIER_INVALID:${String(multiplierInput)}`);
  }
  const shardMemoryKb = BRAINVAULT_V1.SHARD_MEMORY_KB * multiplier;
  if (!Number.isSafeInteger(shardMemoryKb) || shardMemoryKb > 0xffff_ffff) {
    throw new Error(`BRAINVAULT_MULTIPLIER_OVERFLOW:${multiplier}`);
  }
  const algId = multiplier === 1 ? BRAINVAULT_V1.ALG_ID : BRAINVAULT_V1_CUSTOM_ALG_ID;
  return { multiplier, shardMemoryKb, algId };
};

const validateInput = (input: BrainVaultNativeInput): {
  shardCount: number;
  factor: number;
  multiplier: number;
  shardMemoryKb: number;
  algId: string;
  workers: number;
} => {
  assertBrainVaultName(input.name);
  assertBrainVaultPassphrase(input.passphrase);
  const { multiplier, shardMemoryKb, algId } = resolveNativeKdfParams(input.multiplier);
  let shardCount: number;
  let factor: number;
  if (input.shardCount !== undefined) {
    if (!Number.isSafeInteger(input.shardCount) || input.shardCount < 1
      || input.shardCount > BRAINVAULT_MAX_SHARD_COUNT) {
      throw new Error(`BRAINVAULT_SHARD_COUNT_INVALID:${String(input.shardCount)}`);
    }
    shardCount = input.shardCount;
    factor = factorForShardCount(shardCount);
  } else {
    if (!Number.isSafeInteger(input.shardInput) || (input.shardInput as number) < 1
      || (input.shardInput as number) > BRAINVAULT_MAX_SHARD_COUNT) {
      throw new Error(`BRAINVAULT_SHARD_INPUT_INVALID:${String(input.shardInput)}`);
    }
    const raw = input.shardInput as number;
    const preset = raw <= 5;
    shardCount = preset ? getShardCount(raw) : raw;
    factor = preset ? raw : factorForShardCount(shardCount);
  }
  if (!Number.isSafeInteger(input.workers) || input.workers < 1) {
    throw new Error(`BRAINVAULT_WORKER_COUNT_INVALID:${String(input.workers)}`);
  }
  const requestedWorkers = Math.min(input.workers, shardCount);
  const ramWorkers = Math.floor((totalmem() * 0.8) / (shardMemoryKb * 1024));
  if (ramWorkers < 1) {
    throw new Error(`BRAINVAULT_INSUFFICIENT_MEMORY:${shardMemoryKb}`);
  }
  const safeWorkers = Math.min(cpus().length, ramWorkers, shardCount);
  if (requestedWorkers > safeWorkers) {
    throw new Error(`BRAINVAULT_WORKERS_EXCEED_MEMORY_LIMIT:${requestedWorkers}:${safeWorkers}`);
  }
  return { shardCount, factor, multiplier, shardMemoryKb, algId, workers: requestedWorkers };
};

/** Native equivalent of kdf.ts; kept public so the CLI worker cannot drift. */
export const deriveBrainVaultNativeShard = async (
  input: BrainVaultNativeInput,
  shardIndex: number,
  shardCount: number,
): Promise<Uint8Array> => {
  assertBrainVaultName(input.name);
  assertBrainVaultPassphrase(input.passphrase);
  const { shardMemoryKb, algId } = resolveNativeKdfParams(input.multiplier);
  const salt = await createShardSalt(input.name, shardIndex, shardCount, algId);
  const password = new TextEncoder().encode(input.passphrase.normalize('NFKD'));
  try {
    const output = await argon2Native(password, {
      salt: Buffer.from(salt),
      memoryCost: shardMemoryKb,
      timeCost: BRAINVAULT_V1.ARGON_TIME_COST,
      parallelism: BRAINVAULT_V1.ARGON_PARALLELISM,
      outputLen: BRAINVAULT_V1.SHARD_OUTPUT_BYTES,
      algorithm: 2, // @node-rs/argon2 Algorithm.Argon2id.
      version: 1, // @node-rs/argon2 Version.V0x13; part of BRAINVAULT_V1_SPEC_ID.
    });
    return copyAndWipe(output);
  } finally {
    password.fill(0);
  }
};

/** Derive one complete V1 wallet with bounded native concurrency. */
export const deriveBrainVaultNative = async (
  input: BrainVaultNativeInput,
  options: BrainVaultNativeOptions = {},
): Promise<BrainVaultNativeResult> => {
  const { shardCount, factor, multiplier, shardMemoryKb, algId, workers } = validateInput(input);
  const startedAt = performance.now();
  const shards = createShardSlots(shardCount);
  let nextShard = 0;
  let completed = 0;
  const workerPath = options.workerPath ?? `${import.meta.dir}/workers/native.ts`;
  const pool: Worker[] = [];
  const assignedAt = new Map<Worker, number>();

  const deriveShards = async (): Promise<void> => {
    requireNotAborted(options.signal);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const terminate = (): Promise<void> => Promise.all(pool.map(worker => {
        try { worker.postMessage({ type: 'wipe' }); } catch {}
        return worker.terminate();
      })).then(() => undefined);
      const cleanup = (): void => options.signal?.removeEventListener('abort', abort);
      const fail = (error: unknown): void => {
        if (settled) return;
        settled = true;
        cleanup();
        const cause = error instanceof Error ? error : new Error(String(error));
        void terminate().then(
          () => reject(cause),
          terminationError => reject(new AggregateError([cause, terminationError], 'BRAINVAULT_WORKER_FAILURE')),
        );
      };
      const abort = (): void => fail(abortError());
      const dispatch = (worker: Worker): void => {
        const shardIndex = nextShard++;
        if (shardIndex >= shardCount) return;
        assignedAt.set(worker, performance.now());
        worker.postMessage({
          specId: BRAINVAULT_V1_SPEC_ID,
          shardIndex,
          shardCount,
          shardMemoryKb,
          algId,
        });
      };

      options.signal?.addEventListener('abort', abort, { once: true });
      try {
        const workerData = {
          specId: BRAINVAULT_V1_SPEC_ID,
          name: input.name,
          passphrase: input.passphrase,
          shardMemoryKb,
          algId,
        };
        for (let index = 0; index < workers; index += 1) {
          const worker = new Worker(workerPath, { workerData });
          pool.push(worker);
          worker.on('error', fail);
          worker.on('exit', code => {
            if (!settled && completed < shardCount) fail(new Error(`BRAINVAULT_WORKER_EXITED:${code}`));
          });
          worker.on('message', (message: ShardMessage) => {
            if (settled) return;
            try {
              acceptShard(
                shards,
                message,
                BRAINVAULT_V1_SPEC_ID,
                BRAINVAULT_V1.SHARD_OUTPUT_BYTES,
                index => shardRequestFingerprint(index, shardCount, algId, shardMemoryKb),
              );
            } catch (error) {
              fail(error);
              return;
            }
            const progressAt = performance.now();
            const workerStartedAt = assignedAt.get(worker) ?? progressAt;
            assignedAt.delete(worker);
            completed += 1;
            try {
              options.onProgress?.({
                completed,
                total: shardCount,
                elapsedMs: Math.round(progressAt - startedAt),
                lastShardMs: Math.round(progressAt - workerStartedAt),
                workers,
              });
            } catch (error) {
              fail(error);
              return;
            }
            if (completed === shardCount) {
              settled = true;
              cleanup();
              void terminate().then(resolve, reject);
            } else {
              dispatch(worker);
            }
          });
          dispatch(worker);
        }
      } catch (error) {
        fail(error);
      }
    });
  };

  try {
    await deriveShards();
    requireNotAborted(options.signal);
    const masterKey = await combineShardsWithParams(finalizeShards(shards), factor, { algId, shardMemoryKb });
    try {
      // Pass a separate wipeable copy so a callback that clears or mutates its
      // buffer can never alter the classical BIP-39 mnemonic derived below.
      if (typeof options.onMasterKey === 'function') {
        const callbackCopy = new Uint8Array(masterKey);
        try {
          options.onMasterKey(callbackCopy);
        } finally {
          callbackCopy.fill(0);
        }
      }
      const entropy24 = await deriveKey(masterKey, 'bip39/entropy/v1.0', 32);
      try {
        const mnemonic24 = await entropyToMnemonic(entropy24);
        const ethereumAddress = await deriveEthereumAddress(mnemonic24, '');
        return {
          specId: BRAINVAULT_V1_SPEC_ID,
          backend: 'native-node',
          shardCount,
          factor,
          multiplier,
          workers,
          derivationTimeMs: Math.round(performance.now() - startedAt),
          mnemonic24,
          ethereumAddress,
        };
      } finally {
        entropy24.fill(0);
      }
    } finally {
      masterKey.fill(0);
    }
  } finally {
    for (const shard of shards) shard?.fill(0);
  }
};
