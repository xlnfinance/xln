import { afterEach, describe, expect, test } from 'bun:test';
import { rmSync } from 'fs';
import { join } from 'path';

import {
  deriveSignerAddressSync,
  deriveSignerKeySync,
  registerSignerKey,
  signAccountFrame,
} from '../../../../account/crypto';
import {
  buildEntityLeaderVoteBody,
  hashEntityLeaderVoteBody,
} from '../../../../entity/consensus/leader';
import { generateLazyEntityId } from '../../../../entity/factory';
import { provisionTestEntityEncryptionKey } from '../../../helpers/cross-j';
import { initCrontab } from '../../../../entity/scheduler';
import { dbRootPath } from '../../../../runtime/replica/platform';
import {
  buildRuntimeRecoveryBundle,
  validateRuntimeRecoveryBundle,
} from '../../../../node/storage/recovery/bundle';
import {
  applyRuntimeInput,
  closeInfraDb,
  closeRuntimeDb,
  createEmptyEnv,
  enqueueRuntimeInput,
  loadEnvFromDB,
  processRuntime,
  readPersistedFrameJournal,
  restoreEnvFromRecoveryBundles,
} from '../../../../runtime';
import type { EntityLeaderTimeoutVote, EntityReplica, EntityState, JurisdictionConfig } from '../../../../entity/types';
import type { RuntimeReplica } from '../../../../runtime/types';
import { createTestEntityImportRuntimeTx } from '../../../../qa/entity-creation-fixture';
import { createTestJReplica } from '../../../helpers/j-replica';
import { emptyEntityAccountMap } from '../../../helpers/entity-account-map';

const cleanupRuntimeStorage = (runtimeId: string): void => {
  const namespacePath = join(dbRootPath, runtimeId);
  for (const suffix of ['', '-storage-current', '-storage-previous', '-wal', '-events', '-infra']) {
    rmSync(`${namespacePath}${suffix}`, { recursive: true, force: true });
  }
};

const installVoteTarget = (env: RuntimeReplica): {
  replica: EntityReplica;
  vote: EntityLeaderTimeoutVote;
} => {
  const signerId = deriveSignerAddressSync(env.runtimeSeed!, '1').toLowerCase();
  const voterId = deriveSignerAddressSync(env.runtimeSeed!, '2').toLowerCase();
  const entityId = generateLazyEntityId([signerId, voterId], 2n, env).toLowerCase();
  const state: EntityState = {
    entityId,
    height: 0,
    timestamp: 0,
    nonces: new Map(),
    proposals: new Map(),
    config: {
      mode: 'proposer-based',
      threshold: 2n,
      validators: [signerId, voterId],
      shares: { [signerId]: 1n, [voterId]: 1n },
    },
    reserves: new Map(),
    accounts: emptyEntityAccountMap(entityId),
    deferredAccountProposals: new Map(),
    crontabState: initCrontab(),
    lastFinalizedJHeight: 0,
    profile: { name: 'leader vote durability', isHub: false, avatar: '', bio: '', website: '' },
    paybook: { entries: new Map(), feesEarned: 0n },
    swapTradingPairs: [],
  };
  state.entityEncryptionPublicKey = provisionTestEntityEncryptionKey(env, entityId);
  const replica: EntityReplica = {
    entityId,
    signerId,
    state,
    mempool: [],
    isProposer: true,
  };
  env.state.eReplicas.set(`${entityId}:${signerId}`, replica);
  const voteBody = buildEntityLeaderVoteBody(state);
  const vote: EntityLeaderTimeoutVote = {
    ...voteBody,
    voterId,
    signature: signAccountFrame(env, voterId, hashEntityLeaderVoteBody(voteBody)),
  };
  return { replica, vote };
};

const voteRuntimeInput = (
  replica: EntityReplica,
  vote: EntityLeaderTimeoutVote,
) => ({
  runtimeTxs: [],
  entityInputs: [{
    entityId: replica.entityId,
    signerId: replica.signerId,
    leaderTimeoutVote: vote,
  }],
});

const installJurisdiction = (env: RuntimeReplica): JurisdictionConfig => {
  const jurisdiction: JurisdictionConfig = {
    name: 'LeaderVoteDurability',
    address: 'browservm://leader-vote-durability',
    chainId: 31337,
    depositoryAddress: `0x${'11'.repeat(20)}`,
    entityRegistryAddress: `0x${'12'.repeat(20)}`,
  };
  env.activeJurisdiction = jurisdiction.name;
  env.state.jReplicas.set(jurisdiction.name, createTestJReplica({
    name: jurisdiction.name,
    rpcs: [],
    chainId: jurisdiction.chainId,
    contracts: { depository: jurisdiction.depositoryAddress, entityRegistry: jurisdiction.entityRegistryAddress },
    contracts: {
      depository: jurisdiction.depositoryAddress,
      entityRegistry: jurisdiction.entityRegistryAddress,
      account: `0x${'13'.repeat(20)}`,
      clauseEvaluator: `0x${'14'.repeat(20)}`,
    },
  }));
  return jurisdiction;
};

describe('leader timeout vote durability', () => {
  const runtimeIds: string[] = [];

  afterEach(() => {
    while (runtimeIds.length > 0) cleanupRuntimeStorage(runtimeIds.pop()!);
  });

  test('counts a standalone sub-quorum vote as a committed R-frame input', async () => {
    const env = createEmptyEnv('leader-timeout-vote-r-frame');
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    const { replica, vote } = installVoteTarget(env);

    await applyRuntimeInput(env, voteRuntimeInput(replica, vote));

    expect(env.state.eReplicas.get(`${replica.entityId}:${replica.signerId}`)?.leaderVotes?.size).toBe(1);
    expect(env.state.height).toBe(1);
  });

  test('rejects an invalid vote while retaining the following genuine same-voter message', async () => {
    const env = createEmptyEnv('leader-timeout-invalid-signature-followed-by-valid');
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    const { replica, vote } = installVoteTarget(env);
    const invalid = { ...vote, signature: `0x${'00'.repeat(65)}` };
    await applyRuntimeInput(env, {
      runtimeTxs: [],
      entityInputs: [
        ...voteRuntimeInput(replica, invalid).entityInputs,
        ...voteRuntimeInput(replica, vote).entityInputs,
      ],
    });
    const current = env.state.eReplicas.get(`${replica.entityId}:${replica.signerId}`)!;
    expect(current.leaderVotes?.get(vote.voterId)?.signature).toBe(vote.signature);
    expect(current.leaderVotes?.size).toBe(1);
    expect(env.state.height).toBe(1);
    await applyRuntimeInput(env, voteRuntimeInput(replica, vote));
    expect(env.state.eReplicas.get(`${replica.entityId}:${replica.signerId}`)?.leaderVotes?.size).toBe(1);
    expect(env.state.height).toBe(2);
  });

  test('restores a standalone sub-quorum vote from authoritative LevelDB history', async () => {
    const seed = `leader-timeout-vote-restore-${process.pid}`;
    const env = createEmptyEnv(seed);
    env.runtimeConfig = {
      ...env.runtimeConfig,
      storage: { ...env.runtimeConfig.storage, canonicalHashPeriodFrames: 1 },
    };
    env.runtimeId = env.runtimeId!.toLowerCase();
    env.dbNamespace = env.runtimeId;
    env.quietRuntimeLogs = true;
    runtimeIds.push(env.runtimeId);
    cleanupRuntimeStorage(env.runtimeId);
    const signerId = deriveSignerAddressSync(seed, '1').toLowerCase();
    const voterId = deriveSignerAddressSync(seed, '2').toLowerCase();
    registerSignerKey(env, signerId, deriveSignerKeySync(seed, '1'));
    registerSignerKey(env, voterId, deriveSignerKeySync(seed, '2'));
    const jurisdiction = installJurisdiction(env);
    const entityId = generateLazyEntityId([signerId, voterId], 2n, env).toLowerCase();

    enqueueRuntimeInput(env, {
      runtimeTxs: [createTestEntityImportRuntimeTx(env, {
        entityId,
        signerId,
        data: {
          config: {
            mode: 'proposer-based',
            threshold: 2n,
            validators: [signerId, voterId],
            shares: { [signerId]: 1n, [voterId]: 1n },
            jurisdiction,
          },
          isProposer: true,
          profileName: 'leader vote durability',
        },
      })],
      entityInputs: [],
    });
    await processRuntime(env, []);
    expect(env.state.height).toBe(1);
    const replica = env.state.eReplicas.get(`${entityId}:${signerId}`);
    if (!replica) throw new Error('LEADER_TIMEOUT_VOTE_REPLICA_MISSING');
    const recoverySigners = [{
      index: 0,
      derivationIndex: 0,
      address: signerId,
      name: 'leader vote signer',
      entityId,
      jurisdiction: jurisdiction.name,
    }];
    const snapshotFrame = env.state.height > 0 ? await readPersistedFrameJournal(env, env.state.height) : null;
    if (env.state.height > 0 && !snapshotFrame) throw new Error('LEADER_TIMEOUT_VOTE_SNAPSHOT_JOURNAL_MISSING');
    const snapshotBundle = buildRuntimeRecoveryBundle(env, {
      frames: snapshotFrame ? [snapshotFrame] : [],
      signers: recoverySigners,
      createdAt: 1_000,
    });
    const voteBody = buildEntityLeaderVoteBody(replica.state);
    const vote: EntityLeaderTimeoutVote = {
      ...voteBody,
      voterId,
      signature: signAccountFrame(env, voterId, hashEntityLeaderVoteBody(voteBody)),
    };

    enqueueRuntimeInput(env, voteRuntimeInput(replica, vote));
    await processRuntime(env, []);
    expect(env.state.height).toBe(2);
    const frame = await readPersistedFrameJournal(env, env.state.height);
    if (!frame) throw new Error('LEADER_TIMEOUT_VOTE_JOURNAL_MISSING');
    const tailBundle = buildRuntimeRecoveryBundle(env, {
      signers: recoverySigners,
      kind: 'journal_tail',
      baseCheckpoint: {
        height: snapshotBundle.runtimeHeight,
        hash: snapshotBundle.checkpointHash!,
      },
      frames: [frame],
      createdAt: 2_000,
    });
    const forgedTail = structuredClone(tailBundle);
    const forgedFrame = forgedTail.frames?.[0];
    if (!forgedFrame) throw new Error('LEADER_TIMEOUT_VOTE_FORGED_FRAME_MISSING');
    forgedFrame.runtimeInput.entityInputs = [];
    const wrongReplicaDigestFrame = structuredClone(frame);
    wrongReplicaDigestFrame.replicaMetaDigest = `0x${'77'.repeat(32)}`;
    const signedWrongReplicaDigestTail = buildRuntimeRecoveryBundle(env, {
      signers: recoverySigners,
      kind: 'journal_tail',
      baseCheckpoint: {
        height: snapshotBundle.runtimeHeight,
        hash: snapshotBundle.checkpointHash!,
      },
      frames: [wrongReplicaDigestFrame],
      createdAt: 2_001,
    });
    await closeRuntimeDb(env);
    await closeInfraDb(env);

    let forgedRestoreError: unknown = null;
    let forgedRestoredEnv: RuntimeReplica | null = null;
    try {
      forgedRestoredEnv = await restoreEnvFromRecoveryBundles(
        [snapshotBundle, forgedTail],
        { runtimeSeed: seed, runtimeId: env.runtimeId },
      );
    } catch (error) {
      forgedRestoreError = error;
    } finally {
      if (forgedRestoredEnv) {
        await closeRuntimeDb(forgedRestoredEnv);
        await closeInfraDb(forgedRestoredEnv);
      }
    }
    expect(
      forgedRestoreError instanceof Error ? forgedRestoreError.message : String(forgedRestoreError),
    ).toContain('RECOVERY_BUNDLE_SIGNATURE_INVALID');

    const baseAnchorTamper = structuredClone(tailBundle);
    baseAnchorTamper.baseCheckpointHash = `0x${'99'.repeat(32)}`;
    await expect(restoreEnvFromRecoveryBundles(
      [snapshotBundle, baseAnchorTamper],
      { runtimeSeed: seed, runtimeId: env.runtimeId },
    )).rejects.toThrow('RECOVERY_BUNDLE_SIGNATURE_INVALID');

    const canonicalStateHashTamper = structuredClone(tailBundle);
    canonicalStateHashTamper.frames![0]!.canonicalStateHash = `0x${'66'.repeat(32)}`;
    await expect(restoreEnvFromRecoveryBundles(
      [snapshotBundle, canonicalStateHashTamper],
      { runtimeSeed: seed, runtimeId: env.runtimeId },
    )).rejects.toThrow('RECOVERY_BUNDLE_SIGNATURE_INVALID');

    const splicedFrameTail = structuredClone(tailBundle);
    splicedFrameTail.frames![0]!.timestamp += 1;
    await expect(restoreEnvFromRecoveryBundles(
      [snapshotBundle, splicedFrameTail],
      { runtimeSeed: seed, runtimeId: env.runtimeId },
    )).rejects.toThrow('RECOVERY_BUNDLE_SIGNATURE_INVALID');

    const wrongRuntimeId = deriveSignerAddressSync(`${seed}:wrong-runtime`, '1').toLowerCase();

    const reorderedFrameTail = structuredClone(tailBundle);
    reorderedFrameTail.frames![0]!.height += 1;
    await expect(restoreEnvFromRecoveryBundles(
      [snapshotBundle, reorderedFrameTail],
      { runtimeSeed: seed, runtimeId: env.runtimeId },
    )).rejects.toThrow('RECOVERY_BUNDLE_JOURNAL_FRAME_GAP');

    await expect(restoreEnvFromRecoveryBundles(
      [snapshotBundle, signedWrongReplicaDigestTail],
      { runtimeSeed: seed, runtimeId: env.runtimeId },
    )).rejects.toThrow('RECOVERY_JOURNAL_REPLICA_META_DIGEST_MISMATCH');

    await expect(restoreEnvFromRecoveryBundles(
      [snapshotBundle, tailBundle],
      { runtimeSeed: `${seed}:wrong`, runtimeId: env.runtimeId },
    )).rejects.toThrow('RECOVERY_BUNDLE_TRUSTED_RUNTIME_ID_MISMATCH');

    await expect(restoreEnvFromRecoveryBundles(
      [snapshotBundle, tailBundle],
      { runtimeSeed: seed, runtimeId: wrongRuntimeId },
    )).rejects.toThrow('RECOVERY_BUNDLE_TRUSTED_RUNTIME_ID_MISMATCH');

    const payloadRuntimeIdTamper = structuredClone(tailBundle);
    payloadRuntimeIdTamper.runtimeId = wrongRuntimeId;
    await expect(restoreEnvFromRecoveryBundles(
      [snapshotBundle, payloadRuntimeIdTamper],
      { runtimeSeed: seed, runtimeId: env.runtimeId },
    )).rejects.toThrow('RECOVERY_BUNDLE_SIGNATURE_INVALID');

    const unsignedTail = structuredClone(tailBundle);
    delete (unsignedTail as Partial<typeof unsignedTail>).signature;
    expect(() => validateRuntimeRecoveryBundle(unsignedTail)).toThrow('RECOVERY_BUNDLE_SIGNATURE_REQUIRED');

    const restored = await loadEnvFromDB(env.runtimeId, seed);
    if (!restored) throw new Error('LEADER_TIMEOUT_VOTE_RESTORE_MISSING');
    try {
      const restoredReplica = restored.state.eReplicas.get(`${replica.entityId}:${replica.signerId}`);
      expect(restored.state.height).toBe(2);
      expect(restoredReplica?.leaderVotes?.get(vote.voterId)).toEqual(vote);
      expect(restoredReplica?.memberSync).toBeUndefined();
    } finally {
      await closeRuntimeDb(restored);
      await closeInfraDb(restored);
    }

    const recoveredFromJournal = await restoreEnvFromRecoveryBundles(
      [snapshotBundle, tailBundle],
      { runtimeSeed: seed, runtimeId: env.runtimeId },
    );
    try {
      const recoveredReplica = recoveredFromJournal.state.eReplicas.get(`${replica.entityId}:${replica.signerId}`);
      expect(recoveredFromJournal.state.height).toBe(2);
      expect(recoveredReplica?.leaderVotes?.get(vote.voterId)).toEqual(vote);
      // A backup can be older than the votes that this seat gave: it asks the other seat before it signs.
      expect(recoveredReplica?.memberSync).toEqual({ signsFrom: recoveredReplica!.state.height, answers: new Map() });
    } finally {
      await closeRuntimeDb(recoveredFromJournal);
      await closeInfraDb(recoveredFromJournal);
    }
  });
});
