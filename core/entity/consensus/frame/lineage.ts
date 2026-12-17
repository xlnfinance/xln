import { encodeCanonicalConsensusBytes } from '../../../protocol/serialization/binary-codec';
import { keccakBytesHash } from '../../../protocol/crypto/keccak-text';
import { cloneIsolatedProposedEntityFrame } from '../../state/input-clone';
import type {
  CertifiedEntityFrameLink,
  EntityCandidateEffect,
  EntityFrameAuthority,
  EntityReplica,
  EntityState,
  EntityFrame,
} from '../../types';
import { createEntityFrameHashFromStateRoot } from '../frame';
import { trustLocallyCertifiedEntityFrame } from './validation';
import { isSingleSignerBoard } from '../replica-validation';
import {
  buildEntityFrameAuthority,
  computeCanonicalEntityConsensusStateHash,
  computeEntityFrameAuthorityRoot,
} from '../state-root';

/** Return the only frame hash that may parent the next Entity frame. */
export const getPrevFrameHash = (state: EntityState): string => {
  if (state.height === 0) return 'genesis';
  if (typeof state.prevFrameHash === 'string' && state.prevFrameHash.length > 0) {
    return state.prevFrameHash;
  }
  throw new Error(
    `ENTITY_FRAME_CHAIN_CORRUPTED: missing prevFrameHash at height=${state.height} entity=${state.entityId}`,
  );
};

/**
 * Entity time never runs back. Before the first frame `state.timestamp` is only the moment this
 * device imported the Entity, and a co-signer may import it after the leader has proposed.
 */
export const earliestNextFrameTimestamp = (state: EntityState): number =>
  state.height === 0 ? 0 : state.timestamp;

export const assertFrameParentMatchesState = (
  state: EntityState,
  frame: EntityFrame,
  context: string,
): void => {
  const expected = getPrevFrameHash(state);
  if (frame.parentFrameHash !== expected) {
    throw new Error(`${context}:expected=${expected}:received=${frame.parentFrameHash}:height=${frame.height}`);
  }
};

/**
 * Recompute every commitment before a certified frame enters durable lineage.
 * A caller-provided commitment is accepted only when it was already verified
 * against this exact post-state by the current transition. That path must not
 * re-encode Account frame bodies already bound by `frame.hash`.
 */
export const buildCertifiedEntityFrameLink = (
  entityId: string,
  frame: EntityFrame,
  postState: EntityState,
  verifiedCommitment?: Readonly<{
    stateRoot: string;
    authority: EntityFrameAuthority;
  }>,
): CertifiedEntityFrameLink => {
  if (postState.entityId.toLowerCase() !== entityId.toLowerCase()) {
    throw new Error(`ENTITY_CERTIFIED_LINK_ENTITY_MISMATCH:expected=${entityId}:received=${postState.entityId}`);
  }
  if (postState.height !== frame.height) {
    throw new Error(`ENTITY_CERTIFIED_LINK_HEIGHT_MISMATCH:state=${postState.height}:frame=${frame.height}`);
  }
  if (postState.prevFrameHash !== frame.hash) {
    throw new Error(
      `ENTITY_CERTIFIED_LINK_HEAD_MISMATCH:state=${postState.prevFrameHash ?? 'missing'}:frame=${frame.hash}`,
    );
  }
  const postStateRoot = verifiedCommitment?.stateRoot ?? computeCanonicalEntityConsensusStateHash(postState);
  if (postStateRoot !== frame.stateRoot) {
    throw new Error(`ENTITY_CERTIFIED_LINK_STATE_ROOT_MISMATCH:expected=${postStateRoot}:received=${frame.stateRoot}`);
  }
  const postAuthority = verifiedCommitment?.authority ?? buildEntityFrameAuthority(postState);
  const authorityRoot = computeEntityFrameAuthorityRoot(postAuthority);
  if (authorityRoot !== frame.authorityRoot) {
    throw new Error(
      `ENTITY_CERTIFIED_LINK_AUTHORITY_ROOT_MISMATCH:expected=${authorityRoot}:received=${frame.authorityRoot}`,
    );
  }
  if (!verifiedCommitment) {
    const recomputed = createEntityFrameHashFromStateRoot(
      frame.parentFrameHash,
      frame.height,
      frame.timestamp,
      frame.txs,
      frame.events,
      entityId,
      postStateRoot,
      authorityRoot,
      frame.entityContext,
      frame.jPrefixCertificate,
    );
    if (recomputed !== frame.hash) {
      throw new Error(`ENTITY_CERTIFIED_LINK_HASH_MISMATCH:expected=${recomputed}:received=${frame.hash}`);
    }
  }
  if (!frame.collectedSigs?.size) {
    throw new Error(`ENTITY_CERTIFIED_LINK_SIGNATURES_MISSING:${frame.height}:${frame.hash}`);
  }
  const frameManifestEntry = frame.hashesToSign?.[0];
  if (!frameManifestEntry || frameManifestEntry.type !== 'entityFrame' || frameManifestEntry.hash !== frame.hash) {
    throw new Error(`ENTITY_CERTIFIED_LINK_FRAME_MANIFEST_INVALID:${frame.height}:${frame.hash}`);
  }
  const cloned = cloneIsolatedProposedEntityFrame(frame);
  const manifestHead = cloned.hashesToSign[0];
  if (!manifestHead) {
    throw new Error(`ENTITY_CERTIFIED_LINK_FRAME_MANIFEST_MISSING:${frame.height}:${frame.hash}`);
  }
  const signatures = [...(cloned.collectedSigs ?? new Map<string, string[]>())].map(([signerId, bundle]) => {
    const signature = bundle[0];
    if (!signature) {
      throw new Error(`ENTITY_CERTIFIED_LINK_FRAME_SIGNATURE_MISSING:${frame.height}:${signerId}`);
    }
    return [signerId, [signature]] as const;
  });
  // The head is the only committed frame a board keeps. A seat that missed the commit can
  // certify its own Account and chain proofs only from every co-signer's whole bundle.
  if (isSingleSignerBoard(postState.config)) {
    cloned.hashesToSign = [{ ...manifestHead }];
    cloned.collectedSigs = new Map(signatures.map(([signerId, bundle]) => [signerId, [...bundle]]));
    if (cloned.hankos) cloned.hankos = cloned.hankos.slice(0, 1);
  }
  trustLocallyCertifiedEntityFrame(cloned);
  return { frame: cloned, postAuthority };
};

/**
 * Identity of a certified link without encoding Account/Entity tx bodies.
 * `frame.hash` already binds txs, events, context and roots. Leader metadata
 * and postAuthority are outside that hash and must still distinguish variants.
 */
export const projectCertifiedEntityFrameLinkIdentity = (
  link: CertifiedEntityFrameLink,
): Readonly<Record<string, unknown>> => ({
    frameHash: link.frame.hash.toLowerCase(),
    parentFrameHash: link.frame.parentFrameHash,
    stateRoot: link.frame.stateRoot.toLowerCase(),
    authorityRoot: link.frame.authorityRoot.toLowerCase(),
    leader: link.frame.leader,
    ...(link.frame.hashesToSign ? { hashesToSign: link.frame.hashesToSign } : {}),
    ...(link.frame.collectedSigs ? { collectedSigs: link.frame.collectedSigs } : {}),
    ...(link.frame.hankos ? { hankos: link.frame.hankos } : {}),
    postAuthority: link.postAuthority,
  });

export const certifiedEntityFrameLinkFingerprint = (link: CertifiedEntityFrameLink): string =>
  keccakBytesHash(encodeCanonicalConsensusBytes(projectCertifiedEntityFrameLinkIdentity(link)));

export const appendCertifiedEntityFrameLink = (
  replica: EntityReplica,
  link: CertifiedEntityFrameLink,
  candidateEffects: EntityCandidateEffect[],
): void => {
  const current = replica.certifiedFrameHead;
  let head = link;
  if (current && current.frame.height === link.frame.height) {
    if (current.frame.hash !== link.frame.hash) {
      throw new Error(
        `ENTITY_CERTIFIED_LINEAGE_FORK:height=${link.frame.height}:` +
          `existing=${current.frame.hash}:incoming=${link.frame.hash}`,
      );
    }
    // Only two certificates for the same frame need a deterministic tie-break.
    const incoming = certifiedEntityFrameLinkFingerprint(link);
    const existing = certifiedEntityFrameLinkFingerprint(current);
    if (existing === incoming) return;
    if (existing < incoming) head = current;
  } else if (
    current &&
    (current.frame.height + 1 !== link.frame.height || current.frame.hash !== link.frame.parentFrameHash)
  ) {
    throw new Error(
      `ENTITY_CERTIFIED_HEAD_PARENT_MISMATCH:existing=${current.frame.height}@${current.frame.hash}:` +
        `incoming=${link.frame.height}@${link.frame.parentFrameHash}`,
    );
  }
  if (!current && (link.frame.height !== 1 || link.frame.parentFrameHash !== 'genesis')) {
    throw new Error(
      `ENTITY_CERTIFIED_HEAD_MISSING:incoming=${link.frame.height}@${link.frame.parentFrameHash}`,
    );
  }
  candidateEffects.push({
    kind: 'entityFrameCommitted',
    entityId: replica.entityId,
    signerId: replica.signerId,
    link,
  });
  replica.certifiedFrameHead = head;
};
