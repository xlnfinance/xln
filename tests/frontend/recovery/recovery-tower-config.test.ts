import { expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { HDNodeWallet, Mnemonic, Wallet, getIndexedAccountPath, keccak256, toUtf8Bytes } from 'ethers';

import {
  buildDelayedLastResortAppointmentsForTower,
  buildRuntimeRecoveryConfigForMode,
  classifyRuntimeRecoveryDiscoveryFailure,
  discoverRuntimeRecoveryCandidates,
  mergeRuntimeRecoveryTowerReceipts,
  parseRuntimeRecoveryCandidateFile,
  resolveDefaultRecoveryTowerUrls,
  shouldSkipRuntimeRecoveryUploadAtHeight,
  summarizeRuntimeRecoveryTowerFailure,
  summarizeRuntimeRecoveryTowerReceipt,
  validateRuntimeRecoveryTowerReceipt,
  restoreRuntimeEnvFromRecoveryCandidate,
  tryRestoreRuntimeEnvFromTower,
} from '../../../frontend/src/lib/stores/vault/vaultStore';
import { collectWatchedEntities } from '../../../frontend/src/lib/stores/vault/vault-watchtower';
import * as xln from '../../../core/runtime';
import { decryptTowerPayloadWithWatchSeed } from '../../../core/node/storage/recovery/bundle/crypto';
import { deserializeTaggedJson, safeStringify } from '../../../core/protocol/serialization';
import { decodeTowerCounterDisputeRemedy } from '../../../core/node/watchtower/action';
import type { EncryptedRuntimeRecoveryBundleV1, RuntimeReplica, XLNModule } from '../../../core/node/api/public/runtime-module';
import type { RuntimeRecoveryCandidate } from '../../../core/node/storage/recovery/discovery/types';
import { makeAccount } from '../../../core/__tests__/helpers/cross-j';

test('resolveDefaultRecoveryTowerUrls uses same-origin production tower by default', () => {
  expect(resolveDefaultRecoveryTowerUrls({
    hostname: 'xln.finance',
    globalUrls: undefined,
    localUrls: undefined,
  })).toEqual(['https://xln.finance']);
});

test('resolveDefaultRecoveryTowerUrls stays disabled by default on localhost', () => {
  expect(resolveDefaultRecoveryTowerUrls({
    hostname: 'localhost',
    globalUrls: undefined,
    localUrls: undefined,
    envUrls: undefined,
  })).toEqual([]);
});

test('resolveDefaultRecoveryTowerUrls enables explicit dev watchtower on localhost', () => {
  expect(resolveDefaultRecoveryTowerUrls({
    hostname: 'localhost',
    globalUrls: undefined,
    localUrls: undefined,
    envUrls: 'http://127.0.0.1:9100',
  })).toEqual(['http://127.0.0.1:9100']);
});

test('runtime recovery modes keep tower setup out of seed creation defaults', () => {
  const official = buildRuntimeRecoveryConfigForMode('official', {
    officialTowerUrl: 'https://xln.finance/',
  });
  expect(official.waitForTowerReceipts).toBe(false);
  expect(official.towers).toEqual([{
    id: 'official-watchtower',
    url: 'https://xln.finance',
    towerMode: 'delayed_last_resort',
    enabled: true,
  }]);

  expect(buildRuntimeRecoveryConfigForMode('backup_only', {
    officialTowerUrl: 'https://xln.finance/',
    previous: { waitForTowerReceipts: true },
  }).waitForTowerReceipts).toBe(true);

  expect(buildRuntimeRecoveryConfigForMode('backup_only', {
    officialTowerUrl: 'https://xln.finance/',
  }).towers?.[0]?.towerMode).toBe('blind_backup');

  expect(buildRuntimeRecoveryConfigForMode('local_only', {
    officialTowerUrl: 'https://xln.finance/',
    manualTowers: [{ url: 'http://127.0.0.1:9100/', towerMode: 'delayed_last_resort' }],
  })).toMatchObject({
    useDefaultTowers: false,
    towers: [{ url: 'http://127.0.0.1:9100', towerMode: 'delayed_last_resort', enabled: true }],
  });
});

test('tower receipts block runtime output only when explicitly enabled', () => {
  const source = readFileSync('frontend/src/lib/stores/vault/vaultStore.ts', 'utf8');
  const registration = source.slice(
    source.indexOf('function registerRuntimeEnvChange('),
    source.indexOf('function runtimeToEntry(', source.indexOf('function registerRuntimeEnvChange(')),
  );
  expect(registration).toContain("recovery?.waitForTowerReceipts === true");
  expect(registration.indexOf('recovery?.waitForTowerReceipts === true')).toBeLessThan(
    registration.indexOf('xln.registerRecoveryBackupBarrier(runtimeEnv'),
  );
});

test('runtime recovery upload skips already uploaded height instead of building empty journal tail', () => {
  expect(shouldSkipRuntimeRecoveryUploadAtHeight({
    lastUploadedHeight: 8,
    lastBundleHash: `0x${'11'.repeat(32)}`,
  }, 8)).toBe(true);

  expect(shouldSkipRuntimeRecoveryUploadAtHeight({
    lastUploadedHeight: 8,
    lastBundleHash: `0x${'11'.repeat(32)}`,
  }, 9)).toBe(false);

  expect(shouldSkipRuntimeRecoveryUploadAtHeight({
    lastUploadedHeight: 8,
    lastBundleHash: null,
  }, 8)).toBe(false);
});

test('runtime recovery tower status summaries are bounded, compact, and fail-fast guarded', () => {
  const tower = { url: 'https://tower.example.com/', towerMode: 'delayed_last_resort' as const };
  const receipt = summarizeRuntimeRecoveryTowerReceipt(tower, {
    type: 'tower_receipt',
    version: 1,
    towerId: 'tower-a',
    lookupKey: `0x${'99'.repeat(32)}`,
    runtimeId: deriveTestAddress(0),
    height: 12,
    bundleHash: `0x${'11'.repeat(32)}`,
    towerMode: 'blind_backup',
    slot: 0,
    receivedAt: 1234,
    sequence: 7,
    retainedSlots: 1,
    storedBytes: 4096,
    maxStoredBytes: 65536,
  });

  expect(receipt).toMatchObject({
    towerUrl: 'https://tower.example.com',
    towerMode: 'blind_backup',
    height: 12,
    sequence: 7,
    storedBytes: 4096,
  });

  const failure = summarizeRuntimeRecoveryTowerFailure(
    tower,
    new Error('HTTP_500 '.repeat(80)),
    4321,
  );
  expect(failure).toMatchObject({
    towerUrl: 'https://tower.example.com',
    towerMode: 'delayed_last_resort',
    checkedAt: 4321,
  });
  expect(failure.error.length).toBeLessThanOrEqual(240);

  const merged = mergeRuntimeRecoveryTowerReceipts(
    Array.from({ length: 20 }, (_, index) => ({
      towerUrl: `https://old-${index}.example.com`,
      towerMode: 'blind_backup' as const,
      height: index,
      bundleHash: `0x${String(index + 1).padStart(64, '0')}`,
      sequence: index,
      receivedAt: index,
    })),
    [receipt],
  );
  expect(merged).toHaveLength(16);
  expect(merged[0]).toEqual(receipt);

  const source = readFileSync('frontend/src/lib/stores/vault/vaultStore.ts', 'utf8');
  expect(source).toContain('validateRuntimeRecoveryTowerReceipt');
  expect(source).toContain('lastTowerFailures');
  expect(source).toContain('updateRuntimeRecoveryMetadata(normalizedRuntimeId');

  expect(validateRuntimeRecoveryTowerReceipt(undefined, { height: 12, bundleHash: `0x${'11'.repeat(32)}` })).toBe('TOWER_RECEIPT_MISSING');
  expect(
    validateRuntimeRecoveryTowerReceipt(
      {
        type: 'tower_receipt',
        version: 1,
        towerId: 'tower-a',
        lookupKey: `0x${'99'.repeat(32)}`,
        runtimeId: deriveTestAddress(0),
        height: 11,
        bundleHash: `0x${'11'.repeat(32)}`,
        towerMode: 'blind_backup',
        slot: 0,
        receivedAt: 1234,
        sequence: 7,
        retainedSlots: 1,
      },
      { height: 12, bundleHash: `0x${'11'.repeat(32)}` },
    ),
  ).toStartWith('TOWER_RECEIPT_HEIGHT_MISMATCH:');
  expect(
    validateRuntimeRecoveryTowerReceipt(
      {
        type: 'tower_receipt',
        version: 1,
        towerId: 'tower-a',
        lookupKey: `0x${'99'.repeat(32)}`,
        runtimeId: deriveTestAddress(0),
        height: 12,
        bundleHash: `0x${'22'.repeat(32)}`,
        towerMode: 'blind_backup',
        slot: 0,
        receivedAt: 1234,
        sequence: 7,
        retainedSlots: 1,
      },
      { height: 12, bundleHash: `0x${'11'.repeat(32)}` },
    ),
  ).toStartWith('TOWER_RECEIPT_HASH_MISMATCH:');
});

test('vault runtime recovery and restore diagnostics use persistent error log', () => {
  const source = readFileSync('frontend/src/lib/stores/vault/vaultStore.ts', 'utf8');
  const bootstrapSource = readFileSync('frontend/src/lib/stores/vault/vault-bootstrap.ts', 'utf8');
  const recoveryStart = source.indexOf('const persistRuntimeMetadataSnapshot');
  const recoveryEnd = source.indexOf('async function cleanupRuntimeEnv', recoveryStart);
  const cleanupStart = recoveryEnd;
  const cleanupEnd = source.indexOf('async function stopRuntimeEnv', cleanupStart);
  const restoreStart = source.indexOf('async function buildOrRestoreRuntimeEnv');
  const restoreEnd = source.indexOf('function registerRuntimeResumeListener', restoreStart);

  expect(source).toContain("import { errorLog } from '../errorLogStore';");
  expect(recoveryStart).toBeGreaterThan(0);
  expect(recoveryEnd).toBeGreaterThan(recoveryStart);
  expect(cleanupStart).toBeGreaterThan(0);
  expect(cleanupEnd).toBeGreaterThan(cleanupStart);
  expect(restoreEnd).toBeGreaterThan(restoreStart);

  const recoverySource = source.slice(recoveryStart, recoveryEnd);
  const cleanupSource = source.slice(cleanupStart, cleanupEnd);
  const restoreSource = source.slice(restoreStart, restoreEnd);

  expect(recoverySource).toContain("errorLog.log('Runtime metadata snapshot persistence failed', 'Runtime Recovery', error)");
  expect(recoverySource).toContain('Tower recovery upload failed');
  expect(bootstrapSource).not.toContain('/api/faucet');
  expect(cleanupSource).toContain('RUNTIME_CLEANUP_STORAGE_FAILED');
  expect(cleanupSource).toContain("'Runtime Cleanup'");
  expect(cleanupSource).toContain('throw err;');
  expect(restoreSource).toContain('Restored runtime ${runtime.id.slice(0, 12)} from tower after ${reason}');
  expect(restoreSource).not.toContain('continuing with local recovery path');
  expect(restoreSource).toContain('Runtime restore failed for ${runtime.id.slice(0, 12)}; refusing to replace persisted state');
  expect(restoreSource).toContain('[VaultStore] Runtime restore failed for ${runtime.id.slice(0, 12)}');
  expect(restoreSource).not.toContain('Failed to load env from DB; falling back to fresh import');
  expect(restoreSource).toContain('Restored env missing J-replicas; retrying tower restore before local re-import');
  expect(restoreSource).toContain('${message}; waiting for jurisdiction import');
  const diagnosticsSource = `${recoverySource}\n${cleanupSource}\n${restoreSource}\n${bootstrapSource}`;
  expect(diagnosticsSource).not.toContain('console.warn');
  expect(diagnosticsSource).not.toContain('console.error');
  expect(diagnosticsSource).not.toContain('console.info');
});

test('vaultStore diagnostics do not use raw console output', () => {
  const source = readFileSync('frontend/src/lib/stores/vault/vaultStore.ts', 'utf8');

  expect(source).toContain("errorLog.log('Resume refresh failed', 'Runtime Resume', error)");
  expect(source).toContain('Broadcast refresh failed');
  expect(source).toContain("errorLog.log('Failed to load runtimes; preserved corrupted storage for recovery', 'Runtime Storage', error)");
  const persistence = source.slice(
    source.indexOf('const persistVaultStateOrThrow ='),
    source.indexOf('const readPersistedVaultProtection ='),
  );
  expect(persistence).toContain('localStorage.setItem(VAULT_STORAGE_KEY, serializeVaultState(state))');
  expect(persistence).not.toContain('catch');
  expect(source).toContain('createRuntime failed for ${id.slice(0, 12)}');
  expect(source).toContain("errorLog.log('Failed to register key/create entity', 'Runtime Creation'");
  expect(source).not.toContain('console.warn');
  expect(source).not.toContain('console.error');
  expect(source).not.toContain('console.info');
});

const testMnemonic = 'test test test test test test test test test test test junk';
const testWatchSeed = `0x${'42'.repeat(32)}`;

const deriveTestAddress = (index = 0): string =>
  HDNodeWallet.fromMnemonic(Mnemonic.fromPhrase(testMnemonic), getIndexedAccountPath(index)).address.toLowerCase();

const makeTestRecoveryEnv = (runtimeId: string, entityId: string, counterpartyId: string): RuntimeReplica => {
  const env = xln.createEmptyEnv(testMnemonic);
  env.runtimeId = runtimeId;
  env.dbNamespace = `tower-active-encryption-${Date.now()}`;
  env.activeJurisdiction = 'Local';
  env.state.jReplicas.set('Local', {
    name: 'Local',
    rpcs: ['http://127.0.0.1:8545'],
    chainId: 31337,
    depositoryAddress: '0x1111111111111111111111111111111111111111',
    entityRegistryAddress: '0x2222222222222222222222222222222222222222',
    contracts: {
      depository: '0x1111111111111111111111111111111111111111',
      entityRegistry: '0x2222222222222222222222222222222222222222',
      account: '0x3333333333333333333333333333333333333333',
      clauseEvaluator: '0x4444444444444444444444444444444444444444',
    },
  } as RuntimeReplica['state']['jReplicas'] extends Map<string, infer T> ? T : never);

  const account = makeAccount(entityId, counterpartyId, {
    chainId: 31337,
    depositoryAddress: '0x1111111111111111111111111111111111111111',
  });
  account.state.watchSeed = testWatchSeed;
  account.state.disputeConfig = {
    leftResponseSeconds: 3_600,
    rightResponseSeconds: 86_400,
  };
  const proof = xln.buildAccountProofBodyFromJurisdictions(
    { jReplicas: env.state.jReplicas },
    account,
  );
  account.counterpartyDisputeProofNonce = 7;
  account.counterpartyDisputeProofProposerIsLeft = false;
  account.counterpartyDisputeProofBodyHash = proof.proofBodyHash;
  account.counterpartyDisputeProofHanko = '0xcafe';
  env.state.eReplicas.set(`${entityId}:${runtimeId}`, {
    entityId,
    signerId: runtimeId,
    state: {
      entityId,
      config: {
        mode: 'proposer-based',
        threshold: 1n,
        validators: [runtimeId],
        shares: { [runtimeId]: 1n },
        jurisdiction: {
          name: 'Local',
          address: 'http://127.0.0.1:8545',
          chainId: 31337,
          depositoryAddress: '0x1111111111111111111111111111111111111111',
          entityRegistryAddress: '0x2222222222222222222222222222222222222222',
        },
      },
      accounts: new Map([[counterpartyId, account]]),
    },
  } as unknown as RuntimeReplica['eReplicas'] extends Map<string, infer T> ? T : never);

  return env;
};

test('delayed last-resort appointments require encrypted tower action payloads', async () => {
  const runtimeId = deriveTestAddress(0);
  const entityId = `0x${'ab'.repeat(32)}`;
  const counterpartyId = `0x${'cd'.repeat(32)}`;
  const env = makeTestRecoveryEnv(runtimeId, entityId, counterpartyId);
  const towerWallet = Wallet.createRandom();
  const encryptedBundle: EncryptedRuntimeRecoveryBundleV1 = {
    version: 1,
    runtimeId,
    lookupKey: keccak256(toUtf8Bytes('blind-backup-lookup')),
    height: 7,
    createdAt: 123_456,
    bundleHash: keccak256(toUtf8Bytes('encrypted-runtime-bundle')),
    iv: '0x1234',
    ciphertext: '0xabcd',
  };
  const runtime = {
    id: runtimeId,
    label: 'Tower Active Encryption',
    seed: testMnemonic,
    signers: [{
      index: 0,
      derivationIndex: 0,
      address: runtimeId,
      name: 'Signer 1',
      entityId,
      jurisdiction: 'Local',
    }],
    activeSignerIndex: 0,
    createdAt: 1,
    recovery: {
      towers: [{ url: 'http://127.0.0.1:9100', towerMode: 'delayed_last_resort' as const }],
    },
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: `0x${'00'.repeat(32)}` }), { status: 200 })) as unknown as typeof fetch;
  try {
    const { uploads, failures } = await buildDelayedLastResortAppointmentsForTower(
      runtime,
      env,
      { url: 'http://127.0.0.1:9100', towerMode: 'delayed_last_resort' },
      towerWallet.address.toLowerCase(),
      encryptedBundle,
    );

    expect(failures).toEqual([]);
    expect(uploads.length).toBe(1);
    const encryptedRemedy = uploads[0]!.appointment.lastResortPayload?.encryptedRemedy || '';
    const encryptedPayload = deserializeTaggedJson<Record<string, unknown>>(encryptedRemedy);
    expect(encryptedPayload.type).toBe('tower_encrypted_payload');
    expect(encryptedPayload.alg).toBe('watch-seed-aes-256-gcm');
    expect(encryptedRemedy).not.toContain('counter_dispute_remedy');

    const plaintext = await decryptTowerPayloadWithWatchSeed(encryptedRemedy, testWatchSeed);
    const remedy = await decodeTowerCounterDisputeRemedy(plaintext);
    expect(remedy.type).toBe('counter_dispute_remedy');
    expect(remedy.towerAddress).toBe(towerWallet.address.toLowerCase());
    expect(remedy.watchedEntityId).toBe(entityId);
    expect(remedy.latestProof.finalProofbody.offdeltas).toEqual([0n]);
    expect(remedy.latestProof.finalProofbody.leftResponseSeconds).toBe(3_600n);
    expect(remedy.latestProof.finalProofbody.rightResponseSeconds).toBe(86_400n);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('one account that cannot be appointed does not leave the other accounts unprotected', async () => {
  const runtimeId = deriveTestAddress(0);
  const entityId = `0x${'ab'.repeat(32)}`;
  const counterpartyId = `0x${'cd'.repeat(32)}`;
  const brokenCounterpartyId = `0x${'ef'.repeat(32)}`;
  const env = makeTestRecoveryEnv(runtimeId, entityId, counterpartyId);
  const replica = env.state.eReplicas.get(`${entityId}:${runtimeId}`);
  const healthy = replica?.state.accounts.get(counterpartyId);
  if (!replica || !healthy) throw new Error('TEST_ACCOUNT_MISSING');
  // Its stored counterparty proof no longer matches the frozen account state.
  (replica.state.accounts as unknown as Map<string, typeof healthy>).set(brokenCounterpartyId, {
    ...healthy,
    counterpartyDisputeProofBodyHash: `0x${'99'.repeat(32)}`,
  });
  const runtime = {
    id: runtimeId,
    label: 'Tower Partial Build',
    seed: testMnemonic,
    signers: [{ index: 0, derivationIndex: 0, address: runtimeId, name: 'Signer 1', entityId, jurisdiction: 'Local' }],
    activeSignerIndex: 0,
    createdAt: 1,
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: `0x${'00'.repeat(32)}` }), { status: 200 })) as unknown as typeof fetch;
  try {
    const { uploads, failures } = await buildDelayedLastResortAppointmentsForTower(
      runtime,
      env,
      { url: 'http://127.0.0.1:9100', towerMode: 'delayed_last_resort' },
      Wallet.createRandom().address.toLowerCase(),
      {
        version: 1,
        runtimeId,
        lookupKey: keccak256(toUtf8Bytes('partial-build-lookup')),
        height: 7,
        createdAt: 123_456,
        bundleHash: keccak256(toUtf8Bytes('partial-build-bundle')),
        iv: '0x1234',
        ciphertext: '0xabcd',
      },
    );
    expect(uploads.map(upload => upload.appointment.lastResortPayload?.watch.counterentity)).toEqual([counterpartyId]);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ entityId, counterpartyId: brokenCounterpartyId });
    expect(failures[0]?.error).toContain('WATCHTOWER_FROZEN_PROOF_MISMATCH');
  } finally {
    globalThis.fetch = originalFetch;
  }

  // When watchtowerMinSequence RPC fails, Svelte fails closed instead of assuming sequence 0.
  const failedEntities = await collectWatchedEntities(
    runtime as never,
    env,
    (async () => new Response('down', { status: 503 })) as unknown as typeof fetch,
  );
  expect(failedEntities.entities).toEqual([]);
  expect(failedEntities.failures).toHaveLength(1);
  expect(failedEntities.failures[0]?.error).toContain('WATCHTOWER_MIN_SEQUENCE_HTTP_FAILED:503');

  // Missing EntityRegistry address also fails closed in Svelte collectWatchedEntities.
  const jReplica = [...env.state.jReplicas.values()][0]!;
  const cleanReplicas = new Map(env.state.eReplicas);
  cleanReplicas.set(`${entityId}:${runtimeId}`, {
    ...replica,
    state: {
      ...replica.state,
      config: {
        ...replica.state.config,
        jurisdiction: { ...replica.state.config.jurisdiction!, entityRegistryAddress: '' },
      },
    },
  });
  const noRegEnv = {
    ...env,
    state: {
      ...env.state,
      jReplicas: new Map([['Local', { ...jReplica, contracts: { ...jReplica.contracts, entityRegistry: '' } }]]),
      eReplicas: cleanReplicas,
    },
  } as unknown as RuntimeReplica;
  const missingReg = await collectWatchedEntities(runtime as never, noRegEnv, originalFetch);
  expect(missingReg.entities).toEqual([]);
  expect(missingReg.failures).toHaveLength(1);
  expect(missingReg.failures[0]?.error).toBe('WATCHTOWER_MIN_SEQUENCE_REGISTRY_MISSING');
});

test('tower restore checks discovery before restore to avoid expected missing-backup 404s', async () => {
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  const lookupKey = `0x${'99'.repeat(32)}`;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(String(input));
    expect(init?.method).toBe('POST');
    expect(String(input)).toContain('/api/recovery/discover');
    return new Response(safeStringify({
      ok: true,
      lookupKey,
      available: false,
      latestReceipt: null,
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const restored = await tryRestoreRuntimeEnvFromTower({
      id: deriveTestAddress(0),
      label: 'No Backup Yet',
      seed: testMnemonic,
      signers: [],
      activeSignerIndex: 0,
      createdAt: 1,
      recovery: {
        useDefaultTowers: false,
        towers: [{ url: 'http://127.0.0.1:9100', towerMode: 'blind_backup' }],
      },
    }, {
      deriveRuntimeRecoveryLookupKey: () => lookupKey,
      decryptRuntimeRecoveryBundle: async () => {
        throw new Error('decrypt should not run without discovery availability');
      },
      restoreEnvFromRecoveryBundles: async () => {
        throw new Error('restore should not run without discovery availability');
      },
      persistRestoredEnvToDB: async () => {
        throw new Error('persist should not run without discovery availability');
      },
    } as unknown as XLNModule);

    expect(restored).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('/api/recovery/discover');
    expect(calls[0]).not.toContain('/api/tower/restore');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a restored wallet with a held seat reads the chain before it can sign', async () => {
  const runtimeId = deriveTestAddress(0);
  const runtime = { id: runtimeId, label: 'Restored', seed: testMnemonic, signers: [], activeSignerIndex: 0, createdAt: 1 };
  const restore = async (drain: () => Promise<void>, dueAt: number | null = 0, network: object | null = {}) => {
    const env = xln.createEmptyEnv(testMnemonic);
    env.state.eReplicas.set('held', { memberSync: { signsFrom: 0, answers: new Map() } } as never);
    const steps: string[] = [];
    const step = (name: string) => async () => { steps.push(name); };
    const restored = restoreRuntimeEnvFromRecoveryCandidate(runtime, {
      restoreEnvFromRecoveryBundles: async () => env,
      persistRestoredEnvToDB: step('store'),
      getMemberSyncDueAt: () => dueAt,
      setRuntimeDeliveryReady: (_env: RuntimeReplica, ready: boolean) => { steps.push(ready ? 'open' : 'close'); },
      startJurisdictionWatchers: () => { steps.push('watch'); },
      stopJurisdictionWatchersAndWait: step('stop'),
      drainJWatcherBacklog: async () => { steps.push('drain'); await drain(); },
      startP2P: () => { steps.push('network'); return network; },
      closeRuntimeDb: step('close wal'),
      closeInfraDb: step('close infra'),
    } as unknown as XLNModule, { runtimeId, bundles: [], metadataBundle: { signers: [] } } as unknown as RuntimeRecoveryCandidate);
    return { restored, steps };
  };
  const { restored, steps } = await restore(async () => undefined);
  await restored;
  // The hold may end in the first frame after the fence opens, and the output of that frame needs the network.
  expect(steps).toEqual(['store', 'close', 'watch', 'drain', 'network', 'open']);

  const failed = await restore(async () => { throw new Error('RPC_UNREACHABLE'); });
  await expect(failed.restored).rejects.toThrow('RPC_UNREACHABLE');
  expect(failed.steps).toEqual(['store', 'close', 'watch', 'drain', 'stop', 'close wal', 'close infra']);

  const offline = await restore(async () => undefined, 0, null);
  await expect(offline.restored).rejects.toThrow('RUNTIME_P2P_START_FAILED');
  expect(offline.steps).toEqual(['store', 'close', 'watch', 'drain', 'network', 'stop', 'close wal', 'close infra']);

  // A seat that the chain has already replaced asks nobody, so its wallet does not wait for the chain.
  const replaced = await restore(async () => { throw new Error('RPC_UNREACHABLE'); }, null);
  await replaced.restored;
  expect(replaced.steps).toEqual(['store']);
});

test('runtime recovery discovery asks every tower and sorts candidates by runtime height', async () => {
  const originalFetch = globalThis.fetch;
  const runtimeId = deriveTestAddress(0);
  const lookupKey = keccak256(toUtf8Bytes('discovery-lookup'));
  const calls: string[] = [];
  const encryptedBundle = (height: number, createdAt: number): EncryptedRuntimeRecoveryBundleV1 => ({
    version: 1,
    runtimeId,
    lookupKey,
    height,
    createdAt,
    bundleHash: keccak256(toUtf8Bytes(`bundle-${height}`)),
    iv: `0x${String(height).padStart(4, '0')}`,
    ciphertext: `0x${String(createdAt).padStart(4, '0')}`,
  });
  const bundleByTower: Record<string, EncryptedRuntimeRecoveryBundleV1> = {
    'http://127.0.0.1:9101': encryptedBundle(7, 700),
    'http://127.0.0.1:9102': encryptedBundle(30, 3000),
  };
  const peerBundle = encryptedBundle(42, 4_200);

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    const towerUrl = Object.keys(bundleByTower).find((tower) => url.includes(tower));
    if (!towerUrl) return new Response('not found', { status: 404 });
    if (url.includes('/api/recovery/discover')) {
      return new Response(safeStringify({
        ok: true,
        lookupKey,
        available: true,
        latestReceipt: null,
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(safeStringify({
      ok: true,
      bundles: [bundleByTower[towerUrl]],
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const result = await discoverRuntimeRecoveryCandidates(testMnemonic, {
      towers: [
        { url: 'http://127.0.0.1:9101', towerMode: 'blind_backup' },
        { url: 'http://127.0.0.1:9102', towerMode: 'blind_backup' },
      ],
      peers: [{
        id: 'peer-a',
        label: 'Peer A',
        fetchBundles: async (request) => {
          expect(request).toEqual({ runtimeId, lookupKey });
          return { bundles: [peerBundle] };
        },
      }],
      xln: {
        deriveRuntimeRecoveryLookupKey: () => lookupKey,
        decryptRuntimeRecoveryBundle: async (encrypted: EncryptedRuntimeRecoveryBundleV1) => ({
          version: 1,
          kind: 'snapshot',
          runtimeId,
          runtimeHeight: encrypted.height,
          runtimeTimestamp: 0,
          createdAt: encrypted.createdAt,
          signers: [{ index: 0, address: runtimeId, name: 'Signer 1' }],
          checkpoint: { runtimeId, height: encrypted.height },
          checkpointHash: keccak256(toUtf8Bytes(`checkpoint-${encrypted.height}`)),
        }),
      } as unknown as XLNModule,
    });

    expect(result.checkedTowers).toBe(2);
    expect(result.checkedPeers).toBe(1);
    expect(calls.filter((call) => call.includes('/api/recovery/discover'))).toHaveLength(2);
    expect(calls.filter((call) => call.includes('/api/tower/restore'))).toHaveLength(2);
    expect(result.failures).toEqual([]);
    expect(result.candidates).toHaveLength(3);
    expect(result.candidates[0]).toMatchObject({
      source: 'peer',
      sourceLabel: 'Peer A',
      peerId: 'peer-a',
      runtimeHeight: 42,
    });
    expect(result.candidates[1]).toMatchObject({
      source: 'tower',
      runtimeHeight: 30,
    });
    expect(result.candidates[2]?.runtimeHeight).toBe(7);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('runtime recovery discovery classifies expected empty and transient failures', async () => {
  const originalFetch = globalThis.fetch;
  const runtimeId = deriveTestAddress(0);
  const lookupKey = keccak256(toUtf8Bytes('discovery-failure-lookup'));

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/recovery/discover')) {
      return new Response(safeStringify({
        ok: true,
        lookupKey,
        available: false,
        latestReceipt: null,
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  try {
    const result = await discoverRuntimeRecoveryCandidates(testMnemonic, {
      towers: [{ url: 'http://127.0.0.1:9101', towerMode: 'blind_backup' }],
      peers: [
        {
          id: 'peer-empty',
          label: 'Peer Empty',
          fetchBundles: async () => ({ ok: true, bundles: [] }),
        },
        {
          id: 'peer-timeout',
          label: 'Peer Timeout',
          fetchBundles: async () => {
            throw new Error('RECOVERY_REQUEST_TIMEOUT: target=peer');
          },
        },
      ],
      xln: {
        deriveRuntimeRecoveryLookupKey: () => lookupKey,
        decryptRuntimeRecoveryBundle: async () => {
          throw new Error('decrypt should not run without encrypted bundles');
        },
      } as unknown as XLNModule,
    });

    expect(result.runtimeId).toBe(runtimeId);
    expect(result.candidates).toHaveLength(0);
    expect(result.errors).toEqual(['Peer Timeout:RECOVERY_REQUEST_TIMEOUT: target=peer']);
    expect(result.failures).toEqual([
      {
        source: 'tower',
        sourceLabel: 'http://127.0.0.1:9101',
        category: 'ExpectedEmpty',
        code: 'TOWER_BUNDLE_NOT_FOUND',
        message: 'TOWER_BUNDLE_NOT_FOUND',
      },
      {
        source: 'peer',
        sourceLabel: 'Peer Empty',
        category: 'ExpectedEmpty',
        code: 'PEER_RECOVERY_BUNDLE_EMPTY',
        message: 'PEER_RECOVERY_BUNDLE_EMPTY',
      },
      {
        source: 'peer',
        sourceLabel: 'Peer Timeout',
        category: 'TransientRace',
        code: 'RECOVERY_REQUEST_TIMEOUT',
        message: 'RECOVERY_REQUEST_TIMEOUT: target=peer',
      },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('runtime recovery discovery classifier marks invalid state as contradiction', () => {
  expect(classifyRuntimeRecoveryDiscoveryFailure({
    source: 'peer',
    sourceLabel: 'Peer Bad',
    message: 'RECOVERY_CANDIDATE_RUNTIME_ID_MISMATCH: expected=a actual=b',
  })).toMatchObject({
    source: 'peer',
    sourceLabel: 'Peer Bad',
    category: 'Contradiction',
    code: 'RECOVERY_CANDIDATE_RUNTIME_ID_MISMATCH',
  });
});

test('local runtime backup file is parsed as an explicit recovery candidate', async () => {
  const runtimeId = deriveTestAddress(0);
  const lookupKey = keccak256(toUtf8Bytes('file-lookup'));
  const encrypted: EncryptedRuntimeRecoveryBundleV1 = {
    version: 1,
    runtimeId,
    lookupKey,
    height: 44,
    createdAt: 4_400,
    bundleHash: keccak256(toUtf8Bytes('file-bundle')),
    iv: '0x1111',
    ciphertext: '0x2222',
  };

  const candidate = await parseRuntimeRecoveryCandidateFile(
    testMnemonic,
    safeStringify({ version: 1, bundles: [encrypted] }),
    {
      sourceLabel: 'flash-drive-backup.json',
      xln: {
        decryptRuntimeRecoveryBundle: async () => ({
          version: 1,
          kind: 'snapshot',
          runtimeId,
          runtimeHeight: 44,
          runtimeTimestamp: 0,
          createdAt: 4_400,
          signers: [{ index: 0, address: runtimeId, name: 'Signer 1' }],
          checkpoint: { runtimeId, height: 44 },
          checkpointHash: keccak256(toUtf8Bytes('file-checkpoint')),
        }),
      } as unknown as XLNModule,
    },
  );

  expect(candidate.source).toBe('file');
  expect(candidate.sourceLabel).toBe('flash-drive-backup.json');
  expect(candidate.runtimeHeight).toBe(44);
  expect(candidate.signerCount).toBe(1);
});

test('Svelte collectWatchedEntities includes deduplicated additionalSignerDerivationIndices for M-of-N entities', async () => {
  const entityId = `0x${'cc'.repeat(32)}`;
  const signer0 = deriveTestAddress(0);
  const signer1 = deriveTestAddress(1);
  const outsider = deriveTestAddress(2);
  const registryAddress = `0x${'33'.repeat(20)}`;
  const depositoryAddress = `0x${'44'.repeat(20)}`;
  const env = {
    activeJurisdiction: 'Local',
    state: {
      jReplicas: new Map([
        [
          'Local',
          {
            name: 'Local',
            chainId: 31337,
            rpcs: ['http://127.0.0.1:8545'],
            contracts: { depository: depositoryAddress, entityRegistry: registryAddress },
          },
        ],
      ]),
      eReplicas: new Map([
        [
          `${entityId}:${signer0}`,
          {
            entityId,
            signerId: signer0,
            state: {
              entityId,
              accounts: new Map(),
              config: {
                validators: [signer0, signer1],
                jurisdiction: { name: 'Local', address: 'jreplica://Local', chainId: 31337, entityRegistryAddress: registryAddress },
              },
            },
          },
        ],
      ]),
    },
  } as unknown as RuntimeReplica;
  const runtime: Runtime = {
    id: signer0,
    label: 'Multisig Runtime',
    seed: testMnemonic,
    signers: [
      { index: 0, derivationIndex: 0, address: signer0, name: 'Signer 0', entityId, jurisdiction: 'Local' },
      { index: 1, derivationIndex: 3, address: signer1, name: 'Signer 1', entityId: `0x${'dd'.repeat(32)}`, jurisdiction: 'Local' },
      { index: 2, derivationIndex: 3, address: signer1, name: 'Signer 1 Dup', entityId: `0x${'ee'.repeat(32)}`, jurisdiction: 'Local' },
      { index: 3, derivationIndex: 7, address: outsider, name: 'Outsider', entityId: `0x${'ff'.repeat(32)}`, jurisdiction: 'Local' },
    ],
    activeSignerIndex: 0,
    createdAt: 1,
  };
  const { entities, failures } = await collectWatchedEntities(
    runtime,
    env,
    (async () => new Response(safeStringify({ jsonrpc: '2.0', id: 1, result: `0x${'00'.repeat(32)}` }), { status: 200 })) as unknown as typeof fetch,
  );
  expect(failures).toEqual([]);
  expect(entities).toHaveLength(1);
  expect(entities[0]?.signerDerivationIndex).toBe(0);
  expect(entities[0]?.additionalSignerDerivationIndices).toEqual([0, 3]);
});
