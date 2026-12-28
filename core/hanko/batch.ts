import { toEntityId } from '../protocol/identity';
import { ethers } from 'ethers';

import { computeBatchHankoHash, encodeJBatch, type JBatch } from '../jurisdiction/machine/batch';

import { encodeSignedHanko, signHankoDigest } from './codec';
import { encodeBoardHanko, resolveHankoBoardDelays } from './claims';
import { compactHankoForChain } from './short';
import type { HankoBoardDelays } from '../types/hanko';

type SingleSignerBoard = Readonly<{
  weight?: bigint;
  threshold?: bigint;
  boardDelays?: Partial<HankoBoardDelays>;
}>;

/**
 * Chain-bound single-signer Hanko. A signer proving its own lazy entity gets
 * the 65-byte form; a numbered/registered entity keeps the full envelope.
 */
export function buildSingleSignerHanko(
  entityId: string,
  hash: string,
  privateKey: string | Uint8Array,
  options?: SingleSignerBoard,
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
  const signedWeight = board.reduce((sum, v) => normalizedKeys.has(v.address) ? sum + v.share : sum, 0n);
  if (signedWeight < input.threshold) {
    throw new Error(
      `WATCHTOWER_QUORUM_SIGNERS_INSUFFICIENT:entity=${input.entityId}:weight=${signedWeight}:threshold=${input.threshold}`,
    );
  }
  const envelope = encodeBoardHanko({
    entityId: toEntityId(input.entityId),
    threshold: input.threshold,
    delays: input.boardDelays,
    members: board.map(({ address, share }) => {
      const key = normalizedKeys.get(address);
      return { address, share, signature: key && signHankoDigest(input.hash, key) };
    }),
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
  options?: SingleSignerBoard,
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
