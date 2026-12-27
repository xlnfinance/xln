import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Level } from 'level';
import { Wallet, ZeroHash, getBytes, hexlify } from 'ethers';

import { serializeTaggedJson, deserializeTaggedJson, safeStringify } from '../../../protocol/serialization';
import {
  buildPersistedRuntimeRecording,
  closeInfraDb,
  closeRuntimeDb,
  createEmptyEnv,
  enqueueRuntimeInput,
  processRuntime,
  restoreEnvFromCheckpointSnapshot,
  restoreEnvFromRecoveryBundles,
  readPersistedFrameJournal,
} from '../../../runtime.ts';
import { buildRuntimeRecoveryBundle, RECOVERY_BUNDLE_VERSION, validateRuntimeRecoveryBundle } from '../../../node/storage/recovery/bundle';
import { buildRuntimeRecording, validateRuntimeRecording } from '../../../node/storage/recovery/bundle/recording';
import {
  buildTowerAppointmentOwnerMessage,
  decryptRuntimeRecoveryBundle,
  deriveRuntimeRecoveryActionLookupKey,
  deriveRuntimeRecoveryLookupKey,
  encryptRuntimeRecoveryBundle,
} from '../../../node/storage/recovery/bundle/crypto';
import { compareWithCopy, type CopyStanding } from '../../../node/storage/recovery/bundle/compare';
import type { RuntimeRecoveryBundleV1, TowerAppointmentV1 } from '../../../node/storage/recovery/bundle/types';
import { computeCanonicalStateHashFromEnv } from '../../../node/storage/canonical-hash';
import { resolveDbPath } from '../../../node/storage/runtime-db-path';
import { buildRuntimeCheckpointSnapshot } from '../../../node/storage/wal/snapshot';
import { createWatchtowerStore } from '../../../node/watchtower/store';
import { handleRecoveryDiscover, handleTowerAppointment, handleTowerRestore } from '../../../node/watchtower/http';
import type { JurisdictionConfig } from '../../../entity/types';
import type { Profile } from '../../../entity/profile';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../account/crypto';
import { generateLazyEntityId } from '../../../entity/factory';
import {
  buildEntityFrameAuthority,
  computeCanonicalEntityConsensusStateHash,
  computeEntityFrameAuthorityRoot,
} from '../../../entity/consensus/state-root';
import { asHankoBytes32, encodeSignedHanko } from '../../../hanko/codec';
import { resolveHankoBoardDelays } from '../../../hanko/claims';
import { deriveEncryptionKeyPair, pubKeyToHex } from '../../../protocol/crypto/p2p-crypto';
import { computeProfileHash, signProfileRuntimeRoute } from '../../../entity/profile/profile-signing';
import { createTestJReplica } from '../.././helpers/j-replica';
import { buildEntityHashesToSign } from '../../../entity/consensus/input/hanko-witness';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';
import { requireEntityEncryptionPrivateKey } from '../../../entity/auth/crypto';
import { scheduleHook } from '../../../entity/scheduler/hook-state';
import { PersistentEntityCollectionMap } from '../../../entity/state/persistent-collection-map';
import { hydrateEntityStateFromStorage, projectEntityCoreDoc } from '../../../node/storage/read/projections';
import { validateStorageEntityCoreDocValue } from '../../../node/storage/schema/schema-state-docs';
import { assertRecordedReplaysMatch, replayRecordedScenario } from '../../../scenarios/runner/recorded-replay';
import { createCheckpointBarrierRuntimeTx } from '../../../runtime/checkpoint/barrier';

const addr = (byte: string): string => `0x${byte.repeat(20)}`;
const x25519 = (byte: string): string => `0x${byte.repeat(32)}`;
let runtimeCounter = 0;
const trackedRuntimeEnvs = new Set<ReturnType<typeof createEmptyEnv>>();

const trackRuntimeEnv = <T extends ReturnType<typeof createEmptyEnv>>(env: T): T => {
  trackedRuntimeEnvs.add(env);
  return env;
};

afterEach(async () => {
  const errors: Error[] = [];
  for (const env of Array.from(trackedRuntimeEnvs).reverse()) {
    trackedRuntimeEnvs.delete(env);
    const results = await Promise.allSettled([closeRuntimeDb(env), closeInfraDb(env)]);
    for (const result of results) {
      if (result.status === 'rejected') {
        errors.push(result.reason instanceof Error ? result.reason : new Error(String(result.reason)));
      }
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, 'RECOVERY_TOWER_TEST_ENV_CLEANUP_FAILED');
});

const installJurisdiction = (env: ReturnType<typeof createEmptyEnv>): JurisdictionConfig => {
  const jurisdiction: JurisdictionConfig = {
    name: 'RecoveryTestnet',
    address: 'browservm://recovery-testnet',
    chainId: 31337,
    depositoryAddress: addr('11'),
    entityRegistryAddress: addr('12'),
  };
  env.activeJurisdiction = jurisdiction.name;
  env.state.jReplicas.set(
    jurisdiction.name,
    createTestJReplica({
      name: jurisdiction.name,
      rpcs: [],
      chainId: jurisdiction.chainId,
      contracts: { depository: jurisdiction.depositoryAddress, entityRegistry: jurisdiction.entityRegistryAddress },
      contracts: {
        depository: jurisdiction.depositoryAddress,
        entityRegistry: jurisdiction.entityRegistryAddress,
        account: addr('13'),
        clauseEvaluator: addr('14'),
      },
    }),
  );
  return jurisdiction;
};

const buildRuntimeEnv = async () => {
  const runtimeSeed = 'recovery tower runtime seed';
  runtimeCounter += 1;
  const env = trackRuntimeEnv(createEmptyEnv(runtimeSeed));
  const runtimeId = env.runtimeId!;
  const wallet = new Wallet(hexlify(deriveSignerKeySync(runtimeSeed, '1')));
  if (wallet.address.toLowerCase() !== runtimeId) {
    throw new Error('RECOVERY_TEST_TRUSTED_RUNTIME_SIGNER_MISMATCH');
  }
  env.dbNamespace = `${runtimeId}-${Date.now()}-${runtimeCounter}`;
  env.quietRuntimeLogs = true;
  env.runtimeConfig = {
    ...env.runtimeConfig,
    storage: { ...env.runtimeConfig?.storage, canonicalHashPeriodFrames: 1, materializePeriodFrames: 1 },
  };

  const jurisdiction = installJurisdiction(env);
  const entityId = generateLazyEntityId([runtimeId], 1n, env).toLowerCase();

  enqueueRuntimeInput(env, {
    runtimeTxs: [
      createTestEntityImportRuntimeTx(env, {
        entityId,
        signerId: runtimeId,
        data: {
          config: {
            mode: 'proposer-based',
            threshold: 1n,
            validators: [runtimeId],
            shares: { [runtimeId]: 1n },
            jurisdiction,
          },
          isProposer: true,
          profileName: 'Recovery Test',
        },
      }),
    ],
    entityInputs: [],
  });

  await processRuntime(env);

  return { env, runtimeSeed, runtimeId, entityId, wallet, jurisdiction };
};

const readCheckpointFrames = async (env: ReturnType<typeof createEmptyEnv>) => {
  const frame = await readPersistedFrameJournal(env, env.state.height);
  if (!frame) throw new Error('RECOVERY_TEST_CHECKPOINT_FRAME_MISSING');
  return [frame];
};

const buildRecoveryHubProfile = async (jurisdiction: JurisdictionConfig): Promise<Profile> => {
  const wallet = new Wallet(`0x${'66'.repeat(32)}`);
  const runtimeId = wallet.address.toLowerCase();
  const entityId = generateLazyEntityId([runtimeId], 1n).toLowerCase();
  const encryptionPublicKey = pubKeyToHex(
    deriveEncryptionKeyPair(`${wallet.privateKey}:${entityId}:htlc-v1`).publicKey,
  );
  const profile: Profile = {
    entityId,
    entityEncryptionPublicKey: encryptionPublicKey,
    name: 'Recovery Hub',
    avatar: '',
    bio: '',
    website: '',
    lastUpdated: 2,
    runtimeId,
    runtimeEncPubKey: x25519('66'),
    publicAccounts: [],
    wsUrl: null,
    relays: [],
    metadata: {
      isHub: true,
      routingFeePPM: 1,
      baseFee: 0n,
      jurisdiction: {
        name: jurisdiction.name,
        chainId: jurisdiction.chainId,
        entityRegistryAddress: jurisdiction.entityRegistryAddress,
        depositoryAddress: jurisdiction.depositoryAddress,
      },
    },
    accounts: [],
  };
  const profileHash = computeProfileHash(profile);
  const certifiedProfile = {
    ...profile,
    metadata: {
      ...profile.metadata,
      profileHanko: encodeSignedHanko({
        digest: profileHash,
        privateKeys: [getBytes(wallet.privateKey)],
        placeholders: [],
        claims: [
          {
            entityId: asHankoBytes32(entityId, 'TEST_PROFILE_ENTITY'),
            entityIndexes: [0n],
            weights: [1n],
            threshold: 1n,
            ...resolveHankoBoardDelays(),
          },
        ],
        memberSignatures: [],
      }),
    },
  };
  const signingEnv = createEmptyEnv('recovery-profile-route-fixture');
  registerSignerKey(signingEnv, runtimeId, getBytes(wallet.privateKey));
  return signProfileRuntimeRoute(signingEnv, certifiedProfile, runtimeId);
};

describe('runtime recovery tower', () => {
  const journalTailBundle = (frame: Record<string, unknown>) => ({
    version: RECOVERY_BUNDLE_VERSION,
    kind: 'journal_tail' as const,
    runtimeId: `0x${'11'.repeat(20)}`,
    runtimeHeight: 2,
    runtimeTimestamp: 2,
    createdAt: 2,
    signers: [{ index: 1, address: `0x${'22'.repeat(20)}`, name: 'Signer' }],
    baseRuntimeHeight: 1,
    baseCheckpointHash: `0x${'33'.repeat(32)}`,
    frames: [{ height: 2, ...frame }],
    signature: `0x${'44'.repeat(65)}`,
  });

  test('V1 recovery tail rejects retired runtimeStateHash even with a canonical root', () => {
    expect(() =>
      validateRuntimeRecoveryBundle(
        journalTailBundle({
          canonicalStateHash: `0x${'55'.repeat(32)}`,
          runtimeStateHash: `0x${'55'.repeat(32)}`,
        }),
      ),
    ).toThrow('RECOVERY_BUNDLE_JOURNAL_RUNTIME_STATE_HASH_RETIRED');
  });

  test('V1 recovery tail requires canonicalStateHash and rejects its absence', () => {
    expect(() => validateRuntimeRecoveryBundle(journalTailBundle({}))).toThrow(
      'RECOVERY_BUNDLE_JOURNAL_CANONICAL_STATE_HASH_REQUIRED:height=2',
    );
  });

  test('action lookup keys stay deterministic and separate from blind backup lookup keys', async () => {
    const runtimeId = Wallet.createRandom().address.toLowerCase();
    const seed = 'tower-action-lookup-seed';
    const entityId = `0x${'11'.repeat(32)}`;
    const counterentity = `0x${'22'.repeat(32)}`;
    const blindLookup = deriveRuntimeRecoveryLookupKey(runtimeId, seed);
    const actionLookupA = deriveRuntimeRecoveryActionLookupKey(runtimeId, seed, entityId, counterentity);
    const actionLookupB = deriveRuntimeRecoveryActionLookupKey(runtimeId, seed, entityId, counterentity);
    const actionLookupOther = deriveRuntimeRecoveryActionLookupKey(runtimeId, seed, entityId, `0x${'33'.repeat(32)}`);
    expect(actionLookupA).toBe(actionLookupB);
    expect(actionLookupA).not.toBe(blindLookup);
    expect(actionLookupOther).not.toBe(actionLookupA);
  });

  test('recovery bundle round-trips checkpoint restore', async () => {
    const { env, runtimeSeed, runtimeId, entityId, jurisdiction } = await buildRuntimeEnv();
    const queuedInput = {
      runtimeTxs: [],
      entityInputs: [],
      jInputs: [{ jurisdictionName: jurisdiction.name, jTxs: [] }],
      timestamp: 5_600,
      queuedAt: 5_500,
    };
    env.runtimeMempool = queuedInput;
    env.runtimeConfig = { minFrameDelayMs: 25 };
    env.infrastructure = {
      ...(env.infrastructure ?? {}),
      maxEntityInputsPerFrame: 123,
    };
    const bundle = buildRuntimeRecoveryBundle(env, {
      frames: await readCheckpointFrames(env),
      signers: [
        {
          index: 0,
          derivationIndex: 0,
          address: runtimeId,
          name: 'Signer 1',
          entityId,
          jurisdiction: jurisdiction.name,
        },
      ],
      meta: {
        label: 'Recovered runtime',
        activeSignerIndex: 0,
        loginType: 'manual',
        requiresOnboarding: false,
        createdAt: 1234,
      },
      createdAt: 5678,
    });

    const encrypted = await encryptRuntimeRecoveryBundle(bundle, runtimeSeed);
    const decrypted = await decryptRuntimeRecoveryBundle(encrypted, runtimeSeed);
    const restoredEnv = trackRuntimeEnv(
      await restoreEnvFromCheckpointSnapshot(decrypted.checkpoint!, {
        runtimeSeed,
        runtimeId,
      }),
    );

    const originalPersistedHash = computeCanonicalStateHashFromEnv(env);
    const restoredPersistedHash = computeCanonicalStateHashFromEnv(restoredEnv);

    expect(decrypted.checkpointHash).toBe(bundle.checkpointHash);
    expect(restoredPersistedHash).toBe(originalPersistedHash);
    expect(restoredEnv.runtimeId).toBe(runtimeId);
    expect(restoredEnv.state.height).toBe(env.state.height);
    expect(restoredEnv.state.eReplicas.size).toBe(env.state.eReplicas.size);
    expect(restoredEnv.state.jReplicas.size).toBe(env.state.jReplicas.size);
    // Ephemeral: a restored process starts with an empty input queue even
    // though the live source env still holds unframed work.
    expect(env.runtimeMempool?.jInputs?.length).toBeGreaterThan(0);
    expect(restoredEnv.runtimeMempool).toEqual({ runtimeTxs: [], entityInputs: [] });
    expect(restoredEnv.runtimeConfig).toEqual(env.runtimeConfig);
    expect(restoredEnv.infrastructure?.maxEntityInputsPerFrame).toBe(123);
    expect(requireEntityEncryptionPrivateKey(restoredEnv, entityId)).toBe(
      requireEntityEncryptionPrivateKey(env, entityId),
    );
  });

  test('a live restore rejecting the signed tip frame leaves no database open', async () => {
    // Live restore opened the infra DB and started J adapters before checking
    // the tip frame, and that rejection skipped cleanup: the orphan env kept
    // the namespace's infra DB locked for the rest of the process.
    const { env, runtimeSeed, runtimeId, entityId, jurisdiction } = await buildRuntimeEnv();
    const signers = [
      {
        index: 0,
        derivationIndex: 0,
        address: runtimeId,
        name: 'Signer 1',
        entityId,
        jurisdiction: jurisdiction.name,
      },
    ];
    const [tip] = await readCheckpointFrames(env);
    if (!tip) throw new Error('RECOVERY_TEST_CHECKPOINT_FRAME_MISSING');
    const forged = buildRuntimeRecoveryBundle(env, {
      signers,
      frames: [{ ...tip, postStateHash: `0x${'99'.repeat(32)}` }],
      createdAt: 10_000,
    });
    await expect(restoreEnvFromRecoveryBundles([forged], { runtimeSeed, runtimeId })).rejects.toThrow(
      'RECOVERY_BUNDLE_CHECKPOINT_FRAME_STATE_MISMATCH',
    );
    const infraDb = new Level<Buffer, Buffer>(
      resolveDbPath({ ...createEmptyEnv(runtimeSeed), dbNamespace: runtimeId }, 'infra'),
    );
    await infraDb.open();
    await infraDb.close();
  });

  test('portable Entity projection preserves persistent crontab hooks', async () => {
    const { env, runtimeId, entityId } = await buildRuntimeEnv();
    const source = env.state.eReplicas.get(`${entityId}:${runtimeId}`)?.state;
    if (!source?.crontabState) throw new Error('RECOVERY_TEST_CRONTAB_STATE_MISSING');
    const hook = {
      id: 'watchdog:recovery-roundtrip',
      triggerAt: 5_900,
      type: 'watchdog' as const,
      data: {},
    };
    scheduleHook(source.crontabState, hook);

    const wire = serializeTaggedJson(projectEntityCoreDoc(source));
    const core = validateStorageEntityCoreDocValue(deserializeTaggedJson(wire));
    const restored = hydrateEntityStateFromStorage({ core, accounts: new Map(), books: new Map() });

    expect(restored.crontabState?.hooks).toBeInstanceOf(PersistentEntityCollectionMap);
    expect(restored.crontabState?.hooks.get(hook.id)).toEqual(hook);
  });

  test('recovery checkpoint excludes ephemeral gossip profiles from watchtower backups', async () => {
    const { env, runtimeSeed, runtimeId, entityId, jurisdiction } = await buildRuntimeEnv();
    const hubProfile = await buildRecoveryHubProfile(jurisdiction);
    const hubEntityId = hubProfile.entityId;
    env.gossip!.announce(hubProfile);

    const bundle = buildRuntimeRecoveryBundle(env, {
      frames: await readCheckpointFrames(env),
      signers: [
        {
          index: 0,
          derivationIndex: 0,
          address: runtimeId,
          name: 'Signer 1',
          entityId,
          jurisdiction: jurisdiction.name,
        },
      ],
      createdAt: 5678,
    });
    expect(bundle.version).toBe(RECOVERY_BUNDLE_VERSION);
    expect(bundle.checkpoint?.['gossip']).toBeUndefined();

    const restoredEnv = trackRuntimeEnv(
      await restoreEnvFromRecoveryBundles([bundle], {
        runtimeSeed,
        runtimeId,
      }),
    );
    const restoredHub = restoredEnv.gossip?.getProfiles?.().find(profile => profile.entityId === hubEntityId);
    expect(restoredHub).toBeUndefined();
  });

  test('recovery bundle omits in-flight consensus work and reconstructs committed state', async () => {
    const { env, runtimeSeed, runtimeId, entityId, wallet, jurisdiction } = await buildRuntimeEnv();
    const replicaKey = `${entityId}:${runtimeId}`;
    const replica = env.state.eReplicas.get(replicaKey);
    expect(replica, 'test replica must exist').toBeTruthy();
    const committedHeight = replica!.state.height;
    // Entity graphs are persistent values; a same-root shell is the only valid
    // test mutation workspace. structuredClone would erase private Patricia nodes.
    const bloatedState = { ...replica!.state };
    bloatedState.messages = Array.from({ length: 100 }, (_, index) => `transient-${index}-${'x'.repeat(512)}`);
    const pendingHeight = Number(replica!.state.height || 0) + 1;
    const pendingHash = `0x${'a1'.repeat(32)}`;
    bloatedState.height = pendingHeight;
    const entityContext = {
      version: 1 as const,
      proposerReplicaId: replicaKey,
      entityId,
      proposerSignerId: replica!.signerId,
      parentFrameHash: replica!.state.height === 0 ? 'genesis' : replica!.state.prevFrameHash!,
      height: pendingHeight,
      gossipProfiles: [],
      peerAssertions: [],
      htlc: { version: 1 as const, entries: [], originated: [] },
    };
    const pendingFrame = {
      height: pendingHeight,
      parentFrameHash: replica!.state.height === 0 ? 'genesis' : replica!.state.prevFrameHash!,
      stateRoot: computeCanonicalEntityConsensusStateHash(bloatedState),
      authorityRoot: computeEntityFrameAuthorityRoot(buildEntityFrameAuthority(bloatedState)),
      timestamp: replica!.state.timestamp,
      txs: [],
      events: [],
      entityContext,
      hash: pendingHash,
      leader: {
        proposerSignerId: replica!.signerId,
        view: replica!.state.leaderState?.view ?? 0,
      },
      hashesToSign: buildEntityHashesToSign(
        entityId,
        pendingHeight,
        computeCanonicalEntityConsensusStateHash(bloatedState),
      ),
    };
    replica!.proposal = pendingFrame;
    replica!.lockedFrame = structuredClone(pendingFrame);
    replica!.candidate = {
      frameHash: pendingHash,
      height: pendingHeight,
      state: bloatedState,
      outputs: [],
      jOutputs: [],
      hashesToSign: [],
      candidateEffects: [],
      storageChanges: [],
    };
    env.browserVMState = {
      stateRoot: `0x${'c3'.repeat(32)}`,
      trieData: Array.from({ length: 2_000 }, (_, index) => [
        `0x${index.toString(16).padStart(64, '0')}`,
        `0x${'ab'.repeat(64)}`,
      ]),
    };

    const bundle = buildRuntimeRecoveryBundle(env, {
      frames: await readCheckpointFrames(env),
      signers: [
        {
          index: 0,
          derivationIndex: 0,
          address: runtimeId,
          name: 'Signer 1',
          entityId,
          jurisdiction: jurisdiction.name,
        },
      ],
      createdAt: 5678,
    });
    const checkpoint = buildRuntimeCheckpointSnapshot(env);
    expect(checkpoint['runtimeSeed']).toBeUndefined();
    expect(bundle.checkpoint?.['runtimeSeed']).toBeUndefined();
    expect(serializeTaggedJson(bundle)).not.toContain(runtimeSeed);

    const checkpointReplica = (bundle.checkpoint!['eReplicas'] as Array<[string, Record<string, unknown>]>)[0]?.[1];
    expect(replica!.proposal).toBeDefined();
    expect(replica!.lockedFrame).toBeDefined();
    expect(replica!.candidate).toBeDefined();
    expect(checkpointReplica?.proposal).toBeUndefined();
    expect(checkpointReplica?.lockedFrame).toBeUndefined();
    expect(checkpointReplica?.candidate).toBeUndefined();
    expect(checkpointReplica?.mempool).toBeUndefined();
    const portableCore = (checkpointReplica?.state as { core?: { height?: number } } | undefined)?.core;
    expect(portableCore?.height).toBe(committedHeight);
    expect(portableCore?.height).not.toBe(pendingHeight);
    expect(
      serializeTaggedJson(bundle).length,
      'test fixture must exceed the tower JSON body cap before compression',
    ).toBeGreaterThan(128 * 1024);

    const encrypted = await encryptRuntimeRecoveryBundle(bundle, runtimeSeed);
    expect(encrypted.compression).toBe('gzip');
    const signedAt = Date.now();
    const signature = await wallet.signMessage(
      buildTowerAppointmentOwnerMessage(
        runtimeId,
        'blind_backup',
        encrypted.lookupKey,
        0,
        encrypted,
        signedAt,
        undefined,
      ),
    );
    const appointment: TowerAppointmentV1 = {
      type: 'tower_appointment',
      version: 1,
      towerMode: 'blind_backup',
      lookupKey: encrypted.lookupKey,
      slot: 0,
      bundle: encrypted,
      ownerProof: {
        runtimeId,
        signedAt,
        signature,
      },
    };
    expect(
      safeStringify(appointment).length,
      'compressed appointment must fit the default tower HTTP body cap',
    ).toBeLessThan(128 * 1024);

    const decrypted = await decryptRuntimeRecoveryBundle(encrypted, runtimeSeed);
    expect(decrypted.checkpointHash).toBe(bundle.checkpointHash);
    expect(decrypted.checkpoint!['runtimeId']).toBe(runtimeId);
  });

  test('snapshot plus journal tail restores the latest runtime height', async () => {
    const { env, runtimeSeed, runtimeId, entityId, jurisdiction } = await buildRuntimeEnv();
    // A recovery tail is accepted only when every journal frame carries its
    // independently verifiable canonical root. Ordinary sparse WAL remains
    // valid for local replay, but it is not a portable recovery authority.
    env.runtimeConfig = {
      ...(env.runtimeConfig || {}),
      storage: {
        ...(env.runtimeConfig?.storage || {}),
        canonicalHashPeriodFrames: 1,
      },
    };
    const signers = [
      {
        index: 0,
        derivationIndex: 0,
        address: runtimeId,
        name: 'Signer 1',
        entityId,
        jurisdiction: jurisdiction.name,
      },
    ];
    const snapshotBundle = buildRuntimeRecoveryBundle(env, {
      signers,
      frames: await readCheckpointFrames(env),
      createdAt: 10_000,
    });
    const baseHeight = snapshotBundle.runtimeHeight;
    const baseHash = snapshotBundle.checkpointHash!;
    const secondSignerId = deriveSignerAddressSync(runtimeSeed, '2').toLowerCase();
    const secondEntityId = generateLazyEntityId([secondSignerId], 1n, env).toLowerCase();

    enqueueRuntimeInput(env, {
      runtimeTxs: [
        createTestEntityImportRuntimeTx(env, {
          entityId: secondEntityId,
          signerId: secondSignerId,
          data: {
            config: {
              mode: 'proposer-based',
              threshold: 1n,
              validators: [secondSignerId],
              shares: { [secondSignerId]: 1n },
              jurisdiction,
            },
            isProposer: true,
            profileName: 'Recovery Tail',
          },
        }),
      ],
      entityInputs: [],
    });
    await processRuntime(env);

    const frame = await readPersistedFrameJournal(env, env.state.height);
    expect(frame, 'journal frame must be persisted before building tail bundle').toBeTruthy();
    expect(frame?.runtimeMachine, 'portable recovery frame must carry its verifiable R-machine').toBeDefined();
    expect(frame?.canonicalStateHash).toMatch(/^0x[0-9a-f]{64}$/);
    const tailBundle = buildRuntimeRecoveryBundle(env, {
      signers,
      kind: 'journal_tail',
      baseCheckpoint: { height: baseHeight, hash: baseHash },
      frames: [frame!],
      createdAt: 10_001,
    });

    const orphanTail = buildRuntimeRecoveryBundle(env, {
      signers, kind: 'journal_tail',
      baseCheckpoint: { height: baseHeight, hash: `0x${'ab'.repeat(32)}` },
      frames: [frame!], createdAt: 10_001,
    });
    await expect(restoreEnvFromRecoveryBundles([snapshotBundle, orphanTail], {
      runtimeSeed, runtimeId, readOnly: true,
    })).rejects.toThrow('RECOVERY_BUNDLE_TARGET_HEIGHT_UNAVAILABLE');
    const older = await restoreEnvFromRecoveryBundles([snapshotBundle, orphanTail], {
      runtimeSeed, runtimeId, readOnly: true, targetHeight: baseHeight,
    });
    expect(older.state.height).toBe(baseHeight);

    const restoredEnv = trackRuntimeEnv(
      await restoreEnvFromRecoveryBundles([snapshotBundle, tailBundle], {
        runtimeSeed,
        runtimeId,
      }),
    );

    const originalPersistedHash = computeCanonicalStateHashFromEnv(env);
    const restoredPersistedHash = computeCanonicalStateHashFromEnv(restoredEnv);

    expect(tailBundle.baseRuntimeHeight).toBe(baseHeight);
    expect(tailBundle.baseCheckpointHash).toBe(baseHash);
    expect(tailBundle.runtimeHeight).toBe(env.state.height);
    expect(restoredPersistedHash).toBe(originalPersistedHash);
    expect(restoredEnv.state.height).toBe(env.state.height);
    expect(restoredEnv.state.eReplicas.size).toBe(env.state.eReplicas.size);
    for (const restored of restoredEnv.state.eReplicas.values()) {
      expect(restored.mempool).toEqual([]);
      expect(restored.proposal).toBeUndefined();
      expect(restored.lockedFrame).toBeUndefined();
      expect(restored.candidate).toBeUndefined();
    }

    const recording = buildRuntimeRecording([snapshotBundle, tailBundle], 10_002);
    expect(validateRuntimeRecording(recording).manifestHash).toBe(recording.manifestHash);
    expect(validateRuntimeRecording(deserializeTaggedJson(serializeTaggedJson(recording))).manifestHash)
      .toBe(recording.manifestHash);
    for (const invalid of [null, [], {}, { ...recording, bundles: null },
      { ...recording, bundleHashes: [1] }, { ...recording, createdAt: Number.NaN },
      { ...recording, untrustedExtra: true }]) {
      expect(() => validateRuntimeRecording(invalid)).toThrow();
    }
    const { bundles } = validateRuntimeRecording(recording);
    for (const targetHeight of [baseHeight, env.state.height]) {
      const projection = trackRuntimeEnv(
        await restoreEnvFromRecoveryBundles(bundles, { runtimeSeed, runtimeId, targetHeight, readOnly: true }),
      );
      expect(projection.state.height).toBe(targetHeight);
      if (targetHeight === env.state.height) {
        expect(computeCanonicalStateHashFromEnv(projection)).toBe(originalPersistedHash);
      }
    }

    const persistedRecording = await buildPersistedRuntimeRecording(env, {
      signers,
      createdAt: 10_003,
    });
    expect(validateRuntimeRecording(persistedRecording).targetHeight).toBe(env.state.height);
    const tamperedRecording = structuredClone(persistedRecording);
    tamperedRecording.targetHeight += 1;
    expect(() => validateRuntimeRecording(tamperedRecording)).toThrow('RUNTIME_RECORDING_MANIFEST_MISMATCH');
  });

  test('recording replays one immutable sparse WAL through W1/W4 without rewriting inputs or roots', async () => {
    const { env, runtimeSeed, runtimeId, jurisdiction } = await buildRuntimeEnv();
    env.runtimeConfig = {
      ...env.runtimeConfig,
      storage: {
        ...env.runtimeConfig?.storage,
        canonicalHashPeriodFrames: 0,
        materializePeriodFrames: 1000,
      },
    };
    const signerId = deriveSignerAddressSync(runtimeSeed, '2').toLowerCase();
    const entityId = generateLazyEntityId([signerId], 1n, env).toLowerCase();
    enqueueRuntimeInput(env, {
      runtimeTxs: [
        createTestEntityImportRuntimeTx(env, {
          entityId,
          signerId,
          data: {
            config: {
              mode: 'proposer-based',
              threshold: 1n,
              validators: [signerId],
              shares: { [signerId]: 1n },
              jurisdiction,
            },
            isProposer: true,
            profileName: 'Sparse recording',
          },
        }),
      ],
      entityInputs: [],
    });
    await processRuntime(env);
    const originalFrame = await readPersistedFrameJournal(env, env.state.height);
    expect(originalFrame).toBeTruthy();
    expect(originalFrame!.canonicalStateHash).toBeUndefined();
    const recording = await buildPersistedRuntimeRecording(env, {
      signers: [{ index: 0, derivationIndex: 0, address: runtimeId, name: 'Signer 1' }],
    });
    const tail = recording.bundles.find(bundle => bundle.kind === 'journal_tail');
    expect(tail!.frames!.at(-1)!.canonicalStateHash).toBe(computeCanonicalStateHashFromEnv(env));
    const restored = trackRuntimeEnv(
      await restoreEnvFromRecoveryBundles(recording.bundles, { runtimeSeed, runtimeId }),
    );
    expect(computeCanonicalStateHashFromEnv(restored)).toBe(computeCanonicalStateHashFromEnv(env));
    expect(await readPersistedFrameJournal(env, env.state.height)).toEqual(originalFrame);
    const beforeReplay = safeStringify(recording);
    const evidenceDirectory = mkdtempSync(join(tmpdir(), 'xln-recorded-replay-'));
    try {
      const w1 = await replayRecordedScenario(recording, runtimeSeed, 1, evidenceDirectory);
      const w4 = await replayRecordedScenario(recording, runtimeSeed, 4, evidenceDirectory);
      assertRecordedReplaysMatch(w1, w4, evidenceDirectory);
      expect(w1).toHaveLength(recording.targetHeight - recording.baseHeight);
      expect(w1.at(-1)?.stateHash).toBe(computeCanonicalStateHashFromEnv(env));
      expect(safeStringify(recording)).toBe(beforeReplay);
      const corrupted = structuredClone(w4);
      corrupted[0]!.stateHash = `0x${'00'.repeat(32)}`;
      expect(() => assertRecordedReplaysMatch(w1, corrupted, evidenceDirectory)).toThrow(
        'DETERMINISM_RECORDED_WAL_MISMATCH',
      );
    } finally {
      rmSync(evidenceDirectory, { recursive: true, force: true });
    }
  });

  test('recording barrier commits the final idle scenario clock without changing Entity state', async () => {
    const { env, runtimeSeed, runtimeId } = await buildRuntimeEnv();
    const previousHeight = env.state.height;
    const entityRoots = [...env.state.eReplicas.values()].map(replica =>
      computeCanonicalEntityConsensusStateHash(replica.state),
    );
    env.state.timestamp += 15_200;
    const finalTimestamp = env.state.timestamp;
    enqueueRuntimeInput(env, { runtimeTxs: [createCheckpointBarrierRuntimeTx()], entityInputs: [] });
    await processRuntime(env);
    expect(env.state.height).toBe(previousHeight + 1);
    expect(
      [...env.state.eReplicas.values()].map(replica => computeCanonicalEntityConsensusStateHash(replica.state)),
    ).toEqual(entityRoots);
    const recording = await buildPersistedRuntimeRecording(env, {
      signers: [{ index: 0, address: runtimeId, name: 'Scenario clock' }],
    });
    const restored = trackRuntimeEnv(
      await restoreEnvFromRecoveryBundles(recording.bundles, { runtimeSeed, runtimeId, readOnly: true }),
    );
    expect(restored.state.timestamp).toBe(finalTimestamp);
    expect(computeCanonicalStateHashFromEnv(restored)).toBe(computeCanonicalStateHashFromEnv(env));
  });

  test('only a state that is behind a copy nowhere may replace it', () => {
    type Signed = { height: number; sent?: string };
    type Shape = Record<string, { height?: number; directors?: number; vote?: string; accounts?: Record<string, Signed> }>;
    const state = (entities: Shape) => ({
      checkpoint: {
        eReplicas: Object.entries(entities).map(([key, { height = 1, directors = 1, vote, accounts = {} }]) => [key, {
          state: {
            core: { height, config: { validators: Array.from({ length: directors }, (_, index) => `director-${index}`) } },
            accounts: new Map(Object.entries(accounts).map(([id, account]) => [id, {
              currentHeight: account.height, ...(account.sent ? { pendingFrame: { stateHash: account.sent } } : {}),
            }])),
          },
          ...(vote ? { bftVotedViews: { height, prepare: new Map([[0, vote]]), commit: new Map() } } : {}),
        }]),
      },
    }) as unknown as RuntimeRecoveryBundleV1;
    const wallet = (accounts: Record<string, Signed>, height = 1): Shape => ({ me: { height, accounts } });
    const board = (height: number, vote?: string): Shape => ({ firm: { height, directors: 3, ...(vote ? { vote } : {}) } });
    const cases: Array<[name: string, copy: Shape, here: Shape, standing: CopyStanding]> = [
      ['equal', wallet({ hub: { height: 5 } }), wallet({ hub: { height: 5 } }), 'covered'],
      ['this device went on', wallet({ hub: { height: 5 } }), wallet({ hub: { height: 6 } }), 'covered'],
      ['another device went on', wallet({ hub: { height: 6 } }), wallet({ hub: { height: 5 } }), 'newer'],
      ['each went on', wallet({ hub: { height: 6 }, shop: { height: 2 } }), wallet({ hub: { height: 5 }, shop: { height: 3 } }), 'split'],
      ['an Account is missing here', wallet({ hub: { height: 5 }, shop: { height: 1 } }), wallet({ hub: { height: 5 } }), 'newer'],
      ['an Account is missing in the copy', wallet({ hub: { height: 5 } }), wallet({ hub: { height: 5 }, shop: { height: 1 } }), 'covered'],
      ['an Entity is missing here', { ...wallet({}), ...board(1) }, wallet({}), 'newer'],
      ['an Entity is missing in the copy', wallet({}), { ...wallet({}), ...board(1) }, 'covered'],
      ['the own height grew by idling only', wallet({ hub: { height: 5 } }, 3), wallet({}, 90), 'newer'],
      ['the copy only idled longer', wallet({ hub: { height: 5 } }, 90), wallet({ hub: { height: 5 } }, 3), 'covered'],
      ['only the copy can repeat a payment', wallet({ hub: { height: 5, sent: 'a' } }), wallet({ hub: { height: 5 } }), 'newer'],
      ['only this device can repeat a payment', wallet({ hub: { height: 5 } }), wallet({ hub: { height: 5, sent: 'a' } }), 'covered'],
      ['two different payments after one state', wallet({ hub: { height: 5, sent: 'a' } }), wallet({ hub: { height: 5, sent: 'b' } }), 'split'],
      ['the hub took the payment of this device', wallet({ hub: { height: 5, sent: 'a' } }), wallet({ hub: { height: 6 } }), 'covered'],
      ['the directors signed more', board(8), board(7), 'newer'],
      ['a vote of this director is missing here', board(7, 'a'), board(7), 'newer'],
    ];
    for (const [name, copy, here, standing] of cases) {
      expect({ name, standing: compareWithCopy(state(copy), state(here)) }).toEqual({ name, standing });
    }
  });

  test('tower stores blind backup appointments and serves restore payloads', async () => {
    const { env, runtimeSeed, runtimeId, entityId, wallet, jurisdiction } = await buildRuntimeEnv();
    const bundle = buildRuntimeRecoveryBundle(env, {
      frames: await readCheckpointFrames(env),
      signers: [
        {
          index: 0,
          derivationIndex: 0,
          address: runtimeId,
          name: 'Signer 1',
          entityId,
          jurisdiction: jurisdiction.name,
        },
      ],
      meta: {
        label: 'Tower runtime',
        activeSignerIndex: 0,
        loginType: 'manual',
        requiresOnboarding: false,
        createdAt: 1234,
      },
    });
    const encrypted = await encryptRuntimeRecoveryBundle(bundle, runtimeSeed);
    const signedAt = Date.now();
    const signature = await wallet.signMessage(
      buildTowerAppointmentOwnerMessage(
        runtimeId,
        'blind_backup',
        encrypted.lookupKey,
        0,
        encrypted,
        signedAt,
        undefined,
        ZeroHash,
      ),
    );

    const appointment: TowerAppointmentV1 = {
      type: 'tower_appointment',
      version: 1,
      towerMode: 'blind_backup',
      lookupKey: encrypted.lookupKey,
      slot: 0,
      bundle: encrypted,
      replaces: ZeroHash,
      ownerProof: {
        runtimeId,
        signedAt,
        signature,
      },
    };

    const tempRoot = join(process.cwd(), '.tmp-tests', `tower-${Date.now()}`);
    rmSync(tempRoot, { recursive: true, force: true });
    mkdirSync(tempRoot, { recursive: true });
    const store = createWatchtowerStore({
      towerId: 'tower-test',
      dbPath: join(tempRoot, 'tower.level'),
      now: () => 1000,
    });

    const malformedAppointmentResponse = await handleTowerAppointment(
      new Request('http://xln.test/api/tower/appointment', {
        method: 'PUT',
        body: safeStringify({ ...appointment, untrustedExtra: true }),
      }),
      store,
    );
    expect(malformedAppointmentResponse.status).toBe(400);

    const appointmentResponse = await handleTowerAppointment(
      new Request('http://xln.test/api/tower/appointment', {
        method: 'PUT',
        body: safeStringify(appointment),
      }),
      store,
    );
    const appointmentPayload = deserializeTaggedJson<{ ok: boolean; receipt?: { lookupKey: string; height: number } }>(
      await appointmentResponse.text(),
    );
    expect(appointmentPayload.ok).toBe(true);
    expect(appointmentPayload.receipt?.lookupKey).toBe(encrypted.lookupKey);
    expect(appointmentPayload.receipt?.height).toBe(encrypted.height);

    const discoverResponse = await handleRecoveryDiscover(
      new Request('http://xln.test/api/recovery/discover', {
        method: 'POST',
        body: safeStringify({ lookupKey: encrypted.lookupKey }),
      }),
      store,
    );
    const discoverPayload = deserializeTaggedJson<{ ok: boolean; available: boolean }>(await discoverResponse.text());
    expect(discoverPayload.ok).toBe(true);
    expect(discoverPayload.available).toBe(true);

    const restoreResponse = await handleTowerRestore(
      new Request('http://xln.test/api/tower/restore', {
        method: 'POST',
        body: safeStringify({ lookupKey: encrypted.lookupKey }),
      }),
      store,
    );
    const restorePayload = deserializeTaggedJson<{ ok: boolean; bundles: Array<typeof encrypted> }>(
      await restoreResponse.text(),
    );
    expect(restorePayload.ok).toBe(true);
    expect(restorePayload.bundles[0]?.lookupKey).toBe(encrypted.lookupKey);

    const restoredBundle = await decryptRuntimeRecoveryBundle(restorePayload.bundles[0]!, runtimeSeed);
    expect(restoredBundle.checkpointHash).toBe(bundle.checkpointHash);
    expect(serializeTaggedJson(restoredBundle.signers)).toBe(serializeTaggedJson(bundle.signers));
    await store.close();
  });
  test('tower publishes an authenticated archive pair atomically and preserves it on rejection', async () => {
    const { env, runtimeSeed, runtimeId, entityId, wallet } = await buildRuntimeEnv();
    const signers = [{ index: 0, address: runtimeId, name: 'Signer' }];
    const initial = await buildPersistedRuntimeRecording(env, { signers });
    enqueueRuntimeInput(env, {
      runtimeTxs: [],
      entityInputs: [
        {
          entityId,
          signerId: runtimeId,
          entityTxs: [{ type: 'profile-update', data: { profile: { entityId, name: 'Recovered archive' } } }],
        },
      ],
    });
    await processRuntime(env);
    const recording = await buildPersistedRuntimeRecording(env, { signers });
    expect(recording.bundles).toHaveLength(2);
    const signedAt = Date.now();
    const sealed = await Promise.all(recording.bundles.map(bundle => encryptRuntimeRecoveryBundle(bundle, runtimeSeed)));
    const appoint = async (encrypted: (typeof sealed)[number], replaces: string) => ({
      type: 'tower_appointment' as const,
      version: 1 as const,
      towerMode: 'blind_backup' as const,
      lookupKey: encrypted.lookupKey,
      slot: 0,
      bundle: encrypted,
      replaces,
      ownerProof: {
        runtimeId,
        signedAt,
        signature: await wallet.signMessage(
          buildTowerAppointmentOwnerMessage(
            runtimeId,
            'blind_backup',
            encrypted.lookupKey,
            0,
            encrypted,
            signedAt,
            undefined,
            replaces,
          ),
        ),
      },
    });
    const first = await appoint(sealed[0]!, ZeroHash);
    // Both parts of an archive replace the one copy that the tower kept before it.
    const appointments = await Promise.all(sealed.map(encrypted => appoint(encrypted, sealed[0]!.bundleHash)));
    const dbPath = join(process.cwd(), '.tmp-tests', 'archive-' + Date.now() + '-' + runtimeCounter);
    const store = createWatchtowerStore({ dbPath });
    const submit = (body: unknown) =>
      handleTowerAppointment(
        new Request('http://xln.test/api/tower/appointment', { method: 'PUT', body: safeStringify(body) }),
        store,
      );
    const key = appointments[0]!.lookupKey;
    try {
      expect((await submit(first)).status).toBe(200);
      const prior = await store.getLatest(key);
      expect(prior!.bundle.height).toBe(initial.targetHeight);
      const badSignature = structuredClone(appointments);
      badSignature[1]!.ownerProof.signature = appointments[0]!.ownerProof.signature;
      expect((await submit(badSignature)).status).toBe(400);
      expect(await store.getLatest(key)).toEqual(prior);
      expect((await submit(appointments)).status).toBe(200);
      const published = await store.getLatest(key);
      expect(published!.bundles).toHaveLength(2);
      expect(published!.receipt.height).toBe(recording.targetHeight);
      const decrypted = await Promise.all(
        published!.bundles.map(bundle => decryptRuntimeRecoveryBundle(bundle, runtimeSeed)),
      );
      const restored = trackRuntimeEnv(await restoreEnvFromRecoveryBundles(decrypted, { runtimeSeed, runtimeId }));
      expect(computeCanonicalStateHashFromEnv(restored)).toBe(computeCanonicalStateHashFromEnv(env));
      expect((await submit([...appointments].reverse())).status).toBe(400);
      expect(await store.getLatest(key)).toEqual(published);
      // First preparation succeeds; the second names a copy that is no longer the newest.
      // No prepared snapshot/receipt may leak into the stored lookup document.
      const tip = published!.bundle.bundleHash;
      await expect(store.upsertRecoveryArchive([await appoint(sealed[0]!, tip), appointments[1]!])).rejects.toThrow(
        `TOWER_BACKUP_NOT_NEWEST:${tip}`,
      );
      expect(await store.getLatest(key)).toEqual(published);
    } finally {
      await store.close();
    }
    const rawStore = new Level<string, string>(dbPath, { valueEncoding: 'utf8' });
    let storedBytes: number;
    try {
      storedBytes = Buffer.byteLength(await rawStore.get('lookup:' + key), 'utf8');
    } finally {
      await rawStore.close();
    }
    // Account for the final signed receipt, not just ciphertext and old receipts.
    // The bound is just below the actual complete stored document from this run.
    const limitedPath = dbPath + '-quota';
    const limited = createWatchtowerStore({ dbPath: limitedPath, maxStoredBytesPerLookupKey: storedBytes - 64 });
    const putLimited = (body: unknown) =>
      handleTowerAppointment(
        new Request('http://xln.test/api/tower/appointment', { method: 'PUT', body: safeStringify(body) }),
        limited,
      );
    try {
      expect((await putLimited(first)).status).toBe(200);
      const prior = await limited.getLatest(key);
      const rejected = await putLimited(appointments);
      expect(rejected.status).toBe(413);
      expect(await limited.getLatest(key)).toEqual(prior);
      expect((await putLimited(appointments[0])).status).toBe(200);
    } finally {
      await limited.close();
    }
    const quotaReopened = createWatchtowerStore({ dbPath: limitedPath, maxStoredBytesPerLookupKey: storedBytes - 64 });
    try {
      expect((await quotaReopened.getLatest(key))!.bundles).toHaveLength(1);
      expect((await quotaReopened.getLatest(key))!.receipt.height).toBe(initial.targetHeight);
    } finally {
      await quotaReopened.close();
      rmSync(limitedPath, { recursive: true, force: true });
    }
    const reopened = createWatchtowerStore({ dbPath });
    try {
      const durable = await reopened.getLatest(key);
      expect(durable!.bundles).toHaveLength(2);
      expect(durable!.receipt.height).toBe(recording.targetHeight);
    } finally {
      await reopened.close();
      rmSync(dbPath, { recursive: true, force: true });
    }
  });

  test('decryptRuntimeRecoveryBundle distinguishes pre-reset JSON v2 from unknown future binary magic', async () => {
    const runtimeSeed = 'recovery-magic-check-seed';
    const runtimeId = String(createEmptyEnv(runtimeSeed).runtimeId).toLowerCase();
    const { keccak256, toUtf8Bytes } = await import('ethers');
    const aesKey = getBytes(keccak256(toUtf8Bytes(`xln:recovery:key:v1|${runtimeId}|${runtimeSeed}`)));
    const lookupKey = deriveRuntimeRecoveryLookupKey(runtimeId, runtimeSeed);
    const cryptoKey = await crypto.subtle.importKey('raw', aesKey, { name: 'AES-GCM' }, false, ['encrypt']);
    const encryptRaw = async (plaintext: Uint8Array) => {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, cryptoKey, plaintext);
      return {
        version: 1 as const,
        runtimeId,
        lookupKey,
        height: 1,
        createdAt: 1,
        bundleHash: ZeroHash,
        iv: hexlify(iv),
        ciphertext: hexlify(new Uint8Array(ct)),
      };
    };

    const priorJsonBundle = new TextEncoder().encode(serializeTaggedJson({ version: 2 }));
    await expect(decryptRuntimeRecoveryBundle(await encryptRaw(priorJsonBundle), runtimeSeed))
      .rejects.toThrow('RECOVERY_BUNDLE_BEFORE_RESET');

    const nullVersionJson = new TextEncoder().encode(serializeTaggedJson({ version: null }));
    await expect(decryptRuntimeRecoveryBundle(await encryptRaw(nullVersionJson), runtimeSeed))
      .rejects.toThrow('RECOVERY_BUNDLE_UNREADABLE');

    const futureMagic = new Uint8Array([0x04, 0x01, 0x02, 0x03]);
    await expect(decryptRuntimeRecoveryBundle(await encryptRaw(futureMagic), runtimeSeed))
      .rejects.toThrow('RECOVERY_BUNDLE_UNREADABLE');
  });
});
