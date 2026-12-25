/**
 * BrainVault Browser Worker
 *
 * frontend/copy-static-files.js builds this source for browser use.
 * The generated bundle is intentionally not tracked.
 *
 * Uses hash-wasm because browsers execute the portable WebAssembly backend.
 *
 * AUDITOR NOTE: the specId handshake prevents a cached generated worker from
 * silently deriving a different wallet after the UI updates. A loud mismatch
 * is recoverable; a plausible-looking address from stale code is not.
 */

import { argon2id } from 'hash-wasm';
import { publicErrorCode } from '../../cli/policy.ts';
import { bytesToHex, copyAndWipe } from '../../core/primitives/encoding.ts';
import { deriveShardWithParams, resolveKdfParams } from '../../core/primitives/kdf.ts';
import {
  assertBrainVaultName,
  assertBrainVaultPassphrase,
  BRAINVAULT_V1,
  BRAINVAULT_V1_SPEC_ID,
  createShardSalt,
  shardRequestFingerprint,
} from '../../core/primitives/spec.ts';

let sessionName: string | undefined;
let sessionPasswordBytes: Uint8Array | undefined;
let sessionShardCount: number | undefined;
let sessionMemoryKb: number | undefined;
let sessionAlgId: string | undefined;

function wipeSession(): void {
  sessionPasswordBytes?.fill(0);
  sessionPasswordBytes = undefined;
  sessionName = undefined;
  sessionShardCount = undefined;
  sessionMemoryKb = undefined;
  sessionAlgId = undefined;
}

// Message handler
self.onmessage = async function(e: MessageEvent) {
  const { type, data, id } = e.data;

  try {
    switch (type) {
      case 'init': {
        wipeSession();
        if (data && typeof data === 'object' && 'name' in data && 'passphrase' in data) {
          assertBrainVaultName(data.name);
          assertBrainVaultPassphrase(data.passphrase);
          const kdf = resolveKdfParams({
            algId: data.algId === undefined ? BRAINVAULT_V1.ALG_ID : data.algId,
            shardMemoryKb: data.shardMemoryKb === undefined ? BRAINVAULT_V1.SHARD_MEMORY_KB : data.shardMemoryKb,
          });
          sessionName = data.name;
          sessionPasswordBytes = new TextEncoder().encode(data.passphrase.normalize('NFKD'));
          sessionShardCount = data.shardCount;
          sessionMemoryKb = kdf.shardMemoryKb;
          sessionAlgId = kdf.algId;
        }
        self.postMessage({ type: 'ready', id, data: { specId: BRAINVAULT_V1_SPEC_ID } });
        break;
      }

      case 'wipe':
        wipeSession();
        self.postMessage({ type: 'wiped', id, data: {} });
        break;

      case 'probe': {
        const probeStart = performance.now();
        await argon2id({
          password: 'probe',
          salt: new Uint8Array(32),
          parallelism: 1,
          iterations: 1,
          memorySize: 16 * 1024, // 16MB probe
          hashLength: 32,
          outputType: 'binary',
        });
        const probeTime = performance.now() - probeStart;
        const estimatedShardTime = probeTime * 16; // Scale to 256 MiB
        self.postMessage({
          type: 'probe_result',
          id,
          data: { estimatedShardTimeMs: estimatedShardTime }
        });
        break;
      }

      case 'derive_shard': {
        const name = sessionName ?? data.name;
        const shardIndex = data.shardIndex;
        const shardCount = sessionShardCount ?? data.shardCount;
        const memorySizeKb = sessionMemoryKb ?? (data.shardMemoryKb === undefined ? BRAINVAULT_V1.SHARD_MEMORY_KB : data.shardMemoryKb);
        const effectiveAlgId = sessionAlgId ?? (data.algId === undefined ? BRAINVAULT_V1.ALG_ID : data.algId);

        const startTime = performance.now();
        const salt = await createShardSalt(name, shardIndex, shardCount, effectiveAlgId);
        let result: Uint8Array | undefined;
        try {
          if (sessionPasswordBytes !== undefined) {
            const kdf = resolveKdfParams({ algId: effectiveAlgId, shardMemoryKb: memorySizeKb });
            result = copyAndWipe(await argon2id({
              password: sessionPasswordBytes,
              salt,
              parallelism: kdf.argonParallelism,
              iterations: kdf.argonTimeCost,
              memorySize: kdf.shardMemoryKb,
              hashLength: kdf.shardOutputBytes,
              outputType: 'binary',
            }));
          } else {
            result = await deriveShardWithParams(data.passphrase, salt, {
              algId: effectiveAlgId,
              shardMemoryKb: memorySizeKb,
            });
          }
          const elapsed = performance.now() - startTime;
          self.postMessage({
            type: 'shard_complete',
            id,
            data: {
              specId: BRAINVAULT_V1_SPEC_ID,
              requestId: shardRequestFingerprint(shardIndex, shardCount, effectiveAlgId, memorySizeKb),
              shardIndex,
              resultHex: bytesToHex(result),
              elapsedMs: elapsed,
            }
          });
        } finally {
          result?.fill(0);
        }
        break;
      }

      default:
        throw new Error(`Unknown message type: ${type}`);
    }
  } catch (error) {
    self.postMessage({
      type: 'error',
      id,
      data: { message: publicErrorCode(error, 'BRAINVAULT_WORKER_FAILURE') }
    });
  }
};
