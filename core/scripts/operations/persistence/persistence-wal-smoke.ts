import { mkdirSync, rmSync } from 'fs';
import { join } from 'path';
import { assertArchivedWalReplay, assertStoreDrill } from './persistence-archive-drill';
import {
  closeInfraDb,
  createEmptyEnv,
  enqueueRuntimeInput,
  processRuntime,
  getPersistedLatestHeight,
  listPersistedCheckpointHeights,
  loadEnvFromDB,
  verifyRuntimeChain,
  closeRuntimeDb,
} from '../../../runtime.ts';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../account/crypto';
import { defaultAccountDisputeConfig } from '../../../account/config/dispute-config';
import { generateLazyEntityId } from '../../../entity/factory';
import { createJAdapter } from '../../../jurisdiction/adapter';
import type { JReplica } from '../../../types/jurisdiction-runtime';
import type { JurisdictionConfig } from '../../../entity/types';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERT: ${message}`);
}

async function main() {
  const seed = 'persist-cli-seed alpha beta gamma delta epsilon zeta';
  const runtimeId = deriveSignerAddressSync(seed, '1').toLowerCase();
  const dbRoot = process.env['XLN_DB_PATH'] || 'db-tmp/runtime';
  const namespacePath = join(dbRoot, runtimeId);

  rmSync(namespacePath, { recursive: true, force: true });
  rmSync(`${namespacePath}-storage-current`, { recursive: true, force: true });
  rmSync(`${namespacePath}-storage-previous`, { recursive: true, force: true });
  rmSync(`${namespacePath}-wal`, { recursive: true, force: true });
  rmSync(`${namespacePath}-history-views`, { recursive: true, force: true });
  rmSync(`${namespacePath}-events`, { recursive: true, force: true });
  rmSync(`${namespacePath}-infra`, { recursive: true, force: true });
  mkdirSync(dbRoot, { recursive: true });

  const env = createEmptyEnv(seed);
  env.runtimeId = runtimeId;
  env.dbNamespace = runtimeId;
  env.runtimeConfig = { ...(env.runtimeConfig || {}) };
  env.quietRuntimeLogs = true;

  const signer1 = deriveSignerAddressSync(seed, '1');
  registerSignerKey(env, signer1, deriveSignerKeySync(seed, '1'));
  const signer2 = deriveSignerAddressSync(seed, '2');
  registerSignerKey(env, signer2, deriveSignerKeySync(seed, '2'));

  const entityA = generateLazyEntityId([signer1], 1n).toLowerCase();
  const entityB = generateLazyEntityId([signer2], 1n).toLowerCase();
  const chainId = 31337;
  const adapter = await createJAdapter({ mode: 'browservm', chainId });
  const contracts = { ...adapter.addresses };
  await adapter.close();
  const depositoryAddress = contracts.depository;
  const entityRegistryAddress = contracts.entityRegistry;
  const jurisdiction: JurisdictionConfig = {
    name: 'persistence-smoke',
    address: 'browservm://persistence-smoke',
    depositoryAddress,
    entityRegistryAddress,
    chainId,
  };
  env.activeJurisdiction = jurisdiction.name;
  const jReplica: JReplica = {
    name: jurisdiction.name,
    blockNumber: 0n,
    stateRoot: new Uint8Array(32),
    mempool: [],
    blockDelayMs: 0,
    lastBlockTimestamp: 0,
    chainId,
    position: { x: 0, y: 0, z: 0 },
    contracts,
  };
  env.state.jReplicas.set(jurisdiction.name, jReplica);

  enqueueRuntimeInput(env, {
    runtimeTxs: [
      createTestEntityImportRuntimeTx(env, {
        entityId: entityA,
        signerId: signer1,
        data: {
          isProposer: true,
          config: {
            mode: 'proposer-based',
            threshold: 1n,
            validators: [signer1],
            shares: { [signer1]: 1n },
            jurisdiction,
          },
        },
      }),
      createTestEntityImportRuntimeTx(env, {
        entityId: entityB,
        signerId: signer2,
        data: {
          isProposer: true,
          config: {
            mode: 'proposer-based',
            threshold: 1n,
            validators: [signer2],
            shares: { [signer2]: 1n },
            jurisdiction,
          },
        },
      }),
    ],
    entityInputs: [],
  });
  await processRuntime(env, []);

  // Generate honest WAL frames above the genesis checkpoint using the smallest
  // real bilateral flow: open account A->B, then let the ACK/proposal chain settle.
  enqueueRuntimeInput(env, {
    runtimeTxs: [],
    entityInputs: [
      {
        entityId: entityA,
        signerId: signer1,
        entityTxs: [
          {
            type: 'openAccount',
            data: {
              targetEntityId: entityB,
              disputeConfig: defaultAccountDisputeConfig(),
              creditAmount: 1000n,
              tokenId: 1,
            },
          },
        ],
      },
    ],
  });
  await processRuntime(env, []);
  for (let i = 0; i < 10; i++) {
    await processRuntime(env, []);
  }

  assert(env.state.eReplicas.size === 2, `expected 2 replicas before reload, got ${env.state.eReplicas.size}`);
  assert(env.state.height > 2, `runtime advanced beyond checkpoint frame (height=${env.state.height})`);

  const latestHeight = await getPersistedLatestHeight(env);
  const checkpointHeight = Number((await listPersistedCheckpointHeights(env)).at(-1) || 0);
  assert(checkpointHeight < latestHeight, `WAL replay path active (checkpoint=${checkpointHeight}, latest=${latestHeight})`);

  // Simulate real restart boundary: close current DB handle before loading anew.
  await closeRuntimeDb(env);
  await closeInfraDb(env);

  const restored = await loadEnvFromDB(runtimeId, seed);
  assert(restored, 'restored env from db');
  assert(restored.state.eReplicas.size === 2, `expected 2 replicas after reload, got ${restored.state.eReplicas.size}`);
  const replicaA = [...restored.state.eReplicas.keys()].find((k) => String(k).startsWith(`${entityA}:`));
  const replicaB = [...restored.state.eReplicas.keys()].find((k) => String(k).startsWith(`${entityB}:`));
  assert(!!replicaA, 'replica A present after reload');
  assert(!!replicaB, 'replica B present after reload');
  assert(restored.state.height === env.state.height, `runtime height preserved (${restored.state.height} == ${env.state.height})`);
  await closeRuntimeDb(restored);
  await closeInfraDb(restored);

  const verifyFromGenesis = await verifyRuntimeChain(runtimeId, seed, { fromSnapshotHeight: 1 });
  assert(
    verifyFromGenesis.ok,
    `genesis replay verification passed (${JSON.stringify(verifyFromGenesis)})`,
  );
  assert(
    verifyFromGenesis.restoredHeight === latestHeight,
    `genesis replay restored latest frame (${verifyFromGenesis.restoredHeight} == ${latestHeight})`,
  );
  assert(
    verifyFromGenesis.expectedStateHash === verifyFromGenesis.actualStateHash,
    'genesis replay state hash matches latest persisted frame',
  );

  assertArchivedWalReplay(dbRoot, runtimeId, seed, latestHeight, verifyFromGenesis.expectedStateHash);
  assertStoreDrill(dbRoot, runtimeId, seed, latestHeight, verifyFromGenesis.expectedStateHash);

  console.log('✅ persistence-wal-smoke passed');
  console.log(JSON.stringify({
    runtimeId,
    latestHeight,
    checkpointHeight,
    envHeight: env.state.height,
    restoredHeight: restored.state.height,
    verifyFromGenesis,
    replicasBefore: env.state.eReplicas.size,
    replicasAfter: restored.state.eReplicas.size,
  }, null, 2));
}

try {
  await main();
  process.exit(0);
} catch (err) {
  console.error('❌ persistence-wal-smoke failed:', err);
  process.exit(1);
}
