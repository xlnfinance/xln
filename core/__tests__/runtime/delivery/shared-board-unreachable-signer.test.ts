import { expect, test } from 'bun:test';
import * as xln from '../../../runtime';
import { clearSignerKeys, prewarmNumericSigners } from '../../../account/crypto';
import { generateLazyEntityId } from '../../../entity/factory';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';
import { createTestJReplica } from '../../helpers/j-replica';
import type { RuntimeReplica } from '../../../runtime/types';

const jurisdiction = {
  name: 'Shared',
  address: 'browservm://Shared',
  chainId: 31_337,
  depositoryAddress: `0x${'d0'.repeat(20)}`,
  entityRegistryAddress: `0x${'e0'.repeat(20)}`,
};
const absent = `0x${'11'.repeat(20)}`;

const importBoard = (env: RuntimeReplica, local: string, validators: string[], threshold: bigint) => {
  const entityId = generateLazyEntityId(validators, threshold).toLowerCase();
  return {
    entityId,
    tx: createTestEntityImportRuntimeTx(env, {
      entityId,
      signerId: local,
      data: {
        isProposer: validators[0] === local,
        config: {
          mode: 'proposer-based',
          threshold,
          validators,
          shares: Object.fromEntries(validators.map(signer => [signer, 1n])),
          jurisdiction,
        },
      },
    }),
  };
};

for (const [label, localLeads, threshold, companyHeight] of [
  ['1-of-2 led here', true, 1n, 1],
  ['2-of-2 led here', true, 2n, 0],
  ['1-of-2 led by the absent co-signer', false, 1n, 0],
] as const) {
  test(`a shared board with an absent co-signer never halts the wallet: ${label}`, async () => {
    const seed = `shared board ${label} ${Date.now()}`;
    const local = prewarmNumericSigners(seed, ['1'])[0]!;
    const env = xln.createEmptyEnv(seed, 1);
    env.quietRuntimeLogs = true;
    env.state.jReplicas.set(jurisdiction.name, createTestJReplica({
      name: jurisdiction.name,
      chainId: jurisdiction.chainId,
      contracts: {
        depository: jurisdiction.depositoryAddress,
        entityRegistry: jurisdiction.entityRegistryAddress,
        account: `0x${'ac'.repeat(20)}`,
        clauseEvaluator: `0x${'de'.repeat(20)}`,
      },
    }));
    const personal = importBoard(env, local, [local], 1n);
    const company = importBoard(env, local, localLeads ? [local, absent] : [absent, local], threshold);
    const rename = async (target: RuntimeReplica, entityId: string, name: string) => {
      await xln.processRuntime(target, [{
        entityId,
        signerId: local,
        entityTxs: [{ type: 'profile-update', data: { profile: { entityId, name } } }],
      }]);
      for (let step = 0; step < 4; step++) await xln.processRuntime(target, []);
    };
    const replica = (target: RuntimeReplica, entityId: string) => target.state.eReplicas.get(`${entityId}:${local}`)!;
    const height = (target: RuntimeReplica, entityId: string) => replica(target, entityId).state.height;
    let restored: RuntimeReplica | null = null;
    try {
      for (const { tx } of [personal, company]) {
        xln.enqueueRuntimeInput(env, { runtimeTxs: [tx], entityInputs: [] });
        await xln.processRuntime(env, []);
      }
      await rename(env, company.entityId, 'Company');
      expect(env.infrastructure?.operatorStatus).toBeUndefined();
      expect(env.pendingNetworkOutputs).toEqual([]);
      expect(height(env, company.entityId)).toBe(companyHeight);
      await rename(env, personal.entityId, 'Still works');
      expect(height(env, personal.entityId)).toBe(1);

      // Nothing is in flight to an unrouted co-signer, so it cannot keep the wallet from locking.
      // A board that one local vote can still lead waits for its leader timeout instead.
      expect(await xln.waitForRuntimeWorkDrained(env, 1_500)).toBe(localLeads);

      // The dropped messages must not make the wallet's own history unreadable either.
      const waiting = replica(env, company.entityId).mempool.map(tx => tx.type);
      expect(waiting).toHaveLength(companyHeight === 0 ? 1 : 0);
      await xln.closeRuntimeDb(env);
      await xln.closeInfraDb(env);
      restored = await xln.loadEnvFromDB(local, seed);
      if (!restored) throw new Error('RESTORED_WALLET_MISSING');
      expect(height(restored, company.entityId)).toBe(companyHeight);
      expect(replica(restored, company.entityId).mempool.map(tx => tx.type)).toEqual(waiting);
      await rename(restored, personal.entityId, 'Works after a reload');
      expect(height(restored, personal.entityId)).toBe(2);
    } finally {
      for (const opened of [env, restored]) {
        if (!opened) continue;
        await xln.closeRuntimeDb(opened);
        await xln.closeInfraDb(opened);
      }
      clearSignerKeys(seed);
    }
  }, 60_000);
}
