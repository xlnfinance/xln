import { toEntityId, toSignerId } from '../../../protocol/identity';
import type { EntityReplica, EntityState } from '../../../entity/types';
import type { RuntimeReplica } from '../../../runtime/types';
import { compareStableText } from '../../../protocol/serialization';
import {
  assertSameEntityReplicaEndpointAtEqualHeight,
  buildCertifiedEntityHeadPlan,
  type CertifiedEntityHeadPlan,
} from '../../../entity/consensus/certified-head-plan';
import { computeStorageReplicaMetaDigest } from './replica-meta-digest';
import { keyLiveReplicaMeta } from '../keys';
import { encodeReplicaMeta, projectCommittedJPrefixRound, projectCommittedLockedQC } from '../read/projections';
import { decodeBuffer, encodeBuffer } from '../codec/codec';
import type { StorageReplicaLookup } from '../types';
import { computeIntegrityDigest } from '../../../support/bytes/integrity-checksum';
import {
  ACCOUNT_ENTITY_EXCLUDED_FIELDS,
  computeCanonicalEntityConsensusStateHash,
} from '../../../entity/consensus/state-root';
import { canonicalConsensusValuesEqual } from '../../../protocol/serialization/binary-codec';
import { projectCertifiedEntityFrameLinkIdentity } from '../../../entity/consensus/frame/lineage';

/**
 * A compact materialized Entity graph has one committed state per Entity.
 * Validator-local lag is replay state, so a checkpoint must wait until every
 * local replica names the same height/head/root AND recoverable Account
 * envelope. Equal signed roots exclude local quorum certificates: selecting
 * one validator's certificate would change another validator's replayed ACK.
 * Keep the earlier checkpoint plus ordered WAL until those bytes converge.
 */
export const areStorageCheckpointReplicasConverged = (env: RuntimeReplica): boolean => {
  const endpoints = new Map<string, { state: EntityState; height: number; head: string; root?: string }>();
  for (const replica of env.state.eReplicas.values()) {
    const entityId = toEntityId(replica.entityId || replica.state.entityId || '');
    if (!entityId) continue;
    const height = replica.state.height;
    const head = height === 0 ? 'genesis' : String(replica.state.prevFrameHash || '').toLowerCase();
    const existing = endpoints.get(entityId);
    if (!existing) {
      endpoints.set(entityId, { state: replica.state, height, head });
      continue;
    }
    if (existing.height !== height || existing.head !== head) return false;
    if (existing.state === replica.state) continue;
    existing.root ??= computeCanonicalEntityConsensusStateHash(existing.state);
    if (existing.root !== computeCanonicalEntityConsensusStateHash(replica.state)) return false;
    if (!accountCheckpointEnvelopesEqual(existing.state, replica.state)) return false;
  }
  return true;
};

const stripUndefinedValues = (value: unknown): unknown => {
  if (
    value === null
    || value === undefined
    || typeof value === 'boolean'
    || typeof value === 'number'
    || typeof value === 'string'
    || typeof value === 'bigint'
    || value instanceof Uint8Array
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(stripUndefinedValues);
  }
  if (value instanceof Map) {
    const out = new Map<unknown, unknown>();
    for (const [k, v] of value) {
      if (v !== undefined) out.set(stripUndefinedValues(k), stripUndefinedValues(v));
    }
    return out;
  }
  if (value instanceof Set) {
    const out = new Set<unknown>();
    for (const v of value) out.add(stripUndefinedValues(v));
    return out;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) out[k] = stripUndefinedValues(v);
    }
    return out;
  }
  return value;
};

const safeCheckpointValuesEqual = (left: unknown, right: unknown): boolean => {
  if (left === right) return true;
  // Excluded Account fields are optional and may contain optional nested properties.
  // Strip nested undefined keys before binary canonical comparison so two identical
  // replicas do not defer checkpoint cutting forever (W1-27 F1).
  if (left === undefined || right === undefined) return false;
  try {
    return canonicalConsensusValuesEqual(stripUndefinedValues(left), stripUndefinedValues(right));
  } catch {
    return false;
  }
};

/** Cold checkpoint admission only; no historical reads or second durable graph. */
const accountCheckpointEnvelopesEqual = (left: EntityState, right: EntityState): boolean => {
  if (left.accounts === right.accounts) return true;
  if (left.accounts.size !== right.accounts.size) return false;
  for (const [counterpartyId, account] of left.accounts) {
    const other = right.accounts.get(counterpartyId);
    if (!other) return false;
    if (account === other) continue;
    for (const field of ACCOUNT_ENTITY_EXCLUDED_FIELDS) {
      if (!safeCheckpointValuesEqual(account[field], other[field])) return false;
    }
  }
  return true;
};

/**
 * A materialized checkpoint becomes the new replay floor. Validator-private
 * proposals and candidates are deterministic overlays rebuilt from the WAL,
 * so cutting the WAL before they settle would discard their creating input.
 * Wait for an idle boundary instead of serializing an unbounded candidate.
 */
export const areStorageCheckpointReplicasQuiescent = (env: RuntimeReplica): boolean => {
  if (!areStorageCheckpointReplicasConverged(env)) return false;
  for (const replica of env.state.eReplicas.values()) {
    if (
      replica.mempool.length > 0
      || replica.proposal !== undefined
      || replica.lockedFrame !== undefined
      || replica.candidate !== undefined
      || replica.bftRound !== undefined
      || replica.lockedQC !== undefined
      || replica.commitQC !== undefined
      || replica.localLeaderTimeoutView !== undefined
      || replica.pendingLeaderCertificate !== undefined
      || (replica.leaderVotes?.size ?? 0) > 0
      || (replica.bftVotedViews !== undefined
        && (replica.bftVotedViews.prepare.size > 0 || replica.bftVotedViews.commit.size > 0))
    ) return false;
  }
  return true;
};

export const findReplicaForEntity = (
  env: RuntimeReplica,
  entityId: string,
  lookup?: StorageReplicaLookup,
): { replicaKey: string; replica: EntityReplica; state: EntityState } | null => {
  const normalized = toEntityId(entityId);
  return (lookup ?? buildReplicaLookup(env)).get(normalized) ?? null;
};

export const buildReplicaLookup = (env: RuntimeReplica): StorageReplicaLookup => {
  return buildCertifiedEntityHeadPlan(env).lookup;
};

/**
 * Selects the live replica used to project dirty docs without re-validating
 * every certified head. The authoritative checkpoint path performs the
 * full validation; ordinary WAL frames bind only already-certified heads and
 * are replayed from that checkpoint after a crash.
 */
const buildLiveReplicaLookup = (env: RuntimeReplica): StorageReplicaLookup => {
  const lookup: StorageReplicaLookup = new Map();
  for (const [replicaKey, replica] of [...env.state.eReplicas.entries()].sort(([left], [right]) => (
    compareStableText(String(left).toLowerCase(), String(right).toLowerCase())
  ))) {
    if (!replica?.state) continue;
    const entityId = toEntityId(replica.entityId || replica.state.entityId || '');
    if (!entityId) continue;
    const current = lookup.get(entityId);
    if (current) {
      assertSameEntityReplicaEndpointAtEqualHeight(entityId, current.replica, replica);
    }
    if (!current || replica.state.height > current.state.height) {
      lookup.set(entityId, { replicaKey: String(replicaKey), replica, state: replica.state });
    }
  }
  return lookup;
};

export const buildLiveReplicaMetaPlan = (env: RuntimeReplica): CertifiedEntityHeadPlan => {
  const headByReplicaKey = new Map();
  for (const [replicaKey, replica] of env.state.eReplicas.entries()) {
    headByReplicaKey.set(String(replicaKey), replica.certifiedFrameHead);
  }
  return {
    lookup: buildLiveReplicaLookup(env),
    headByReplicaKey,
  };
};

export const buildStorageReplicaMetaCommitment = (
  env: RuntimeReplica,
  headPlan = buildCertifiedEntityHeadPlan(env),
): {
  entries: Array<{ key: Buffer; value: Buffer }>;
  digest: string;
} => buildStorageReplicaMetaCommitmentFromCheckpointPlan(env, headPlan);

/**
 * Build metadata from the exact full-head plan validated for this Runtime
 * height. The storage commit path serializes that immutable plan once for
 * lookup, commitment, and post-commit publication.
 */
export const buildStorageReplicaMetaCommitmentFromCheckpointPlan = (
  env: RuntimeReplica,
  checkpointPlan: CertifiedEntityHeadPlan,
): {
  entries: Array<{ key: Buffer; value: Buffer }>;
  digest: string;
} => {
  const entries: Array<{ key: Buffer; value: Buffer }> = [];
  for (const [replicaKey, replica] of env.state.eReplicas.entries()) {
    if (!replica?.state) continue;
    const entityId = toEntityId(replica.entityId || replica.state.entityId || '');
    const signerId = toSignerId(String(replica.signerId || '').toLowerCase());
    if (!entityId || !signerId) {
      throw new Error(`STORAGE_REPLICA_SIGNER_MISSING:${entityId}`);
    }
    entries.push({
      key: keyLiveReplicaMeta(entityId, signerId),
      value: encodeReplicaMeta(replica, {
        certifiedFrameHead: checkpointPlan.headByReplicaKey.get(String(replicaKey)),
      }),
    });
  }
  return { entries, digest: computeStorageReplicaMetaDigest(entries) };
};

export const buildStorageLiveReplicaMetaCommitment = (env: RuntimeReplica): {
  entries: Array<{ key: Buffer; value: Buffer }>;
  digest: string;
} => {
  const entries: Array<{ key: Buffer; value: Buffer }> = [];
  for (const [replicaKey, replica] of env.state.eReplicas.entries()) {
    if (!replica?.state) continue;
    const entityId = toEntityId(replica.entityId || replica.state.entityId || '');
    const signerId = toSignerId(String(replica.signerId || '').toLowerCase());
    if (!entityId || !signerId) throw new Error(`STORAGE_REPLICA_SIGNER_MISSING:${entityId}`);
    // EntityState cannot include its own certified frame because the frame
    // contains stateRoot. The parent Runtime commitment therefore binds the
    // compact certificate identity. frameHash already binds txs, events,
    // context and roots; encoding those bodies again made every ordinary
    // Runtime frame O(previous Entity-frame bytes). Checkpoints still persist
    // the one full head needed as their replay floor.
    const head = replica.certifiedFrameHead;
    const certifiedFrameHeadDigest = head
      ? computeIntegrityDigest(encodeBuffer(
          projectCertifiedEntityFrameLinkIdentity(head),
          { omitSymbolKeys: true },
        ))
      : undefined;
    const committedLockedQC = projectCommittedLockedQC(replica.lockedQC, replica.state);
    const committedJPrefixRound = projectCommittedJPrefixRound(replica.jPrefixRound, replica.state);
    entries.push({
      key: keyLiveReplicaMeta(entityId, signerId),
      value: encodeBuffer({
        replicaKey: String(replicaKey).toLowerCase(),
        entityId,
        signerId,
        isProposer: replica.isProposer,
        entityHead: {
          entityId: toEntityId(replica.state.entityId),
          height: replica.state.height,
          timestamp: replica.state.timestamp,
          frameHash: replica.state.prevFrameHash ?? '',
        },
        ...(certifiedFrameHeadDigest ? { certifiedFrameHeadDigest } : {}),
        ...(replica.leaderVotes ? { leaderVotes: replica.leaderVotes } : {}),
        ...(replica.pendingLeaderCertificate
          ? { pendingLeaderCertificate: replica.pendingLeaderCertificate }
          : {}),
        ...(committedLockedQC
          ? { lockedQC: committedLockedQC }
          : {}),
        ...(replica.bftVotedViews && replica.bftVotedViews.height > replica.state.height
          ? { bftVotedViews: replica.bftVotedViews }
          : {}),
        ...(replica.memberSync ? { memberSync: replica.memberSync } : {}),
        ...(committedJPrefixRound
          ? { jPrefixRound: committedJPrefixRound }
          : {}),
        ...(replica.jSubmitState ? { jSubmitState: replica.jSubmitState } : {}),
        ...(replica.entityRegistryActionSubmitState
          ? { entityRegistryActionSubmitState: replica.entityRegistryActionSubmitState }
          : {}),
      }, { omitSymbolKeys: true }),
    });
  }
  return { entries, digest: computeStorageReplicaMetaDigest(entries) };
};

export const summarizeStorageReplicaMetaEntries = (
  entries: readonly { key: Buffer; value: Buffer }[],
): Array<{ key: string; valueHash: string }> => entries.map(entry => ({
  key: entry.key.toString('hex'),
  valueHash: computeIntegrityDigest(entry.value),
})).sort((left, right) => compareStableText(left.key, right.key));

export const inspectStorageReplicaMetaEntries = (
  entries: readonly { key: Buffer; value: Buffer }[],
): Array<{ key: string; value: unknown }> => entries.map(entry => ({
  key: entry.key.toString('hex'),
  value: decodeBuffer(entry.value),
})).sort((left, right) => compareStableText(left.key, right.key));

const requireDecodedRecord = (value: unknown, key: Buffer): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`STORAGE_REPLICA_META_RECORD_REQUIRED:key=0x${key.toString('hex')}`);
  }
  return value as Record<string, unknown>;
};

export const summarizeStorageReplicaMetaFields = (
  entries: readonly { key: Buffer; value: Buffer }[],
): Array<{ key: string; fields: Array<{ name: string; valueHash: string }> }> => entries.map(entry => {
  const value = requireDecodedRecord(decodeBuffer(entry.value), entry.key);
  return {
    key: entry.key.toString('hex'),
    fields: Object.keys(value).sort(compareStableText).map(name => ({
      name,
      valueHash: computeIntegrityDigest(encodeBuffer(value[name])),
    })),
  };
}).sort((left, right) => compareStableText(left.key, right.key));

export const summarizeStorageReplicaMetaHeads = (
  entries: readonly { key: Buffer; value: Buffer }[],
): Array<{ key: string; entityHead: unknown; certifiedFrameHeadDigest: unknown }> => entries.map(entry => {
  const value = requireDecodedRecord(decodeBuffer(entry.value), entry.key);
  return {
    key: entry.key.toString('hex'),
    entityHead: value['entityHead'],
    certifiedFrameHeadDigest: value['certifiedFrameHeadDigest'] ?? null,
  };
}).sort((left, right) => compareStableText(left.key, right.key));
