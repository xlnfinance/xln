/**
 * Hanko signing integration for consensus layer
 * Bridges between account-consensus and hanko.ts library
 */

import { hexToBytes } from '../support/bytes/hex-bytes';
import { countOp } from '../support/performance/op-counters';
import type { ConsensusConfig, EntityState, JurisdictionConfig } from '../entity/types';
import type { EntityRuntimeContext } from '../entity/runtime-context';
import type { HankoBoardDelays, HankoEnvelope, HankoString } from '../types/hanko';
import type { CertifiedBoardRecord } from '../types/entity-board-registry';
import { ethers } from 'ethers';
import { cachedChecksumAddress, toLowerAddressOrNull } from '../protocol/crypto/address-cache';
import { encodeBoard, hashBoard } from '../entity/factory';
import {
  getSignerAddress,
  recoverAddressFromDigestSignature,
  signAccountFrame,
} from '../account/crypto';
import { compareStableText } from '../protocol/serialization';
import { haltRuntimeFailure } from '../protocol/errors/failure-taxonomy';
import { toUnixMs, unixMsToUnixSFloor } from '../protocol/units';
import {
  type CertifiedBoardNodeContext,
  getCertifiedBoardNodeStore,
  resolveObserverCertifiedBoardRecord,
  resolveStackCertifiedRegisteredBoardRecord,
  resolveSigningCertifiedBoardHash,
} from '../jurisdiction/machine/board-registry';
import {
  decodeHankoEnvelope,
  encodeHankoEnvelope,
  HankoValidationError,
  invalidHanko,
  packHankoSignatures,
  recoverHankoSignatures,
} from './codec';
import {
  hashHankoBoardClaim,
  resolveHankoBoardDelays,
  verifyCanonicalHanko,
} from './claims';

class CertifiedBoardAuthorityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CertifiedBoardAuthorityError';
  }
}

/**
 * A signing digest is produced by this Runtime, not supplied by a peer.
 * Keep invariant failures as plain Errors so failure classification halts the
 * faulty local process instead of misreporting its own bad digest as a remote
 * protocol rejection.
 */
const requireLocalSigningDigest = (hash: string): Uint8Array => {
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) {
    throw new Error(`LOCAL_SIGNING_DIGEST_INVALID:${hash}`);
  }
  return ethers.getBytes(hash);
};

// Browser-compatible Buffer helpers - ALWAYS use manual hex parsing (Node Buffer.from can be broken in some envs)
const bufferFrom = (data: string | Uint8Array | number[], encoding?: BufferEncoding): Buffer => {
  // ALWAYS use manual parsing for hex to avoid browser Buffer bugs
  if (typeof data === 'string' && encoding === 'hex') {
    const cleaned = data.replace(/^0x/, '');
    const bytes = Uint8Array.from(cleaned.match(/.{1,2}/g)?.map(byte => parseInt(byte, 16)) || []);
    return bytes as Buffer;
  }

  // For other encodings, use Buffer if available
  if (typeof Buffer !== 'undefined' && Buffer.from) {
    if (typeof data === 'string') return Buffer.from(data, encoding);
    return Buffer.from(data);
  }

  // Browser decoding path for non-hex input.
  if (typeof data === 'string') {
    return new TextEncoder().encode(data) as Buffer;
  }
  return new Uint8Array(data) as Buffer;
};

const normalizeAddress = (value: string): string | null => toLowerAddressOrNull(value);

const publicKeyToAddress = (value: string): string | null => {
  const hex = value.startsWith('0x') ? value : `0x${value}`;
  if (hex.length === 42) {
    return normalizeAddress(hex);
  }
  if (hex.length === 130 || hex.length === 132) {
    try {
      return ethers.computeAddress(hex).toLowerCase();
    } catch {
      return null;
    }
  }
  return null;
};

export async function inspectHankoForHash(
  hankoBytes: HankoString,
  hash: string,
): Promise<{
  placeholders: string[];
  recoveredAddresses: string[];
  claims: Array<{
    entityId: string;
    entityIndexes: bigint[];
    weights: bigint[];
    threshold: bigint;
    boardChangeDelay: bigint;
    controlChangeDelay: bigint;
    dividendChangeDelay: bigint;
    boardEntityIds: string[];
    reconstructedBoardHash: string;
  }>;
}> {
  countOp('hanko.inspectHankoForHash');
  const hanko = decodeHankoEnvelope(hankoBytes);
  const recovered = recoverHankoSignatures(hash, hanko.packedSignatures);
  const recoveredAddresses = recovered.map((signature) =>
    cachedChecksumAddress(`0x${signature.signerEntityId.slice(-40)}`));
  const entityIds = [
    ...hanko.placeholders,
    ...recovered.map((signature) => signature.signerEntityId),
    ...hanko.claims.map((claim) => claim.entityId),
  ];

  const claims = hanko.claims.map((claim, claimIndex) => {
    const boardEntityIds = claim.entityIndexes.map((index, memberIndex) => {
      const targetEntityId = entityIds[Number(index)];
      if (index > BigInt(Number.MAX_SAFE_INTEGER) || !targetEntityId) {
        throw new Error(`HANKO_ENTITY_INDEX_OOB:${claimIndex}:${memberIndex}`);
      }
      return targetEntityId;
    });
    const delays = resolveHankoBoardDelays(claim);
    return {
      entityId: claim.entityId,
      entityIndexes: [...claim.entityIndexes],
      weights: [...claim.weights],
      threshold: claim.threshold,
      ...delays,
      boardEntityIds,
      reconstructedBoardHash: hashHankoBoardClaim({
        entityId: claim.entityId,
        threshold: claim.threshold,
        members: boardEntityIds.map((entityId, index) => {
          const weight = claim.weights[index];
          if (weight === undefined) {
            throw new Error(`HANKO_CLAIM_WEIGHT_MISSING:${claimIndex}:${index}`);
          }
          return { entityId, weight };
        }),
        delays,
      }),
    };
  });

  return {
    placeholders: [...hanko.placeholders],
    recoveredAddresses,
    claims,
  };
}

type SingleSignerBoardShape = Readonly<{ weight: bigint; threshold: bigint }>;

// One ABI board encode + keccak per proposal for the same signer was pure
// repetition on a Hub; the single-signer board hash is a function of the
// address and its configured weight/threshold.
const singleSignerBoardHashMemo = new Map<string, string>();
const singleSignerBoardHashFor = (signerAddress: string, shape: SingleSignerBoardShape): string => {
  const memoKey = `${signerAddress}:${shape.weight}:${shape.threshold}`;
  const cached = singleSignerBoardHashMemo.get(memoKey);
  if (cached !== undefined) return cached;
  const hash = hashBoard(encodeBoard({
    mode: 'proposer-based',
    threshold: shape.threshold,
    validators: [signerAddress],
    shares: { [signerAddress]: shape.weight },
  })).toLowerCase();
  if (singleSignerBoardHashMemo.size >= 4_096) singleSignerBoardHashMemo.clear();
  singleSignerBoardHashMemo.set(memoKey, hash);
  return hash;
};

const configuredSingleSignerShape = (
  env: EntityRuntimeContext,
  entityId: string,
  signerAddress: string,
  config: ConsensusConfig,
): SingleSignerBoardShape => {
  const validator = config.validators.length === 1 ? config.validators[0] ?? null : null;
  const address = validator === null
    ? null
    : publicKeyToAddress(validator) ?? normalizeAddress(getSignerAddress(env, validator) ?? '');
  const weight = validator === null
    ? undefined
    : buildCanonicalShareMap(config.shares).get(canonicalSignerKey(validator));
  if (address !== signerAddress.toLowerCase() || weight === undefined) {
    throw new Error(`SINGLE_SIGNER_HANKO_SIGNER_OUTSIDE_BOARD: entityId=${entityId} signer=${signerAddress}`);
  }
  return { weight, threshold: config.threshold };
};

/**
 * Board shape of the one validator signing for `entityId`.
 *
 * Signer: this Runtime's key `signerAddress`. Authority: the Entity's own
 * config (candidate state, else every hosted replica). `isSingleSignerBoard`
 * admits any `{signer: w, threshold: t}` with w >= t, and a lazy id hashes
 * exactly that board. A hardcoded 1/1 claim for a formed `{A:2,t:2}` Entity
 * reconstructed a foreign board, missed the lazy self-proof and demanded
 * certified-registry membership a lazy id never has
 * (CERTIFIED_BOARD_SIGNING_MEMBERSHIP_MISSING halted the Runtime). Rust signs
 * the same configured shape (`SigningIdentity` weight/threshold). A key that
 * no hosted config names proves only its own 1/1 lazy board; the caller's
 * binding check still rejects every other id.
 */
const resolveSingleSignerBoardShape = (
  env: EntityRuntimeContext,
  entityId: string,
  signerAddress: string,
  authorityState?: EntityState,
): SingleSignerBoardShape => {
  const normalizedEntityId = entityId.toLowerCase();
  const configs = authorityState
    ? [authorityState.config]
    : [...env.state.eReplicas.values()]
        .filter((replica) => replica.state.entityId.toLowerCase() === normalizedEntityId)
        .map((replica) => replica.state.config);
  if (configs.length === 0) return { weight: 1n, threshold: 1n };
  const [shape, ...others] = configs.map((config) =>
    configuredSingleSignerShape(env, entityId, signerAddress, config));
  if (!shape) throw new Error(`SINGLE_SIGNER_HANKO_CONFIG_MISSING:${entityId}`);
  if (others.some((other) => other.weight !== shape.weight || other.threshold !== shape.threshold)) {
    throw new Error(`SINGLE_SIGNER_HANKO_REPLICA_DIVERGENCE: entityId=${entityId}`);
  }
  return shape;
};

/**
 * Sign hashes on behalf of an entity using one validator's key
 *
 * Works for any entity (single or multi-signer). The signer must be
 * a member of entity's board.validators[]. Verification checks this.
 *
 * For multi-signer quorum, call buildQuorumHanko with the committed votes.
 */
const resolveSingleSignerHankoClaim = (
  env: EntityRuntimeContext,
  entityId: string,
  signerId: string,
  authorityState?: EntityState,
): HankoEnvelope['claims'][number] => {
  if (env?.runtimeSeed === undefined || env?.runtimeSeed === null) {
    throw new Error(`CRYPTO_DETERMINISM_VIOLATION: signEntityHashes called without env.runtimeSeed for entity ${entityId.slice(-4)}`);
  }
  const signerAddress = getSignerAddress(env, signerId);
  if (!signerAddress) {
    throw new Error(`HANKO_SIGNER_ADDRESS_MISSING: entityId=${entityId} signerId=${signerId}`);
  }
  const shape = resolveSingleSignerBoardShape(env, entityId, signerAddress, authorityState);
  const singleSignerBoardHash = singleSignerBoardHashFor(signerAddress, shape);
  const normalizedEntityId = encodeQuorumEntityId(entityId);
  // This board hash is both the authority check and the exact lazy Entity
  // reconstruction. Rebuilding the same ABI board a second time was pure
  // duplicate hashing; registered Entities instead bind it to certified J-state.
  if (singleSignerBoardHash !== normalizedEntityId) {
    const certifiedBoardHash = resolveSigningCertifiedBoardHash(
      env,
      entityId,
      authorityState?.config.jurisdiction,
      authorityState,
    );
    if (!certifiedBoardHash) {
      throw new Error(`REGISTERED_HANKO_BOARD_UNAVAILABLE: entityId=${entityId}`);
    }
    if (singleSignerBoardHash !== certifiedBoardHash) {
      throw new Error(
        `REGISTERED_HANKO_BOARD_MISMATCH: entityId=${entityId} ` +
        `certified=${certifiedBoardHash} supplied=${singleSignerBoardHash}`,
      );
    }
  }
  return {
    entityId: normalizedEntityId as `0x${string}`,
    entityIndexes: [0n],
    weights: [shape.weight],
    threshold: shape.threshold,
    ...resolveHankoBoardDelays(),
  };
};

const toHankoSignature = (signatureHex: string): Uint8Array => {
  if (!/^0x[0-9a-fA-F]{130}$/.test(signatureHex)) {
    throw new Error('LOCAL_HANKO_SIGNATURE_INVALID');
  }
  const signature = hexToBytes(signatureHex);
  const recovery = signature[64];
  if (recovery !== 0 && recovery !== 1) {
    throw new Error(`LOCAL_HANKO_RECOVERY_INVALID:${String(recovery)}`);
  }
  signature[64] = 27 + recovery;
  return signature;
};

/**
 * Encode single-signer Hankos from the exact raw manifest signatures already
 * produced for `collectedSigs`. Signing the same digest again created no new
 * authority: both witnesses use the same key and deterministic ECDSA bytes.
 */
export function encodeSingleSignerEntityHankos(
  env: EntityRuntimeContext,
  entityId: string,
  signerId: string,
  signatures: readonly string[],
  authorityState?: EntityState,
): HankoString[] {
  const claim = resolveSingleSignerHankoClaim(env, entityId, signerId, authorityState);
  return signatures.map(signature => encodeHankoEnvelope({
    placeholders: [],
    packedSignatures: packHankoSignatures([toHankoSignature(signature)]),
    claims: [claim],
    memberSignatures: [],
  }));
}

export async function signEntityHashes(
  env: EntityRuntimeContext,
  entityId: string,
  signerId: string,
  hashes: string[],
  authorityState?: EntityState,
): Promise<HankoString[]> {
  const signatures = hashes.map(hash => {
    requireLocalSigningDigest(hash);
    return signAccountFrame(env, signerId, hash);
  });
  return encodeSingleSignerEntityHankos(
    env,
    entityId,
    signerId,
    signatures,
    authorityState,
  );
}

type QuorumConfig = {
  threshold: bigint;
  validators: string[];
  shares: Record<string, bigint>;
  jurisdiction?: ConsensusConfig['jurisdiction'];
  boardDelays?: Partial<HankoBoardDelays>;
};

type QuorumValidator = {
  signerId: string;
  signerKey: string;
  address: string;
  share: bigint;
};

const canonicalSignerKey = (signerId: string): string => {
  if (typeof signerId !== 'string' || signerId.trim().length === 0) {
    throw new Error('BUILD_QUORUM_HANKO_INVALID_SIGNER_ID');
  }
  return signerId.trim().toLowerCase();
};

const buildCanonicalShareMap = (shares: Record<string, bigint>): Map<string, bigint> => {
  const result = new Map<string, bigint>();
  for (const [signerId, share] of Object.entries(shares)) {
    const signerKey = canonicalSignerKey(signerId);
    if (result.has(signerKey)) {
      throw new Error(`BUILD_QUORUM_HANKO_DUPLICATE_SHARE: signerId=${signerId}`);
    }
    if (typeof share !== 'bigint' || share <= 0n) {
      throw new Error(`BUILD_QUORUM_HANKO_INVALID_SHARE: signerId=${signerId}`);
    }
    result.set(signerKey, share);
  }
  return result;
};

const assertExactBoardShares = (signerKeys: Set<string>, shares: Map<string, bigint>): void => {
  for (const signerKey of signerKeys) {
    if (!shares.has(signerKey)) {
      throw new Error(`BUILD_QUORUM_HANKO_MISSING_SHARE: signerId=${signerKey}`);
    }
  }
  for (const shareKey of shares.keys()) {
    if (!signerKeys.has(shareKey)) {
      throw new Error(`BUILD_QUORUM_HANKO_UNKNOWN_SHARE: signerId=${shareKey}`);
    }
  }
};

const resolveQuorumBoard = (
  env: EntityRuntimeContext,
  config: QuorumConfig,
  getSignerAddress: (env: EntityRuntimeContext, signerId: string) => string | null,
): QuorumValidator[] => {
  if (typeof config.threshold !== 'bigint' || config.threshold <= 0n) {
    throw new Error('BUILD_QUORUM_HANKO_INVALID_THRESHOLD');
  }
  if (!Array.isArray(config.validators) || config.validators.length === 0) {
    throw new Error('BUILD_QUORUM_HANKO_EMPTY_BOARD');
  }
  const shares = buildCanonicalShareMap(config.shares);
  const signerKeys = new Set<string>();
  const validatorIds = config.validators.map((signerId) => {
    const signerKey = canonicalSignerKey(signerId);
    if (signerKeys.has(signerKey)) {
      throw new Error(`BUILD_QUORUM_HANKO_DUPLICATE_VALIDATOR: signerId=${signerId}`);
    }
    signerKeys.add(signerKey);
    return { signerId, signerKey };
  });
  assertExactBoardShares(signerKeys, shares);
  const addresses = new Set<string>();
  return validatorIds.map(({ signerId, signerKey }) => {
    const address = publicKeyToAddress(signerId) ?? normalizeAddress(getSignerAddress(env, signerId) ?? '');
    if (!address) {
      throw new Error(`BUILD_QUORUM_HANKO_PLACEHOLDER_ADDRESS_MISSING: signerId=${signerId}`);
    }
    if (addresses.has(address)) {
      throw new Error(`BUILD_QUORUM_HANKO_DUPLICATE_VALIDATOR_ADDRESS: address=${address}`);
    }
    addresses.add(address);
    const share = shares.get(signerKey);
    if (share === undefined) {
      throw new Error(`BUILD_QUORUM_HANKO_SHARE_MISSING: signerId=${signerId}`);
    }
    return { signerId, signerKey, address, share };
  });
};

const canonicalBoardHash = (
  validators: QuorumValidator[],
  threshold: bigint,
  delayInput?: Partial<HankoBoardDelays>,
): string => hashHankoBoardClaim({
  entityId: ethers.ZeroHash as `0x${string}`,
  threshold,
  members: validators.map((validator) => ({
    entityId: ethers.zeroPadValue(validator.address, 32).toLowerCase() as `0x${string}`,
    weight: validator.share,
  })),
  delays: resolveHankoBoardDelays(delayInput),
});

/** Canonical board committed by this config using only this runtime's key store. */
export async function getEntityConfigBoardHash(
  env: EntityRuntimeContext,
  config: QuorumConfig,
): Promise<string> {
  const { getSignerAddress } = await import('../account/crypto');
  return canonicalBoardHash(
    resolveQuorumBoard(env, config, getSignerAddress),
    config.threshold,
    config.boardDelays,
  );
}

const assertQuorumBoardBinding = (
  env: EntityRuntimeContext,
  entityId: string,
  config: QuorumConfig,
  validators: QuorumValidator[],
  authorityState?: EntityState,
): void => {
  const suppliedBoardHash = canonicalBoardHash(validators, config.threshold, config.boardDelays);
  if (suppliedBoardHash === encodeQuorumEntityId(entityId)) {
    return;
  }
  const jurisdiction = config.jurisdiction;
  if (!jurisdiction) {
    throw new Error(`BUILD_QUORUM_HANKO_BOARD_UNAVAILABLE: entityId=${entityId}`);
  }
  const authoritativeBoardHash = resolveSigningCertifiedBoardHash(
    env,
    entityId,
    jurisdiction,
    authorityState,
  );
  if (!authoritativeBoardHash) {
    throw new Error(`BUILD_QUORUM_HANKO_BOARD_UNAVAILABLE: entityId=${entityId}`);
  }
  if (suppliedBoardHash !== authoritativeBoardHash) {
    throw new Error(
      `BUILD_QUORUM_HANKO_BOARD_MISMATCH: entityId=${entityId} ` +
        `authoritative=${authoritativeBoardHash} supplied=${suppliedBoardHash}`,
    );
  }
};

const parseQuorumDigest = (hash: string): Buffer => {
  if (!/^0x[0-9a-f]{64}$/i.test(hash)) {
    throw new Error(`BUILD_QUORUM_HANKO_INVALID_DIGEST: hash=${hash}`);
  }
  return bufferFrom(hash.slice(2), 'hex');
};

const parseQuorumSignature = (
  digest: Buffer,
  validator: QuorumValidator,
  signature: string,
): Buffer => {
  if (!/^0x[0-9a-f]{130}$/i.test(signature)) {
    throw new Error(`BUILD_QUORUM_HANKO_INVALID_SIGNATURE_LENGTH: signerId=${validator.signerId}`);
  }
  const bytes = bufferFrom(signature.slice(2), 'hex');
  const recovery = bytes[64];
  // Precommit signatures have one wire representation: signAccountFrame emits
  // recovery 0/1. Accepting 27/28 here would give the same vote two byte-level
  // encodings; only the Hanko packer below converts the canonical vote to 27/28.
  if (recovery !== 0 && recovery !== 1) {
    throw new Error(`BUILD_QUORUM_HANKO_NON_CANONICAL_RECOVERY: signerId=${validator.signerId}`);
  }
  const s = BigInt(`0x${signature.slice(66, 130)}`);
  const secp256k1HalfOrder = BigInt('0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0');
  if (s === 0n || s > secp256k1HalfOrder) {
    throw new Error(`BUILD_QUORUM_HANKO_NON_CANONICAL_SIGNATURE: signerId=${validator.signerId}`);
  }
  const recovered = recoverAddressFromDigestSignature(digest, bytes.slice(0, 64), recovery);
  if (!recovered || recovered !== validator.address) {
    throw new Error(
      `BUILD_QUORUM_HANKO_SIGNER_MISMATCH: signerId=${validator.signerId} ` +
        `expected=${validator.address} recovered=${recovered ?? 'null'}`,
    );
  }
  const packed = bufferFrom(bytes);
  packed[64] = 27 + recovery;
  return packed;
};

const encodeQuorumEntityId = (entityId: string): string => {
  const normalized = entityId.trim();
  if (!/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(normalized)) {
    throw new Error(`BUILD_QUORUM_HANKO_INVALID_ENTITY_ID: entityId=${entityId}`);
  }
  try {
    return ethers.toBeHex(BigInt(normalized), 32).toLowerCase();
  } catch {
    throw new Error(`BUILD_QUORUM_HANKO_INVALID_ENTITY_ID: entityId=${entityId}`);
  }
};

/**
 * Build quorum hanko from multiple validator EOA signatures
 *
 * Called after entity consensus threshold is reached.
 * Combines signatures from multiple validators into single hanko.
 * Supports M-of-N: creates placeholders for board members who didn't sign.
 *
 * @param env - Runtime environment
 * @param entityId - Entity that is signing
 * @param hash - Hash that was signed
 * @param signatures - Array of {signerId, signature} from validators
 * @param config - Entity consensus config (for threshold/weights)
 */
export async function buildQuorumHanko(
  env: EntityRuntimeContext,
  entityId: string,
  hash: string,
  signatures: Array<{ signerId: string; signature: string }>,
  config: QuorumConfig,
  authorityState?: EntityState,
): Promise<HankoString> {
  countOp('hanko.buildQuorumHanko');
  const { getSignerAddress } = await import('../account/crypto');
  const digest = parseQuorumDigest(hash);
  const validators = resolveQuorumBoard(env, config, getSignerAddress);
  const validatorsByKey = new Map(validators.map((validator) => [validator.signerKey, validator]));
  const signaturesByKey = new Map<string, Buffer>();
  for (const entry of signatures) {
    const signerKey = canonicalSignerKey(entry.signerId);
    if (signaturesByKey.has(signerKey)) {
      throw new Error(`BUILD_QUORUM_HANKO_DUPLICATE_SIGNATURE: signerId=${entry.signerId}`);
    }
    const validator = validatorsByKey.get(signerKey);
    if (!validator) {
      throw new Error(`BUILD_QUORUM_HANKO_UNKNOWN_SIGNER: signerId=${entry.signerId}`);
    }
    signaturesByKey.set(signerKey, parseQuorumSignature(digest, validator, entry.signature));
  }
  const signedPower = validators.reduce(
    (power, validator) => power + (signaturesByKey.has(validator.signerKey) ? validator.share : 0n),
    0n,
  );
  if (signedPower < config.threshold) {
    throw new Error(`BUILD_QUORUM_HANKO_INSUFFICIENT_QUORUM: power=${signedPower} threshold=${config.threshold}`);
  }
  assertQuorumBoardBinding(env, entityId, config, validators, authorityState);

  const byAddress = (left: QuorumValidator, right: QuorumValidator) =>
    compareStableText(left.address, right.address);
  const signingValidators = validators.filter((validator) => signaturesByKey.has(validator.signerKey)).sort(byAddress);
  const nonSigningValidators = validators.filter((validator) => !signaturesByKey.has(validator.signerKey)).sort(byAddress);
  const placeholders = nonSigningValidators.map((validator) => ethers.zeroPadValue(validator.address, 32).toLowerCase() as `0x${string}`);
  const sigBuffers = signingValidators.map((validator) => {
    const signature = signaturesByKey.get(validator.signerKey);
    if (!signature) {
      throw new Error(`BUILD_QUORUM_HANKO_SIGNATURE_MISSING: signerKey=${validator.signerKey}`);
    }
    return signature;
  });
  const packedSignatures = packHankoSignatures(sigBuffers);
  const signerIndexes = new Map(signingValidators.map((validator, index) => [validator.signerKey, index]));
  const placeholderIndexes = new Map(nonSigningValidators.map((validator, index) => [validator.signerKey, index]));
  const entityIndexes = validators.map((validator) => {
    const signerIndex = signerIndexes.get(validator.signerKey);
    if (signerIndex !== undefined) return placeholders.length + signerIndex;
    const placeholderIndex = placeholderIndexes.get(validator.signerKey);
    if (placeholderIndex === undefined) {
      throw new Error(`BUILD_QUORUM_HANKO_INDEX_MISSING: signerKey=${validator.signerKey}`);
    }
    return placeholderIndex;
  });
  return encodeHankoEnvelope({
    placeholders,
    packedSignatures,
    claims: [{
      entityId: encodeQuorumEntityId(entityId) as `0x${string}`,
      entityIndexes: entityIndexes.map((value) => BigInt(value)),
      weights: validators.map((validator) => validator.share),
      threshold: config.threshold,
      ...resolveHankoBoardDelays(config.boardDelays),
    }],
    memberSignatures: [],
  });
}

/** Validators call this after replay and before producing any precommit. */
export async function assertEntityConfigBoardAuthority(
  env: EntityRuntimeContext,
  entityId: string,
  config: QuorumConfig,
  authorityState: EntityState,
): Promise<void> {
  const { getSignerAddress } = await import('../account/crypto');
  const validators = resolveQuorumBoard(env, config, getSignerAddress);
  assertQuorumBoardBinding(env, entityId, config, validators, authorityState);
}

/**
 * Verify hanko signature for single hash with STRICT board validation
 * Returns entityId if valid, null if invalid
 *
 * @param hankoBytes - ABI-encoded HankoBytes
 * @param hash - Hash that was signed
 * @param expectedEntityId - REQUIRED: Entity that MUST have signed
 * @param env - Runtime access to immutable certified-board nodes
 * @param authority - Consensus callers bind an exact observer State/root;
 * profile/gossip discovery names the jurisdiction instead.
 */
const isPreviousBoardGraceAllowed = (
  record: Readonly<Pick<CertifiedBoardRecord, 'previousBoardHash' | 'previousBoardValidUntil' | 'previousBoardHash2' | 'previousBoardValidUntil2'>>,
  reconstructedBoardHash: string,
  entityTimestampSeconds: number | null,
  allowPreviousBoard: boolean | undefined,
): boolean =>
  allowPreviousBoard !== false &&
  entityTimestampSeconds !== null &&
  (
    (
      record.previousBoardHash !== ethers.ZeroHash &&
      reconstructedBoardHash === record.previousBoardHash &&
      entityTimestampSeconds < record.previousBoardValidUntil
    ) ||
    (
      record.previousBoardHash2 !== ethers.ZeroHash &&
      reconstructedBoardHash === record.previousBoardHash2 &&
      entityTimestampSeconds < record.previousBoardValidUntil2
    )
  );

export type HankoVerificationContext = CertifiedBoardNodeContext & {
  state?: EntityRuntimeContext['state'] | undefined;
};

export function verifyHankoForHashSync(
  hankoBytes: HankoString,
  hash: string,
  expectedEntityId: string,
  env?: HankoVerificationContext,
  authority?: {
    registeredBoardHash?: string;
    allowPreviousBoard?: boolean;
    /** Exact Entity-certified registry root for consensus verification. */
    observerState?: EntityState;
    /** Explicit jurisdiction scope for registered nested-Entity lookups outside observerState. */
    jurisdiction?: Pick<JurisdictionConfig, 'chainId' | 'depositoryAddress' | 'entityRegistryAddress'>;
    /** Compact record resolved from that exact root before isolate dispatch. */
    certifiedBoardRecord?: Readonly<Pick<
      CertifiedBoardRecord,
      | 'entityId'
      | 'boardHash'
      | 'previousBoardHash'
      | 'previousBoardValidUntil'
      | 'previousBoardHash2'
      | 'previousBoardValidUntil2'
      | 'boardEpoch'
    >>;
    /** Additional certified board records (e.g. nested registered Hanko entities) resolved before isolate dispatch. */
    certifiedBoardRecords?: ReadonlyMap<string, Readonly<Pick<
      CertifiedBoardRecord,
      | 'entityId'
      | 'boardHash'
      | 'previousBoardHash'
      | 'previousBoardValidUntil'
      | 'previousBoardHash2'
      | 'previousBoardValidUntil2'
      | 'boardEpoch'
    >>>;
    /** Parent Entity clock paired with `certifiedBoardRecord`. */
    observerTimestamp?: number;
  },
): { valid: boolean; entityId: string | null; usedPreviousBoard?: boolean } {
  countOp('hanko.verifyHankoForHash');
  try {
    const expectedTarget = encodeQuorumEntityId(expectedEntityId);
    const certifiedRegisteredBoardHash = authority?.registeredBoardHash?.trim().toLowerCase() || null;
    const resolveAuthorityRecord = (entityId: string) => {
      const normalized = entityId.toLowerCase();
      const dispatched = authority?.certifiedBoardRecord;
      if (dispatched && dispatched.entityId.toLowerCase() === normalized) {
        return dispatched;
      }
      const dispatchedNested = authority?.certifiedBoardRecords?.get(normalized);
      if (dispatchedNested) {
        return dispatchedNested;
      }
      if (!env) return null;
      if (authority?.observerState) {
        return resolveObserverCertifiedBoardRecord(
          authority.observerState,
          getCertifiedBoardNodeStore(env),
          entityId,
        );
      }
      // Fail closed without a stack: the same number is another company on another network.
      const stackState = env.state;
      return authority?.jurisdiction && stackState
        ? resolveStackCertifiedRegisteredBoardRecord(
            { infrastructure: env.infrastructure, state: stackState },
            entityId,
            authority.jurisdiction,
          )
        : null;
    };
    if (certifiedRegisteredBoardHash && (env || authority?.certifiedBoardRecord)) {
      const record = resolveAuthorityRecord(expectedEntityId);
      if (!record || record.boardHash !== certifiedRegisteredBoardHash) {
        throw new CertifiedBoardAuthorityError(
          `CERTIFIED_BOARD_AUTHORITY_CURRENT_MISMATCH:${expectedEntityId}:` +
          `expected=${certifiedRegisteredBoardHash}:received=${record?.boardHash ?? 'missing'}`,
        );
      }
    }
    const entityTimestampSeconds: number | null = authority?.observerState
      ? unixMsToUnixSFloor(toUnixMs(authority.observerState.timestamp))
      : authority?.observerTimestamp !== undefined
        ? unixMsToUnixSFloor(toUnixMs(authority.observerTimestamp))
      : env?.state
        ? unixMsToUnixSFloor(toUnixMs(env.state.timestamp))
        : null;
    let usedPreviousBoard = false;
    const verified = verifyCanonicalHanko({
      hanko: hankoBytes,
      digest: hash,
      expectedTargetEntityId: expectedTarget,
      validateBoardAuthority: (entityId, reconstructedBoardHash) => {
      const record = resolveAuthorityRecord(entityId);
      if (!record) return false;
      if (entityId === expectedTarget && certifiedRegisteredBoardHash && record.boardHash !== certifiedRegisteredBoardHash) {
        throw new CertifiedBoardAuthorityError(
          `CERTIFIED_BOARD_AUTHORITY_CURRENT_MISMATCH:${entityId}:` +
          `expected=${certifiedRegisteredBoardHash}:received=${record.boardHash}`,
        );
      }
      if (reconstructedBoardHash === record.boardHash) return true;
      // Previous-board grace defaults ON to mirror Account.sol:1063, where it
      // exists so that rotating a board cannot repudiate the evidence a
      // counterparty already holds - see the trade-off recorded there.
      //
      // Callers on a *fresh money* path must opt out with
      // `allowPreviousBoard: false`, because the jurisdiction verifies those
      // with verifyCurrentHankoSignature (cooperative settlement at
      // Account.sol:894, C2R at Account.sol:790). Accepting a retired board
      // here would commit a bilateral state the chain then rejects, leaving the
      // channel ahead of settled truth. Historical evidence — dispute proofs
      // and already-issued Account ACK certificates — keeps the grace.
      const allowedPrevious = isPreviousBoardGraceAllowed(
        record,
        reconstructedBoardHash,
        entityTimestampSeconds,
        authority?.allowPreviousBoard,
      );
      if (allowedPrevious) usedPreviousBoard = true;
      return allowedPrevious;
      },
    });
    return {
      valid: true,
      entityId: verified.targetEntityId,
      ...(usedPreviousBoard ? { usedPreviousBoard: true } : {}),
    };
  } catch (error) {
    if (error instanceof CertifiedBoardAuthorityError) {
      throw error;
    }
    if (error instanceof HankoValidationError) {
      return { valid: false, entityId: null };
    }
    // Malformed peer Hanko is an expected authentication rejection above.
    // Resolver/storage/programming failures are local invariant faults: hiding
    // them as a bad signature would let validators continue from divergent
    // authority state and make the same consensus input non-deterministic.
    throw haltRuntimeFailure(
      'HANKO_VERIFICATION_INTERNAL',
      error instanceof Error ? error.message : String(error),
      error,
    );
  }
}

export async function verifyHankoForHash(
  hankoBytes: HankoString,
  hash: string,
  expectedEntityId: string,
  env?: HankoVerificationContext,
  authority?: Parameters<typeof verifyHankoForHashSync>[4],
): Promise<{ valid: boolean; entityId: string | null; usedPreviousBoard?: boolean }> {
  return verifyHankoForHashSync(hankoBytes, hash, expectedEntityId, env, authority);
}

/** Non-throwing peer Hanko check for ancestor transport replay admission. */
export function isValidPeerHankoForHashSync(
  hankoBytes: HankoString,
  hash: string,
  expectedEntityId: string,
  env?: EntityRuntimeContext,
  observerState?: EntityState,
): boolean {
  if (typeof hankoBytes !== 'string' || hankoBytes.length === 0 || !ethers.isHexString(hash, 32)) return false;
  try {
    const verified = verifyHankoForHashSync(hankoBytes, hash, expectedEntityId, env, {
      ...(observerState ? { observerState } : {}),
      ...(observerState?.config?.jurisdiction ? { jurisdiction: observerState.config.jurisdiction } : {}),
      allowPreviousBoard: true,
    });
    return verified.valid && verified.entityId?.toLowerCase() === expectedEntityId.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * Recover the default proposer encoded by an already-verified Hanko board.
 * Board member zero is always an EOA by the canonical Hanko verifier, so this
 * route is deterministic from durable bilateral evidence and never needs
 * gossip or another Runtime's live replica set.
 */
export async function resolveHankoDefaultProposerSignerId(
  hankoBytes: HankoString,
  hash: string,
  expectedEntityId: string,
  env?: EntityRuntimeContext,
  authority?: {
    registeredBoardHash?: string;
    allowPreviousBoard?: boolean;
    observerState?: EntityState;
    jurisdiction?: Pick<JurisdictionConfig, 'chainId' | 'depositoryAddress' | 'entityRegistryAddress'>;
  },
): Promise<string> {
  countOp('hanko.resolveHankoDefaultProposerSignerId');
  const verified = await verifyHankoForHash(hankoBytes, hash, expectedEntityId, env, authority);
  if (!verified.valid) {
    invalidHanko(`HANKO_PROPOSER_AUTHORITY_INVALID:${expectedEntityId}`);
  }
  const inspection = await inspectHankoForHash(hankoBytes, hash);
  const target = inspection.claims.at(-1);
  const expectedTarget = encodeQuorumEntityId(expectedEntityId);
  if (!target || target.entityId !== expectedTarget) {
    invalidHanko(
      `HANKO_PROPOSER_TARGET_MISMATCH:expected=${expectedTarget}:actual=${target?.entityId ?? 'missing'}`,
    );
  }
  const firstMember = String(target.boardEntityIds[0] || '').toLowerCase();
  if (!/^0x0{24}[0-9a-f]{40}$/.test(firstMember)) {
    invalidHanko(`HANKO_PROPOSER_FIRST_MEMBER_INVALID:${firstMember || 'missing'}`);
  }
  const proposer = toLowerAddressOrNull(`0x${firstMember.slice(-40)}`);
  if (!proposer) invalidHanko(`HANKO_PROPOSER_FIRST_MEMBER_INVALID:${firstMember || 'missing'}`);
  return proposer;
}
