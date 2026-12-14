import { expect, test } from 'bun:test';

import { defaultAccountDisputeConfigForParties } from '../../../account/config/dispute-config';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../account/crypto';
import { generateLazyEntityId } from '../../../entity/factory';
import { applyEntityTx } from '../../../entity/tx/apply';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';
import { createEmptyEnv, enqueueRuntimeInput, processRuntime } from '../../../runtime';
import { createTestJReplica } from '../../helpers/j-replica';

// A wallet host opens the first hub Account automatically while the user (or
// another tab) may open the same Account. The second openAccount is a typed
// reject of that one tx: the Runtime keeps running and keeps the first Account.
test('a duplicate openAccount is rejected without halting the Runtime', async () => {
  const seed = `duplicate-open-account-${process.pid}-${Date.now()}`;
  const env = createEmptyEnv(seed);
  env.quietRuntimeLogs = true;
  env.state.timestamp = 1_000;
  env.runtimeConfig = { ...env.runtimeConfig, storage: { ...env.runtimeConfig?.storage, enabled: false } };
  const [user, hub] = [1, 2].map(index => {
    const signerId = deriveSignerAddressSync(seed, String(index)).toLowerCase();
    registerSignerKey(env, signerId, deriveSignerKeySync(seed, String(index)));
    return { signerId, entityId: generateLazyEntityId([signerId], 1n).toLowerCase() };
  });
  if (!user || !hub) throw new Error('DUPLICATE_OPEN_OWNERS_MISSING');
  const jurisdiction = {
    name: 'duplicate-open-account', address: 'browservm://duplicate-open-account', chainId: 31337,
    depositoryAddress: '0x000000000000000000000000000000000000dEaD',
    entityRegistryAddress: '0x000000000000000000000000000000000000bEEF',
  };
  env.activeJurisdiction = jurisdiction.name;
  env.state.jReplicas.set(jurisdiction.name, createTestJReplica({
    name: jurisdiction.name, chainId: jurisdiction.chainId,
    contracts: { depository: jurisdiction.depositoryAddress, entityRegistry: jurisdiction.entityRegistryAddress,
      account: '0x000000000000000000000000000000000000ac01',
      clauseEvaluator: '0x000000000000000000000000000000000000de17' },
  }));
  const drain = async () => {
    for (let step = 0; step < 12; step += 1) await processRuntime(env, []);
  };
  enqueueRuntimeInput(env, {
    runtimeTxs: [user, hub].map(({ entityId, signerId }) => createTestEntityImportRuntimeTx(env, {
      entityId, signerId, data: { isProposer: true, config: {
        mode: 'proposer-based', threshold: 1n, validators: [signerId], shares: { [signerId]: 1n }, jurisdiction,
      } },
    })), entityInputs: [],
  });
  await processRuntime(env, []);
  const openAccount = (creditAmount: bigint) => ({ type: 'openAccount' as const, data: {
    targetEntityId: hub.entityId, creditAmount, tokenId: 1,
    disputeConfig: defaultAccountDisputeConfigForParties(user.entityId, false, hub.entityId, false),
  } });
  enqueueRuntimeInput(env, { runtimeTxs: [], entityInputs: [{ ...user, entityTxs: [openAccount(1000n)] }] });
  await drain();
  const userReplica = () => [...env.state.eReplicas.values()].find(replica => replica.entityId === user.entityId);
  const opened = userReplica()?.state.accounts.get(hub.entityId);
  expect(opened).toBeDefined();
  expect(opened?.currentHeight).toBeGreaterThan(0);

  enqueueRuntimeInput(env, { runtimeTxs: [], entityInputs: [{ ...user, entityTxs: [openAccount(5n)] }] });
  await drain();
  expect(env.infrastructure?.halted).toBeFalsy();
  expect(userReplica()?.mempool ?? []).toHaveLength(0);
  expect(userReplica()?.state.accounts.get(hub.entityId)?.state.deltas)
    .toEqual(opened?.state.deltas);
}, 30_000);

test('openAccount rejects non-canonical uppercase hex entityId and uses canonical isLeft order', async () => {
  const seed = `mixed-case-open-account-${process.pid}-${Date.now()}`;
  const env = createEmptyEnv(seed);
  env.quietRuntimeLogs = true;
  env.state.timestamp = 1_000;
  env.runtimeConfig = { ...env.runtimeConfig, storage: { ...env.runtimeConfig?.storage, enabled: false } };
  const entries = [1, 2].map(index => {
    const s = deriveSignerAddressSync(seed, String(index)).toLowerCase();
    registerSignerKey(env, s, deriveSignerKeySync(seed, String(index)));
    return { signerId: s, entityId: generateLazyEntityId([s], 1n).toLowerCase() };
  }).sort((a, b) => (a.entityId < b.entityId ? -1 : 1));
  const [user, counterparty] = entries;
  if (!user || !counterparty) throw new Error('MIXED_CASE_OPEN_OWNERS_MISSING');
  expect(user.entityId < counterparty.entityId).toBe(true);
  const counterpartyUpper = `0x${counterparty.entityId.slice(2).toUpperCase()}`;
  expect(counterpartyUpper).not.toBe(counterparty.entityId);
  const jurisdiction = {
    name: 'mixed-case-open', address: 'browservm://mixed-case-open', chainId: 31337,
    depositoryAddress: '0x000000000000000000000000000000000000dEaD',
    entityRegistryAddress: '0x000000000000000000000000000000000000bEEF',
  };
  env.activeJurisdiction = jurisdiction.name;
  env.state.jReplicas.set(jurisdiction.name, createTestJReplica({
    name: jurisdiction.name, chainId: jurisdiction.chainId,
    contracts: { depository: jurisdiction.depositoryAddress, entityRegistry: jurisdiction.entityRegistryAddress,
      account: '0x000000000000000000000000000000000000ac01',
      clauseEvaluator: '0x000000000000000000000000000000000000de17' },
  }));
  enqueueRuntimeInput(env, {
    runtimeTxs: [user, counterparty].map(entry => createTestEntityImportRuntimeTx(env, {
      entityId: entry.entityId, signerId: entry.signerId, data: { isProposer: true, config: {
        mode: 'proposer-based', threshold: 1n, validators: [entry.signerId], shares: { [entry.signerId]: 1n }, jurisdiction,
      } },
    })),
    entityInputs: [],
  });
  await processRuntime(env, []);
  const current = () => {
    const replica = env.state.eReplicas.get(`${user.entityId}:${user.signerId}`);
    if (!replica) throw new Error('MIXED_CASE_OPEN_REPLICA_MISSING');
    return replica;
  };
  const openAccount = (targetEntityId: string) => ({ type: 'openAccount' as const, data: {
    targetEntityId, creditAmount: 100n, tokenId: 1,
    disputeConfig: defaultAccountDisputeConfigForParties(user.entityId, false, counterparty.entityId, false),
  } });

  // The reducer owns the rejection. The Runtime evicts only the local command.
  const invalid = openAccount(counterpartyUpper);
  const before = current().state;
  const rejected = await applyEntityTx(env, before, invalid, { mutableFrameState: true });
  expect(rejected.skippedError).toBe(
    `INVALID_ENTITY_ID: openAccount targetEntityId must be bytes32 hex, got "${counterpartyUpper}"`,
  );
  expect(rejected.newState).toBe(before);
  expect(rejected.outputs).toEqual([]);
  expect(rejected.storageChanges).toEqual([]);
  expect(rejected.candidateEffects).toEqual([]);
  expect(before.accounts.size).toBe(0);

  await processRuntime(env, [{ ...user, entityTxs: [invalid] }]);
  expect(env.infrastructure?.halted).toBeFalsy();
  expect(current().mempool).toHaveLength(0);
  expect(current().state.accounts.size).toBe(0);

  await processRuntime(env, [{ ...user, entityTxs: [openAccount(counterparty.entityId)] }]);
  const accounts = current().state.accounts;
  expect(accounts.size).toBe(1);
  const opened = accounts.get(counterparty.entityId);
  expect(opened?.state.leftEntity).toBe(user.entityId);
  expect(opened?.state.rightEntity).toBe(counterparty.entityId);
}, 30_000);
