/**
 * Canonical Runtime WAL commitments over typed child roots and durable state.
 * Entity roots already commit Account and Book Patricia graphs, so this file
 * must never rebuild a second Merkle tree from storage documents.
 * Key functions: canonical Runtime, Entity, WAL, and outbox commitment hashes.
 * Human-audit importance: 100/100 — these hashes identify crash replay state.
 */
import { ethers } from 'ethers';

import { toEntityId } from '../../protocol/identity';

import { computeIntegrityDigest } from '../../support/bytes/integrity-checksum';
import { compareStableText } from '../../protocol/serialization';
import { normalizeEntityRef } from '../../support/boundary-guards';
import { encodeBinaryPayload } from '../../protocol/serialization/binary-codec';
import { STORAGE_FRAME_FORMAT } from './keys';
import type { RuntimeFrame, StorageFrameEntityHash } from './types';

const hashStable = (
  value: unknown,
  options: { omitSymbolKeys?: boolean } = {},
): string =>
  computeIntegrityDigest(encodeBinaryPayload(value, options));

const hashCanonical = (value: unknown): string =>
  ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify(value)));

/** Hash the compact WAL frame; flat payload rows remain outside the frame.
 * Stored row bytes are `{ ...frameBase, frameHash }` and are NOT this digest
 * domain. Hashing the packed row would change WAL identity. Nested applied /
 * pending inputs are canonicalized once before this spread so the second pack
 * does not re-walk those trees.
 */
export const computeStorageFrameHash = (record: Omit<RuntimeFrame, 'frameHash'> & { frameHash?: string }): string => {
  const { frameHash: _, ...stableRecord } = record;
  return hashStable({
    kind: STORAGE_FRAME_FORMAT.domain,
    ...stableRecord,
    canonicalEntityHashes: (stableRecord.canonicalEntityHashes ?? [])
      .map(entry => ({
        entityId: toEntityId(entry.entityId),
        hash: entry.hash,
        cellCount: entry.cellCount,
      }))
      .sort((left, right) => compareStableText(left.entityId, right.entityId)),
  }, { omitSymbolKeys: true });
};

/** The Runtime root of one frame: its coordinates and the certified Entity roots. */
export const computeCanonicalRuntimeStateHash = (
  height: number,
  timestamp: number,
  entityHashes: readonly StorageFrameEntityHash[],
): string =>
  hashCanonical({
    kind: 'xln.storage.canonicalRuntimeHash.v2',
    height,
    timestamp,
    entities: entityHashes
      .map(entry => ({
        entityId: normalizeEntityRef(entry.entityId),
        hash: entry.hash,
        cellCount: entry.cellCount,
      }))
      .sort((left, right) => compareStableText(left.entityId, right.entityId)),
  });

/** Per-frame replay oracle over dirty component hashes and immutable outputs. */
export const computeStoragePostStateHash = (input: {
  height: number;
  timestamp: number;
  replicaMetaDigest: string;
  runtimeComponentDigests: readonly Readonly<{ key: string; valueHash: string }>[];
  runtimeOutputCount: number;
  runtimeOutputsDigest: string;
}): string => hashStable({
  kind: STORAGE_FRAME_FORMAT.postStateDomain,
  height: input.height,
  timestamp: input.timestamp,
  replicaMetaDigest: input.replicaMetaDigest,
  runtimeComponentDigests: input.runtimeComponentDigests,
  runtimeOutputCount: input.runtimeOutputCount,
  runtimeOutputsDigest: input.runtimeOutputsDigest,
});

/** One hash per Runtime component keeps the parent commitment O(dirty). */
export const computeRuntimePostStateComponentDigests = (
  view: Readonly<Record<string, unknown>>,
): ReadonlyArray<Readonly<{ key: string; valueHash: string }>> =>
  Object.keys(view)
    .sort(compareStableText)
    .map(key => ({ key, valueHash: hashStable(view[key]) }));
