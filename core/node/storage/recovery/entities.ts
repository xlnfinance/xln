import { createReplicaKey, formatReplicaKey } from '../../../protocol/identity';
import {
  assertCertifiedJHistoryIntegrity,
  assertValidatorJHistoryIntegrity,
  pruneFinalizedValidatorJHistory,
} from '../../../jurisdiction/machine/local-history';
import { assertCertifiedRegistrationEvidenceStore } from '../../../jurisdiction/machine/registration-evidence';
import { restoreJPrefixRound } from '../../../jurisdiction/machine/history/j-prefix-consensus';
import { isRestoredLockValid } from '../../../entity/consensus/authority/board-activation';
import type { EntityState } from '../../../entity/types';
import type { BookState } from '../../../books/swap/core';
import type { RuntimeReplica } from '../../../runtime/types';
import {
  snapshotAccountStorageManifest,
  type PersistedAccountSnapshot,
} from '../schema/account-layout';
import {
  snapshotEntityStorageManifest,
  type PersistedEntitySnapshot,
} from '../schema/entity/layout';
import {
  applyCertifiedEntityHeadPlan,
  buildCertifiedEntityHeadPlan,
} from '../../../entity/consensus/certified-head-plan';
import { computeCanonicalEntityHash } from '../canonical-hash';
import type { PersistedStorageReadApi } from '../read/persisted-read';
import { hydratePersistedEntityReplicaSnapshot } from '../wal/snapshot';
import type { StorageReplicaMeta } from '../types';
import { assertPersistedJurisdictionsAvailable, resolvePersistedReplicaIdentity } from './identity';
import { assertCrossJLocalCohorts } from '../../../runtime/delivery/topology/cross-j-topology';

const installPersistedEntityReplicas = async (
  reads: PersistedStorageReadApi,
  env: RuntimeReplica,
  restoredStates: Map<string, EntityState>,
  targetHeight: number,
  latestHeight: number,
  selectedSnapshotHeight: number,
  usesLiveMaterializedCheckpoint: boolean,
): Promise<void> => {
  const isLatestRestore = targetHeight === latestHeight;
  const requiresExactReplica =
    isLatestRestore || usesLiveMaterializedCheckpoint || targetHeight === selectedSnapshotHeight;
  env.state.eReplicas = new Map();
  for (const [entityId, state] of restoredStates.entries()) {
    // A materialized checkpoint is emitted only when every local validator
    // replica for this Entity shares this exact committed state. Transient
    // validator lag lives in subsequent Runtime inputs and is reconstructed
    // by WAL replay; replica metadata must never embed another Entity graph.
    const stateEntityId = String(state.entityId || '').toLowerCase();
    if (stateEntityId !== entityId.toLowerCase()) {
      throw new Error(
        `STORAGE_RESTORE_REPLICA_STATE_ENTITY_MISMATCH: ` +
        `expected=${entityId.toLowerCase()} actual=${stateEntityId}`,
      );
    }
    assertCertifiedJHistoryIntegrity(state);
    const persistedMetas =
      isLatestRestore || usesLiveMaterializedCheckpoint
        ? await reads.readPersistedStorageReplicaMetas(env, entityId, state)
        : targetHeight === selectedSnapshotHeight
          ? await reads.readPersistedStorageSnapshotReplicaMetas(
              env,
              selectedSnapshotHeight,
              entityId,
              state,
            )
          : [];
    const metas = persistedMetas.length > 0 ? persistedMetas : [null];
    for (const meta of metas) {
      if (requiresExactReplica && !meta) {
        throw new Error(
          `STORAGE_RESTORE_REPLICA_META_REQUIRED:entity=${entityId}:` +
          `height=${targetHeight}:` +
          `source=${isLatestRestore ? 'head' : 'checkpoint'}`,
        );
      }
      const { signerId, isProposer } = resolvePersistedReplicaIdentity(
        entityId,
        state,
        meta,
        targetHeight,
        latestHeight,
      );
      const validatorJHistory = pruneFinalizedValidatorJHistory(
        meta?.jHistory,
        state.lastFinalizedJHeight,
      );
      try {
        assertValidatorJHistoryIntegrity(state, validatorJHistory);
      } catch (cause) {
        throw new Error(
          `STORAGE_RESTORE_VALIDATOR_J_HISTORY_INVALID:${entityId}:${meta?.signerId ?? 'unknown'}:` +
          `${cause instanceof Error ? cause.message : String(cause)}`,
          { cause },
        );
      }
      // Persisted Entity state is already an owned, validated decode. Local
      // validator replicas share that immutable committed root; speculative
      // work belongs in their overlays/candidates and must never clone the
      // unbounded Account or orderbook collections during recovery.
      // Process-local private keys are rederived from the authoritative
      // Runtime snapshot seed map after all persisted replicas are installed,
      // then asserted before the recovered Runtime can be returned or used.
      const { jHistory: _unpruned, jPrefixRound, ...persisted }: Partial<StorageReplicaMeta> = meta ?? {};
      const restoredReplica = hydratePersistedEntityReplicaSnapshot({
        ...persisted,
        entityId,
        signerId,
        isProposer,
        state,
        ...(validatorJHistory ? { jHistory: validatorJHistory } : {}),
      });
      if (!isRestoredLockValid(env, restoredReplica)) {
        throw new Error(`STORAGE_RESTORE_LOCKED_QC_INVALID:${entityId}:${signerId}`);
      }
      if (jPrefixRound && jPrefixRound.targetEntityHeight > state.height) {
        // A lagging validator may persist a round that the shared certified
        // Entity root has already passed. It has no authority after that root
        // is installed; only the exact next-height round may be restored.
        restoredReplica.jPrefixRound = restoreJPrefixRound(env, state, jPrefixRound);
      }
      env.state.eReplicas.set(
        formatReplicaKey(createReplicaKey(entityId, signerId)),
        restoredReplica,
      );
    }
  }
};

/**
 * Make the durable live graph the baseline of the next materialization diff.
 * Only a known previous root can name the rows that a change must delete, so
 * every path that installs or replaces that graph seeds it with these roots.
 */
export const seedPersistedStorageRoots = (env: RuntimeReplica, states: Iterable<EntityState>): void => {
  const entities = new Map<string, PersistedEntitySnapshot>();
  const accounts = new Map<string, PersistedAccountSnapshot>();
  const books = new Map<string, BookState>();
  for (const state of states) {
    const entityId = state.entityId.toLowerCase();
    entities.set(entityId, snapshotEntityStorageManifest(entityId, state));
    for (const [counterpartyId, account] of state.accounts) {
      accounts.set(
        `${entityId}\u0000${counterpartyId.toLowerCase()}`,
        snapshotAccountStorageManifest(entityId, counterpartyId, account),
      );
    }
    for (const [pairId, book] of state.orderbookExt?.books ?? []) books.set(`${entityId}\u0000${pairId}`, book);
  }
  env.infrastructure ??= {};
  env.infrastructure.storagePersistedEntities = entities;
  env.infrastructure.storagePersistedAccounts = accounts;
  env.infrastructure.storagePersistedBooks = books;
};

const verifyRestoredEntityLineage = (
  env: RuntimeReplica,
  restoredStates: Map<string, EntityState>,
): void => {
  const headPlan = buildCertifiedEntityHeadPlan(env);
  for (const [entityId, sharedState] of restoredStates) {
    const selected = headPlan.lookup.get(entityId.toLowerCase());
    if (!selected) {
      throw new Error(`STORAGE_RESTORE_LINEAGE_ENTITY_MISSING:${entityId}`);
    }
    const selectedHash = computeCanonicalEntityHash(selected.replica).hash;
    const sharedHash = computeCanonicalEntityHash({
      ...selected.replica,
      state: sharedState,
    }).hash;
    if (selectedHash !== sharedHash) {
      throw new Error(
        `STORAGE_RESTORE_SHARED_STATE_MISMATCH:entity=${entityId}:` +
        `selected=${selectedHash}:shared=${sharedHash}`,
      );
    }
  }
  applyCertifiedEntityHeadPlan(env, headPlan);
};

export const restorePersistedEntityGraph = async (
  reads: PersistedStorageReadApi,
  env: RuntimeReplica,
  restoredStates: Map<string, EntityState>,
  targetHeight: number,
  latestHeight: number,
  selectedSnapshotHeight: number,
  usesLiveMaterializedCheckpoint: boolean,
): Promise<void> => {
  await installPersistedEntityReplicas(
    reads,
    env,
    restoredStates,
    targetHeight,
    latestHeight,
    selectedSnapshotHeight,
    usesLiveMaterializedCheckpoint,
  );
  assertCrossJLocalCohorts(env);
  // Keep the exact hydrated roots as the next materialization baseline.
  // Identity-sharing is what lets nodeChangesSince emit only dirty Patricia
  // paths after restart; reading the same bytes into a second tree would make
  // the first update look like an O(all pages) rewrite.
  seedPersistedStorageRoots(env, restoredStates.values());
  assertPersistedJurisdictionsAvailable(env);
  await assertCertifiedRegistrationEvidenceStore(env);
  if (targetHeight === latestHeight) {
    verifyRestoredEntityLineage(env, restoredStates);
  }
};
