#!/usr/bin/env bun

import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Wallet, ZeroHash, hexlify } from 'ethers';

import { deriveSignerKeySync } from '../../../account/crypto';
import { generateLazyEntityId } from '../../../entity/factory';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';
import {
  closeInfraDb,
  closeRuntimeDb,
  createEmptyEnv,
  enqueueRuntimeInput,
  processRuntime,
  readPersistedFrameJournal,
} from '../../../runtime';
import { buildRuntimeRecoveryBundle } from '../../../node/storage/recovery/bundle';
import {
  buildTowerAppointmentOwnerMessage,
  encryptRuntimeRecoveryBundle,
} from '../../../node/storage/recovery/bundle/crypto';
import type { JReplica, JurisdictionConfig, TowerAppointmentV1 } from '../../../node/api/public/runtime-module';
import { startStandaloneWatchtowerServer } from '../../../node/watchtower/standalone-server';

const addr = (byte: string): string => `0x${byte.repeat(20)}`;

const installJurisdiction = (env: ReturnType<typeof createEmptyEnv>, name = 'TowerSmoke'): JurisdictionConfig => {
  const jurisdiction: JurisdictionConfig = {
    name,
    address: 'rpc://tower-smoke',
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
    blockDelayMs: 300,
    lastBlockTimestamp: env.state.timestamp,
    position: { x: 0, y: 0, z: 0 },
    rpcs: [jurisdiction.address],
    chainId: jurisdiction.chainId!,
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
  const runtimeSeed = 'watchtower-smoke-seed';
  const env = createEmptyEnv(runtimeSeed);
  const runtimeId = env.runtimeId!;
  const wallet = new Wallet(hexlify(deriveSignerKeySync(runtimeSeed, '1')));
  env.dbNamespace = `${runtimeId}-${Date.now()}-watchtower-smoke`;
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
        profileName: 'Watchtower Smoke',
      },
    })],
    entityInputs: [],
  });
  await processRuntime(env);
  const frame = env.state.height > 0 ? await readPersistedFrameJournal(env, env.state.height) : null;
  if (env.state.height > 0 && !frame) throw new Error('WATCHTOWER_SMOKE_TIP_JOURNAL_MISSING');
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
  await closeRuntimeDb(env);
  await closeInfraDb(env);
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
  return { encrypted, appointment };
};

const requireOk = async (response: Response, context: string): Promise<unknown> => {
  if (!response.ok) {
    throw new Error(`${context} HTTP ${response.status}: ${await response.text()}`);
  }
  return await response.json();
};

const main = async (): Promise<void> => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'xln-watchtower-smoke-'));
  const towerPrivateKey = Wallet.createRandom().privateKey;
  const dbPath = join(tempRoot, 'tower.level');
  const { encrypted, appointment } = await createBackupAppointment();

  let server = startStandaloneWatchtowerServer({
    host: '127.0.0.1',
    port: 0,
    towerId: 'watchtower-smoke',
    dbPath,
    towerPrivateKey,
    maxStoredBytesPerLookupKey: 64 * 1024,
  });

  try {
    const base = `http://127.0.0.1:${server.server.port}`;
    const initialHealth = await requireOk(await fetch(`${base}/healthz`), 'initial health') as {
      signerAddress?: string;
      stats?: { lookupCount?: number };
    };
    if (initialHealth.signerAddress !== server.store.signerAddress) {
      throw new Error('WATCHTOWER_SMOKE_SIGNER_MISMATCH');
    }
    await requireOk(await fetch(`${base}/api/tower/appointment`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(appointment),
    }), 'appointment upload');

    const uploadedHealth = await requireOk(await fetch(`${base}/healthz`), 'post-upload health') as {
      stats?: { lookupCount?: number };
    };
    if (uploadedHealth.stats?.lookupCount !== 1) {
      throw new Error(`WATCHTOWER_SMOKE_LOOKUP_COUNT_INVALID:${uploadedHealth.stats?.lookupCount ?? 'missing'}`);
    }

    await server.close();
    server = startStandaloneWatchtowerServer({
      host: '127.0.0.1',
      port: 0,
      towerId: 'watchtower-smoke',
      dbPath,
      towerPrivateKey,
      maxStoredBytesPerLookupKey: 64 * 1024,
    });
    const restartBase = `http://127.0.0.1:${server.server.port}`;
    const restartedHealth = await requireOk(await fetch(`${restartBase}/healthz`), 'restarted health') as {
      signerAddress?: string;
      stats?: { lookupCount?: number };
    };
    if (restartedHealth.signerAddress !== server.store.signerAddress) {
      throw new Error('WATCHTOWER_SMOKE_RESTART_SIGNER_MISMATCH');
    }
    if (restartedHealth.stats?.lookupCount !== 1) {
      throw new Error(`WATCHTOWER_SMOKE_RESTART_LOOKUP_COUNT_INVALID:${restartedHealth.stats?.lookupCount ?? 'missing'}`);
    }

    const restore = await requireOk(await fetch(`${restartBase}/api/tower/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ lookupKey: encrypted.lookupKey }),
    }), 'restore') as { bundles?: Array<{ lookupKey?: string }> };
    if (restore.bundles?.[0]?.lookupKey !== encrypted.lookupKey) {
      throw new Error('WATCHTOWER_SMOKE_RESTORE_LOOKUP_MISMATCH');
    }

    console.log('✅ watchtower-smoke passed');
    console.log(JSON.stringify({
      signerAddress: server.store.signerAddress,
      dbPath,
      lookupKey: encrypted.lookupKey,
      stats: restartedHealth.stats ?? null,
    }, null, 2));
  } finally {
    await server.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
};

try {
  await main();
  process.exit(0);
} catch (error) {
  console.error('❌ watchtower-smoke failed:', error instanceof Error ? error.stack || error.message : String(error));
  process.exit(1);
}
