import { toEntityId } from '../protocol/identity';
import { compareStableText } from '../protocol/serialization';
import { ethers } from 'ethers';

import { computeBatchHankoHash, encodeJBatch, type JBatch } from '../jurisdiction/machine/batch';

import { encodeSignedHanko } from './codec';
import { resolveHankoBoardDelays } from './claims';
import { compactHankoForChain } from './short';
import type { HankoBoardDelays, HankoHex } from '../types/hanko';

/**
 * Chain-bound single-signer Hanko. A signer proving its own lazy entity gets
 * the 65-byte form; a numbered/registered entity keeps the full envelope.
 */
export function buildSingleSignerHanko(
  entityId: string,
  hash: string,
  privateKey: string | Uint8Array,
  options?: Readonly<{
    weight?: bigint;
    threshold?: bigint;
    boardDelays?: Partial<HankoBoardDelays>;
  }>,
): string {
  const paddedEntityId = toEntityId(entityId);
  const weight = options?.weight ?? 1n;
  const threshold = options?.threshold ?? 1n;
  if (threshold <= 0n || weight < threshold) {
    throw new Error('HANKO_SINGLE_SIGNER_THRESHOLD_UNSATISFIED');
  }
  const envelope = encodeSignedHanko({
    digest: hash,
    privateKeys: [typeof privateKey === 'string' ? ethers.getBytes(privateKey) : privateKey],
    placeholders: [],
    claims: [{
      entityId: paddedEntityId,
      entityIndexes: [0n],
      weights: [weight],
      threshold,
      ...resolveHankoBoardDelays(options?.boardDelays),
    }],
    memberSignatures: [],
  });
  return compactHankoForChain(envelope, hash);
}

/**
 * Chain-bound M-of-N board Hanko assembled from a set of local validator keys.
 * Fails closed when available signer weight is below `threshold`, matching
 * `HankoVerifier.sol` and `Account.sol` quorum semantics.
 */
export function buildBoardQuorumHanko(input: Readonly<{
  entityId: string;
  hash: string;
  validators: readonly string[];
  shares: Readonly<Record<string, bigint>>;
  threshold: bigint;
  boardDelays?: Partial<HankoBoardDelays>;
  privateKeysByAddress: ReadonlyMap<string, string | Uint8Array>;
}>): string {
  const normalizedKeys = new Map<string, Uint8Array>();
  for (const [rawAddress, rawKey] of input.privateKeysByAddress.entries()) {
    const address = rawAddress.trim().toLowerCase();
    if (normalizedKeys.has(address)) {
      throw new Error(`WATCHTOWER_DUPLICATE_SIGNER_KEY:${address}`);
    }
    const keyBytes = typeof rawKey === 'string' ? ethers.getBytes(rawKey) : rawKey;
    const derivedAddress = ethers.computeAddress(new ethers.SigningKey(keyBytes)).toLowerCase();
    if (derivedAddress !== address) {
      throw new Error(`WATCHTOWER_SIGNER_KEY_ADDRESS_MISMATCH:expected=${address}:derived=${derivedAddress}`);
    }
    normalizedKeys.set(address, keyBytes);
  }
  const normalizedShares = new Map<string, bigint>();
  for (const [rawAddress, share] of Object.entries(input.shares)) {
    const address = rawAddress.trim().toLowerCase();
    if (normalizedShares.has(address)) {
      throw new Error(`WATCHTOWER_DUPLICATE_BOARD_SHARE:${address}`);
    }
    normalizedShares.set(address, share);
  }
  const seenValidators = new Set<string>();
  const board = input.validators.map(raw => {
    const address = raw.trim().toLowerCase();
    if (seenValidators.has(address)) {
      throw new Error(`WATCHTOWER_DUPLICATE_VALIDATOR:${address}`);
    }
    seenValidators.add(address);
    const share = normalizedShares.get(address);
    if (typeof share !== 'bigint' || share <= 0n) {
      throw new Error(`WATCHTOWER_BOARD_SHARE_MISSING:${raw}`);
    }
    return { address, share };
  });
  const signing = board.filter(v => normalizedKeys.has(v.address))
    .sort((a, b) => compareStableText(a.address, b.address));
  const missing = board.filter(v => !normalizedKeys.has(v.address))
    .sort((a, b) => compareStableText(a.address, b.address));
  const signedWeight = signing.reduce((sum, v) => sum + v.share, 0n);
  if (signedWeight < input.threshold) {
    throw new Error(
      `WATCHTOWER_QUORUM_SIGNERS_INSUFFICIENT:entity=${input.entityId}:weight=${signedWeight}:threshold=${input.threshold}`,
    );
  }
  const placeholders = missing.map(
    v => ethers.zeroPadValue(v.address, 32).toLowerCase() as HankoHex,
  );
  const privateKeys = signing.map(v => {
    const key = normalizedKeys.get(v.address);
    if (!key) throw new Error(`WATCHTOWER_SIGNER_KEY_MISSING:${v.address}`);
    return key;
  });
  const signerIndexByAddress = new Map(signing.map((v, i) => [v.address, i]));
  const placeholderIndexByAddress = new Map(missing.map((v, i) => [v.address, i]));
  const entityIndexes = board.map(v => {
    const signerIdx = signerIndexByAddress.get(v.address);
    if (signerIdx !== undefined) return BigInt(placeholders.length + signerIdx);
    const placeholderIdx = placeholderIndexByAddress.get(v.address);
    if (placeholderIdx === undefined) throw new Error(`WATCHTOWER_BOARD_INDEX_MISSING:${v.address}`);
    return BigInt(placeholderIdx);
  });
  const envelope = encodeSignedHanko({
    digest: input.hash,
    privateKeys,
    placeholders,
    claims: [{
      entityId: toEntityId(input.entityId),
      entityIndexes,
      weights: board.map(v => v.share),
      threshold: input.threshold,
      ...resolveHankoBoardDelays(input.boardDelays),
    }],
    memberSignatures: [],
  });
  return compactHankoForChain(envelope, input.hash);
}

export function prepareSignedBatch(
  batch: JBatch,
  entityId: string,
  privateKey: string | Uint8Array,
  chainId: bigint,
  depositoryAddress: string,
  currentNonce: bigint,
  options?: Readonly<{
    weight?: bigint;
    threshold?: bigint;
    boardDelays?: Partial<HankoBoardDelays>;
  }>,
): {
  encodedBatch: string;
  hankoData: string;
  nextNonce: bigint;
  batchHash: string;
} {
  const encodedBatch = encodeJBatch(batch);
  const nextNonce = currentNonce + 1n;
  const paddedEntityId = toEntityId(entityId);
  const batchHash = computeBatchHankoHash(chainId, depositoryAddress, paddedEntityId, encodedBatch, nextNonce);
  const hankoData = buildSingleSignerHanko(paddedEntityId, batchHash, privateKey, options);
  return { encodedBatch, hankoData, nextNonce, batchHash };
}
