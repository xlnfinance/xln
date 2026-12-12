/**
 * Bun worker transport for the portable Wasm backend.
 * All cryptographic choices remain in spec.ts/kdf.ts; this file only moves one
 * indexed shard across a worker-thread boundary and returns strict hex.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { bytesToHex } from '../../core/primitives/encoding.ts';
import { deriveShardWithParams } from '../../core/primitives/kdf.ts';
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
let sessionPassphrase: string | undefined;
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
  sessionPassphrase = init.passphrase;
}

parentPort?.on('message', async (message: Record<string, unknown>) => {
  if (message['type'] === 'wipe') {
    sessionPassphrase = undefined;
    return;
  }
  const { specId, shardIndex, shardCount } = message;
  if (specId !== BRAINVAULT_V1_SPEC_ID) {
    throw new Error('BRAINVAULT_WORKER_SPEC_MISMATCH');
  }
  const name = sessionName ?? message['name'];
  const passphrase = sessionPassphrase ?? message['passphrase'];
  const memoryKb = sessionMemoryKb ?? (message['shardMemoryKb'] === undefined ? BRAINVAULT_V1.SHARD_MEMORY_KB : Number(message['shardMemoryKb']));
  const effectiveAlgId = sessionAlgId ?? (message['algId'] === undefined ? BRAINVAULT_V1.ALG_ID : String(message['algId']));
  assertBrainVaultName(name);
  assertBrainVaultPassphrase(passphrase);
  assertBrainVaultAlgId(effectiveAlgId);
  const salt = await createShardSalt(name, Number(shardIndex), Number(shardCount), effectiveAlgId);
  const result = await deriveShardWithParams(passphrase, salt, {
    shardMemoryKb: memoryKb,
    algId: effectiveAlgId,
  });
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
