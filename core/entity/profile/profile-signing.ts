import { countOp } from '../../support/performance/op-counters';
import { Signature } from 'ethers';
import { canonicalizeProfile, type Profile } from './';
import type { EntityRuntimeContext } from '../runtime-context';
import type { HankoString } from '../../types/hanko';
import { decodeHankoEnvelope } from '../../hanko/codec';
import {
  getEntityConfigBoardHash,
  resolveHankoDefaultProposerSignerId,
  verifyHankoForHash,
} from '../../hanko/signing';
import {
  getCertifiedBoardNodeStore,
  getCertifiedBoardStackKey,
  resolveCertifiedRegisteredBoardHash,
  resolveObserverCertifiedBoardRecord,
  resolveObserverCertifiedBoardHash,
} from '../../jurisdiction/machine/board-registry';
import { getSignerAddress, recoverDigestSignerAddress, signAccountFrame } from '../../account/crypto';
import { serializeTaggedJson } from '../../protocol/serialization';
import { keccakBytesHash } from '../../protocol/crypto/keccak-text';
import { RecencyMemo } from '../../support/collections/recency-memo';
import { omitUndefined } from '../../support/omit-undefined';
import {
  computeEntityProfileDescriptorHash,
  profileToEntityProfileDescriptor,
} from './profile-descriptor';
import type { EntityState } from '../types';

export const hasCurrentProfileBoardAuthority = async (
  env: EntityRuntimeContext,
  state: EntityState,
): Promise<boolean> => {
  const configBoardHash = (await getEntityConfigBoardHash(env, state.config)).toLowerCase();
  if (configBoardHash === state.entityId.toLowerCase()) return true;
  const record = resolveObserverCertifiedBoardRecord(
    state,
    getCertifiedBoardNodeStore(env),
    state.entityId,
  );
  const jurisdiction = state.config.jurisdiction;
  if (!jurisdiction) return false;
  const discoveredBoardHash = resolveCertifiedRegisteredBoardHash(env, state.entityId, {
    chainId: Number(jurisdiction.chainId),
    depositoryAddress: jurisdiction.depositoryAddress,
    entityRegistryAddress: jurisdiction.entityRegistryAddress,
  });
  return record?.boardHash === configBoardHash && discoveredBoardHash === configBoardHash;
};

const PROFILE_ROUTE_DOMAIN = 'xln-profile-runtime-route-v1';
const SECP256K1_HALF_ORDER = BigInt('0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0');
const profileHashes = new RecencyMemo<Profile, string>(4_096);
const profileRouteHashes = new RecencyMemo<Profile, string>(4_096);

export const computeProfileHash = (profile: Profile): string => {
  const canonical = canonicalizeProfile(profile);
  return profileHashes.get(canonical)
    ?? profileHashes.set(canonical, computeEntityProfileDescriptorHash(profileToEntityProfileDescriptor(canonical)));
};

export const computeProfileRouteHash = (profile: Profile): string => {
  const canonical = canonicalizeProfile(profile);
  return profileRouteHashes.get(canonical)
    ?? profileRouteHashes.set(canonical, keccakBytesHash(new TextEncoder().encode(serializeTaggedJson({
      domain: PROFILE_ROUTE_DOMAIN,
      profileHash: computeProfileHash(canonical),
      entityId: canonical.entityId,
      runtimeId: canonical.runtimeId,
      runtimeEncPubKey: canonical.runtimeEncPubKey,
      lastUpdated: canonical.lastUpdated,
      wsUrl: canonical.wsUrl,
      relays: canonical.relays,
      mirrors: canonical.metadata.mirrors ?? [],
    }))));
};

/**
 * Whether a profile's signed jurisdiction claim names the observer's own
 * certified-board stack. Only a fully specified claim is compared: anything
 * less carries no registered board to resolve and is verified as lazy.
 */
const toCertifiedJurisdiction = (
  jurisdiction: Profile['metadata']['jurisdiction'],
): { chainId: number; depositoryAddress: string; entityRegistryAddress: string } | null => {
  if (
    !jurisdiction ||
    !Number.isSafeInteger(Number(jurisdiction.chainId)) ||
    Number(jurisdiction.chainId) <= 0 ||
    typeof jurisdiction.depositoryAddress !== 'string' ||
    typeof jurisdiction.entityRegistryAddress !== 'string'
  ) return null;
  return {
    chainId: Number(jurisdiction.chainId),
    depositoryAddress: jurisdiction.depositoryAddress,
    entityRegistryAddress: jurisdiction.entityRegistryAddress,
  };
};

const sameObserverJurisdiction = (profile: Profile, observerState: EntityState): boolean => {
  const observerJurisdiction = observerState.config.jurisdiction;
  if (!observerJurisdiction) {
    throw new Error(`PROFILE_OBSERVER_JURISDICTION_MISSING:${observerState.entityId}`);
  }
  const certified = toCertifiedJurisdiction(profile.metadata.jurisdiction);
  if (!certified) return true;
  return getCertifiedBoardStackKey(observerJurisdiction) === getCertifiedBoardStackKey(certified);
};

/**
 * What the profile's Hanko is checked against. A missing registration is a null board hash. Any thrown error means the
 * certified store or its authority claim is corrupt or ambiguous and must remain fatal: falling back to the
 * profile-embedded board would turn local corruption into successful authentication.
 */
const certificationAuthority = (
  env: EntityRuntimeContext | undefined,
  profile: Profile,
  observerState?: EntityState,
) => {
  const jurisdiction = toCertifiedJurisdiction(profile.metadata.jurisdiction);
  const registeredBoardHash = !env || !jurisdiction
    ? null
    : observerState
      ? resolveObserverCertifiedBoardHash(observerState, getCertifiedBoardNodeStore(env), profile.entityId)
      : resolveCertifiedRegisteredBoardHash(env, profile.entityId, jurisdiction);
  return omitUndefined({
    registeredBoardHash: registeredBoardHash || undefined,
    jurisdiction: jurisdiction ?? undefined,
    allowPreviousBoard: false,
    observerState,
  });
};

export async function signProfileRuntimeRoute(
  env: EntityRuntimeContext,
  profile: Profile,
  signerId: string,
): Promise<Profile> {
  const canonicalProfile = canonicalizeProfile(profile);
  const hanko = canonicalProfile.metadata.profileHanko as HankoString | undefined;
  if (!hanko) throw new Error(`PROFILE_ENTITY_CERTIFICATION_REQUIRED: entity=${profile.entityId}`);
  const primarySignerAddress = await resolveHankoDefaultProposerSignerId(
    hanko,
    computeProfileHash(canonicalProfile),
    canonicalProfile.entityId,
    env,
    certificationAuthority(env, canonicalProfile),
  );
  const signerAddress = getSignerAddress(env, signerId)?.toLowerCase() ?? '';
  if (!signerAddress || signerAddress !== primarySignerAddress) {
    throw new Error(`PROFILE_ROUTE_SIGNER_IDENTITY_MISMATCH: entity=${profile.entityId} signerId=${signerId}`);
  }
  const { runtimeSignature: _previousSignature, ...withoutRuntimeSignature } = canonicalProfile;
  const unsigned = canonicalizeProfile(withoutRuntimeSignature);
  const runtimeSignature = signAccountFrame(env, signerId, computeProfileRouteHash(unsigned));
  return canonicalizeProfile({ ...unsigned, runtimeSignature });
}

export type ProfileVerifyResult = {
  valid: boolean;
  reason?: string;
  hash?: string;
  signerId?: string;
};

const hasCanonicalRouteSignature = (signature: string): boolean => {
  if (!/^0x[0-9a-f]{128}0[01]$/i.test(signature)) return false;
  try {
    const parsed = Signature.from(signature);
    return BigInt(parsed.s) > 0n && BigInt(parsed.s) <= SECP256K1_HALF_ORDER;
  } catch {
    return false;
  }
};

const verifyRuntimeRouteSignature = (profile: Profile, signerId: string): ProfileVerifyResult => {
  const signature = String(profile.runtimeSignature || '').trim().toLowerCase();
  if (!hasCanonicalRouteSignature(signature)) return { valid: false, reason: 'runtime_signature_non_canonical', signerId };
  const hash = computeProfileRouteHash(profile);
  if (recoverDigestSignerAddress(hash, signature) !== signerId) {
    return { valid: false, reason: 'runtime_signature_invalid', hash, signerId };
  }
  return { valid: true, hash, signerId };
};

/*
 * Gossip re-delivers the same entity certification every cycle, and each
 * delivery re-ran a full Hanko verification: ABI encode, keccak and ECDSA
 * recovery per claim. The certified proposer depends only on the profile
 * hash, the Hanko bytes and the board it is checked against — all three are
 * in the key, so a rotated board or an edited profile re-verifies rather than
 * reusing a stale verdict. The runtime route signature is NOT covered by that
 * key (a route re-signs with every `lastUpdated` bump and is what binds the
 * runtime endpoint), so it is verified on every call.
 */
const certifiedSigners = new RecencyMemo<string, string>(4_096);

export async function verifyProfileSignature(
  profile: Profile,
  env?: EntityRuntimeContext,
  observerState?: EntityState,
): Promise<ProfileVerifyResult> {
  countOp('profile.verifySignature');
  const canonicalProfile = canonicalizeProfile(profile);
  // From this line down every helper consumes the exact canonical object, which
  // canonicalizeProfile returns by identity.
  const hash = computeProfileHash(canonicalProfile);
  const hanko = canonicalProfile.metadata.profileHanko as HankoString | undefined;
  if (!hanko) return { valid: false, reason: 'entity_certification_missing', hash };
  // Gossip admits a self-signed profile from any stack. For a consensus
  // observer it is just unusable here, never a local invariant failure.
  if (env && observerState && !sameObserverJurisdiction(canonicalProfile, observerState)) {
    return { valid: false, reason: 'jurisdiction_mismatch', hash };
  }
  const authority = certificationAuthority(env, canonicalProfile, observerState);
  let hasNestedClaims = false;
  try {
    hasNestedClaims = decodeHankoEnvelope(hanko).claims.length > 1;
  } catch {
    hasNestedClaims = false;
  }
  const memoKey = observerState || hasNestedClaims
    ? null
    : `${hash}|${String(hanko)}|${authority.registeredBoardHash ?? ''}`;
  let signerId = memoKey ? certifiedSigners.get(memoKey) : undefined;
  if (signerId !== undefined) {
    countOp('profile.verifySignature.cacheHit');
  } else {
    const entityResult = await verifyHankoForHash(hanko, hash, canonicalProfile.entityId, env, authority);
    if (!entityResult.valid) return { valid: false, reason: 'entity_certification_invalid', hash };
    try {
      signerId = await resolveHankoDefaultProposerSignerId(hanko, hash, canonicalProfile.entityId, env, authority);
    } catch {
      return { valid: false, reason: 'entity_certification_board_invalid', hash };
    }
    if (memoKey) certifiedSigners.set(memoKey, signerId);
  }
  return verifyRuntimeRouteSignature(canonicalProfile, signerId);
}
