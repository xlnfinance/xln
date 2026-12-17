import { describe, expect, spyOn, test } from 'bun:test';
import { ethers } from 'ethers';
import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { getSignerPrivateKey, registerSignerKey } from '../../../account/crypto';
import {
  buildNumberedRegistrationCompletionRuntimeTxs,
  buildNumberedRegistrationRequest,
  getNumberedRegistrationRecord,
  prepareNumberedRegistrationIntent,
  runNumberedRegistrationIntent,
  submitNumberedRegistrationIntent,
} from '../../../runtime/registration/numbered/numbered-registration-intent';
import {
  resolveNumberedRegistrationRequest,
  assertNumberedRegistrationDriverActive,
  ensurePendingNumberedRegistrationsResumed,
} from '../../../runtime/registration/numbered/numbered-registration-driver';
import { markLocalNumberedRegistrationTx } from '../../../runtime/registration/numbered/numbered-registration-auth';
import { createJAdapter } from '../../../jurisdiction/adapter';
import { closeInfraDb, closeRuntimeDb, createEmptyEnv, loadEnvFromDB } from '../../../runtime';
import { commitRuntimeInput, processJEvents, setScenarioStorageEnabled } from '../../../scenarios/harness/helpers';
import {
  buildDurableRuntimeMachineSnapshot,
  restoreDurableRuntimeSnapshot,
} from '../../../node/storage/wal/snapshot';
import type { PendingNumberedRegistration, RuntimeReplica } from '../../../runtime/types';
import type { JurisdictionConfig } from '../../../entity/types';
import type { JReplica } from '../../../types/jurisdiction-runtime';
import { attachLiveJAdapter, detachLiveJAdapter, getLiveJAdapter } from '../../../runtime/j-submit/live-jadapters';
import { markLocalRuntimeAdapterCommandTx } from '../../../runtime/command/frontier-auth';
import { runtimeAdapterCommandLaneId } from '../../../runtime/command/frontier';
import { dbRootPath } from '../../../runtime/replica/platform';
import { restoreAndAssertLocalEntityCryptoKeys } from '../../../node/storage/recovery/machine';
import { canonicalEntitySeed } from '../../../runtime/registration/entity-creation';
import { deriveInitialBoardSeed } from '../../../runtime/registration/entity-creation/crypto';
import { computeNumberedRegistrationRequestHash, encodeNumberedRegistrationCalldata } from '../../../runtime/registration/numbered/numbered-registration-codec';

const attach = (
  env: RuntimeReplica,
  adapter: Awaited<ReturnType<typeof createJAdapter>>,
  jurisdiction: JurisdictionConfig,
): void => {
  const replica: JReplica = {
    name: jurisdiction.name,
    blockNumber: 0n,
    stateRoot: null,
    mempool: [],
    blockDelayMs: 0,
    lastBlockTimestamp: 0,
    chainId: adapter.chainId,
    position: { x: 0, y: 0, z: 0 },
    depositoryAddress: adapter.addresses.depository,
    entityRegistryAddress: adapter.addresses.entityRegistry,
    entityRegistryDeploymentBlock: adapter.entityRegistryDeploymentBlock,
    watcherConfirmationDepth: 0,
    contracts: { ...adapter.addresses },
  };
  env.state.jReplicas.set(jurisdiction.name, replica);
  attachLiveJAdapter(env, jurisdiction.name, adapter);
};

describe('durable numbered registration intent', () => {
  test('all registration waits fail immediately after the Runtime halts', () => {
    const env = createEmptyEnv('numbered-registration:halted-wait');
    env.infrastructure ??= {};
    env.infrastructure.halted = true;

    expect(() => assertNumberedRegistrationDriverActive(env, 'NUMBERED_REGISTRATION_EVIDENCE'))
      .toThrow('NUMBERED_REGISTRATION_EVIDENCE_RUNTIME_HALTED');
  });

  test('startup resume deduplicates only concurrent scans and permits a later rescan', async () => {
    const env = createEmptyEnv('numbered-registration:resume-lifecycle');
    const first = ensurePendingNumberedRegistrationsResumed(env);
    const concurrent = ensurePendingNumberedRegistrationsResumed(env);

    expect(concurrent).toBe(first);
    await first;
    expect(env.infrastructure?.numberedRegistrationDriver?.resumeRun).toBeNull();

    const later = ensurePendingNumberedRegistrationsResumed(env);
    expect(later).not.toBe(first);
    await later;
  });

  test('startup resume neither waits for nor fails with one pending registration', async () => {
    // Resume awaited every registration to completion (up to 15 min per wait)
    // and rethrew non-quarantine failures, so one stuck wire held node ingress
    // closed and one failing intent aborted startup on every restart.
    const env = createEmptyEnv('numbered-registration:resume-isolation');
    const pending = (byte: string, transactionNonce: number) => ({
      status: 'pending',
      transactionNonce,
      transactionHash: `0x${byte.repeat(32)}`,
      request: { intentId: `0x${byte.repeat(32)}`, entities: [{ config: { jurisdiction: { chainId: 0 } } }] },
    }) as unknown as PendingNumberedRegistration;
    const stuck = pending('0a', 1);
    const failing = pending('0b', 2);
    env.infrastructure ??= {};
    env.infrastructure.numberedRegistrationIntents = new Map([
      [stuck.request.intentId, stuck],
      [failing.request.intentId, failing],
    ]);
    env.infrastructure.numberedRegistrationDriver = {
      inFlight: new Map([[stuck.request.intentId, new Promise(() => {})]]),
      resumeRun: null,
    };
    const errors: string[] = [];
    env.error = (_category, message) => { errors.push(message); };

    const resumed = await Promise.race([
      ensurePendingNumberedRegistrationsResumed(env).then(() => 'resumed'),
      Bun.sleep(1_000).then(() => 'blocked'),
    ]);
    await Bun.sleep(0);

    expect(resumed).toBe('resumed');
    expect(errors).toEqual(['NUMBERED_REGISTRATION_RESUME_FAILED']);
    expect(getNumberedRegistrationRecord(env, failing.request.intentId)?.status).toBe('pending');
  });

  test('a mined revert is durably quarantined and never rebroadcast', async () => {
    const adapter = await createJAdapter({ mode: 'browservm', chainId: 31_338 });
    try {
      const env = createEmptyEnv('numbered-registration:mined-revert');
      setScenarioStorageEnabled(env, false);
      env.scenarioMode = true;
      env.quietRuntimeLogs = true;
      if (!env.runtimeId || !adapter.fundSignerWallet) throw new Error('REGISTRATION_INTENT_TEST_SETUP_INVALID');
      const jurisdiction: JurisdictionConfig = {
        name: 'RegistrationMinedRevert',
        address: 'browservm://registration-mined-revert',
        chainId: adapter.chainId,
        depositoryAddress: adapter.addresses.depository,
        entityRegistryAddress: adapter.addresses.entityRegistry,
      };
      attach(env, adapter, jurisdiction);
      adapter.startWatching(env);
      await adapter.fundSignerWallet(env.runtimeId);
      const request = buildNumberedRegistrationRequest(env, {
        intentId: ethers.id('numbered-registration:mined-revert'),
        jurisdiction,
        payerSignerId: env.runtimeId,
        entities: [{ name: 'reverted', validators: [env.runtimeId], threshold: 1n, localSignerId: null, entitySeed: null }],
      });
      const pending = await prepareNumberedRegistrationIntent(env, adapter, request, async prepared => {
        await commitRuntimeInput(env, {
          runtimeTxs: [markLocalNumberedRegistrationTx({ type: 'recordNumberedRegistrationIntent', data: prepared })],
          entityInputs: [],
        });
        return 'accepted';
      });
      const blockHash = `0x${'ab'.repeat(32)}`;
      const receipt = spyOn(adapter.provider, 'getTransactionReceipt').mockImplementation(async () => ({
        hash: pending.transactionHash,
        status: 0,
        blockNumber: 44,
        blockHash,
      }) as never);
      const finalityDepth = spyOn(adapter, 'getFinalityDepth').mockReturnValue(2);
      const waitForFinality = spyOn(adapter.provider, 'waitForTransaction').mockResolvedValue({
        hash: pending.transactionHash,
        status: 0,
        blockNumber: 44,
        blockHash,
      } as never);
      const broadcast = spyOn(adapter.provider, 'broadcastTransaction');
      let drained = false;

      await expect(runNumberedRegistrationIntent(
        env,
        adapter,
        request,
        async runtimeTxs => {
          await commitRuntimeInput(env, { runtimeTxs, entityInputs: [] });
          return 'accepted';
        },
        async () => {
          drained = true;
        },
      )).rejects.toThrow('NUMBERED_REGISTRATION_MINED_REVERT');
      expect(getNumberedRegistrationRecord(env, request.intentId)).toMatchObject({
        status: 'quarantined',
        reason: `mined_revert:status=0:blockNumber=44:blockHash=${blockHash}`,
      });
      expect([broadcast.mock.calls.length, drained]).toEqual([0, false]);
      expect(waitForFinality.mock.calls).toEqual([[
        pending.transactionHash,
        3,
        15 * 60 * 1_000,
      ]]);
      receipt.mockRestore();
      waitForFinality.mockRestore();
      finalityDepth.mockRestore();
    } finally {
      await adapter.close();
    }
  }, 30_000);

  test('an unfinalized pending nonce never quarantines a durable intent', async () => {
    const adapter = await createJAdapter({ mode: 'browservm', chainId: 31_338 });
    try {
      const env = createEmptyEnv('numbered-registration:pending-replacement');
      if (!env.runtimeId || !adapter.fundSignerWallet) throw new Error('REGISTRATION_INTENT_TEST_SETUP_INVALID');
      const jurisdiction: JurisdictionConfig = {
        name: 'RegistrationPendingReplacement',
        address: 'browservm://registration-pending-replacement',
        chainId: adapter.chainId,
        depositoryAddress: adapter.addresses.depository,
        entityRegistryAddress: adapter.addresses.entityRegistry,
      };
      attach(env, adapter, jurisdiction);
      adapter.startWatching(env);
      await adapter.fundSignerWallet(env.runtimeId);
      const request = buildNumberedRegistrationRequest(env, {
        intentId: ethers.id('numbered-registration:pending-replacement'),
        jurisdiction,
        payerSignerId: env.runtimeId,
        entities: [{ name: 'pending', validators: [env.runtimeId], threshold: 1n, localSignerId: null, entitySeed: null }],
      });
      const pending = await prepareNumberedRegistrationIntent(env, adapter, request, async prepared => {
        env.infrastructure ??= {};
        env.infrastructure.numberedRegistrationIntents = new Map([[request.intentId, prepared]]);
        return 'accepted';
      });
      const receipt = spyOn(adapter.provider, 'getTransactionReceipt').mockResolvedValue(null);
      const transaction = spyOn(adapter.provider, 'getTransaction').mockResolvedValue(null);
      const waitForTransaction = spyOn(adapter.provider, 'waitForTransaction').mockResolvedValue(null);
      transaction.mockResolvedValueOnce({ hash: pending.transactionHash } as never);
      const broadcastBeforeTimeout = spyOn(adapter.provider, 'broadcastTransaction');
      await expect(submitNumberedRegistrationIntent(adapter, pending))
        .rejects.toThrow('NUMBERED_REGISTRATION_RECEIPT_WAIT_TIMEOUT');
      expect(waitForTransaction.mock.calls).toEqual([[
        pending.transactionHash,
        1,
        15 * 60 * 1_000,
      ]]);
      expect(broadcastBeforeTimeout.mock.calls).toHaveLength(0);
      broadcastBeforeTimeout.mockRestore();
      waitForTransaction.mockRestore();
      const finalityDepth = spyOn(adapter, 'getFinalityDepth').mockReturnValue(2);
      const blockNumber = spyOn(adapter.provider, 'getBlockNumber').mockResolvedValue(100);
      const transactionCount = spyOn(adapter.provider, 'getTransactionCount').mockImplementation(
        async (_address, blockTag) => blockTag === 'pending'
          ? pending.transactionNonce + 1
          : pending.transactionNonce,
      );
      const broadcast = spyOn(adapter.provider, 'broadcastTransaction').mockRejectedValue(
        new Error('replacement transaction underpriced'),
      );

      await expect(submitNumberedRegistrationIntent(adapter, pending))
        .rejects.toThrow('replacement transaction underpriced');
      expect(transactionCount.mock.calls).toEqual([[request.payerSignerId, 98]]);
      expect(broadcast.mock.calls).toHaveLength(1);
      expect(getNumberedRegistrationRecord(env, request.intentId)?.status).toBe('pending');

      receipt.mockRestore();
      transaction.mockRestore();
      finalityDepth.mockRestore();
      blockNumber.mockRestore();
      transactionCount.mockRestore();
      broadcast.mockRestore();
    } finally {
      if (adapter.isWatching()) await adapter.stopWatchingAndWait();
      await adapter.close();
    }
  }, 30_000);

  test('cold WAL replay validates a pending signed intent before live adapter rehydration', async () => {
    const seed = `numbered-registration:cold-wal-replay:${process.pid}`;
    const env = createEmptyEnv(seed);
    if (!env.runtimeId) throw new Error('REGISTRATION_INTENT_TEST_SETUP_INVALID');
    const namespace = join(dbRootPath, env.runtimeId);
    const cleanup = (): void => {
      for (const suffix of ['', '-storage-current', '-storage-previous', '-wal', '-events', '-infra']) {
        rmSync(`${namespace}${suffix}`, { recursive: true, force: true });
      }
    };
    cleanup();
    const adapter = await createJAdapter({ mode: 'browservm', chainId: 31_338 });
    let adapterClosed = false;
    let restored: RuntimeReplica | null = null;
    try {
      setScenarioStorageEnabled(env, true);
      env.scenarioMode = true;
      env.quietRuntimeLogs = true;
      const jurisdiction: JurisdictionConfig = {
        name: 'RegistrationIntentColdReplay',
        address: 'browservm://registration-intent-cold-replay',
        chainId: adapter.chainId,
        depositoryAddress: adapter.addresses.depository,
        entityRegistryAddress: adapter.addresses.entityRegistry,
      };
      attach(env, adapter, jurisdiction);
      adapter.startWatching(env);
      const laneId = runtimeAdapterCommandLaneId('cold-replay-device', 'cold-replay-capability');
      await commitRuntimeInput(env, {
        runtimeTxs: [markLocalRuntimeAdapterCommandTx({
          type: 'recordRuntimeAdapterCommand',
          data: {
            laneId,
            sequence: 1,
            commandId: 'numbered-registration:cold-replay:marker',
            inputHash: ethers.id('numbered-registration:cold-replay:marker'),
            expiresAtMs: 9_999_999_999_999,
          },
        })],
        entityInputs: [],
      });
      const proposerPrivateKey = getSignerPrivateKey(env, '1');
      const proposer = new ethers.Wallet(ethers.hexlify(proposerPrivateKey)).address.toLowerCase();
      registerSignerKey(env, proposer, proposerPrivateKey);
      const request = buildNumberedRegistrationRequest(env, {
        intentId: ethers.id('numbered-registration:cold-replay:intent'),
        jurisdiction,
        payerSignerId: env.runtimeId,
        entities: [{ name: 'cold-replay', validators: [proposer], threshold: 1n, localSignerId: null, entitySeed: null }],
      });
      const pending = await prepareNumberedRegistrationIntent(env, adapter, request, async prepared => {
        await commitRuntimeInput(env, {
          runtimeTxs: [markLocalNumberedRegistrationTx({ type: 'recordNumberedRegistrationIntent', data: prepared })],
          entityInputs: [],
        });
        return 'accepted';
      });
      expect(env.state.height).toBe(2);
      await adapter.stopWatchingAndWait();
      await closeRuntimeDb(env);
      await closeInfraDb(env);
      await adapter.close();
      adapterClosed = true;

      restored = await loadEnvFromDB(env.runtimeId, seed);
      if (!restored) throw new Error('REGISTRATION_INTENT_COLD_REPLAY_MISSING');
      expect(restored.state.height).toBe(2);
      expect(getNumberedRegistrationRecord(restored, request.intentId)).toEqual(pending);
      // This fixture persists the committed JReplica, but deliberately does
      // not persist a BrowserVM snapshot. The cold loader must still replay
      // and validate the signed intent before any live adapter can exist.
      expect(getLiveJAdapter(restored, jurisdiction.name)).toBeUndefined();
    } finally {
      const restoredAdapter = restored ? getLiveJAdapter(restored, 'RegistrationIntentColdReplay') : undefined;
      await restoredAdapter?.close();
      if (restored) {
        await closeRuntimeDb(restored);
        await closeInfraDb(restored);
      }
      if (adapter.isWatching()) await adapter.stopWatchingAndWait();
      if (!adapterClosed) await adapter.close();
      cleanup();
    }
  }, 30_000);

  test('restores the exact signed tx after broadcast loss and imports only after receipt evidence', async () => {
    const adapter = await createJAdapter({ mode: 'browservm', chainId: 31_338 });
    try {
      const seed = 'numbered-registration:intent-recovery';
      const organizationSeed = canonicalEntitySeed('independent-organization-encryption');
      const env = createEmptyEnv(seed);
      setScenarioStorageEnabled(env, false);
      if (!env.runtimeId || !adapter.fundSignerWallet) throw new Error('REGISTRATION_INTENT_TEST_SETUP_INVALID');
      const jurisdiction: JurisdictionConfig = {
        name: 'RegistrationIntent',
        address: 'browservm://registration-intent',
        chainId: adapter.chainId,
        depositoryAddress: adapter.addresses.depository,
        entityRegistryAddress: adapter.addresses.entityRegistry,
      };
      attach(env, adapter, jurisdiction);
      env.scenarioMode = true;
      adapter.startWatching(env);
      await adapter.fundSignerWallet(env.runtimeId);
      const proposerPrivateKey = getSignerPrivateKey(env, '1');
      const proposer = new ethers.Wallet(ethers.hexlify(proposerPrivateKey)).address.toLowerCase();
      registerSignerKey(env, proposer, proposerPrivateKey);
      const request = buildNumberedRegistrationRequest(env, {
        intentId: ethers.id('registration-intent:one'),
        jurisdiction,
        payerSignerId: env.runtimeId,
        entities: [
          {
            name: 'one',
            validators: [proposer],
            threshold: 1n,
            localSignerId: proposer,
            entitySeed: organizationSeed,
          },
          {
            name: 'payer-only',
            validators: [env.runtimeId],
            threshold: 1n,
            localSignerId: null,
            entitySeed: null,
          },
        ],
      });
      expect(request.entities[0]?.entitySeed).toBe(organizationSeed);
      expect(encodeNumberedRegistrationCalldata(request))
        .not.toContain(organizationSeed.slice(2));
      const beforeFailedCommit = buildDurableRuntimeMachineSnapshot(env);
      const commitFailure = {
        commit: async () => 'rejected' as const,
        drain: async (): Promise<void> => {
          throw new Error('REGISTRATION_INTENT_MUST_NOT_DRAIN');
        },
      };
      const prematureBroadcast = spyOn(adapter.provider, 'broadcastTransaction');
      const failedCommit = spyOn(commitFailure, 'commit');
      const prematureDrain = spyOn(commitFailure, 'drain');
      await expect(runNumberedRegistrationIntent(env, adapter, request, failedCommit, prematureDrain))
        .rejects.toThrow('DURABLE_TRANSACTION_ACCEPTANCE_REJECTED');
      expect(failedCommit.mock.calls[0]?.[0].map(tx => tx.type)).toEqual(['recordNumberedRegistrationIntent']);
      expect([failedCommit.mock.calls.length, prematureBroadcast.mock.calls.length, prematureDrain.mock.calls.length])
        .toEqual([1, 0, 0]);
      expect([getNumberedRegistrationRecord(env, request.intentId), env.state.eReplicas.size]).toEqual([undefined, 0]);
      expect(buildDurableRuntimeMachineSnapshot(env)).toEqual(beforeFailedCommit);
      expect(await adapter.entityRegistry.nextNumber()).toBe(2n);
      prematureBroadcast.mockRestore();
      const pending = await prepareNumberedRegistrationIntent(env, adapter, request, async prepared => {
        await commitRuntimeInput(env, {
          runtimeTxs: [markLocalNumberedRegistrationTx({ type: 'recordNumberedRegistrationIntent', data: prepared })],
          entityInputs: [],
        });
        return 'accepted';
      });
      expect(pending.status).toBe('pending');
      const preBroadcast = buildDurableRuntimeMachineSnapshot(env);

      const sent = await adapter.provider.broadcastTransaction(pending.rawTransaction);
      await sent.wait();
      expect(await adapter.entityRegistry.nextNumber()).toBe(4n);

      await adapter.stopWatchingAndWait();
      detachLiveJAdapter(env, jurisdiction.name, adapter);
      const restored = createEmptyEnv(seed);
      setScenarioStorageEnabled(restored, false);
      restored.scenarioMode = true;
      registerSignerKey(restored, proposer, proposerPrivateKey);
      restoreDurableRuntimeSnapshot(restored, preBroadcast);
      attach(restored, adapter, jurisdiction);
      adapter.startWatching(restored);
      const restoredPending = getNumberedRegistrationRecord(restored, request.intentId);
      if (!restoredPending || restoredPending.status !== 'pending') {
        throw new Error('REGISTRATION_INTENT_RESTORE_MISSING');
      }
      const submitted = await submitNumberedRegistrationIntent(adapter, restoredPending);
      expect(submitted.kind).toBe('receipt');
      expect(await adapter.entityRegistry.nextNumber()).toBe(4n);

      await processJEvents(restored);
      if (submitted.kind !== 'receipt') throw new Error('REGISTRATION_INTENT_RECEIPT_MISSING');
      const completionTxs = buildNumberedRegistrationCompletionRuntimeTxs(
        restored,
        restoredPending,
        submitted,
      );
      expect(completionTxs.map(tx => tx.type)).toEqual([
        'importReplica',
        'resolveNumberedRegistrationIntent',
      ]);
      const importTx = completionTxs[0];
      if (importTx?.type !== 'importReplica') throw new Error('REGISTRATION_INTENT_IMPORT_TX_MISSING');
      expect(importTx.data.entitySeed).toBe(organizationSeed);
      await commitRuntimeInput(restored, { runtimeTxs: completionTxs, entityInputs: [] });
      const completed = getNumberedRegistrationRecord(restored, request.intentId);
      if (!completed || completed.status !== 'completed') {
        throw new Error('REGISTRATION_INTENT_COMPLETION_MISSING');
      }
      expect(restored.state.eReplicas.size).toBe(1);
      expect(restored.infrastructure?.entityEncryptionSeeds?.get(completed.results[0]!.entityId))
        .toBe(organizationSeed);

      const reopened = createEmptyEnv(seed);
      setScenarioStorageEnabled(reopened, false);
      restoreDurableRuntimeSnapshot(reopened, buildDurableRuntimeMachineSnapshot(restored));
      restoreAndAssertLocalEntityCryptoKeys(reopened);
      const registeredId = completed.results[0]!.entityId;
      const originalKey = restored.infrastructure?.entityEncryptionPrivateKeys?.get(registeredId);
      expect(originalKey).toBeDefined();
      expect(reopened.infrastructure?.entityEncryptionPrivateKeys?.get(registeredId)).toBe(originalKey);
      expect(reopened.infrastructure?.entityEncryptionSeeds?.get(registeredId)).not.toBe(canonicalEntitySeed(seed));

      const effects = {
        commit: async (): Promise<void> => {
          throw new Error('COMPLETED_REGISTRATION_MUST_NOT_COMMIT');
        },
        drain: async (): Promise<void> => {
          throw new Error('COMPLETED_REGISTRATION_MUST_NOT_DRAIN');
        },
      };
      const broadcast = spyOn(adapter.provider, 'broadcastTransaction');
      const commit = spyOn(effects, 'commit');
      const drain = spyOn(effects, 'drain');
      const retried = await runNumberedRegistrationIntent(restored, adapter, request, commit, drain);
      const replica = [...restored.state.eReplicas.values()][0]!;
      expect(retried[0]).toEqual({
        config: replica.state.config,
        entityNumber: completed.results[0]!.entityNumber,
        entityId: completed.results[0]!.entityId,
      });
      expect(retried[1]).toEqual({
        config: expect.any(Object),
        entityNumber: completed.results[1]!.entityNumber,
        entityId: completed.results[1]!.entityId,
      });
      expect([broadcast.mock.calls.length, commit.mock.calls.length, drain.mock.calls.length]).toEqual([0, 0, 0]);
      expect(await adapter.entityRegistry.nextNumber()).toBe(4n);
      expect(restored.state.eReplicas.size).toBe(1);

      const changed = buildNumberedRegistrationRequest(restored, {
        intentId: request.intentId,
        jurisdiction,
        payerSignerId: request.payerSignerId,
        entities: [{
          name: 'changed',
          validators: [proposer],
          threshold: 1n,
          localSignerId: proposer,
          entitySeed: organizationSeed,
        }],
      });
      await expect(runNumberedRegistrationIntent(restored, adapter, changed, commit, drain))
        .rejects.toThrow('NUMBERED_REGISTRATION_INTENT_PAYLOAD_CONFLICT');
      expect([broadcast.mock.calls.length, commit.mock.calls.length, drain.mock.calls.length]).toEqual([0, 0, 0]);
      expect(await adapter.entityRegistry.nextNumber()).toBe(4n);
      expect(restored.state.eReplicas.size).toBe(1);
    } finally {
      await adapter.close();
    }
  }, 30_000);

  test('a scoped 1/1 key resumes only its own previously recorded registration', async () => {
    const adapter = await createJAdapter({ mode: 'browservm', chainId: 31_338 });
    try {
      const seed = 'registration-before-key-separation';
      const env = createEmptyEnv(seed);
      const localSignerId = env.runtimeId!;
      const registry = adapter.addresses.entityRegistry;
      const name = 'Board';
      const jurisdictionRef = 'RegistrationRetry';
      attach(env, adapter, { name: jurisdictionRef, address: 'browservm://retry', chainId: adapter.chainId,
        entityRegistryAddress: registry, depositoryAddress: adapter.addresses.depository });
      const validators = [{ name: localSignerId, weight: 1 }];
      const root = canonicalEntitySeed(seed);
      const scoped = deriveInitialBoardSeed(root, { chainId: adapter.chainId, registry, name, members: validators, threshold: 1 });
      const resolve = (entitySeed: string, profileName = name) => resolveNumberedRegistrationRequest(env, {
        payerSignerId: localSignerId, jurisdictionRef,
        entities: [{ name, localSignerId, profileName, validators, threshold: 1n, entitySeed }],
      });
      const original = resolve(root);
      expect(resolve(scoped).intentId).not.toBe(original.intentId);
      env.infrastructure ??= {};
      env.infrastructure.numberedRegistrationIntents = new Map([[original.intentId, {
        status: 'completed', intentId: original.intentId, transactionHash: ethers.id('mined'),
        requestHash: computeNumberedRegistrationRequestHash(original), results: [],
      }]]);
      expect(resolve(scoped)).toEqual(original);
      expect(resolve(scoped, 'Different')).not.toEqual(original);
      expect(resolve(canonicalEntitySeed('unrelated')).intentId).not.toBe(original.intentId);
    } finally {
      await adapter.close();
    }
  });

  test('same intent rejects a different payload and a consumed payer nonce quarantines without registration', async () => {
    const adapter = await createJAdapter({ mode: 'browservm', chainId: 31_338 });
    try {
      const env = createEmptyEnv('numbered-registration:intent-conflict');
      setScenarioStorageEnabled(env, false);
      if (!env.runtimeId || !adapter.fundSignerWallet) throw new Error('REGISTRATION_INTENT_TEST_SETUP_INVALID');
      const jurisdiction: JurisdictionConfig = {
        name: 'RegistrationIntent',
        address: 'browservm://registration-intent',
        chainId: adapter.chainId,
        depositoryAddress: adapter.addresses.depository,
        entityRegistryAddress: adapter.addresses.entityRegistry,
      };
      attach(env, adapter, jurisdiction);
      env.scenarioMode = true;
      adapter.startWatching(env);
      await adapter.fundSignerWallet(env.runtimeId);
      const proposer = new ethers.Wallet(ethers.hexlify(getSignerPrivateKey(env, '1'))).address.toLowerCase();
      const intentId = ethers.id('registration-intent:conflict');
      const request = buildNumberedRegistrationRequest(env, {
        intentId,
        jurisdiction,
        payerSignerId: env.runtimeId,
        entities: [{ name: 'one', validators: [proposer], threshold: 1n, localSignerId: null, entitySeed: null }],
      });
      const pending = await prepareNumberedRegistrationIntent(env, adapter, request, async prepared => {
        await commitRuntimeInput(env, {
          runtimeTxs: [markLocalNumberedRegistrationTx({ type: 'recordNumberedRegistrationIntent', data: prepared })],
          entityInputs: [],
        });
        return 'accepted';
      });

      const changed = buildNumberedRegistrationRequest(env, {
        intentId,
        jurisdiction,
        payerSignerId: env.runtimeId,
        entities: [{ name: 'changed', validators: [proposer], threshold: 1n, localSignerId: null, entitySeed: null }],
      });
      await expect(prepareNumberedRegistrationIntent(env, adapter, changed, async () => {
        throw new Error('CHANGED_INTENT_MUST_NOT_ACCEPT');
      }))
        .rejects.toThrow('NUMBERED_REGISTRATION_INTENT_PAYLOAD_CONFLICT');

      const payer = new ethers.Wallet(
        ethers.hexlify(getSignerPrivateKey(env, env.runtimeId)),
        adapter.provider,
      );
      await (await payer.sendTransaction({ to: payer.address, value: 0n })).wait();
      const conflict = await submitNumberedRegistrationIntent(adapter, pending);
      expect(conflict.kind).toBe('nonce-conflict');
      expect(await adapter.entityRegistry.nextNumber()).toBe(2n);
      if (conflict.kind !== 'nonce-conflict') throw new Error('REGISTRATION_NONCE_CONFLICT_EXPECTED');
      await commitRuntimeInput(env, {
        runtimeTxs: [markLocalNumberedRegistrationTx({
          type: 'resolveNumberedRegistrationIntent',
          data: {
            kind: 'quarantined',
            intentId,
            requestHash: pending.requestHash,
            transactionHash: pending.transactionHash,
            reason: conflict.reason,
          },
        })],
        entityInputs: [],
      });
      expect(getNumberedRegistrationRecord(env, intentId)?.status).toBe('quarantined');
    } finally {
      await adapter.close();
    }
  }, 30_000);
});
