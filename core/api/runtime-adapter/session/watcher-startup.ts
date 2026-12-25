import { scheduler } from 'node:timers/promises';
import { readWatcherCoverage } from '../read/watcher-coverage';
import { readPersistedStorageFrameRecord } from '../../../runtime';
import { withRuntimeCommittedRead } from '../../../runtime/frame/lifecycle/writer-lock';
import { getRuntimeCommandReadiness } from '../../../runtime/replica/lifecycle';
import { drainJWatcherBacklog } from '../../../jurisdiction/adapter/operations/backlog-drain';
import { ensureRuntimeInfrastructure } from '../../../runtime/envelope/replica-envelope';
import { setRuntimeDeliveryReady } from '../../../runtime/envelope/p2p-lifecycle';
import type { RuntimeReplica } from '../../../runtime/types';

// This host-only hold can extend catch-up on restore. It cannot grant signing
// authority or replace the local drain. A fresh process gets a fresh IPC channel.
export function beginWatcherStartup(env: RuntimeReplica): void {
  setRuntimeDeliveryReady(env, false);
  const nonce = process.env['XLN_STARTUP_HOLD'];
  const funding = process.env['XLN_FUNDING_HOLD'];
  if (funding !== undefined) {
    if (nonce !== undefined || !/^[0-9a-f]{64}$/.test(funding) || !process.send || !env.runtimeId)
      throw new Error('FUNDING_HOLD_REQUIRES_SUPERVISOR');
    if (!env.infrastructure?.hostedWalletSignerId && env.state.eReplicas.size)
      throw new Error('FUNDING_HOLD_REQUIRES_NEW_OPERATOR');
    return;
  }
  if (nonce === undefined) return;
  if (!/^[0-9a-f]{64}$/.test(nonce) || !process.send || !env.runtimeId || !env.state.eReplicas.size) {
    throw new Error('STARTUP_HOLD_REQUIRES_SUPERVISED_RESTORE');
  }
  ensureRuntimeInfrastructure(env).supervisedObservation = true;
}

// The Hosted WebSocket stays closed during bootstrap. The owning parent
// can inspect progress over its private IPC pipe, never send a RuntimeInput.
type Sample = { id: string; height: number; paths: string[] };
function isSample(value: unknown, ticket: string): value is Sample {
  if (!value || typeof value !== 'object' || !('sample' in value) || value.sample !== ticket) return false;
  return (
    'id' in value &&
    typeof value.id === 'string' &&
    'height' in value &&
    typeof value.height === 'number' &&
    'paths' in value &&
    Array.isArray(value.paths) &&
    value.paths.every(path => typeof path === 'string' && path.startsWith('watcher-coverage/'))
  );
}

async function inspectStartup(env: RuntimeReplica, sample: Sample) {
  if (
    !Number.isSafeInteger(sample.height) ||
    sample.height < 1 ||
    !Array.isArray(sample.paths) ||
    !sample.paths.length ||
    sample.paths.length > env.state.jReplicas.size
  )
    throw new Error('STARTUP_SAMPLE_INVALID');
  const reply = await withRuntimeCommittedRead(env, async () => {
    const { ready, reason } = getRuntimeCommandReadiness(env);
    const height = env.state.height;
    const previous = await readPersistedStorageFrameRecord(env, sample.height);
    const latest = await readPersistedStorageFrameRecord(env, height);
    if (ready || !previous?.frameHash || !latest?.frameHash) throw new Error('STARTUP_SAMPLE_UNAVAILABLE');
    const coverage = sample.paths.map(path => readWatcherCoverage(env, path.split('/')));
    return {
      id: sample.id,
      runtimeId: env.runtimeId,
      previousHash: previous.frameHash,
      height,
      frameHash: latest.frameHash,
      commandReady: ready,
      reason,
      coverage,
    };
  });
  if (!process.send) throw new Error('STARTUP_SUPERVISOR_DISCONNECTED');
  process.send(reply);
  return reply.coverage.every(row => row.complete && row.observationOnly);
}

export async function drainStartupWatchers(...args: Parameters<typeof drainJWatcherBacklog>) {
  const [env, , stop] = args;
  const state = env.infrastructure;
  const funding = process.env['XLN_FUNDING_HOLD'];
  if (funding) {
    // Bootstrap imports and first wallet anchors must commit under the original
    // catch-up fence. Never open delivery between that drain and funding.
    if (!state || state.entityInputsReady !== false || !env.state.eReplicas.size)
      throw new Error('FUNDING_HOLD_BOOTSTRAP_MISSING');
    await drainJWatcherBacklog(...args);
    if (stop?.aborted) return [];
    state.supervisedObservation = true;
    console.log('FUNDING_OBSERVATION_READY');
  }
  if (!state?.supervisedObservation) return drainJWatcherBacklog(...args);
  const expected = 'resume:' + env.runtimeId + ':' + (funding ?? process.env['XLN_STARTUP_HOLD']);
  let released = false;
  let sampling = false;
  let covered = false;
  const resume = (message: unknown) => {
    if (released || sampling) throw new Error('STARTUP_HOLD_OUT_OF_ORDER');
    if (isSample(message, expected)) {
      sampling = true;
      void inspectStartup(env, message).then(
        complete => {
          covered = complete;
          sampling = false;
        },
        error => {
          console.error('STARTUP_INSPECTION_FAILED', error);
          process.exit(1);
        },
      );
      return;
    }
    if (!covered || message !== expected) throw new Error('STARTUP_HOLD_INVALID_RELEASE');
    released = true;
  };
  process.on('message', resume);
  try {
    while (!stop?.aborted && !released) {
      await drainJWatcherBacklog(...args);
      if (!released && !stop?.aborted) await scheduler.wait(250);
    }
    if (stop?.aborted) return [];
    // An earlier complete event can predate the final funding block.
    const final = await drainJWatcherBacklog(...args);
    if (!stop?.aborted) delete state.supervisedObservation;
    return final;
  } finally {
    process.off('message', resume);
  }
}
