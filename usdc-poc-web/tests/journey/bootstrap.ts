import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { getSignerPrivateKeyIfAvailable, prewarmNumericSigners } from '../../../core/account/crypto';
import { generateLazyEntityId } from '../../../core/entity/factory';
import {
  closeRuntimeDb,
  createEmptyEnv,
  enqueueRuntimeInput,
  getPersistedLatestHeight,
  importEntity,
  loadEnvFromStorageByReplay,
  processRuntime,
} from '../../../core/runtime';
import { createCheckpointBarrierRuntimeTx } from '../../../core/runtime/checkpoint/barrier';
import type { JurisdictionImportRequest, RuntimeReplica } from '../../../core/runtime/types';

export type BootstrapRequest = {
  seed: string;
  signer: string;
  jurisdictions: [JurisdictionImportRequest, JurisdictionImportRequest];
};
export type BootstrapEvidence = {
  runtimeId: string;
  baselineHeight: number;
  sourceEntityId: string;
  targetEntityId: string;
  anchors: [number, number];
};

function readAnchors(env: RuntimeReplica, source: string, target: string, signer: string): [number, number] {
  const replica = (entityId: string, weight: bigint) => {
    const state = env.state.eReplicas.get(`${entityId}:${signer}`)?.state;
    assert(state && state.accounts.size === 0 && (state.reserves.get(1) ?? 0n) === 0n);
    assert.deepEqual(state.config.validators, [signer]);
    assert.equal(state.config.threshold, weight);
    assert.equal(state.config.shares[signer], weight);
    return state.jHistoryFinality?.finalizedThroughHeight ?? 0;
  };
  return [replica(source, 1n), replica(target, 2n)];
}

async function bootstrap(env: RuntimeReplica, request: BootstrapRequest) {
  const { signer, jurisdictions } = request;
  enqueueRuntimeInput(env, { runtimeTxs: jurisdictions.map(data => ({ type: 'importJ', data })), entityInputs: [] });
  await processRuntime(env);
  await processRuntime(env);
  assert.equal(env.state.jReplicas.size, 2);
  const entities = jurisdictions.map((jurisdiction, index) => {
    const { depository, entityProvider } = jurisdiction.contracts ?? {};
    assert(depository && entityProvider);
    const weight = BigInt(index + 1);
    const entityId = generateLazyEntityId([{ name: signer, weight }], weight);
    return importEntity({
      entityId,
      signerId: signer,
      entitySeed: randomBytes(64),
      data: {
        isProposer: true,
        config: {
          mode: 'proposer-based',
          threshold: weight,
          validators: [signer],
          shares: { [signer]: weight },
          jurisdiction: {
            address: `jreplica://${jurisdiction.name}`,
            name: jurisdiction.name,
            chainId: jurisdiction.chainId,
            blockTimeMs: jurisdiction.blockTimeMs,
            depositoryAddress: depository,
            entityProviderAddress: entityProvider,
          },
        },
      },
    });
  });
  enqueueRuntimeInput(env, { runtimeTxs: entities, entityInputs: [] });
  await processRuntime(env);
  assert.equal(env.state.eReplicas.size, 2);
  const source = entities[0]!.entityId;
  const target = entities[1]!.entityId;
  const anchors = readAnchors(env, source, target, signer);
  assert.deepEqual(anchors, [0, 0]);
  assert.equal(getSignerPrivateKeyIfAvailable(env, signer), null);
  enqueueRuntimeInput(env, { runtimeTxs: [createCheckpointBarrierRuntimeTx()], entityInputs: [] });
  await processRuntime(env);
  const baselineHeight = await getPersistedLatestHeight(env);
  assert(env.runtimeId && baselineHeight === env.state.height && baselineHeight > 0);
  const proof: BootstrapEvidence = {
    runtimeId: env.runtimeId,
    baselineHeight,
    sourceEntityId: source,
    targetEntityId: target,
    anchors,
  };
  console.log(`JOURNEY_BOOTSTRAP ${JSON.stringify(proof)}`);
}

if (process.argv[2] === 'inspect') {
  const input = JSON.parse(process.env['XLN_JOURNEY_INSPECT']!) as BootstrapEvidence & { signer: string };
  const restored = await loadEnvFromStorageByReplay(input.runtimeId, null);
  assert(restored && restored.latestHeight === input.baselineHeight);
  try {
    assert.deepEqual(
      readAnchors(restored.env, input.sourceEntityId, input.targetEntityId, input.signer),
      input.anchors,
    );
    assert.equal(getSignerPrivateKeyIfAvailable(restored.env, input.signer), null);
    console.log(`JOURNEY_ANCHOR_REPLAY ${JSON.stringify({ ...input, walletKeyPresent: false })}`);
  } finally {
    await closeRuntimeDb(restored.env);
  }
} else {
  const request = JSON.parse(process.env['XLN_JOURNEY_BOOTSTRAP']!) as BootstrapRequest;
  const env = createEmptyEnv(request.seed);
  env.scenarioMode = true;
  env.quietRuntimeLogs = true;
  env.runtimeConfig.storage = { ...env.runtimeConfig.storage, enabled: true };
  prewarmNumericSigners(request.seed, ['1']);
  try {
    await bootstrap(env, request);
  } finally {
    await closeRuntimeDb(env);
  }
}
