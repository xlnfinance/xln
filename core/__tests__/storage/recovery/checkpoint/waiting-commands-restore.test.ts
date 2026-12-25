import { describe, expect, test } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { createTestEntityImportRuntimeTx } from '../../../../qa/entity-creation-fixture';
import {
  closeInfraDb,
  closeRuntimeDb,
  createEmptyEnv,
  enqueueRuntimeInput,
  getRuntimeWalDb,
  loadEnvFromDB,
  processRuntime,
} from '../../../../runtime.ts';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../../account/crypto';
import { generateLazyEntityId } from '../../../../entity/factory';
import { createTestJReplica } from '../../../helpers/j-replica';
import { readStorageFrameRecord, readStorageHead } from '../../../../node/storage';
import { readEntityFrameEventMessages } from '../../../../entity/frame-events';
import { safeStringify } from '../../../../protocol/serialization';
import type { EntityTx } from '../../../../types/entity-tx';
import type { RuntimeReplica } from '../../../../runtime/types';

const cleanupRuntimeStorage = (dbRoot: string, runtimeId: string): void => {
  const namespacePath = join(dbRoot, runtimeId);
  rmSync(namespacePath, { recursive: true, force: true });
  rmSync(`${namespacePath}-storage-current`, { recursive: true, force: true });
  rmSync(`${namespacePath}-storage-previous`, { recursive: true, force: true });
  rmSync(`${namespacePath}-wal`, { recursive: true, force: true });
  rmSync(`${namespacePath}-history-views`, { recursive: true, force: true });
  rmSync(`${namespacePath}-events`, { recursive: true, force: true });
  rmSync(`${namespacePath}-infra`, { recursive: true, force: true });
};

const committedAccountCount = (env: RuntimeReplica, entityId: string): number => {
  const replica = [...env.state.eReplicas.values()].find(candidate =>
    candidate.entityId === entityId,
  );
  if (!replica) return 0;
  let count = 0;
  for (const account of replica.state.accounts.values()) {
    if (account.pendingFrame || account.pendingAccountInput) continue;
    if (account.currentHeight > 0) count += 1;
  }
  return count;
};

describe('a stop while signed requests wait in the Entity queue', () => {
  test.each(['a clean stop', 'a crash'] as const)('%s keeps them, and a refused one still takes no other along', async stop => {
    const seed = `waiting-commands ${process.pid} ${stop}`;
    const runtimeId = deriveSignerAddressSync(seed, '1').toLowerCase();
    const dbRoot = process.env.XLN_DB_PATH || 'db-tmp/runtime';
    cleanupRuntimeStorage(dbRoot, runtimeId);
    mkdirSync(dbRoot, { recursive: true });

    const env = createEmptyEnv(seed);
    env.runtimeId = runtimeId;
    env.dbNamespace = runtimeId;
    env.quietRuntimeLogs = true;
    env.state.timestamp = 1_000;
    env.runtimeConfig = {
      ...(env.runtimeConfig || {}),
      storage: {
        ...env.runtimeConfig?.storage,
        // Every frame asks for a checkpoint.
        snapshotPeriodFrames: 1,
        materializePeriodFrames: 1,
      },
    };

    const signers = [1, 2].map(index => {
      const signerId = deriveSignerAddressSync(seed, String(index));
      registerSignerKey(env, signerId, deriveSignerKeySync(seed, String(index)));
      return {
        signerId,
        entityId: generateLazyEntityId([signerId], 1n).toLowerCase(),
      };
    });
    const user = signers[0]!;
    const hubs = signers.slice(1);
    const jurisdiction = {
      name: 'waiting-commands-test',
      address: 'browservm://waiting-commands-test',
      depositoryAddress: '0x000000000000000000000000000000000000dEaD',
      entityRegistryAddress: '0x000000000000000000000000000000000000bEEF',
      chainId: 31337,
      // Explicit test floor: fixtures sign short dispute windows.
      accountDisputeFloorSeconds: 10,
    };
    env.activeJurisdiction = jurisdiction.name;
    env.state.jReplicas.set(jurisdiction.name, createTestJReplica({
      name: jurisdiction.name,
      chainId: jurisdiction.chainId,
      contracts: {
        depository: jurisdiction.depositoryAddress,
        entityRegistry: jurisdiction.entityRegistryAddress,
        account: '0x000000000000000000000000000000000000ac01',
        clauseEvaluator: '0x000000000000000000000000000000000000de17',
      },
    }));

    enqueueRuntimeInput(env, {
      timestamp: env.state.timestamp,
      runtimeTxs: signers.map(({ entityId, signerId }) =>
        createTestEntityImportRuntimeTx(env, {
          entityId,
          signerId,
          data: {
            isProposer: true,
            config: {
              mode: 'proposer-based',
              threshold: 1n,
              validators: [signerId],
              shares: { [signerId]: 1n },
              jurisdiction,
            },
          },
        }),
      ),
      entityInputs: [],
    });
    await processRuntime(env, []);

    enqueueRuntimeInput(env, {
      timestamp: env.state.timestamp,
      runtimeTxs: [],
      entityInputs: hubs.map(hub => ({
        entityId: user.entityId,
        signerId: user.signerId,
        entityTxs: [{
          type: 'openAccount',
          data: {
            targetEntityId: hub.entityId,
            creditAmount: 1000n,
            tokenId: 1,
            disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
          },
        }],
      })),
    });

    for (let i = 0; i < 24; i += 1) {
      await processRuntime(env, []);
      if (committedAccountCount(env, user.entityId) === 1) break;
    }
    expect(committedAccountCount(env, user.entityId)).toBe(1);
    const hub = hubs[0]!;
    const replicaOf = (from: RuntimeReplica) => [...from.state.eReplicas.values()].find(({ entityId }) => entityId === hub.entityId)!;
    const commandsOf = (from: RuntimeReplica) => replicaOf(from).mempool.filter(tx => tx.type === 'entityCommand');
    const pay = (amount: bigint): EntityTx => ({ type: 'directPayment', data: {
      targetEntityId: user.entityId, tokenId: 1, amount, route: [hub.entityId, user.entityId], deliveryMode: 'direct',
    } });
    const ask = async (...entityTxs: EntityTx[]) => {
      enqueueRuntimeInput(env, { timestamp: env.state.timestamp, runtimeTxs: [], entityInputs: [{ entityId: hub.entityId, signerId: hub.signerId, entityTxs }] });
      await processRuntime(env, []);
    };
    // The first payment waits for its ACK. The next two want more than it leaves, so they wait for that ACK too.
    await ask(pay(600n));
    await ask(pay(450n), pay(450n), { type: 'chat', data: { from: hub.signerId, message: 'behind' } });
    const waiting = commandsOf(env);
    expect(waiting).toHaveLength(2);

    // On a board of one no signature leaves before its frame: not in the journal, not in the outbox, not in the gossip.
    const height = env.state.height;
    const left = safeStringify([await readStorageFrameRecord(getRuntimeWalDb(env), height), env.pendingNetworkOutputs, env.gossip.getProfiles()]);
    for (const { data: { signature } } of waiting) expect(left).not.toContain(signature);
    expect((await readStorageHead(getRuntimeWalDb(env)))!.latestMaterializedHeight).toBeLessThan(height);

    // What a killed process leaves on the disk.
    const files = readdirSync(dbRoot).filter(name => name.startsWith(runtimeId));
    const copies = mkdtempSync(join(tmpdir(), 'waiting-commands-'));
    for (const name of files) cpSync(join(dbRoot, name), join(copies, name), { recursive: true });
    await closeRuntimeDb(env);
    await closeInfraDb(env);
    if (stop === 'a crash') for (const name of files) {
      rmSync(join(dbRoot, name), { recursive: true, force: true });
      cpSync(join(copies, name), join(dbRoot, name), { recursive: true });
    }
    rmSync(copies, { recursive: true, force: true });

    const restored = (await loadEnvFromDB(runtimeId, seed))!;
    try {
      expect(restored.state.height).toBe(height);
      expect(commandsOf(restored)).toEqual(waiting);
      expect(replicaOf(restored).ownCommands).toEqual(new Set(commandsOf(restored)));
      const said: string[] = [];
      for (let i = 0; i < 12; i += 1) {
        await processRuntime(restored, []);
        said.push(...readEntityFrameEventMessages(replicaOf(restored).state));
      }
      expect(said).toContain(`${hub.signerId.toLowerCase()}: behind`);
      expect(said.join()).not.toContain('Sending 450');
      expect(replicaOf(restored).mempool).toEqual([]);
    } finally {
      await closeRuntimeDb(restored);
      await closeInfraDb(restored);
      cleanupRuntimeStorage(dbRoot, runtimeId);
    }
  }, 30_000);
});
