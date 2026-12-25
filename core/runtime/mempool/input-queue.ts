/**
 * Owns Runtime input admission, deterministic queue order, and bounded batching.
 * Key entrypoints: enqueue and drain validated work for the single-writer loop.
 * Human-audit importance: 96/100 — queue drift changes replayed transaction order.
 */
import { primeEntityInputsAtIngress } from '../admit/ingress-priming';
import { LIMITS, TIMING } from '../../config/constants';
import type { EntityInput } from '../../entity/types';
import type { RuntimeReplica, RuntimeInput, RuntimeTx } from '../types';
import type { JInput } from '../../jurisdiction/machine/input';
import { getPerfMs, getWallClockMs } from '../../support/time';
import { nowMicros, recordPerfUs } from '../../support/diagnostics/perf-ring';
import { createStructuredLogger } from '../../support/logger';
import { ensureRuntimeInfrastructure } from '../envelope/replica-envelope';
import { encodeBinaryPayload } from '../../protocol/serialization/binary-codec';

const runtimeInputQueueLog = createStructuredLogger('runtime.input_queue');

export type RuntimeInputQueueDeps = {
  ensureRuntimeInfrastructure: (env: RuntimeReplica) => NonNullable<RuntimeReplica['infrastructure']>;
  requestRuntimeLoopWake: (env: RuntimeReplica) => void;
};

export type RuntimeInputQueueOptions = {
  /** Pre-fence work, including a deterministic continuation of that work. */
  acceptedBeforeQuiesce?: boolean;
  /**
   * Work this Runtime derives from already-accepted input: continuations,
   * local outputs, hook pings, retries. Peers can fill the mempool, so this
   * work never shares their ingress budget; frame caps drain the excess.
   */
  localContinuation?: boolean;
};

export const requestRuntimeLoopWake = (env: RuntimeReplica): void => {
  const state = ensureRuntimeInfrastructure(env);
  if (state.halted) return;
  const wakeLoop = state.wakeLoop;
  if (wakeLoop) {
    state.wakeLoop = null;
    wakeLoop();
    return;
  }
  state.wakeRequested = true;
};

const shouldLogRuntimeInputDebug = (): boolean => {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return env?.['XLN_RUNTIME_INPUT_DEBUG'] === '1';
};

export const requireRuntimeMempool = (env: RuntimeReplica): RuntimeInput => {
  if (!env.runtimeMempool) throw new Error('RUNTIME_MEMPOOL_MISSING');
  return env.runtimeMempool;
};

// Live ingress without a caller timestamp uses receiver-local wall clock
// (monotone with env.state.timestamp) so an idle hub does not evaluate
// fresh peer proposals against a stale >30s frame clock, while peers still
// cannot advance receiver time beyond local wall clock + drift.
const normalizeIngressTimestamp = (env: RuntimeReplica, explicitTimestamp?: number): number => {
  const logicalNow = env.state.timestamp ?? 0;
  if (typeof explicitTimestamp === 'number' && Number.isFinite(explicitTimestamp) && explicitTimestamp > 0) {
    const sanitizedTimestamp = Math.floor(explicitTimestamp);
    if (env.scenarioMode) return sanitizedTimestamp;
    const maxAcceptedTimestamp = Math.max(logicalNow, getWallClockMs() + TIMING.TIMESTAMP_DRIFT_MS);
    return Math.max(logicalNow, Math.min(sanitizedTimestamp, maxAcceptedTimestamp));
  }
  if (env.scenarioMode) return logicalNow;
  return Math.max(logicalNow, getWallClockMs());
};

/** Backpressure, not corruption: the caller may retry once frames drain the mempool. */
class RuntimeMempoolCapacityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RuntimeMempoolCapacityError';
  }
}

export const isRuntimeMempoolCapacityError = (error: unknown): boolean => {
  for (let current = error, depth = 0; current !== undefined && depth < 8; depth += 1) {
    if (current instanceof RuntimeMempoolCapacityError) return true;
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
};

export const assertRuntimeMempoolCapacity = (
  mempool: RuntimeInput,
  incoming: {
    runtimeTxs: number;
    entityInputs: number;
    jInputs: number;
  },
): void => {
  const next = {
    runtimeTxs: mempool.runtimeTxs.length + incoming.runtimeTxs,
    entityInputs: mempool.entityInputs.length + incoming.entityInputs,
    jInputs: (mempool.jInputs?.length ?? 0) + incoming.jInputs,
  };
  const total = next.runtimeTxs + next.entityInputs + next.jInputs;
  const limits = [
    ['runtimeTxs', next.runtimeTxs, LIMITS.MAX_RUNTIME_MEMPOOL_RUNTIME_TXS],
    ['entityInputs', next.entityInputs, LIMITS.MAX_RUNTIME_MEMPOOL_ENTITY_INPUTS],
    ['jInputs', next.jInputs, LIMITS.MAX_RUNTIME_MEMPOOL_J_INPUTS],
    ['total', total, LIMITS.MAX_RUNTIME_MEMPOOL_TOTAL_ITEMS],
  ] as const;
  const exceeded = limits.find(([, count, limit]) => count > limit);
  if (exceeded) {
    throw new RuntimeMempoolCapacityError(
      `RUNTIME_MEMPOOL_CAPACITY_EXCEEDED:${exceeded[0]}:${exceeded[1]}:${exceeded[2]}`,
    );
  }
};

const peerInputSizes = new WeakMap<EntityInput, number>();

/**
 * Work of this Runtime has no `from` and costs no peer budget. A copy that a frame deferred is measured again, with
 * the encoder that takes every value the network intake accepts, an explicit `undefined` too.
 */
const peerInputSize = (input: EntityInput & { from?: string }): number => {
  if (input.from === undefined) return 0;
  const known = peerInputSizes.get(input);
  if (known !== undefined) return known;
  const size = encodeBinaryPayload(input).byteLength;
  peerInputSizes.set(input, size);
  return size;
};

const sumPeerInputSizes = (inputs: readonly EntityInput[]): number =>
  inputs.reduce((sum, input) => sum + peerInputSize(input), 0);

/** The size of a received message is shared equally among its inputs. */
export const setPeerInputSizes = (inputs: readonly EntityInput[], wireBytes: number | undefined): void => {
  if (wireBytes !== undefined) for (const input of inputs) peerInputSizes.set(input, Math.ceil(wireBytes / inputs.length));
};

/**
 * The limit for bytes follows the one for counts: input that can run is refused only for what runs, so a silent
 * network never blocks an open one; input that must wait is refused for all. Both together stay under twice the limit.
 */
export const assertPeerInputBytes = (
  env: RuntimeReplica,
  open: readonly EntityInput[],
  waiting: readonly EntityInput[],
): void => {
  const { peerInputBytes: running = 0, heldPeerInputBytes: held = 0 } = ensureRuntimeInfrastructure(env);
  for (const [charged, incoming] of [
    [running, sumPeerInputSizes(open)],
    [running + held, sumPeerInputSizes(waiting)],
  ] as const) {
    if (charged > 0 && incoming > 0 && charged + incoming > LIMITS.MAX_RUNTIME_MEMPOOL_PEER_BYTES) {
      throw new RuntimeMempoolCapacityError(
        `RUNTIME_MEMPOOL_CAPACITY_EXCEEDED:peerBytes:${charged + incoming}:${LIMITS.MAX_RUNTIME_MEMPOOL_PEER_BYTES}`,
      );
    }
  }
};

/** Queued bytes stay charged until the frame that runs them ends, so a slow frame cannot hide what it holds. */
export const chargeQueuedPeerInputs = (env: RuntimeReplica, inputs: readonly EntityInput[]): void => {
  const infrastructure = ensureRuntimeInfrastructure(env);
  infrastructure.peerInputBytes = (infrastructure.peerInputBytes ?? 0) + sumPeerInputSizes(inputs);
};

/** Held bytes leave this charge when their network opens and the queue takes them. */
export const chargeHeldPeerInputs = (env: RuntimeReplica, inputs: readonly EntityInput[], sign: 1 | -1): void => {
  const infrastructure = ensureRuntimeInfrastructure(env);
  infrastructure.heldPeerInputBytes = (infrastructure.heldPeerInputBytes ?? 0) + sign * sumPeerInputSizes(inputs);
};

/** A frame ended: of the queued bytes only what still waits in the queue stays charged. */
export const settlePeerInputBytes = (env: RuntimeReplica): void => {
  if (!env.infrastructure?.peerInputBytes) return;
  env.infrastructure.peerInputBytes = sumPeerInputSizes(requireRuntimeMempool(env).entityInputs);
};

/**
 * Normalize all runtime ingress into one mutable mempool object. This is still
 * pre-consensus: queued inputs are observable work, not committed state.
 */
export const enqueueRuntimeInputsWithDeps = (
  env: RuntimeReplica,
  deps: RuntimeInputQueueDeps,
  inputs?: EntityInput[],
  runtimeTxs?: RuntimeTx[],
  jInputs?: JInput[],
  explicitTimestamp?: number,
  options: RuntimeInputQueueOptions = {},
): void => {
  const perfStartedUs = nowMicros();
  try {
  const mempool = requireRuntimeMempool(env);
  const state = deps.ensureRuntimeInfrastructure(env);
  const hasIncomingWork = Boolean(
    inputs?.length || runtimeTxs?.length || jInputs?.length,
  );
  if (
    hasIncomingWork &&
    state.persistenceQuiescing &&
    options.acceptedBeforeQuiesce !== true
  ) {
    const runtimeTxTypes = (runtimeTxs ?? []).map((tx) => tx.type).join(',') || 'none';
    throw new Error(
      `RUNTIME_INPUT_INGRESS_AFTER_PERSISTENCE_PAUSE:` +
      `runtime=${String(env.runtimeId || '<unknown>')}:runtimeTxs=${runtimeTxTypes}:` +
      `entityInputs=${inputs?.length ?? 0}:jInputs=${jInputs?.length ?? 0}`,
    );
  }
  if (options.localContinuation !== true) {
    assertRuntimeMempoolCapacity(mempool, {
      runtimeTxs: runtimeTxs?.length ?? 0,
      entityInputs: inputs?.length ?? 0,
      jInputs: jInputs?.length ?? 0,
    });
  }
  const normalizedTimestamp = normalizeIngressTimestamp(env, explicitTimestamp);
  if (runtimeTxs && runtimeTxs.length > 0) {
    mempool.runtimeTxs.push(...runtimeTxs);
  }
  if (inputs && inputs.length > 0) {
    // queuedAt is the latest ingress timestamp and may use the scenario clock.
    // Only a newly opened FIFO starts a new wallet batching window.
    const clock = state.offerBatchClock;
    if (clock) {
      if (mempool.entityInputs.length === 0) {
        clock.firstEnqueuedAtMs = getPerfMs();
        clock.admitted = 0;
      }
      clock.admitted += inputs.length;
    }
    mempool.entityInputs.push(...inputs);
    primeEntityInputsAtIngress(env, inputs);
  }
  if (jInputs && jInputs.length > 0) {
    mempool.jInputs = [...(mempool.jInputs ?? []), ...jInputs];
  }
  if (shouldLogRuntimeInputDebug()) {
    const interestingEntityInputs = (inputs || [])
      .map((input) => ({
        entityId: String(input.entityId || ''),
        signerId: String(input.signerId || ''),
        txTypes: Array.isArray(input.entityTxs) ? input.entityTxs.map((tx) => String(tx?.type || '')) : [],
      }))
      .filter((input) => input.txTypes.some((type) => type.startsWith('j_') || type.startsWith('dispute')));
    if (interestingEntityInputs.length > 0) {
      runtimeInputQueueLog.info('interesting_entity_inputs', {
        runtimeId: env.runtimeId,
        queuedAt: mempool.queuedAt,
        totalEntityInputs: mempool.entityInputs.length,
        totalRuntimeTxs: mempool.runtimeTxs.length,
        inputs: interestingEntityInputs,
      });
    }
  }
  if (inputs?.length || runtimeTxs?.length || jInputs?.length) {
    const targetQueuedAt = normalizedTimestamp;
    mempool.queuedAt =
      mempool.queuedAt === undefined
        ? targetQueuedAt
        : Math.max(mempool.queuedAt, targetQueuedAt);
    deps.requestRuntimeLoopWake(env);
  }
  } finally {
    recordPerfUs('ingress', nowMicros() - perfStartedUs);
  }
};

export const enqueueRuntimeInput = (env: RuntimeReplica, runtimeInput: RuntimeInput): void => {
  const ingressTimestamp = env.scenarioMode
    ? (runtimeInput.timestamp ?? env.state.timestamp ?? 0)
    : (runtimeInput.timestamp ?? getWallClockMs());
  enqueueRuntimeInputsWithDeps(
    env,
    { ensureRuntimeInfrastructure, requestRuntimeLoopWake },
    runtimeInput.entityInputs,
    runtimeInput.runtimeTxs,
    runtimeInput.jInputs,
    ingressTimestamp,
  );
};

const defaultInputQueueDeps: RuntimeInputQueueDeps = {
  ensureRuntimeInfrastructure,
  requestRuntimeLoopWake,
};

export const enqueueRuntimeInputs = (
  env: RuntimeReplica,
  inputs?: EntityInput[],
  runtimeTxs?: RuntimeTx[],
  jInputs?: JInput[],
  explicitTimestamp?: number,
  options: RuntimeInputQueueOptions = {},
): void => {
  enqueueRuntimeInputsWithDeps(
    env,
    defaultInputQueueDeps,
    inputs,
    runtimeTxs,
    jInputs,
    explicitTimestamp,
    options,
  );
};

export const enqueueRuntimeContinuation = (
  env: RuntimeReplica,
  inputs?: EntityInput[],
  runtimeTxs?: RuntimeTx[],
  jInputs?: JInput[],
  explicitTimestamp?: number,
): void => enqueueRuntimeInputs(env, inputs, runtimeTxs, jInputs, explicitTimestamp, {
  acceptedBeforeQuiesce: true,
  localContinuation: true,
});
