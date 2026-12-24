import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Wallet, ethers } from 'ethers';

import { deriveSignerKeySync } from '../../../account/crypto';
import { generateLazyEntityId } from '../../../entity/factory';
import { createEmptyEnv, enqueueRuntimeInput, processRuntime, readPersistedFrameJournal } from '../../../runtime.ts';
import { buildRuntimeRecoveryBundle } from '../../../node/storage/recovery/bundle';
import {
  buildTowerAppointmentOwnerMessage,
  deriveRuntimeRecoveryActionLookupKey,
  encryptRuntimeRecoveryBundle,
  encryptTowerPayloadForWatchSeed,
} from '../../../node/storage/recovery/bundle/crypto';
import type { JReplica, JurisdictionConfig, TowerLastResortPayloadV1, TowerAppointmentV1 } from '../../../node/api/public/runtime-module';
import {
  encodeTowerCounterDisputeRemedy,
  runWatchtowerSweep,
} from '../../../node/watchtower/action';
import { startStandaloneWatchtowerServer, type StandaloneWatchtowerServer } from '../../../node/watchtower/standalone-server';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';

const addr = (byte: string): string => `0x${byte.repeat(20)}`;
const servers: StandaloneWatchtowerServer[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) await server.close();
  }
});

const installJurisdiction = (env: ReturnType<typeof createEmptyEnv>, name = 'TowerRestart'): JurisdictionConfig => {
  const jurisdiction: JurisdictionConfig = {
    name,
    address: 'rpc://tower-restart',
    chainId: 31337,
    depositoryAddress: addr('11'),
    entityRegistryAddress: addr('12'),
  };
  env.activeJurisdiction = jurisdiction.name;
  env.state.jReplicas.set(jurisdiction.name, {
    name: jurisdiction.name,
    blockNumber: 0n,
    stateRoot: null,
    mempool: [],
    blockDelayMs: 0,
    lastBlockTimestamp: 0,
    position: { x: 0, y: 0, z: 0 },
    rpcs: [jurisdiction.address],
    chainId: jurisdiction.chainId,
    contracts: { depository: jurisdiction.depositoryAddress, entityRegistry: jurisdiction.entityRegistryAddress },
    contracts: {
      depository: jurisdiction.depositoryAddress,
      entityRegistry: jurisdiction.entityRegistryAddress,
      account: addr('13'),
      clauseEvaluator: addr('14'),
    },
  } satisfies JReplica);
  return jurisdiction;
};

const createBackupAppointment = async () => {
  const runtimeSeed = 'watchtower-restart-seed';
  const env = createEmptyEnv(runtimeSeed);
  const runtimeId = env.runtimeId!;
  const wallet = new Wallet(ethers.hexlify(deriveSignerKeySync(runtimeSeed, '1')));
  env.dbNamespace = `${runtimeId}-${Date.now()}-restart`;
  env.quietRuntimeLogs = true;
  const jurisdiction = installJurisdiction(env);
  const entityId = generateLazyEntityId([runtimeId], 1n, env).toLowerCase();
  enqueueRuntimeInput(env, {
    runtimeTxs: [createTestEntityImportRuntimeTx(env, {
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
        profileName: 'Watchtower Restart',
      },
    })],
    entityInputs: [],
  });
  await processRuntime(env);
  const frame = env.state.height > 0 ? await readPersistedFrameJournal(env, env.state.height) : null;
  if (env.state.height > 0 && !frame) throw new Error('WATCHTOWER_RESTART_TIP_JOURNAL_MISSING');
  const bundle = buildRuntimeRecoveryBundle(env, {
    frames: frame ? [frame] : [],
    signers: [{
      index: 0,
      derivationIndex: 0,
      address: runtimeId,
      name: 'Signer 1',
      entityId,
      jurisdiction: jurisdiction.name,
    }],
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
      ethers.ZeroHash,
    ),
  );
  const appointment: TowerAppointmentV1 = {
    type: 'tower_appointment',
    version: 1,
    towerMode: 'blind_backup',
    lookupKey: encrypted.lookupKey,
    slot: 0,
    bundle: encrypted,
    replaces: ethers.ZeroHash,
    ownerProof: {
      runtimeId,
      signedAt,
      signature,
    },
  };
  return { appointment, encrypted, runtimeId };
};

describe('watchtower restart resilience', () => {
  test('persists blind backup, last-resort appointments, and action receipts across standalone server restart', async () => {
    const tempRoot = join(process.cwd(), '.tmp-tests', `watchtower-restart-${Date.now()}`);
    rmSync(tempRoot, { recursive: true, force: true });
    mkdirSync(tempRoot, { recursive: true });

    const towerPrivateKey = Wallet.createRandom().privateKey;
    const dbPath = join(tempRoot, 'tower.level');
    const { appointment: backupAppointment, encrypted, runtimeId } = await createBackupAppointment();

    let server = startStandaloneWatchtowerServer({
      host: '127.0.0.1',
      port: 0,
      towerId: 'tower-restart-test',
      dbPath,
      towerPrivateKey,
      maxStoredBytesPerLookupKey: 64 * 1024,
    });
    servers.push(server);

    const towerWallet = new Wallet(towerPrivateKey);
    const lastResortLookupKey = deriveRuntimeRecoveryActionLookupKey(
      runtimeId,
      'restart-action-seed',
      `0x${'12'.repeat(32)}`,
      `0x${'34'.repeat(32)}`,
    );
    const lastResortOwner = Wallet.createRandom();
    const lastResortRuntimeId = lastResortOwner.address.toLowerCase();
    const watchSeed = `0x${'12'.repeat(32)}`;
    const watchedEntityId = `0x${'12'.repeat(32)}`;
    const counterentity = `0x${'34'.repeat(32)}`;
    const lastResortRemedy = encodeTowerCounterDisputeRemedy({
      version: 1,
      type: 'counter_dispute_remedy',
      rpcUrl: 'http://127.0.0.1:1',
      chainId: 31337,
      depositoryAddress: addr('55'),
      watchedEntityId,
      towerAddress: towerWallet.address.toLowerCase(),
      lastResortWindowSeconds: 8,
      appointmentSequence: 3,
      ownerAuthorizationHanko: '0x1234',
      paymentSecrets: [],
      latestProof: {
        counterentity,
        finalNonce: 7,
        finalProofbody: {
          watchSeed,
          leftResponseSeconds: 4n,
          rightResponseSeconds: 6n,
          tokenIds: [1],
          offdeltas: [-5n],
          transformers: [],
        },
        leftArguments: '0x',
        rightArguments: '0x',
        sig: '0x5678',
      },
    });
    const lastResortPayload: TowerLastResortPayloadV1 = {
      triggerHint: 'restart-test',
      encryptedRemedy: await encryptTowerPayloadForWatchSeed(lastResortRemedy, watchSeed),
      watch: {
        rpcUrl: 'http://127.0.0.1:1',
        chainId: 31337,
        depositoryAddress: addr('55'),
        watchedEntityId,
        counterentity,
      },
      actionKind: 'counter_dispute_only',
      appointmentSequence: 3,
      proofNonce: 7,
      proofBodyHash: `0x${'56'.repeat(32)}`,
      responseMode: 'last_resort',
      lastResortWindowSeconds: 8,
    };
    const lastResortSignedAt = 999_001;
    const lastResortAppointment: TowerAppointmentV1 = {
      type: 'tower_appointment',
      version: 1,
      towerMode: 'delayed_last_resort',
      lookupKey: lastResortLookupKey,
      slot: 0,
      bundle: {
        ...encrypted,
        runtimeId: lastResortRuntimeId,
        lookupKey: lastResortLookupKey,
        bundleHash: ethers.keccak256(ethers.toUtf8Bytes('restart-active-bundle')),
      },
      lastResortPayload,
      ownerProof: {
        runtimeId: lastResortRuntimeId,
        signedAt: lastResortSignedAt,
        signature: '',
      },
    };
    lastResortAppointment.ownerProof.signature = await lastResortOwner.signMessage(
      buildTowerAppointmentOwnerMessage(
        lastResortRuntimeId,
        'delayed_last_resort',
        lastResortLookupKey,
        0,
        lastResortAppointment.bundle,
        lastResortSignedAt,
        lastResortPayload,
      ),
    );

    await server.store.upsertAppointment(backupAppointment);
    await server.store.upsertAppointment(lastResortAppointment);
    await server.store.appendActionReceipt({
      id: `${lastResortLookupKey}:seeded`,
      lookupKey: lastResortLookupKey,
      runtimeId: lastResortRuntimeId,
      towerMode: 'delayed_last_resort',
      actionKind: 'counter_dispute_only',
      triggerHint: 'restart-test',
      appointmentSequence: 3,
      status: 'skipped',
      createdAt: 101,
    });

    const firstHealth = await fetch(`http://127.0.0.1:${server.server.port}/healthz`);
    expect(firstHealth.ok).toBe(true);
    const firstHealthPayload = await firstHealth.json() as {
      ok: boolean;
      signerAddress?: string;
      stats?: { lookupCount?: number; lastResortAppointmentCount?: number; actionReceiptCount?: number };
    };
    expect(firstHealthPayload.signerAddress).toBe(server.store.signerAddress);
    expect(firstHealthPayload.stats).toMatchObject({
      lookupCount: 2,
      lastResortAppointmentCount: 1,
      actionReceiptCount: 1,
    });

    await server.close();
    servers.pop();

    server = startStandaloneWatchtowerServer({
      host: '127.0.0.1',
      port: 0,
      towerId: 'tower-restart-test',
      dbPath,
      towerPrivateKey,
      maxStoredBytesPerLookupKey: 64 * 1024,
    });
    servers.push(server);

    const secondHealth = await fetch(`http://127.0.0.1:${server.server.port}/healthz`);
    expect(secondHealth.ok).toBe(true);
    const secondHealthPayload = await secondHealth.json() as {
      ok: boolean;
      signerAddress?: string;
      stats?: { lookupCount?: number; lastResortAppointmentCount?: number; actionReceiptCount?: number };
    };
    expect(secondHealthPayload.signerAddress).toBe(server.store.signerAddress);
    expect(secondHealthPayload.stats).toMatchObject({
      lookupCount: 2,
      lastResortAppointmentCount: 1,
      actionReceiptCount: 1,
    });

    const restore = await fetch(`http://127.0.0.1:${server.server.port}/api/tower/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ lookupKey: encrypted.lookupKey }),
    });
    expect(restore.ok).toBe(true);
    const restorePayload = await restore.json() as { ok: boolean; bundles: Array<{ lookupKey: string }> };
    expect(restorePayload.ok).toBe(true);
    expect(restorePayload.bundles[0]?.lookupKey).toBe(encrypted.lookupKey);

    const publicActions = await fetch(`http://127.0.0.1:${server.server.port}/api/watchtower/actions/${lastResortLookupKey}`);
    expect(publicActions.status).toBe(404);
    const storedActions = await server.store.listActionReceipts(lastResortLookupKey);
    expect(storedActions[0]?.status).toBe('skipped');

    const sweep = await runWatchtowerSweep(server.store, {
      lookupKey: lastResortLookupKey,
      towerPrivateKey,
      providerFactory: () => ({
        getBlockNumber: async () => 1,
        getLogs: async () => [],
        send: async () => ({
          timestamp: '0x0',
        }),
      }),
      contractFactory: () => ({
        accountKey: async () => '0xfeed',
        _accounts: async () => ({
          nonce: 0n,
          disputeHash: ethers.ZeroHash,
          disputeTimeout: 0n,
        }),
        watchtowerCounterDispute: async () => ({
          hash: '0xnever',
          wait: async () => ({ blockNumber: 0 }),
        }),
      }),
    });
    expect(sweep).toEqual({
      scanned: 1,
      submitted: 0,
      skipped: 1,
      errors: 0,
    });
  });
});
