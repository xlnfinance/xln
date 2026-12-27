import { Level } from 'level';
import { assertReplicaJHistories } from '../../../jurisdiction/machine/local-history';
import { ensureRuntimeInfrastructure } from '../../../runtime/envelope/replica-envelope';
import type { RuntimeReplica } from '../../../runtime/types';
import { resolveStorageRuntimeConfig } from '../database/config';
import { computeCanonicalEntityHash } from '../canonical-hash';
import { computeCanonicalRuntimeStateHash } from '../hashes';
import {
  applyCertifiedEntityHeadPlan,
  buildCertifiedEntityHeadPlan,
} from '../../../entity/consensus/certified-head-plan';
import { STORAGE_SCHEMA_VERSION } from '../keys';
import { hydrateEntityStateFromStorage, projectAccountDoc, projectEntityCoreDoc } from '../read/projections';
import { buildStorageReplicaMetaCommitment } from '../replica/replicas';
import { replaceRestoredStorageBase } from '../index';
import {
  type StorageDbRole,
  removeStorageRestoreCleanupMarker,
  withStorageWriterLock,
  writeStorageRestoreCleanupMarker,
} from '../runtime-dbs';
import type { StorageDoc, StoragePersistenceBoundaryHook } from '../types';
import { buildStorageRuntimeMachineSnapshot, collectRuntimeBoardNodes } from '../wal/snapshot';
import { seedPersistedStorageRoots } from './entities';
import { resetRuntimeActivityViewAtFloor } from '../history/runtime-activity-view';
import { cutOffRuntimeHistoryUnlocked } from '../database/epoch-archive';

export interface PersistRestoredRuntimeDeps {
  getStorageDb(env: RuntimeReplica, role?: StorageDbRole): Level<Buffer, Buffer>;
  getRuntimeWalDb(env: RuntimeReplica): Level<Buffer, Buffer>;
  tryOpenStorageDb(env: RuntimeReplica, role?: StorageDbRole): Promise<boolean>;
  tryOpenRuntimeWalDb(env: RuntimeReplica): Promise<boolean>;
}

export interface PersistRestoredRuntimeOptions {
  onPersistenceBoundary?: StoragePersistenceBoundaryHook;
}

const collectCertifiedStorageDocs = (
  headPlan: ReturnType<typeof buildCertifiedEntityHeadPlan>,
): { docs: StorageDoc[]; canonicalEntityHashes: ReturnType<typeof computeCanonicalEntityHash>[] } => {
  const docs: StorageDoc[] = [];
  const canonicalEntityHashes: ReturnType<typeof computeCanonicalEntityHash>[] = [];

  for (const [entityId, selected] of headPlan.lookup.entries()) {
    const core = projectEntityCoreDoc(selected.state);
    // This is a cold recovery projection, not a machine clone: each decoded
    // value is projected once into the exact storage boundary representation.
    const accounts = new Map<string, ReturnType<typeof projectAccountDoc>>();
    for (const [counterpartyId, account] of selected.state.accounts) {
      accounts.set(String(counterpartyId || '').toLowerCase(), projectAccountDoc(account));
    }
    const books = new Map<string, NonNullable<typeof selected.state.orderbookExt>['books'] extends ReadonlyMap<string, infer B> ? B : never>();
    for (const [pairId, book] of selected.state.orderbookExt?.books ?? []) {
      books.set(String(pairId || '').trim(), book);
    }
    const projectedState = hydrateEntityStateFromStorage({ core, accounts, books });
    const expectedHash = computeCanonicalEntityHash(selected.replica);
    const projectedHash = computeCanonicalEntityHash({ ...selected.replica, state: projectedState });
    if (projectedHash.hash !== expectedHash.hash) {
      throw new Error(
        `RECOVERY_IMPORT_PROJECTED_ENTITY_HASH_MISMATCH:entity=${entityId}:` +
          `expected=${expectedHash.hash}:projected=${projectedHash.hash}`,
      );
    }
    canonicalEntityHashes.push(expectedHash);
    docs.push({ family: 'entity', entityId, value: core });

    for (const [counterpartyId, account] of accounts) {
      if (!counterpartyId || !account) continue;
      docs.push({ family: 'account', entityId, counterpartyId, value: account });
    }
    for (const [pairId, book] of books) {
      if (!pairId || !book) continue;
      docs.push({ family: 'book', entityId, pairId, value: book });
    }
  }
  return { docs, canonicalEntityHashes };
};

const readRestoredFrameCoordinates = (env: RuntimeReplica): { height: number; timestamp: number } => {
  const height = Number(env.state.height);
  const timestamp = Number(env.state.timestamp);
  if (!Number.isSafeInteger(height) || height <= 0) throw new Error('RECOVERY_PERSIST_HEIGHT_REQUIRED');
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
    throw new Error('RECOVERY_PERSIST_TIMESTAMP_INVALID');
  }
  return { height, timestamp };
};

const persistRestoredRuntimeStateUnlocked = async (
  deps: PersistRestoredRuntimeDeps,
  env: RuntimeReplica,
  coordinates: { height: number; timestamp: number },
  options: PersistRestoredRuntimeOptions,
): Promise<void> => {
  assertReplicaJHistories(env.state.eReplicas.values());
  const headPlan = buildCertifiedEntityHeadPlan(env);
  const materialized = collectCertifiedStorageDocs(headPlan);
  const certifiedBoardNodes = collectRuntimeBoardNodes(env);
  const { snapshotPeriodFrames, retainSnapshots, epochMaxBytes, accountMerkleRadix } =
    resolveStorageRuntimeConfig(env);
  const runtimeOutputs = env.pendingNetworkOutputs ?? [];
  const runtimeMachine = buildStorageRuntimeMachineSnapshot(env);
  const canonicalStateHash = computeCanonicalRuntimeStateHash(
    coordinates.height,
    coordinates.timestamp,
    materialized.canonicalEntityHashes,
  );

  if (!(await deps.tryOpenStorageDb(env, 'current'))) {
    throw new Error('RECOVERY_PERSIST_STORAGE_OPEN_FAILED');
  }
  if (!(await deps.tryOpenRuntimeWalDb(env))) throw new Error('RECOVERY_PERSIST_RUNTIME_WAL_OPEN_FAILED');

  await replaceRestoredStorageBase({
    currentDb: deps.getStorageDb(env, 'current'),
    walDb: deps.getRuntimeWalDb(env),
    ...coordinates,
    docs: materialized.docs,
    replicaMetas: buildStorageReplicaMetaCommitment(env, headPlan).entries,
    headConfig: {
      schemaVersion: STORAGE_SCHEMA_VERSION,
      snapshotPeriodFrames,
      retainSnapshots,
      epochMaxBytes,
      accountMerkleRadix,
    },
    canonicalEntityHashes: materialized.canonicalEntityHashes,
    canonicalStateHash,
    runtimeMachine,
    runtimeOutputs,
    certifiedBoardNodes: Array.from(certifiedBoardNodes, ([hash, node]) => ({ hash, node })),
    // 2-phase crash-atomic archive cleanup: write a durable marker before the
    // single atomic WAL batch; drop obsolete archives and remove the marker
    // right after commit. Recovery replays or discards based on exact match.
    onBeforeAuthoritativeSwap: async ({ height, postStateHash }) => {
      await writeStorageRestoreCleanupMarker(env, { version: 1, height, postStateHash });
    },
    onAfterAuthoritativeSwap: async () => {
      await cutOffRuntimeHistoryUnlocked(env, { retainArchivedEpochs: 0 });
      await removeStorageRestoreCleanupMarker(env);
    },
    ...(options.onPersistenceBoundary ? { onPersistenceBoundary: options.onPersistenceBoundary } : {}),
  });
  // Publish the same full current heads in RAM only after the atomic storage
  // swap succeeds. No separate Entity/Account history is persisted.
  applyCertifiedEntityHeadPlan(env, headPlan);
  seedPersistedStorageRoots(env, Array.from(headPlan.lookup.values(), ({ state }) => state));
  const state = ensureRuntimeInfrastructure(env);
  state.currentStorageOverlayMarks = new Map();
  delete state.storageAuxiliaryRootsState;
  delete state.storageReplicaMetaKeys;
  state.pendingCertifiedBoardNodes = new Map();
  state.storageWalRecovered = false;
  env.persistenceLastMaterializedHeight = coordinates.height;
  await resetRuntimeActivityViewAtFloor(env, coordinates.height);
};

// Import replaces the entire local persistence base. It is never appended to the
// previous WAL: the recovered checkpoint becomes the first authoritative local frame.
export const persistRestoredRuntimeState = async (
  deps: PersistRestoredRuntimeDeps,
  env: RuntimeReplica,
  options: PersistRestoredRuntimeOptions = {},
): Promise<void> => {
  const coordinates = readRestoredFrameCoordinates(env);
  await withStorageWriterLock(env, () => persistRestoredRuntimeStateUnlocked(deps, env, coordinates, options));
};
