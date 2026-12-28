import type { RuntimeReplica } from '../../types';
import { inferRuntimeLifecyclePhase } from '../../replica/lifecycle';
import { ensureRuntimeInfrastructure } from '../../envelope/replica-envelope';
import { nodeProcess } from '../../../support/process/runtime-process';

type RuntimeLifecycleState = NonNullable<RuntimeReplica['infrastructure']>;

/**
 * Only a live writer can clear a read fence. Capture the status when the
 * read fails so an adapter never polls a halted Runtime for publication.
 */
export class RuntimeCommittedStateUnavailableError extends Error {
  readonly code = 'RUNTIME_COMMITTED_STATE_UNAVAILABLE_RELOAD_REQUIRED';
  readonly retryable: boolean;

  constructor(state: RuntimeLifecycleState) {
    super('RUNTIME_COMMITTED_STATE_UNAVAILABLE_RELOAD_REQUIRED');
    this.retryable =
      state.operatorStatus !== 'HALTED_REQUIRES_OPERATOR' && inferRuntimeLifecyclePhase(state) !== 'halted';
    this.name = 'RuntimeCommittedStateUnavailableError';
  }
}

export const assertRuntimeWriterAcceptingIngress = (state: RuntimeLifecycleState): void => {
  if (inferRuntimeLifecyclePhase(state) === 'halted') {
    throw new Error('RUNTIME_PROCESS_HALTED');
  }
};

const waitForCommittedReaders = async (
  state: RuntimeLifecycleState,
): Promise<void> => {
  while ((state.activeCommittedReaders ?? 0) > 0) {
    const drained = state.committedReadersDrained;
    if (!drained) throw new Error('RUNTIME_READ_BARRIER_PROMISE_MISSING');
    await drained;
  }
};

// Reserve synchronously, including behind a turn whose release is already
// scheduled. No later writer can win a wake-up race with a waiting reader.
const reserveTurn = (state: RuntimeLifecycleState) => {
  const previous = state.frameAccessTail ?? state.processingPromise;
  let resolve!: () => void;
  const turn = new Promise<void>(done => {
    resolve = done;
  });
  state.frameAccessTail = turn;
  const advance = () => {
    if (state.frameAccessTail === turn) state.frameAccessTail = null;
    resolve();
  };
  return { previous, turn, advance };
};

/** A writer behind a reader has already been admitted to the queue but does not own the frame yet. */
export const pendingRuntimeFrame = (state: RuntimeReplica['infrastructure']): Promise<void> | null | undefined =>
  state?.processingPromise ?? state?.frameAccessTail;

/** Readers can share the same committed view once all earlier writers have finished. */
export const acquireRuntimeCommittedRead = async (
  env: RuntimeReplica,
): Promise<() => void> => {
  const state = ensureRuntimeInfrastructure(env);
  if (!state.frameAccessTail && !state.processingPromise) return enterRead(state);
  const { previous, advance } = reserveTurn(state);
  try {
    await previous;
    return enterRead(state);
  } finally {
    advance();
  }
};

const enterRead = (state: RuntimeLifecycleState): (() => void) => {
  if (state.stateMutationInFlight) throw new RuntimeCommittedStateUnavailableError(state);
  state.activeCommittedReaders = (state.activeCommittedReaders ?? 0) + 1;
  if (state.activeCommittedReaders === 1) {
    let resolve!: () => void;
    state.committedReadersDrained = new Promise<void>(done => {
      resolve = done;
    });
    state.resolveCommittedReadersDrained = resolve;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.activeCommittedReaders = Math.max(
      0,
      (state.activeCommittedReaders ?? 1) - 1,
    );
    if (state.activeCommittedReaders !== 0) return;
    state.resolveCommittedReadersDrained?.();
    state.committedReadersDrained = null;
    state.resolveCommittedReadersDrained = null;
  };
};

type CommittedReadScope = {
  run<T>(env: RuntimeReplica, read: () => T): T;
  getStore(): RuntimeReplica | undefined;
};

// Server only, loaded without a static import: the browser bundle has no async
// context and serves no nested HTTP reads.
const committedReadScope: CommittedReadScope | undefined = (() => {
  const getBuiltinModule = (nodeProcess as { getBuiltinModule?: (id: string) => unknown } | undefined)
    ?.getBuiltinModule;
  const hooks = getBuiltinModule?.('node:async_hooks') as
    | { AsyncLocalStorage?: new () => CommittedReadScope }
    | undefined;
  return hooks?.AsyncLocalStorage ? new hooks.AsyncLocalStorage() : undefined;
})();

/**
 * Run an external read while the Runtime's published State is durable.
 *
 * Callers that return references into Runtime State must keep the lease until
 * those references have been projected into an owned response. A lease must
 * never escape through the returned value.
 */
export const withRuntimeCommittedRead = async <T>(
  env: RuntimeReplica,
  read: () => T | Promise<T>,
): Promise<T> => {
  // A read nested inside a lease this async task already holds reuses it.
  // Acquiring again waited behind any writer queued since the outer read
  // began, while that writer waited for the outer read: a permanent deadlock
  // (GET /api/health nested three leases).
  if (committedReadScope?.getStore() === env) return await read();
  const release = await acquireRuntimeCommittedRead(env);
  try {
    return committedReadScope
      ? await committedReadScope.run(env, read)
      : await read();
  } finally {
    release();
  }
};

/**
 * Serializes Runtime frame construction around one process-local writer.
 * Rechecking halt after the wait is essential: the preceding writer may have
 * discovered an ambiguous WAL outcome while this caller was queued.
 */
export const acquireRuntimeFrameWriter = async (
  state: RuntimeLifecycleState,
): Promise<() => void> => {
  assertRuntimeWriterAcceptingIngress(state);
  const { previous, turn, advance } = reserveTurn(state);
  state.queuedFrameWriters = (state.queuedFrameWriters ?? 0) + 1;
  state.frameWriterTicket = (state.frameWriterTicket ?? 0) + 1;
  const finish = () => {
    state.completedFrameWriters = (state.completedFrameWriters ?? 0) + 1;
    advance();
  };
  try {
    if (previous) await previous;
    if (state.activeCommittedReaders) await waitForCommittedReaders(state);
    assertRuntimeWriterAcceptingIngress(state);
    state.processingPromise = turn;
    return () => {
      if (state.processingPromise !== turn) return;
      state.processingPromise = null;
      finish();
    };
  } catch (error) {
    finish();
    throw error;
  } finally {
    state.queuedFrameWriters--;
  }
};
