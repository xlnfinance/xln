/**
 * Thin worker-thread transport for the CLI and native node runtime.
 *
 * Secret material is passed once via `workerData` and encoded immediately to a
 * wipeable UTF-8/NFKD byte buffer so per-shard messages never clone the
 * passphrase across 10,000+ postMessage boundaries.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { hashRaw as argon2Native } from '@node-rs/argon2';
import { bytesToHex, copyAndWipe } from '../../core/primitives/encoding.ts';
import {
  assertBrainVaultAlgId,
  assertBrainVaultName,
  assertBrainVaultPassphrase,
  BRAINVAULT_V1,
  BRAINVAULT_V1_SPEC_ID,
  createShardSalt,
  shardRequestFingerprint,
} from '../../core/primitives/spec.ts';

type WorkerInit = Readonly<{
  specId?: unknown;
  name?: unknown;
  passphrase?: unknown;
  shardMemoryKb?: unknown;
  algId?: unknown;
}>;

const init = (workerData && typeof workerData === 'object' ? workerData : null) as WorkerInit | null;
let sessionName: string | undefined;
let sessionPasswordBytes: Uint8Array | undefined;
let sessionMemoryKb: number | undefined;
let sessionAlgId: string | undefined;

if (init !== null) {
  if (init.specId !== BRAINVAULT_V1_SPEC_ID) throw new Error('BRAINVAULT_WORKER_SPEC_MISMATCH');
  assertBrainVaultName(init.name);
  assertBrainVaultPassphrase(init.passphrase);
  sessionMemoryKb = init.shardMemoryKb === undefined ? BRAINVAULT_V1.SHARD_MEMORY_KB : Number(init.shardMemoryKb);
  sessionAlgId = init.algId === undefined ? BRAINVAULT_V1.ALG_ID : String(init.algId);
  assertBrainVaultAlgId(sessionAlgId);
  sessionName = init.name;
  sessionPasswordBytes = new TextEncoder().encode(init.passphrase.normalize('NFKD'));
}

parentPort?.on('message', async (message: Record<string, unknown>) => {
  if (message['type'] === 'wipe') {
    sessionPasswordBytes?.fill(0);
    sessionPasswordBytes = undefined;
    return;
  }
  const { specId, shardIndex, shardCount } = message;
  if (specId !== BRAINVAULT_V1_SPEC_ID) {
    throw new Error('BRAINVAULT_WORKER_SPEC_MISMATCH');
  }
  const name = sessionName ?? message['name'];
  const memoryKb = sessionMemoryKb ?? (message['shardMemoryKb'] === undefined ? BRAINVAULT_V1.SHARD_MEMORY_KB : Number(message['shardMemoryKb']));
  const effectiveAlgId = sessionAlgId ?? (message['algId'] === undefined ? BRAINVAULT_V1.ALG_ID : String(message['algId']));
  assertBrainVaultName(name);
  assertBrainVaultAlgId(effectiveAlgId);

  let ephemeralPassword: Uint8Array | undefined;
  let passwordBytes = sessionPasswordBytes;
  if (passwordBytes === undefined) {
    const passphrase = message['passphrase'];
    assertBrainVaultPassphrase(passphrase);
    ephemeralPassword = new TextEncoder().encode(passphrase.normalize('NFKD'));
    passwordBytes = ephemeralPassword;
  }

  let result: Uint8Array;
  try {
    result = copyAndWipe(await argon2Native(passwordBytes, {
      salt: Buffer.from(await createShardSalt(name, Number(shardIndex), Number(shardCount), effectiveAlgId)),
      memoryCost: memoryKb,
      timeCost: BRAINVAULT_V1.ARGON_TIME_COST,
      parallelism: BRAINVAULT_V1.ARGON_PARALLELISM,
      outputLen: BRAINVAULT_V1.SHARD_OUTPUT_BYTES,
      algorithm: 2, // @node-rs/argon2 Algorithm.Argon2id.
      version: 1, // @node-rs/argon2 Version.V0x13; part of BRAINVAULT_V1_SPEC_ID.
    }));
  } finally {
    ephemeralPassword?.fill(0);
  }

  try {
    parentPort?.postMessage({
      specId: BRAINVAULT_V1_SPEC_ID,
      requestId: shardRequestFingerprint(Number(shardIndex), Number(shardCount), effectiveAlgId, memoryKb),
      shardIndex: Number(shardIndex),
      result: bytesToHex(result),
    });
  } finally {
    result.fill(0);
  }
});
