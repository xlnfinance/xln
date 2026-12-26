/**
 * Owns Runtime input admission, deterministic queue order, and bounded batching.
 * Key entrypoints: enqueue and drain validated work for the single-writer loop.
 * Human-audit importance: 96/100 — queue drift changes replayed transaction order.
 */
import { primeEntityInputsAtIngress } from '../admit/ingress-priming';
import { LIMITS, TIMING } from '../../config/constants';
import type { EntityInput } from '../../entity/types';
import type { RoutedEntityInput, RuntimeReplica, RuntimeInput, RuntimeTx } from '../types';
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

/**
 * The size of a received message is shared equally among its inputs. An input that came without its wire size is
 * measured, with the encoder that takes every value the network intake accepts, an explicit `undefined` too.
 */
export const peerInputShare = (inputs: readonly EntityInput[], wireBytes?: number): number =>
  Math.ceil((wireBytes ?? encodeBinaryPayload(inputs).byteLength) / inputs.length);

/**
 * What an input carries. A frame copies, merges and splits the inputs that it defers, but it passes these objects on
 * as they are. So the size of an input lives on them, and a frame end measures nothing that it already knows.
 */
const peerInputParts = (input: RoutedEntityInput): object[] => {
  const { entityTxs = [], sourceRuntimeFrame, atomicCrossJurisdictionPair: _pair, ...evidence } = input;
  const parts = [...entityTxs, ...Object.values(evidence).filter(value => typeof value === 'object' && value !== null)];
  return parts.length > 0 ? parts : [sourceRuntimeFrame ?? input];
};

/**
 * The limit for bytes follows the one for counts: input that can run is refused only for what runs, so a silent
 * network never blocks an open one; input that must wait is refused for all. Both together stay under twice the limit.
 */
export const assertPeerInputBytes = (env: RuntimeReplica, openBytes: number, waitingBytes: number): void => {
  const { peerInputBytes: running = 0, heldPeerInputBytes: held = 0 } = ensureRuntimeInfrastructure(env);
  for (const [charged, incoming] of [[running, openBytes], [running + held, waitingBytes]] as const) {
    if (charged > 0 && incoming > 0 && charged + incoming > LIMITS.MAX_RUNTIME_MEMPOOL_PEER_BYTES) {
      throw new RuntimeMempoolCapacityError(
        `RUNTIME_MEMPOOL_CAPACITY_EXCEEDED:peerBytes:${charged + incoming}:${LIMITS.MAX_RUNTIME_MEMPOOL_PEER_BYTES}`,
      );
    }
  }
  if (running > 0 && openBytes > 0 && waitingBytes > 0 && running + openBytes + waitingBytes > LIMITS.MAX_RUNTIME_MEMPOOL_PEER_BYTES) {
    throw new RuntimeMempoolCapacityError(
      `RUNTIME_MEMPOOL_CAPACITY_EXCEEDED:peerBytes:${running + openBytes + waitingBytes}:${LIMITS.MAX_RUNTIME_MEMPOOL_PEER_BYTES}`,
    );
  }
};

/** Queued bytes stay charged until the frame that runs them ends, so a slow frame cannot hide what it holds. */
export const chargeQueuedPeerInputs = (env: RuntimeReplica, inputs: readonly RoutedEntityInput[], share: number): void => {
  const infrastructure = ensureRuntimeInfrastructure(env);
  const sizes = infrastructure.queuedPeerInputSizes ??= new Map();
  for (const input of inputs) {
    const parts = peerInputParts(input);
    for (const part of parts) sizes.set(part, share / parts.length);
  }
  infrastructure.peerInputBytes = (infrastructure.peerInputBytes ?? 0) + share * inputs.length;
};

/** A frame ended: only what still waits in the queue stays charged. Work of this Runtime has no `from` and is free. */
export const settlePeerInputBytes = (env: RuntimeReplica): void => {
  const infrastructure = env.infrastructure;
  const known = infrastructure?.queuedPeerInputSizes;
  if (!infrastructure || !known?.size) return;
  const inputs: readonly RoutedEntityInput[] = requireRuntimeMempool(env).entityInputs;
  const waiting = new Map<object, number>();
  let bytes = 0;
  try {
    for (const input of inputs) {
      if (input.from === undefined) continue;
      for (const part of peerInputParts(input)) {
        // A part that a frame had to rebuild is measured once.
        const size = known.get(part) ?? encodeBinaryPayload(part, { omitSymbolKeys: true }).byteLength;
        waiting.set(part, size);
        bytes += size;
      }
    }
    infrastructure.queuedPeerInputSizes = waiting;
    infrastructure.peerInputBytes = Math.ceil(bytes);
  } catch {
    // Re-measure safely from remaining entries with known sizes so a rebuilt
    // payload containing non-serializable symbols cannot mask a frame result or
    // permanently latch peerInputBytes pressure.
    let retainedBytes = 0;
    const retained = new Map<object, number>();
    for (const input of inputs) {
      if (input.from === undefined) continue;
      for (const part of peerInputParts(input)) {
        const size = known.get(part);
        if (size !== undefined) {
          retained.set(part, size);
          retainedBytes += size;
        }
      }
    }
    infrastructure.queuedPeerInputSizes = retained;
    infrastructure.peerInputBytes = Math.ceil(retainedBytes);
  }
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
