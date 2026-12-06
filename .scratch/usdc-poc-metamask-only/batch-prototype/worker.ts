import { strict as assert } from 'node:assert';
import { JsonRpcProvider, Transaction, keccak256, toUtf8Bytes } from 'ethers';
import { safeStringify } from '../../../core/protocol/serialization';
import { loadEnvFromStorageByReplay, processRuntime, readPersistedFrameJournal, replayRecoveryFrameJournals } from '../../../core/runtime';
import { setRuntimeDeliveryReady } from '../../../core/runtime/envelope/p2p-lifecycle';
import { beginRuntimeParityEvidence, discardRuntimeParityEvidence, finishRuntimeParityEvidence } from '../../../core/runtime/observability/parity-evidence';
import { ensureLiveJAdapterForReplica } from '../../../core/runtime/recovery/j-adapter-restore';
import { tsAccountWorkerPoolSize } from '../../../core/runtime/workers/account/coordinator/pool';
import type { RuntimeReplica } from '../../../core/runtime/types';
import { computeCanonicalEntityHashesFromEnv, computeCanonicalStateHashFromEnv } from '../../../core/storage/canonical-hash';
import { chainId } from './chain';
import { closeE2RRuntime, commitPreparedWire, jurisdictionName, readPreparedE2R, type WalletGrant } from './wal';

export type WorkerRequest = { kind: 'commit'; grant: WalletGrant; raw: string }
  | { kind: 'inspect' | 'recover'; payer: string };

type PreparedEvidence = Awaited<ReturnType<typeof readPreparedE2R>>['evidence'];
export type WorkerReport = { pid: number; workers: number; checkpoint: number; prepared: PreparedEvidence;
  replay?: Awaited<ReturnType<typeof replayDigests>>; resultHeight?: number };

const digest = (value: unknown) => keccak256(toUtf8Bytes(safeStringify(value)));

async function replayDigests(source: RuntimeReplica, payer: string, checkpoint: number) {
  const frame = await readPersistedFrameJournal(source, source.state.height);
  assert(frame);
  const prefix = await loadEnvFromStorageByReplay(payer, null, checkpoint, { readOnly: true, borrowRuntimeWalFrom: source });
  assert(prefix?.env.state.height === checkpoint);
  const { env } = prefix;
  beginRuntimeParityEvidence(env);
  try {
    await replayRecoveryFrameJournals(env, [frame], { verify: true });
    const observed = finishRuntimeParityEvidence(env);
    const accountRoots = [...env.state.eReplicas.values()].map(replica => ({
      entity: replica.entityId, accounts: replica.state.accounts.rootHash(),
    }));
    return { runtimeRoot: computeCanonicalStateHashFromEnv(env),
      entityRoots: digest(computeCanonicalEntityHashesFromEnv(env)), accountRoots: digest(accountRoots),
      events: digest(observed.entityFrameEvents), effects: digest(observed.entityEffectLogs),
      runtimeOutbox: frame.runtimeOutputsDigest, jOutbox: digest(env.infrastructure?.pendingCommittedJOutbox ?? []) };
  } finally {
    discardRuntimeParityEvidence(env);
    await closeE2RRuntime(env);
  }
}

async function publish(env: RuntimeReplica, provider: JsonRpcProvider, payer: string, wire: Awaited<ReturnType<typeof readPreparedE2R>>) {
  const { hash, attemptId } = wire.evidence;
  assert.equal(await provider.getTransaction(hash), null);
  assert.equal(await provider.getTransactionCount(payer, 'pending'), wire.nonce);
  const adapter = await ensureLiveJAdapterForReplica(env, jurisdictionName);
  assert(adapter);
  try {
    assert.notEqual((await adapter.signer.getAddress()).toLowerCase(), payer.toLowerCase());
    setRuntimeDeliveryReady(env, true);
    await processRuntime(env);
    const sent = await provider.getTransaction(hash);
    assert(sent);
    assert.equal(Transaction.from(sent).serialized, wire.raw);
    await processRuntime(env);
    const result = await readPersistedFrameJournal(env, env.state.height);
    assert(result && result.runtimeInput.runtimeTxs.some(tx => tx.type === 'recordJSubmitResult'
      && tx.data.attemptId === attemptId && tx.data.txHash === hash && tx.data.outcome === 'submitted'));
    return result.height;
  } finally { await adapter.close(); }
}

function send(report: WorkerReport): Promise<void> {
  return new Promise((resolve, reject) => {
    assert(process.send);
    process.send(report, error => { if (error) reject(error); else resolve(); });
  });
}

const request = JSON.parse(await Bun.stdin.text()) as WorkerRequest;
const payer = request.kind === 'commit' ? request.grant.payer : request.payer;
const restored = await loadEnvFromStorageByReplay(payer, null, undefined, { readOnly: request.kind === 'inspect' });
assert(restored);
const { env, checkpointHeight: checkpoint } = restored;
const jReplica = env.state.jReplicas.get(jurisdictionName);
const rpc = jReplica?.rpcs?.[0];
assert(jReplica?.chainId === chainId && rpc && /^http:\/\/127\.0\.0\.1:\d+$/.test(rpc));
const provider = new JsonRpcProvider(rpc, chainId, { batchMaxCount: 1, cacheTimeout: -1 });
env.scenarioMode = true;
env.quietRuntimeLogs = true;
setRuntimeDeliveryReady(env, false);

try {
  const identity = { pid: process.pid, workers: tsAccountWorkerPoolSize(), checkpoint };
  if (request.kind === 'commit') {
    assert.equal(checkpoint, request.grant.checkpoint);
    assert.equal(env.state.height, checkpoint);
    const prepared = await commitPreparedWire(env, provider, request.grant, request.raw);
    await send({ ...identity, prepared });
    // The parent cuts this process with SIGKILL while the outbox is fenced.
    await new Promise<never>(() => {});
  }
  assert.equal(env.state.height, checkpoint + 1);
  const wire = await readPreparedE2R(env, payer);
  const replay = await replayDigests(env, payer, checkpoint);
  const resultHeight = request.kind === 'recover' ? await publish(env, provider, payer, wire) : undefined;
  await send({ ...identity, prepared: wire.evidence, replay, ...(resultHeight === undefined ? {} : { resultHeight }) });
} finally {
  await closeE2RRuntime(env);
  provider.destroy();
  process.disconnect?.();
}
