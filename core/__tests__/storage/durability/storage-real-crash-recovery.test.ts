import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Level } from 'level';

import {
  closeInfraDb,
  closeRuntimeDb,
  createEmptyEnv,
  enqueueRuntimeInput,
  getRuntimeWalDb,
  getRuntimeStorageDb,
  loadEnvFromDB,
  loadEnvFromStorageByReplay,
  processRuntime,
  saveEnvToDB,
  tryOpenStorageDb,
} from '../../../runtime';
import { createCheckpointBarrierRuntimeTx } from '../../../runtime/checkpoint/barrier';
import { deriveSignerAddressSync, verifyAccountSignature } from '../../../account/crypto';
import { requireEntityEncryptionPrivateKey } from '../../../entity/auth/crypto';
import { provisionTestEntityEncryptionKey } from '../../../qa/entity-creation-fixture';
import { ENTITY_FRAME_EVENT_COLLECTOR } from '../../../entity/frame-events';
import {
  buildEntityLeaderCertificate,
  buildEntityLeaderVoteBody,
  getEntityLeaderState,
  hashEntityLeaderVoteBody,
} from '../../../entity/consensus/leader';
import { buildJPrefixCertificate } from '../../../jurisdiction/machine/history/j-prefix-consensus';
import { generateNumberedEntityId } from '../../../entity/factory';
import { verifyHankoForHash } from '../../../hanko/signing';
import {
  getCertifiedBoardNodeStore,
  resolveObserverCertifiedBoardHash,
} from '../../../jurisdiction/machine/board-registry';
import type { CertifiedBoardPatriciaNode } from '../../../types/entity-board-registry';
import { dbRootPath } from '../../../runtime/replica/platform';
import { computeCanonicalStateHashFromEnv } from '../../../node/storage/canonical-hash';
import { buildCertifiedEntityHeadPlan } from '../../../entity/consensus/certified-head-plan';
import {
  listArchivedWalEpochs,
  readStorageHead,
  readStorageFrameRecord,
  loadEntityStatesAtHeightFromStorage,
  recoverStorageDbFromWal,
  type StoragePersistenceBoundary,
} from '../../../node/storage';
import { decodeBuffer, encodeBuffer } from '../../../node/storage/codec/codec';
import { createSnapshot } from '../../../node/storage/database/lifecycle';
import { createSnapshotEntityGraphView } from '../../../node/storage/database/snapshot-graph-view';
import { iterateKeys, readRawOrNull } from '../../../node/storage/database/level';
import { readEntityStorageLayout } from '../../../node/storage/schema/entity/layout';
import { validatePersistedCertifiedBoardPathNode } from '../../../node/storage/schema/authoritative-schema';
import {
  KEY_HEAD,
  keyCertifiedBoardNodePrefix,
  keyLiveEntity,
  keyLiveReplicaMeta,
  keySnapshotAccountPrefix,
  keySnapshotBookPrefix,
  keySnapshotEntityPrefix,
  keySnapshotManifest,
  keySnapshotGraphPrefix,
  keySnapshotReplicaMetaPrefix,
} from '../../../node/storage/keys';
import { validateStorageReplicaMeta } from '../../../node/storage/replica/replica-meta-validation';
import type { ResolvedStorageRuntimeConfig } from '../../../node/storage/database/config';

const fixture = join(import.meta.dir, '..', '..', 'fixtures/storage/storage-crash-boundary-child.ts');
const namespaces: string[] = [];
const config: ResolvedStorageRuntimeConfig = {
  enabled: true,
  snapshotPeriodFrames: 1,
  retainSnapshots: 1,
  epochMaxBytes: 1_000_000_000,
  materializePeriodFrames: 1_000,
  canonicalHashPeriodFrames: 1,
  accountMerkleRadix: 16,
};

afterEach(() => {
  for (const id of namespaces.splice(0)) {
    for (const suffix of ['', '-storage-current', '-storage-previous', '-wal', '-history-views', '-events', '-infra']) {
      rmSync(join(dbRootPath, id + suffix), { recursive: true, force: true });
    }
    try {
      for (const name of readdirSync(dbRootPath)) {
        if (name.startsWith(`${id}-wal-epoch-`)) {
          rmSync(join(dbRootPath, name), { recursive: true, force: true });
        }
      }
    } catch {
      // root dir may not exist yet
    }
  }
});

const crashAt = async (
  boundary: StoragePersistenceBoundary | 'after-leader-certificate',
  mode: 'first-frame' | 'ordinary-tail' | 'rotation' = 'rotation',
) => {
  mkdirSync(dbRootPath, { recursive: true });
  const seed = `storage ${mode} ${boundary} ${process.pid} ${crypto.randomUUID()}`;
  const runtimeId = deriveSignerAddressSync(seed, '1').toLowerCase();
  namespaces.push(runtimeId);
  const child = Bun.spawn({
    cmd: [process.execPath, fixture, seed, boundary, mode],
    cwd: join(import.meta.dir, '..', '..', '..', '..'),
    env: { ...process.env, XLN_DB_PATH: dbRootPath },
    stdout: 'ignore',
    stderr: 'pipe',
  });
  const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect(exitCode, stderr).toBe(137);
  expect(child.signalCode, stderr).toBe('SIGKILL');
  return { runtimeId, seed };
};

const countSnapshotBodyKeys = async (db: ReturnType<typeof getRuntimeWalDb>, height: number): Promise<number> => {
  let count = 0;
  for (const prefix of [
    keySnapshotEntityPrefix(height),
    keySnapshotAccountPrefix(height),
    keySnapshotBookPrefix(height),
    keySnapshotReplicaMetaPrefix(height),
  ]) {
    for await (const _key of iterateKeys(db, { prefix })) count += 1;
  }
  return count;
};

describe('real process storage crash recovery', () => {
  test('restores frame one from the authoritative materialized graph before snapshot publication', async () => {
    const { runtimeId, seed } = await crashAt('after-authoritative-commit', 'first-frame');

    const restored = await loadEnvFromDB(runtimeId, seed);
    if (!restored) throw new Error('frame-one crash fixture did not restore');
    try {
      expect(restored.state.height).toBe(1);
      expect(restored.state.eReplicas.size).toBe(2);
      const entityId = generateNumberedEntityId(2).toLowerCase();
      const signerB = deriveSignerAddressSync(seed, '2').toLowerCase();
      const replica = Array.from(restored.state.eReplicas.values()).find(candidate =>
        candidate.entityId === entityId && candidate.signerId === signerB,
      );
      expect(replica?.state.height).toBe(1);
      expect(replica).not.toHaveProperty('htlcNotes');
      const head = await readStorageHead(getRuntimeWalDb(restored));
      expect(head?.latestSnapshotHeight).toBe(0);
      expect(head?.latestMaterializedHeight).toBe(1);
    } finally {
      await closeRuntimeDb(restored);
      await closeInfraDb(restored);
    }
  }, 30_000);

  test('a SIGKILL with a pending leader certificate restores both signed votes from the WAL tail', async () => {
    const { runtimeId, seed } = await crashAt('after-leader-certificate');
    const restored = await loadEnvFromDB(runtimeId, seed);
    if (!restored) throw new Error('leader vote crash fixture did not restore');
    try {
      const head = await readStorageHead(getRuntimeWalDb(restored));
      expect(head?.latestHeight).toBe(3);
      expect(head?.latestMaterializedHeight).toBe(1);
      expect(head?.latestSnapshotHeight).toBe(1);
      const entityId = generateNumberedEntityId(2).toLowerCase();
      const signerB = deriveSignerAddressSync(seed, '2').toLowerCase();
      const replica = restored.state.eReplicas.get(`${entityId}:${signerB}`);
      if (!replica?.leaderVotes) throw new Error('signed leader votes missing after restart');
      expect(replica.leaderVotes.size).toBe(2);
      expect(replica.pendingLeaderCertificate?.toView).toBe(1);
      expect(replica.pendingLeaderCertificate?.votes.size).toBe(2);
      const body = buildEntityLeaderVoteBody(replica.state);
      for (const voterId of [runtimeId, signerB]) {
        const vote = replica.leaderVotes.get(voterId);
        if (!vote) throw new Error('expected validator vote missing');
        expect(verifyAccountSignature(restored, voterId, hashEntityLeaderVoteBody(body), vote.signature)).toBe(true);
      }
      expect(replica.pendingLeaderCertificate).toEqual(buildEntityLeaderCertificate(body, replica.leaderVotes));
      expect(replica.lastConsensusProgressAt).toBe(restored.state.timestamp);
    } finally {
      await closeRuntimeDb(restored);
      await closeInfraDb(restored);
    }
  }, 30_000);

  test('SIGKILL between snapshots preserves one J attempt and its history after loss of the current DB', async () => {
    const { runtimeId, seed } = await crashAt('after-authoritative-commit', 'ordinary-tail');
    rmSync(`${join(dbRootPath, runtimeId)}-storage-current`, { recursive: true });

    const restored = await loadEnvFromDB(runtimeId, seed);
    if (!restored) throw new Error('ordinary WAL tail did not restore');
    const outbox = structuredClone(restored.infrastructure?.pendingCommittedJOutbox ?? []);
    try {
      const wal = getRuntimeWalDb(restored);
      expect(await readStorageHead(wal)).toMatchObject({
        latestHeight: 2, latestMaterializedHeight: 1, latestSnapshotHeight: 1,
      });
      expect(restored.state.height).toBe(2);
      expect((await readStorageFrameRecord(wal, 2))?.canonicalStateHash).toBe(computeCanonicalStateHashFromEnv(restored));
      expect(outbox).toHaveLength(1);
      expect(outbox[0]?.jTxs).toHaveLength(1);
      const batch = outbox[0]?.jTxs[0];
      if (batch?.type !== 'batch') throw new Error('J batch missing from WAL tail');
      expect(batch.data.runtimeSubmitAttempt).toMatchObject({ attemptNumber: 1, attemptedAt: restored.state.timestamp });
      expect(restored.state.eReplicas.get(`${batch.entityId}:${runtimeId}`)?.jSubmitState).toMatchObject({
        entityNonce: 1, submitAttempts: 1, lastSubmittedAt: restored.state.timestamp, batchHash: batch.data.batchHash,
      });

      // Advance the materialized graph. Height two must still replay from snapshot one.
      enqueueRuntimeInput(restored, { runtimeTxs: [createCheckpointBarrierRuntimeTx()], entityInputs: [] });
      await processRuntime(restored, []);
      const head = await readStorageHead(wal);
      expect(head).toMatchObject({ latestHeight: 3, latestMaterializedHeight: 3, latestSnapshotHeight: 1 });
      expect(await readStorageHead(getRuntimeStorageDb(restored))).toEqual(head);
    } finally {
      await closeRuntimeDb(restored);
      await closeInfraDb(restored);
    }

    for (const height of [1, 2, 3]) {
      const replay = await loadEnvFromStorageByReplay(runtimeId, seed, height, { readOnly: true });
      if (!replay) throw new Error(`missing replay at height ${height}`);
      try {
        expect(replay.env.state.height).toBe(height);
        expect(replay.checkpointHeight).toBe(height === 3 ? 3 : 1);
        const frame = await readStorageFrameRecord(getRuntimeWalDb(replay.env), height);
        expect(frame?.canonicalStateHash).toBe(computeCanonicalStateHashFromEnv(replay.env));
        expect(replay.env.infrastructure?.pendingCommittedJOutbox ?? []).toEqual(height === 1 ? [] : outbox);
      } finally {
        await closeRuntimeDb(replay.env);
        await closeInfraDb(replay.env);
      }
    }
  }, 30_000);

  for (const boundary of [
    'after-authoritative-commit',
    'after-current-cache-commit',
    'after-snapshot-body-batch',
    'after-snapshot-manifest',
    'after-snapshot-wal-publish',
    'after-snapshot-retention-prune',
    'after-replay-prune',
    'after-snapshot-wal-head',
    'after-snapshot-current-head',
  ] satisfies StoragePersistenceBoundary[]) {
    test(`restores exact replica progress after SIGKILL during forced epoch rotation ${boundary}`, async () => {
      const { runtimeId, seed } = await crashAt(boundary);

      const restored = await loadEnvFromDB(runtimeId, seed);
      if (!restored) throw new Error('real crash fixture did not restore');
      try {
        expect(restored.state.height).toBe(2);
        const signerA = deriveSignerAddressSync(seed, '1').toLowerCase();
        const signerB = deriveSignerAddressSync(seed, '2').toLowerCase();
        const entityId = generateNumberedEntityId(2).toLowerCase();
        const expectedKeys = provisionTestEntityEncryptionKey(restored, entityId);
        const replica = Array.from(restored.state.eReplicas.values()).find((candidate) => (
          candidate.entityId === entityId && candidate.signerId === signerB
        ));
        expect(replica?.state.height).toBe(1);
        expect(replica && Object.hasOwn(replica.state, 'messages')).toBeFalse();
        expect(replica?.state.entityEncryptionPublicKey).toBe(expectedKeys.publicKey);
        expect(requireEntityEncryptionPrivateKey(restored, entityId))
          .toBe(expectedKeys.privateKey);
        expect(replica && Object.hasOwn(replica, 'entityEncPrivKey')).toBeFalse();
        expect(replica).not.toHaveProperty('htlcNotes');
        // The full certified H1 head is the durable replica-meta endpoint:
        // restore installs it exactly (storage/recovery/entities.ts) and the
        // next checkpoint lineage plan requires it to be present
        // (STORAGE_ENTITY_CERTIFIED_HEAD_REQUIRED).
        expect(replica?.certifiedFrameHead?.frame.height).toBe(1);
        expect(replica?.certifiedFrameHead?.frame.hash).toMatch(/^0x[0-9a-f]{64}$/);
        expect(replica?.certifiedFrameHead?.frame.hash).toBe(replica?.state.prevFrameHash);
        expect(replica ? getEntityLeaderState(replica.state) : undefined).toEqual({
          activeValidatorId: signerA,
          view: 0,
          changedAtHeight: 0,
        });
        expect(replica?.leaderVotes?.size ?? 0).toBe(0);
        expect(replica?.pendingLeaderCertificate).toBeUndefined();
        expect(replica?.lastConsensusProgressAt).toBe(12_345);
        expect(replica?.jPrefixRound?.targetEntityHeight).toBe(2);
        expect(replica?.jPrefixRound?.attestations.size).toBe(2);
        const rebuiltJPrefixCertificate = replica
          ? buildJPrefixCertificate(replica.state, replica.jPrefixRound!.attestations)
          : null;
        expect(rebuiltJPrefixCertificate).not.toBeNull();
        expect(replica?.jPrefixRound?.certificate).toEqual(rebuiltJPrefixCertificate!);
        expect([...replica!.jPrefixRound!.certificate!.attestations.keys()])
          .toEqual([signerA, signerB].sort());
        expect(replica?.jPrefixRound?.certificate?.selected.scannedThroughHeight).toBe(7);
        expect(replica?.jHistory).toEqual({
          jurisdictionRef: 'stack:31337:0x000000000000000000000000000000000000dead',
          scannedThroughHeight: 7,
          contiguousThroughHeight: 7,
          tipBlockHash: `0x${'ab'.repeat(32)}`,
          eventBlocks: new Map(),
          // Finalized H1-H2 are already committed by Entity consensus and are
          // not duplicated in validator-local pending history.
          blockHashes: new Map(Array.from({ length: 5 }, (_, index) => {
            const height = index + 3;
            return [
              height,
              height === 7
                ? `0x${'ab'.repeat(32)}`
                : `0x${height.toString(16).padStart(2, '0').repeat(32)}`,
            ];
          })),
        });

        const submitReplica = Array.from(restored.state.eReplicas.values()).find((candidate) => (
          candidate.entityId === entityId && candidate.signerId === signerA
        ));
        expect(submitReplica?.state.height).toBe(1);
        // The synced Runtime checkpoint restores each validator replica's
        // exact certified head; both validators converge on the same H1 link.
        expect(submitReplica?.certifiedFrameHead?.frame.height).toBe(1);
        expect(submitReplica?.certifiedFrameHead).toEqual(replica?.certifiedFrameHead);
        expect(submitReplica?.state.entityEncryptionPublicKey).toBe(expectedKeys.publicKey);
        expect(requireEntityEncryptionPrivateKey(restored, entityId))
          .toBe(expectedKeys.privateKey);
        expect(submitReplica && Object.hasOwn(submitReplica, 'entityEncPrivKey'))
          .toBeFalse();
        expect(submitReplica).not.toHaveProperty('htlcNotes');
        const certifiedBoardHash = submitReplica
          ? resolveObserverCertifiedBoardHash(
              submitReplica.state,
              getCertifiedBoardNodeStore(restored),
              entityId,
            )
          : null;
        expect(certifiedBoardHash).toMatch(/^0x[0-9a-f]{64}$/);
        expect(getCertifiedBoardNodeStore(restored).size).toBeGreaterThanOrEqual(3);
        const witness = submitReplica?.hankoWitness?.values().next().value;
        expect(witness?.type).toBe('jBatch');
        expect(witness && certifiedBoardHash
          ? (await verifyHankoForHash(
              witness.hanko,
              submitReplica!.hankoWitness!.keys().next().value!,
              entityId,
              restored,
              // A company number belongs to one network, so the restored state says which.
              { registeredBoardHash: certifiedBoardHash, observerState: submitReplica!.state },
            )).valid
          : false).toBe(true);
        expect(submitReplica?.jSubmitState).toMatchObject({
          entityNonce: 1,
          submitAttempts: 1,
        });
        expect(restored.infrastructure?.pendingCommittedJOutbox).toHaveLength(1);
        const pendingBatch = restored.infrastructure?.pendingCommittedJOutbox?.[0]?.jTxs[0];
        expect(pendingBatch?.type).toBe('batch');
        expect(pendingBatch?.type === 'batch' ? pendingBatch.data.runtimeSubmitAttempt : undefined)
          .toMatchObject({
            attemptNumber: 1,
            attemptedAt: submitReplica?.jSubmitState?.lastSubmittedAt,
          });

        const historyDb = getRuntimeWalDb(restored);
        const currentDb = getRuntimeStorageDb(restored);
        const historyHead = await readStorageHead(historyDb);
        expect(historyHead?.latestHeight).toBe(2);
        const frame = await readStorageFrameRecord(historyDb, 2);
        expect(frame?.canonicalStateHash).toBe(computeCanonicalStateHashFromEnv(restored));
        await recoverStorageDbFromWal({ db: currentDb, walDb: historyDb, config });
        expect(await readStorageHead(currentDb)).toEqual(historyHead);
        expect(await readRawOrNull(currentDb, keyLiveReplicaMeta(entityId, signerB))).toBeNull();
        expect(await readRawOrNull(currentDb, keyLiveReplicaMeta(entityId, signerA))).toBeNull();

        restored.state.height += 1;
        restored.state.timestamp += 1;
        await saveEnvToDB(restored, { runtimeTxs: [], entityInputs: [] }, [], new Map());
        const committedHead = await readStorageHead(getRuntimeWalDb(restored));
        expect(committedHead?.latestHeight).toBe(3);
        const committedFrame = await readStorageFrameRecord(getRuntimeWalDb(restored), 3);
        expect(committedFrame?.canonicalStateHash).toBe(computeCanonicalStateHashFromEnv(restored));
        expect(await tryOpenStorageDb(restored, 'current')).toBe(true);
        const liveCurrentDb = getRuntimeStorageDb(restored, 'current');
        expect(liveCurrentDb.status).toBe('open');
      } finally {
        await closeRuntimeDb(restored);
        await closeInfraDb(restored);
      }
    }, 30_000);
  }

  test('snapshot cleanup fails loud when HEAD publishes a manifest-less body', async () => {
    const { runtimeId, seed } = await crashAt('after-snapshot-body-batch');

    const restored = await loadEnvFromDB(runtimeId, seed);
    if (!restored) throw new Error('published orphan corruption fixture did not restore');
    try {
      const historyDb = getRuntimeWalDb(restored);
      const currentDb = getRuntimeStorageDb(restored);
      const head = await readStorageHead(historyDb);
      if (!head) throw new Error('published orphan corruption head missing');
      expect(await countSnapshotBodyKeys(historyDb, 2)).toBeGreaterThan(0);
      expect(await readRawOrNull(historyDb, keySnapshotManifest(2))).toBeNull();
      await historyDb.put(KEY_HEAD, encodeBuffer({ ...head, latestSnapshotHeight: 2 }));

      await expect(createSnapshot(currentDb, historyDb, 3, restored.state.timestamp + 1))
        .rejects.toThrow('STORAGE_VERIFY_SNAPSHOT_MANIFEST_MISSING: height=2');
      expect(await countSnapshotBodyKeys(historyDb, 2)).toBeGreaterThan(0);
    } finally {
      await closeRuntimeDb(restored);
      await closeInfraDb(restored);
    }
  }, 30_000);

  for (const boundary of [
    'after-snapshot-body-batch',
    'after-snapshot-manifest',
  ] satisfies StoragePersistenceBoundary[]) {
    test(`next writer collects the unpublished snapshot after SIGKILL ${boundary}`, async () => {
      const { runtimeId, seed } = await crashAt(boundary);

      const restored = await loadEnvFromDB(runtimeId, seed);
      if (!restored) throw new Error('snapshot orphan cleanup fixture did not restore');
      try {
        const historyDb = getRuntimeWalDb(restored);
        const beforeHead = await readStorageHead(historyDb);
        expect(beforeHead?.latestHeight).toBe(2);
        expect(beforeHead?.latestSnapshotHeight).toBe(1);
        expect(await countSnapshotBodyKeys(historyDb, 2)).toBeGreaterThan(0);
        expect(Boolean(await readRawOrNull(historyDb, keySnapshotManifest(2))))
          .toBe(boundary === 'after-snapshot-manifest');

        restored.runtimeConfig.storage = {
          ...restored.runtimeConfig.storage,
          snapshotPeriodFrames: 1,
          retainSnapshots: 3,
        };
        restored.state.height += 1;
        restored.state.timestamp += 1;
        await saveEnvToDB(restored, { runtimeTxs: [], entityInputs: [] }, [], new Map());
        const liveHistoryDb = getRuntimeWalDb(restored);

        expect((await readStorageHead(liveHistoryDb))?.latestSnapshotHeight).toBe(3);
        expect(await countSnapshotBodyKeys(liveHistoryDb, 2)).toBe(0);
        expect(await readRawOrNull(liveHistoryDb, keySnapshotManifest(2))).toBeNull();
        // Frame 3 rotated the WAL epoch from [1..3] because the crash fixture
        // filled epochReplayBytes to epochMaxBytes: published snapshot 1 lives
        // inside the immutable archive, and orphan snapshot 2 was collected first.
        const archivedEpochs = await listArchivedWalEpochs(restored);
        expect(archivedEpochs.length).toBe(1);
        expect(archivedEpochs[0]!.startHeight).toBe(1);
        expect(archivedEpochs[0]!.endHeight).toBe(3);
        const archiveDb = new Level<Buffer, Buffer>(archivedEpochs[0]!.path, {
          valueEncoding: 'buffer',
          keyEncoding: 'binary',
        });
        await archiveDb.open();
        try {
          expect(await countSnapshotBodyKeys(archiveDb, 1)).toBeGreaterThan(0);
          expect(await readRawOrNull(archiveDb, keySnapshotManifest(1))).toBeTruthy();
          expect(await countSnapshotBodyKeys(archiveDb, 2)).toBe(0);
          expect(await readRawOrNull(archiveDb, keySnapshotManifest(2))).toBeNull();
        } finally {
          await archiveDb.close();
        }
      } finally {
        await closeRuntimeDb(restored);
        await closeInfraDb(restored);
      }
    }, 30_000);
  }

  test('rebuilds a completely deleted current cache from published history', async () => {
    const { runtimeId, seed } = await crashAt('after-snapshot-current-head');
    rmSync(`${join(dbRootPath, runtimeId)}-storage-current`, { recursive: true, force: true });

    const restored = await loadEnvFromDB(runtimeId, seed);
    if (!restored) throw new Error('deleted-cache fixture did not restore from history');
    try {
      const historyDb = getRuntimeWalDb(restored);
      const currentDb = getRuntimeStorageDb(restored);
      const recovery = await recoverStorageDbFromWal({ db: currentDb, walDb: historyDb, config });
      expect(recovery.recovered).toBe(true);
      expect(await readStorageHead(currentDb)).toEqual(await readStorageHead(historyDb));

      const entityId = generateNumberedEntityId(2).toLowerCase();
      const rebuiltState = (await loadEntityStatesAtHeightFromStorage({
        env: restored,
        tryOpenDb: tryOpenStorageDb,
        getRuntimeDb: getRuntimeStorageDb,
      })).get(entityId) ?? null;
      // Shared storage materializes the certified Entity lineage, not an
      // arbitrary validator-local replica selected by Map insertion order.
      const restoredState = buildCertifiedEntityHeadPlan(restored).lookup.get(entityId)?.state;
      if (!restoredState) throw new Error('missing certified Entity state');
      const expectedSharedState = { ...restoredState };
      Reflect.deleteProperty(expectedSharedState, ENTITY_FRAME_EVENT_COLLECTOR);
      expect(rebuiltState).toEqual(expectedSharedState);
      expect(rebuiltState
        ? resolveObserverCertifiedBoardHash(
            rebuiltState,
            getCertifiedBoardNodeStore(restored),
            entityId,
          )
        : null).toMatch(/^0x[0-9a-f]{64}$/);
      expect(await readRawOrNull(currentDb, keyLiveReplicaMeta(
        entityId,
        deriveSignerAddressSync(seed, '1').toLowerCase(),
      ))).toBeNull();
    } finally {
      await closeRuntimeDb(restored);
      await closeInfraDb(restored);
    }
  }, 30_000);

  test('rejects replica metadata mutated outside the atomic frame commit', async () => {
    const { runtimeId, seed } = await crashAt('after-snapshot-current-head');

    const signerB = deriveSignerAddressSync(seed, '2').toLowerCase();
    const entityId = generateNumberedEntityId(2).toLowerCase();
    const probe = createEmptyEnv(seed);
    probe.runtimeId = runtimeId;
    probe.dbNamespace = runtimeId;
    const historyDb = getRuntimeWalDb(probe);
    await historyDb.open();
    const key = keyLiveReplicaMeta(entityId, signerB);
    const meta = validateStorageReplicaMeta(decodeBuffer(await historyDb.get(key)), 'crash fixture');
    await historyDb.put(key, encodeBuffer({ ...meta, lastConsensusProgressAt: 99_999 }), { sync: true });
    await closeRuntimeDb(probe);
    await closeInfraDb(probe);

    // Restore binds replica metadata into the replayed frame's post-state root.
    await expect(loadEnvFromDB(runtimeId, seed)).rejects.toThrow(
      'STORAGE_RESTORE_REPLAY_HASH_MISMATCH',
    );
  }, 30_000);

  for (const corruption of ['missing', 'tampered'] as const) {
    test(`halts fresh restore on ${corruption} authoritative certified-board node`, async () => {
      const { runtimeId, seed } = await crashAt('after-snapshot-current-head');

      const entityId = generateNumberedEntityId(2).toLowerCase();
      const probe = createEmptyEnv(seed);
      probe.runtimeId = runtimeId;
      probe.dbNamespace = runtimeId;
      const historyDb = getRuntimeWalDb(probe);
      await historyDb.open();
      const stored = await readEntityStorageLayout(
        createSnapshotEntityGraphView(historyDb, 2),
        entityId,
        keyLiveEntity(entityId),
      );
      if (!stored) throw new Error('certified-board corruption Entity graph missing');
      const core = stored.doc;
      const root = core.certifiedBoardState?.boardRegistryRoot;
      if (!root) throw new Error('certified-board corruption fixture root missing');
      const boardPrefixes = [
        keyCertifiedBoardNodePrefix(entityId),
        keySnapshotGraphPrefix(2, keyCertifiedBoardNodePrefix(entityId)),
      ];
      const rootKeys: Buffer[] = [];
      let rootRow: ReturnType<typeof validatePersistedCertifiedBoardPathNode> | undefined;
      for (const prefix of boardPrefixes) {
        for await (const key of iterateKeys(historyDb, { prefix })) {
          const row = validatePersistedCertifiedBoardPathNode(decodeBuffer(await historyDb.get(key)));
          if (row.hash === root) {
            rootKeys.push(key);
            rootRow ??= row;
          }
        }
      }
      if (rootKeys.length === 0 || !rootRow) throw new Error('certified-board corruption root row missing');
      if (corruption === 'missing') {
        for (const key of rootKeys) await historyDb.del(key, { sync: true });
      } else {
        const node: CertifiedBoardPatriciaNode = rootRow.node;
        const tampered = node.type === 'branch'
          ? { ...node, left: node.right, right: node.left }
          : {
              ...node,
              record: { ...node.record, transactionHash: `0x${'99'.repeat(32)}` },
            };
        for (const key of rootKeys) {
          await historyDb.put(key, encodeBuffer({ ...rootRow, node: tampered }), { sync: true });
        }
      }
      await closeRuntimeDb(probe);
      await closeInfraDb(probe);

      // Remove the rebuildable cache so no stale current-only node can mask an
      // authoritative history failure during the new restore attempt.
      rmSync(`${join(dbRootPath, runtimeId)}-storage-current`, { recursive: true, force: true });
      await expect(loadEnvFromDB(runtimeId, seed)).rejects.toThrow(
        corruption === 'missing'
          ? /(?:CERTIFIED_BOARD_PATH_NODE_MISSING|STORAGE_VERIFY_SNAPSHOT_DOC_COUNT_MISMATCH)/
          : 'CERTIFIED_BOARD_PATH_NODE_CORRUPT',
      );
    }, 30_000);
  }
});

/** The limit makes the operating system refuse the write that would pass it, where a full disk would refuse it too. */
const runPayments = async (dbRoot: string, fileLimitKiB: string, ...args: string[]) => {
  const child = Bun.spawn({
    // Without the trap the refused write would kill the process by a signal, which a full disk never does.
    cmd: ['bash', '-c', 'trap "" XFSZ; ulimit -f "$1"; shift; exec "$@"', 'bash', fileLimitKiB, process.execPath,
      join(import.meta.dir, '..', '..', 'fixtures/storage/disk/disk-full-child.ts'), ...args],
    cwd: join(import.meta.dir, '..', '..', '..', '..'),
    env: { ...process.env, XLN_DB_PATH: dbRoot, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  expect(exitCode, `${stdout.slice(-2_000)}\n${stderr}`).toBe(0);
  return stdout;
};

test('a disk that fills up while people pay halts the Runtime, which goes on without a loss after space is made', async () => {
  const dbRoot = mkdtempSync(join(tmpdir(), 'xln-disk-full-'));
  try {
    const stdout = await runPayments(dbRoot, '1024', 'pay');
    expect(stdout).toMatch(/^HALTED .*(?:File too large|IO error)/m);
    const last = [...stdout.matchAll(/^PAID (\d+) (\d+)$/gm)].at(-1);
    if (!last?.[1] || !last[2]) throw new Error(`the disk was full before the first payment:\n${stdout}`);
    await runPayments(dbRoot, 'unlimited', 'recover', last[1], last[2]);
  } finally {
    rmSync(dbRoot, { recursive: true, force: true });
  }
}, 60_000);
