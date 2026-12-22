/**
 * Derives canonical hashes for durable Runtime and Entity recovery projections.
 * Key projections: durable Runtime and Entity state without volatile infrastructure.
 * Human-audit importance: 98/100 — equality here is the recovery identity contract.
 */
import { ethers } from 'ethers';
import { computeCanonicalEntityConsensusStateHash } from '../../entity/consensus/state-root';
import { compareStableText } from '../../protocol/serialization';
import type { EntityReplica, EntityState } from '../../entity/types';
import type { RuntimeReplica } from '../../runtime/types';
import { buildCertifiedEntityHeadPlan } from '../../entity/consensus/certified-head-plan';
import { normalizeEntityRef } from '../../support/boundary-guards';
import { Buffer } from '../../support/platform-crypto';
import type { StorageFrameEntityHash, StorageReplicaLookup } from './types';

const VOLATILE_FIELDS = new Set([
  'ethersProvider',
  'provider',
]);

const hashCanonical = (value: unknown): string =>
  ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify(value)));

// Values are already canonicalized before sorting, so JSON.stringify is used
// only as a stable byte comparator for tagged/sorted structures.
const compareCanonical = (left: unknown, right: unknown): number =>
  compareStableText(JSON.stringify(left), JSON.stringify(right));

const unsupportedAuditValue = (path: string, detail: string): never => {
  throw new Error(`STORAGE_AUDIT_HASH_UNSUPPORTED:path=${path}:detail=${detail}`);
};

const canonicalizeStorageAuditValueAt = (value: unknown, stack: object[], path: string): unknown => {
  if (value === null) return null;
  if (value === undefined) return unsupportedAuditValue(path, 'type=undefined');
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return unsupportedAuditValue(path, `number=${String(value)}`);
    return value;
  }
  if (typeof value === 'bigint') return { __xlnType: 'BigInt', value: value.toString() };
  if (typeof value === 'function' || typeof value === 'symbol') {
    return unsupportedAuditValue(path, `type=${typeof value}`);
  }
  if (value instanceof Date) return { __xlnType: 'Date', value: value.toISOString() };
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) {
    return { __xlnType: 'Buffer', value: value.toString('hex') };
  }
  if (ArrayBuffer.isView(value)) {
    const view = value as ArrayBufferView;
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    return {
      __xlnType: 'TypedArray',
      kind: value.constructor.name,
      value: Buffer.from(bytes).toString('hex'),
    };
  }

  const objectRef = value as object;
  if (stack.includes(objectRef)) return unsupportedAuditValue(path, 'cycle');
  stack.push(objectRef);
  try {
    if (value instanceof Map) {
      const entries = Array.from(value.entries())
        .map(([key, entryValue], index) => [
          canonicalizeStorageAuditValueAt(key, stack, `${path}.map[${index}].key`),
          canonicalizeStorageAuditValueAt(entryValue, stack, `${path}.map[${index}].value`),
        ] as const)
        .sort((left, right) => {
          const byKey = compareCanonical(left[0], right[0]);
          return byKey !== 0 ? byKey : compareCanonical(left[1], right[1]);
        });
      return { __xlnType: 'Map', value: entries };
    }

    if (value instanceof Set) {
      return {
        __xlnType: 'Set',
        value: Array.from(value.values())
          .map((entry, index) => canonicalizeStorageAuditValueAt(entry, stack, `${path}.set[${index}]`))
          .sort(compareCanonical),
      };
    }

    if (Array.isArray(value)) {
      return value.map((entry, index) => canonicalizeStorageAuditValueAt(entry, stack, `${path}[${index}]`));
    }

    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record)
      .filter((entryKey) => !VOLATILE_FIELDS.has(entryKey))
      .sort(compareStableText)) {
      out[key] = canonicalizeStorageAuditValueAt(record[key], stack, `${path}.${key}`);
    }
    return out;
  } finally {
    stack.pop();
  }
};

export const canonicalizeStorageAuditValue = (value: unknown): unknown =>
  canonicalizeStorageAuditValueAt(value, [], '$');

export const computeCanonicalEntityStateHash = (state: EntityState): StorageFrameEntityHash => ({
  entityId: normalizeEntityRef(state.entityId),
  cellCount: 1,
  // The Entity consensus root is already the bounded parent commitment over
  // Account Patricia roots, Book roots, and the remaining Entity sections.
  // Re-serializing the complete Entity here would create a second authority
  // and turn one dirty Account into an O(all Accounts) storage checkpoint.
  hash: computeCanonicalEntityConsensusStateHash(state),
});

export const computeCanonicalEntityHash = (replica: EntityReplica): StorageFrameEntityHash => ({
  ...computeCanonicalEntityStateHash(replica.state),
  entityId: normalizeEntityRef(replica.entityId || replica.state?.entityId || ''),
});

const computeCanonicalEntityHashes = (replicas: StorageReplicaLookup): StorageFrameEntityHash[] =>
  Array.from(replicas.values(), ({ replica }) => computeCanonicalEntityHash(replica))
    .sort((left, right) => compareStableText(left.entityId, right.entityId));

export const computeCanonicalEntityHashesFromEnv = (env: RuntimeReplica): StorageFrameEntityHash[] =>
  computeCanonicalEntityHashes(buildCertifiedEntityHeadPlan(env).lookup);

export const computeCanonicalRuntimeStateHash = (
  height: number,
  timestamp: number,
  entityHashes: StorageFrameEntityHash[],
): string =>
  hashCanonical({
    kind: 'xln.storage.canonicalRuntimeHash.v2',
    height,
    timestamp,
    entities: entityHashes
      .map((entry) => ({
        entityId: normalizeEntityRef(entry.entityId),
        hash: entry.hash,
        cellCount: entry.cellCount,
      }))
      .sort((left, right) => compareStableText(left.entityId, right.entityId)),
  });

/** Frame coordinates plus bounded Entity roots form the canonical cadence hash. */
export const computeCanonicalStateHashes = (
  env: RuntimeReplica,
  replicas: StorageReplicaLookup = buildCertifiedEntityHeadPlan(env).lookup,
): { canonicalStateHash: string; canonicalEntityHashes: StorageFrameEntityHash[] } => {
  const canonicalEntityHashes = computeCanonicalEntityHashes(replicas);
  const { height, timestamp } = env.state;
  return {
    canonicalEntityHashes,
    canonicalStateHash: computeCanonicalRuntimeStateHash(height, timestamp, canonicalEntityHashes),
  };
};

export const computeCanonicalStateHashFromEnv = (env: RuntimeReplica): string =>
  computeCanonicalStateHashes(env).canonicalStateHash;
