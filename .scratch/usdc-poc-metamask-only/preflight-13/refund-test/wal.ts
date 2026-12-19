import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, sep } from 'node:path';
import { keccak256, Transaction } from 'ethers';
import { makeState } from '../../../../core/__tests__/helpers/cross-j';
import { createTestJReplica } from '../../../../core/__tests__/helpers/j-replica';
import { deriveRuntimeAdapterCapabilityToken } from '../../../../core/api/runtime-adapter/security/auth';
import { handleEvmAttemptInspection } from '../../../../core/api/server/control/runtime/evm-attempts';
import { generateLazyEntityId } from '../../../../core/entity/factory';
import { initJBatch } from '../../../../core/jurisdiction/machine/batch';
import {
  closeInfraDb,
  closeRuntimeDb,
  createEmptyEnv,
  getRuntimeWalDb,
  processRuntime,
} from '../../../../core/runtime';
import {
  awaitsHostedEvmWire,
  completedJSubmitAttempt,
  isHostedEvmBatch,
  makeJSubmitResultRuntimeTx,
  markLocalJSubmitRuntimeTx,
} from '../../../../core/runtime/j-submit/j-submit-state';
import { enqueueRuntimeContinuation } from '../../../../core/runtime/loop/loop-envelope';
import { dbRootPath } from '../../../../core/runtime/replica/platform';
import type { RuntimeReplica, RuntimeTx } from '../../../../core/runtime/types';
import { assertStorageFrameHash } from '../../../../core/storage/read/integrity/native-authority';
import { readStorageFrameRecord } from '../../../../core/storage/read/read';
import type { JTx } from '../../../../core/types/jurisdiction-runtime';
import { attemptUrl } from '../../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/hosted/writer';
import type { createRefundFixture } from './fixture';

type Fixture = Awaited<ReturnType<typeof createRefundFixture>>;
type Op = Fixture['operations'][number];
type Prepared = Extract<RuntimeTx, { type: 'recordJPreparedTransaction' }>;
type Batch = Extract<JTx, { type: 'batch' }>;

function installLeg(env: RuntimeReplica, leg: Fixture['source'], owner: string) {
  const { name, chainId, entity, signerId, depository, verifier, transformer } = leg;
  const endpoint = new URL(leg.provider._getConnection().url);
  assert(endpoint.protocol === 'http:' && endpoint.hostname === '127.0.0.1');
  const weight = leg.leg === 'source' ? 1n : 2n;
  assert(signerId === owner && generateLazyEntityId([{ name: owner, weight }], weight).toLowerCase() === entity);
  env.state.jReplicas.set(
    name,
    createTestJReplica({
      name,
      chainId,
      contracts: { depository, entityProvider: verifier, deltaTransformer: transformer },
    }),
  );
  const state = makeState(entity, signerId, {
    name,
    chainId,
    address: endpoint.href,
    depositoryAddress: depository,
    entityProviderAddress: verifier,
  });
  state.config = { ...state.config, threshold: weight, shares: { [owner]: weight } };
  env.state.eReplicas.set(entity + ':' + signerId, {
    entityId: entity,
    signerId,
    isProposer: true,
    state,
    mempool: [],
    hankoWitness: new Map(),
  });
}

// Each test starts at a sealed Entity batch. This fixture exercises Runtime
// publication and durable attempts, not Entity consensus or watcher finality.
function stageSealedBatch(env: RuntimeReplica, op: Op, jurisdictionName: string) {
  const { entityId, signerId, batchHash, batch, encodedBatch, hankoSignature } = op;
  const replica = env.state.eReplicas.get(entityId + ':' + signerId);
  assert(replica && replica.state.config.jurisdiction?.name === jurisdictionName);
  const entityNonce = Number(op.entityNonce);
  const batchGeneration = (replica.state.jBatchState?.broadcastCount ?? 0) + 1;
  const createdAt = env.state.timestamp;
  replica.state.jBatchState = {
    ...initJBatch(),
    broadcastCount: batchGeneration,
    status: 'sent',
    sentBatch: {
      batch,
      batchHash,
      encodedBatch,
      entityNonce,
      firstSubmittedAt: createdAt,
      lastSubmittedAt: 0,
      submitAttempts: 0,
    },
  };
  replica.hankoWitness!.set(batchHash, {
    hanko: hankoSignature,
    type: 'jBatch',
    createdAt,
    entityHeight: replica.state.height,
  });
  return markLocalJSubmitRuntimeTx({
    type: 'retryJSubmit',
    data: { jurisdictionName, entityId, signerId, batchHash, entityNonce, batchGeneration },
  });
}

async function step(env: RuntimeReplica, tx: RuntimeTx) {
  const before = env.state.height;
  assert.equal(env.runtimeMempool.runtimeTxs.length, 0);
  enqueueRuntimeContinuation(env, undefined, [tx]);
  await processRuntime(env);
  const height = env.state.height;
  assert.equal(height, before + 1);
  const frame = await readStorageFrameRecord(getRuntimeWalDb(env), height);
  assert(frame);
  const frameHash = assertStorageFrameHash(frame);
  assert.deepEqual(
    frame.runtimeInput.runtimeTxs.map(row => row.type),
    [tx.type],
  );
  return { height, frameHash, stored: frame.runtimeInput.runtimeTxs[0]! };
}

function inspection(env: RuntimeReplica, seed: string) {
  const inspectToken = deriveRuntimeAdapterCapabilityToken(seed, 'inspect', Date.now() + 600_000, {
    audience: env.runtimeId!,
  });
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (request.method !== 'GET' || url.pathname !== '/api/control/evm-attempts')
        return new Response(null, { status: 404 });
      return handleEvmAttemptInspection(request, url, env);
    },
  });
  const hosted = { port: server.port!, inspect: () => inspectToken };
  async function check(op: Op, hashes: string[]) {
    const url = attemptUrl(hosted.port, { chainId: op.chainId, nonce: op.nonce, payer: op.signerId });
    const options = { redirect: 'error' as const, signal: AbortSignal.timeout(4_000) };
    assert.equal((await fetch(url, options)).status, 401);
    const response = await fetch(url, { ...options, headers: { authorization: 'Bearer ' + hosted.inspect() } });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { complete: true, hashes });
  }
  return { hosted, check, close: () => server.stop(true) };
}

function pending(env: RuntimeReplica, op: Op, jurisdictionName: string) {
  const matches = env
    .infrastructure!.pendingCommittedJOutbox!.flatMap(input => input.jTxs)
    .filter((tx): tx is Batch => tx.type === 'batch' && tx.data.batchHash === op.batchHash);
  assert.equal(matches.length, 1);
  const jTx = matches[0]!;
  assert(isHostedEvmBatch(env, jurisdictionName, jTx) && !completedJSubmitAttempt(env, jTx));
  const attempt = jTx.data.runtimeSubmitAttempt;
  assert(attempt && attempt.attemptNumber === 1);
  return { jurisdictionName, jTx, attemptId: attempt.attemptId };
}

async function recordMined(env: RuntimeReplica, f: Fixture, op: Op) {
  const { name, provider } = f[op.leg];
  const { jTx } = pending(env, op, name);
  const receipt = await provider.getTransactionReceipt(op.hash);
  assert(receipt && receipt.status === 1 && receipt.hash === op.hash);
  assert.equal(receipt.blockHash, (await provider.getBlock(receipt.blockNumber))?.hash);
  await step(env, makeJSubmitResultRuntimeTx(jTx, name, 'submitted', { txHash: receipt.hash }));
  assert(completedJSubmitAttempt(env, jTx));
}

function operations(f: Fixture, env: RuntimeReplica, check: ReturnType<typeof inspection>['check']) {
  let index = 0;
  let active: string | undefined;
  async function prepare(op: Op) {
    assert(!active && f.operations[index]?.hash === op.hash);
    const previous = f.operations[index - 1];
    if (previous) await recordMined(env, f, previous);
    const jurisdictionName = f[op.leg].name;
    const { height, frameHash } = await step(env, stageSealedBatch(env, op, jurisdictionName));
    const result = pending(env, op, jurisdictionName);
    assert(awaitsHostedEvmWire(env, jurisdictionName, result.jTx));
    await check(op, []);
    active = result.attemptId;
    return { ...result, height, frameHash };
  }
  async function commit(op: Op, record: Prepared) {
    assert(active && f.operations[index]?.hash === op.hash && record.type === 'recordJPreparedTransaction');
    const name = f[op.leg].name;
    assert(record.data.jurisdictionName === name && record.data.attemptId === active);
    assert(record.data.rawTransaction === op.raw && keccak256(op.raw) === op.hash);
    const { height, frameHash, stored } = await step(env, record);
    assert(stored.type === 'recordJPreparedTransaction' && stored.data.attemptId === active);
    const wire = Transaction.from(stored.data.rawTransaction);
    assert(wire.hash === op.hash && wire.type === 2 && wire.from?.toLowerCase() === f.owner);
    const { jTx, attemptId } = pending(env, op, name);
    assert(jTx.data.runtimeSubmitAttempt?.rawTransaction === op.raw && !awaitsHostedEvmWire(env, name, jTx));
    await check(op, [op.hash]);
    active = undefined;
    index++;
    return { attemptId, height, frameHash, hash: op.hash };
  }
  return { prepare, commit };
}

export async function openRefundWal(f: Fixture) {
  assert(isAbsolute(dbRootPath) && !process.env.XLN_RADAPTER_AUTH_SEED && !process.env.XLN_RADAPTER_AUDIENCE);
  await mkdir(dbRootPath, { recursive: true, mode: 0o700 });
  const root = await realpath(dbRootPath);
  const temporary = await Promise.all([tmpdir(), '/tmp'].map(path => realpath(path)));
  assert(temporary.some(dir => root.startsWith(dir + sep)));
  const namespace = 'refund-' + randomUUID();
  const directory = join(root, namespace);
  const env = createEmptyEnv(null, 0);
  env.dbNamespace = namespace + '/runtime';
  env.runtimeId = f.runtimeId;
  env.quietRuntimeLogs = true;
  // No live adapter. Keep durable J output behind the real catch-up fence.
  // Only the test supervisor can request publication through Gateway.
  env.infrastructure = { ...env.infrastructure, hostedWalletSignerId: f.owner, entityInputsReady: false };
  installLeg(env, f.source, f.owner);
  installLeg(env, f.target, f.owner);
  await mkdir(directory, { mode: 0o700 });
  const seed = randomBytes(32).toString('hex');
  process.env.XLN_RADAPTER_AUTH_SEED = seed;
  let endpoint: ReturnType<typeof inspection> | undefined;
  async function close() {
    try {
      await endpoint?.close();
      await closeRuntimeDb(env);
      await closeInfraDb(env);
      await rm(directory, { recursive: true });
    } finally {
      delete process.env.XLN_RADAPTER_AUTH_SEED;
    }
  }
  try {
    endpoint = inspection(env, seed);
    return { env, hosted: endpoint.hosted, ...operations(f, env, endpoint.check), close };
  } catch (error) {
    await close();
    throw error;
  }
}
