import { expect, test } from 'bun:test';

import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../account/crypto';
import { generateLazyEntityId } from '../../../entity/factory';
import { computeCanonicalStateHashFromEnv } from '../../../node/storage/canonical-hash';
import { encodeBuffer } from '../../../node/storage/codec/codec';
import { areStorageCheckpointReplicasQuiescent } from '../../../node/storage/replica/replicas';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';
import {
  closeInfraDb, closeRuntimeDb, createEmptyEnv, enqueueRuntimeInput, getInfraDb, loadEnvFromDB,
  processRuntime, readPersistedStorageHead, registerRuntimeFrameCommitCallback,
} from '../../../runtime';
import type { RuntimeReplica } from '../../../runtime/types';
import { createTestJReplica } from '../../helpers/j-replica';

const firstImport = (withCommand: boolean) => {
  const seed = `first-import-${process.pid}-${Date.now()}-${withCommand}`;
  const env = createEmptyEnv(seed);
  const validators = ['1', '2'].map(slot => {
    const signer = deriveSignerAddressSync(seed, slot).toLowerCase();
    registerSignerKey(env, signer, deriveSignerKeySync(seed, slot));
    return signer;
  });
  const [signerId, other] = validators;
  if (!signerId || !other) throw new Error('TEST_VALIDATORS_MISSING');
  env.runtimeId = signerId;
  env.dbNamespace = signerId;
  env.quietRuntimeLogs = true;
  const jurisdiction = {
    name: 'first-import', address: 'browservm://first-import', chainId: 31337,
    depositoryAddress: '0x000000000000000000000000000000000000dead',
    entityRegistryAddress: '0x000000000000000000000000000000000000beef',
  };
  env.activeJurisdiction = jurisdiction.name;
  env.state.jReplicas.set(jurisdiction.name, createTestJReplica({
    name: jurisdiction.name, chainId: jurisdiction.chainId,
    contracts: {
      depository: jurisdiction.depositoryAddress, entityRegistry: jurisdiction.entityRegistryAddress,
      account: '0x000000000000000000000000000000000000ac01',
      clauseEvaluator: '0x000000000000000000000000000000000000de17',
    },
  }));
  const entityId = generateLazyEntityId(validators, 2n).toLowerCase();
  enqueueRuntimeInput(env, {
    runtimeTxs: validators.map((validator, index) => createTestEntityImportRuntimeTx(env, {
      entityId, signerId: validator,
      data: {
        isProposer: index === 0,
        config: { mode: 'proposer-based', threshold: 2n, validators, shares: { [signerId]: 1n, [other]: 1n }, jurisdiction },
      },
    })),
    entityInputs: withCommand ? [{
      entityId, signerId,
      entityTxs: [{ type: 'chatMessage', data: { message: 'first command', timestamp: env.state.timestamp } }],
    }] : [],
  });
  return { env, seed, runtimeId: signerId };
};

const close = async (env: RuntimeReplica) => {
  await closeRuntimeDb(env);
  await closeInfraDb(env);
};

const observe = (env: RuntimeReplica) => ({
  height: env.state.height,
  hash: computeCanonicalStateHashFromEnv(env),
  quiescent: areStorageCheckpointReplicasQuiescent(env),
  outbox: encodeBuffer(env.pendingNetworkOutputs ?? [], { omitSymbolKeys: true }),
});

test('a first import with a command awaiting the other validator reopens at every committed height', async () => {
  const { env, seed, runtimeId } = firstImport(true);
  env.runtimeConfig.minFrameDelayMs = 60_000;
  const commits: ReturnType<typeof observe>[] = [];
  registerRuntimeFrameCommitCallback(env, () => commits.push(observe(env)));
  try {
    await processRuntime(env);
    expect(env.state.eReplicas.size).toBe(2);
    expect(areStorageCheckpointReplicasQuiescent(env)).toBe(false);
    expect(commits.map(commit => commit.height)).toEqual([1, 2]);
    expect(await readPersistedStorageHead(env)).toMatchObject({ latestHeight: 2, latestMaterializedHeight: 1 });
  } finally {
    await close(env);
  }
  for (const commit of commits) {
    const restored = await loadEnvFromDB(runtimeId, seed, { fromSnapshotHeight: commit.height });
    if (!restored) throw new Error('FIRST_IMPORT_NOT_RESTORED');
    try {
      expect(observe(restored)).toEqual(commit);
    } finally {
      await close(restored);
    }
  }
});

test('a failed live restore releases the WAL and gossip database for an immediate retry', async () => {
  const { env, seed, runtimeId } = firstImport(false);
  const invalidKey = Buffer.from('gossip:profile:invalid');
  try {
    await processRuntime(env);
    expect(await readPersistedStorageHead(env)).toMatchObject({ latestHeight: 1, latestMaterializedHeight: 1 });
    await getInfraDb(env).put(invalidKey, Buffer.from([1]));
  } finally {
    await close(env);
  }
  await expect(loadEnvFromDB(runtimeId, seed, {
    trustedJurisdictionRpcBindings: [{ jurisdictionRef: 'first-import', rpcUrl: '' }],
  })).rejects.toThrow('RESTORE_JURISDICTION_RPC_BINDING_INVALID');
  await expect(loadEnvFromDB(runtimeId, seed)).rejects.toThrow('INFRA_GOSSIP_PROFILE_KEY_INVALID');
  const repair = createEmptyEnv(seed);
  repair.runtimeId = runtimeId;
  repair.dbNamespace = runtimeId;
  try {
    await getInfraDb(repair).del(invalidKey);
  } finally {
    await close(repair);
  }
  const restored = await loadEnvFromDB(runtimeId, seed);
  if (!restored) throw new Error('FIRST_IMPORT_NOT_RESTORED');
  try {
    expect(observe(restored)).toEqual(observe(env));
  } finally {
    await close(restored);
  }
});
