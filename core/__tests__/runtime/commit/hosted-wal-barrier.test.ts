import { expect, test } from 'bun:test';
import { waitForHostedFrameCommit } from '../../../api/server/hosted-wallet/commit';
import { closeInfraDb, closeRuntimeDb, createEmptyEnv, enqueueRuntimeInput, processRuntime } from '../../../runtime';
import { createCheckpointBarrierRuntimeTx } from '../../../runtime/checkpoint/barrier';
import { acquireRuntimeCommittedRead } from '../../../runtime/frame/lifecycle/writer-lock';

test('a late queued writer acknowledges only the exact submitted input after a Hosted read', async () => {
  const env = createEmptyEnv('hosted durable frame ' + crypto.randomUUID());
  env.scenarioMode = true;
  env.runtimeConfig = { ...env.runtimeConfig, storage: { ...env.runtimeConfig.storage, enabled: true } };
  const tx = createCheckpointBarrierRuntimeTx();
  const submitted = { runtimeTxs: [tx], entityInputs: [] };
  const original = env.state.height;
  const release = await acquireRuntimeCommittedRead(env);
  try {
    enqueueRuntimeInput(env, submitted);
    const writer = processRuntime(env);
    const matching = waitForHostedFrameCommit(env, submitted, original);
    const other = waitForHostedFrameCommit(env, { ...submitted, runtimeTxs: [tx, tx] }, original);
    const result = Promise.allSettled([matching, other]);
    await Bun.sleep(4200);
    expect(env.state.height).toBe(original);
    release();
    await writer;
    const [accepted, missing] = await result;
    expect(accepted).toEqual({ status: 'fulfilled', value: original + 1 });
    expect(missing.status).toBe('rejected');
    if (missing.status === 'rejected') expect(missing.reason.message).toBe('HOSTED_FRAME_COMMIT_PENDING');
    expect(env.state.height).toBe(original + 1);
  } finally {
    release();
    await closeRuntimeDb(env);
    await closeInfraDb(env);
  }
}, 12000);
