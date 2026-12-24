/**
 * Two Entities of one Runtime pay each other. `pay` runs under a file size limit, so the operating system refuses a
 * write in the middle of the work, as a full disk does. `recover` is the start after the operator has made space.
 */
import { strict as assert } from 'node:assert';

import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../../account/crypto';
import { defaultAccountDisputeConfig } from '../../../../account/config/dispute-config';
import { generateLazyEntityId } from '../../../../entity/factory';
import { createTestEntityImportRuntimeTx } from '../../../../qa/entity-creation-fixture';
import { closeInfraDb, closeRuntimeDb, createEmptyEnv, loadEnvFromDB, processRuntime } from '../../../../runtime';
import type { RuntimeReplica } from '../../../../runtime/types';
import { commitRuntimeInput, converge } from '../../../../scenarios/harness/helpers';
import { createTestJReplica } from '../../../helpers/j-replica';

const MAX_PAYMENTS = 5_000;
const seed = 'storage-disk-full-20261224';
type Party = { signerId: string; entityId: string };
const [hub, user] = ['1', '2'].map((slot): Party => {
  const signerId = deriveSignerAddressSync(seed, slot).toLowerCase();
  registerSignerKey(seed, signerId, deriveSignerKeySync(seed, slot));
  return { signerId, entityId: generateLazyEntityId([signerId], 1n).toLowerCase() };
});
if (!hub || !user) throw new Error('DISK_FULL_FIXTURE_PARTIES_MISSING');

const received = (env: RuntimeReplica, owner: Party, peer: Party): bigint => {
  const state = env.state.eReplicas.get(`${owner.entityId}:${owner.signerId}`)?.state.accounts.get(peer.entityId)?.state;
  const delta = state?.deltas.get(1);
  if (!state || !delta) throw new Error('DISK_FULL_FIXTURE_ACCOUNT_MISSING');
  return state.leftEntity === owner.entityId ? delta.offdelta : -delta.offdelta;
};

const pay = async (env: RuntimeReplica): Promise<void> => {
  await processRuntime(env, [{ ...hub, entityTxs: [{ type: 'directPayment', data: {
    targetEntityId: user.entityId, tokenId: 1, amount: 1n, route: [hub.entityId, user.entityId], deliveryMode: 'direct',
  } }] }]);
  await converge(env, 40);
};

const open = async (): Promise<RuntimeReplica> => {
  const env = createEmptyEnv(seed);
  env.scenarioMode = true;
  env.quietRuntimeLogs = true;
  env.state.timestamp = 1_000;
  const jurisdiction = {
    name: 'disk-full', address: 'browservm://disk-full', chainId: 31337,
    depositoryAddress: '0x000000000000000000000000000000000000dead',
    entityRegistryAddress: '0x000000000000000000000000000000000000beef',
  };
  env.activeJurisdiction = jurisdiction.name;
  env.state.jReplicas.set(jurisdiction.name, createTestJReplica({
    name: jurisdiction.name, chainId: jurisdiction.chainId, contracts: {
      depository: jurisdiction.depositoryAddress, entityRegistry: jurisdiction.entityRegistryAddress,
      account: '0x000000000000000000000000000000000000ac01',
      clauseEvaluator: '0x000000000000000000000000000000000000de17',
    },
  }));
  await commitRuntimeInput(env, { entityInputs: [], runtimeTxs: [hub, user].map(party =>
    createTestEntityImportRuntimeTx(env, { ...party, data: { isProposer: true, config: {
      mode: 'proposer-based', threshold: 1n, validators: [party.signerId], shares: { [party.signerId]: 1n }, jurisdiction,
    } } })) });
  await processRuntime(env, [{ ...user, entityTxs: [{ type: 'openAccount', data: {
    targetEntityId: hub.entityId, tokenId: 1, creditAmount: 1_000_000n, disputeConfig: defaultAccountDisputeConfig(),
  } }] }]);
  await converge(env, 40);
  return env;
};

const payUntilFull = async (): Promise<void> => {
  const env = await open();
  const payments = async (): Promise<unknown> => {
    for (let paid = 1; paid <= MAX_PAYMENTS; paid += 1) {
      try {
        await pay(env);
      } catch (error) {
        return error;
      }
      // Only a payment whose frames are all on disk is reported, as a customer sees it.
      console.log(`PAID ${env.state.height} ${paid}`);
    }
    throw new Error('DISK_FULL_FIXTURE_NEVER_FILLED');
  };
  const failure = await payments();
  assert.equal(env.infrastructure?.operatorStatus, 'HALTED_REQUIRES_OPERATOR', String(failure));
  // The halted Runtime takes no further payment, so it cannot sign what the disk does not hold.
  await assert.rejects(pay(env), /RUNTIME_PROCESS_HALTED|HALTED_REQUIRES_OPERATOR/);
  console.log(`HALTED ${env.infrastructure?.fatalDebugPayload?.message}`);
};

const recover = async (height: number, paid: bigint): Promise<void> => {
  const env = await loadEnvFromDB(hub.signerId, seed);
  assert(env, 'the store was lost');
  env.scenarioMode = true;
  // The frame that met the full disk is either wholly there or wholly absent.
  assert(env.state.height >= height, `reported height ${height}, restored ${env.state.height}`);
  await converge(env, 40);
  const restored = received(env, user, hub);
  assert(restored === paid || restored === paid + 1n, `reported ${paid} payments, restored ${restored}`);
  await pay(env);
  assert.deepEqual([received(env, user, hub), received(env, hub, user)], [restored + 1n, -restored - 1n]);
  await closeRuntimeDb(env);
  await closeInfraDb(env);
};

const [mode, height, paid] = process.argv.slice(2);
if (mode === 'pay') await payUntilFull();
else if (mode === 'recover' && height && paid) await recover(Number(height), BigInt(paid));
else throw new Error(`DISK_FULL_FIXTURE_MODE_UNKNOWN:${String(mode)}`);
process.exit(0);
