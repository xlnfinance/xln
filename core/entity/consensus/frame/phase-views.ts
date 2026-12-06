import { concat, isHexString, keccak256, TypedDataEncoder } from 'ethers';
import type { HankoString } from '../../../types/hanko';
import type { EntityFrame } from '../../types';

const domain = { name: 'XLN', version: '1' };
const domainHash = TypedDataEncoder.hashDomain(domain);
const certificateEncoder = TypedDataEncoder.from({
  EntityFrameCertificate: [
    { name: 'entityId', type: 'bytes32' },
    { name: 'height', type: 'uint256' },
    { name: 'frameHash', type: 'bytes32' },
  ],
});

const entityFrameCertificateMessage = (entityId: string, height: number, frameHash: string) =>
  ({ entityId, height, frameHash });

export const getEntityFrameCertificateTypedData = (entityId: string, height: number, frameHash: string) => ({
  domain: { ...domain },
  types: certificateEncoder.types,
  message: entityFrameCertificateMessage(entityId, height, frameHash),
});

// An Entity may exist before joining a jurisdiction. The frame hash already
// commits the state and authority roots, including the configured stack.
export const hashEntityFrameCertificate = (
  entityId: string,
  height: number,
  frameHash: string,
): string => keccak256(concat([
  '0x1901',
  domainHash,
  certificateEncoder.hash(entityFrameCertificateMessage(entityId, height, frameHash)),
]));

export const hasEntityFrameCertificateDigest = (entityId: string, frame: EntityFrame): boolean => {
  const first = frame.hashesToSign?.[0];
  return first?.type === 'entityFrame'
    && isHexString(entityId, 32)
    && isHexString(frame.hash, 32)
    && Number.isSafeInteger(frame.height)
    && frame.height > 0
    && first.hash === hashEntityFrameCertificate(entityId, frame.height, frame.hash);
};

export type LockedEntityFrame = EntityFrame & {
  collectedSigs: Map<string, string[]>;
};

export type CertifiedEntityFrame = Omit<LockedEntityFrame, 'hankos'> & {
  /** Commit marker and proof for hashesToSign[0], the Entity frame certificate. */
  hankos: [HankoString];
};

const hasExactSignatureManifest = (
  signatures: Map<string, string[]>,
  hashCount: number,
): boolean => signatures.size > 0 && [...signatures].every(
  ([signerId, values]) => signerId.length > 0
    && values.length === hashCount
    && values.every(value => value.length > 0),
);

export const isLockedEntityFrame = (frame: EntityFrame): frame is LockedEntityFrame =>
  frame.collectedSigs instanceof Map
    && hasExactSignatureManifest(frame.collectedSigs, frame.hashesToSign.length);

/**
 * A proof-shape predicate, not an authority verifier. Callers may use the
 * narrowed view only after their owning consensus path has verified the
 * signatures and rebuilt the quorum Hankos for this exact manifest.
 */
export const hasCertifiedEntityFrameProofShape = (
  frame: EntityFrame,
): frame is CertifiedEntityFrame => isLockedEntityFrame(frame)
  && Array.isArray(frame.hankos)
  && frame.hankos.length === 1
  && typeof frame.hankos[0] === 'string'
  && frame.hankos[0].length > 0
  && hasEntityFrameCertificateDigest(frame.entityContext.entityId, frame);

export const requireCertifiedEntityFrameAfterQuorum = (
  frame: EntityFrame,
): CertifiedEntityFrame => {
  if (!hasCertifiedEntityFrameProofShape(frame)) {
    throw new Error(`ENTITY_FRAME_CERTIFIED_PROOF_SHAPE_INVALID:${frame.hash}`);
  }
  return frame;
};
