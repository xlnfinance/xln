import { toEntityId } from '../../../protocol/identity';
import type { JTx } from '../../../types/jurisdiction-runtime';
import {
  assertJBatchWithinContractLimits,
  batchOpCount,
  computeBatchHankoHash,
  encodeJBatch,
} from './';
import { keccak256 } from 'ethers';

type BatchJTx = Extract<JTx, { type: 'batch' }>;

export type SealedBatchJTx = BatchJTx & {
  data: BatchJTx['data'] & {
    hankoSignature: string;
    batchHash: string;
    encodedBatch: string;
    entityNonce: number;
  };
};

export type SealedJBatchDomain = Readonly<{
  chainId: number | bigint;
  depositoryAddress: string;
}>;

const normalizedHex = (value: string): string => value.trim().toLowerCase();

/**
 * A sealed JTx carries one payload in several redundant forms for consensus,
 * durable retry, and adapter routing. Rebind them before external submission
 * so restored or mutated state cannot make the adapter inspect different bytes
 * from the bytes authorized by Hanko.
 */
export function assertSealedJBatchBinding(jTx: BatchJTx, domain: SealedJBatchDomain): asserts jTx is SealedBatchJTx {
  const { data } = jTx;
  const { hankoSignature, batchHash, encodedBatch, entityNonce } = data;
  const missing: string[] = [];
  if (!hankoSignature) missing.push('hankoSignature');
  if (!batchHash) missing.push('batchHash');
  if (!encodedBatch) missing.push('encodedBatch');
  if (!Number.isSafeInteger(entityNonce) || Number(entityNonce) < 1) {
    missing.push('entityNonce');
  }
  if (missing.length > 0 || !hankoSignature || !batchHash || !encodedBatch || entityNonce === undefined) {
    throw new Error(`J_BATCH_SEALED_FIELD_MISSING:${jTx.entityId}:${missing.join(',')}`);
  }

  assertJBatchWithinContractLimits(data.batch, 'sealed_j_batch');

  const expectedSize = batchOpCount(data.batch);
  if (data.batchSize !== expectedSize) {
    throw new Error(`J_BATCH_SIZE_MISMATCH:${data.batchSize}:${expectedSize}`);
  }

  const expectedEncodedBatch = encodeJBatch(data.batch);
  if (normalizedHex(encodedBatch) !== normalizedHex(expectedEncodedBatch)) {
    throw new Error(
      `J_BATCH_ENCODING_MISMATCH:` +
        `storedHash=${keccak256(encodedBatch)}:` +
        `encodedHash=${keccak256(expectedEncodedBatch)}:` +
        `storedBytes=${(encodedBatch.length - 2) / 2}:` +
        `encodedBytes=${(expectedEncodedBatch.length - 2) / 2}:` +
        `ops=${batchOpCount(data.batch)}`,
    );
  }

  const expectedBatchHash = computeBatchHankoHash(
    BigInt(domain.chainId),
    domain.depositoryAddress,
    toEntityId(jTx.entityId),
    expectedEncodedBatch,
    BigInt(entityNonce),
  );
  if (normalizedHex(batchHash) !== normalizedHex(expectedBatchHash)) {
    throw new Error(`J_BATCH_HASH_MISMATCH:${batchHash}:${expectedBatchHash}`);
  }
}
