import { hasVerifiedEntityCommitPrecertificate } from '../../../entity/consensus/commit/precheck';
import {
  prioritizeEntityConsensusInputs,
} from '../../../entity/consensus';
import {
  causalTraceContainsWork,
  summarizeRuntimeAccountCausality,
} from '../../observability/account-causal-trace';
import type { RuntimeReplica, RuntimeInput } from '../../types';
import { applyEntityHeightDurabilityBarrier } from '../../mempool/entity-height-barrier';
import { runtimeJInputFramePrefixLength } from '../../mempool/input-validation';
import {
  applyEntityInputFrameCap,
  applyEntityTxFrameCap,
  prioritizeJEventFrame,
} from '../../mempool/work';
import { attachCarriedJScanTips } from '../../mempool/j-scan-carry';
import { isPurgedObserveJRangeRuntimeTx } from '../../../jurisdiction/adapter/events/history-rewind';
import { LIMITS } from '../../../config/constants';
import type { FrameExecutionState } from '../intake/execution-state';
import {
  ACCOUNT_CAUSAL_TRACE,
  countEntityInputTxKinds,
  type RuntimeProcessProfile,
} from '../process-profile';

export type RuntimeFramePreparationDeps = {
  prioritizeJEventFrame?(input: RuntimeInput, mempool: RuntimeInput, timestamp: number): boolean;
  applyEntityTxFrameCap?(input: RuntimeInput, mempool: RuntimeInput, limit: number, timestamp: number): boolean;
  applyEntityInputFrameCap?(input: RuntimeInput, mempool: RuntimeInput, limit: number, timestamp: number): boolean;
};

const applyJInputFrameCap = (input: RuntimeInput, mempool: RuntimeInput, timestamp: number): void => {
  const jInputs = input.jInputs ?? [];
  const selected = runtimeJInputFramePrefixLength(jInputs);
  if (selected >= jInputs.length) return;
  input.jInputs = jInputs.slice(0, selected);
  mempool.jInputs = [...jInputs.slice(selected), ...(mempool.jInputs ?? [])];
  mempool.queuedAt ??= timestamp;
};

const countEntityTxs = (input: RuntimeInput): number =>
  input.entityInputs.reduce((sum, entityInput) => sum + (entityInput.entityTxs?.length ?? 0), 0);

const drainSelectedOccurrences = <T>(
  queued: readonly T[],
  selectedItems: readonly T[],
  dropExtra?: (item: T) => boolean,
): T[] => {
  const selected = new Map<T, number>();
  for (const item of selectedItems) selected.set(item, (selected.get(item) ?? 0) + 1);
  return queued.filter(item => {
    const count = selected.get(item) ?? 0;
    if (count > 0) {
      selected.set(item, count - 1);
      return false;
    }
    return dropExtra ? !dropExtra(item) : true;
  });
};

export const prepareRuntimeFrameInput = async (
  env: RuntimeReplica,
  state: NonNullable<RuntimeReplica['infrastructure']>,
  input: RuntimeInput,
  mempool: RuntimeInput,
  queuedAt: number | undefined,
  frame: FrameExecutionState,
  profile: RuntimeProcessProfile,
  deps: RuntimeFramePreparationDeps = {},
): Promise<{ hasInput: boolean; jEventPrioritized: boolean }> => {
  const rawSelectedRuntimeTxs = input.runtimeTxs;
  if (input.runtimeTxs.some(isPurgedObserveJRangeRuntimeTx)) {
    input.runtimeTxs = input.runtimeTxs.filter(tx => !isPurgedObserveJRangeRuntimeTx(tx));
  }
  profile.metrics.runtimeTxs = input.runtimeTxs.length;
  profile.metrics.entityInputs = input.entityInputs.length;
  profile.metrics.entityTxs = countEntityTxs(input);
  profile.metrics.jInputs = input.jInputs?.length ?? 0;
  const isSoloCheckpointBarrier =
    input.runtimeTxs.length === 1 &&
    input.runtimeTxs[0]?.type === 'checkpointBarrier' &&
    input.entityInputs.length === 0 &&
    (input.jInputs?.length ?? 0) === 0;
  // Drain exactly the occurrences selected into this frame by identity so
  // concurrent mid-mempool arrivals or reused barriers stay intact, while
  // purged observeJRange entries are always evicted so barriers cannot spin.
  mempool.runtimeTxs = drainSelectedOccurrences(
    mempool.runtimeTxs,
    rawSelectedRuntimeTxs,
    isPurgedObserveJRangeRuntimeTx,
  );
  if (!isSoloCheckpointBarrier) {
    mempool.entityInputs = drainSelectedOccurrences(mempool.entityInputs, input.entityInputs);
    if (mempool.jInputs) mempool.jInputs = drainSelectedOccurrences(mempool.jInputs, input.jInputs ?? []);
  }
  if (
    mempool.runtimeTxs.length === 0 &&
    mempool.entityInputs.length === 0 &&
    (mempool.jInputs?.length ?? 0) === 0
  ) {
    mempool.queuedAt = undefined;
  }
  frame.inputDrained = true;

  const timestamp = queuedAt ?? env.state.timestamp ?? 0;
  const jEventPrioritized = (deps.prioritizeJEventFrame ?? prioritizeJEventFrame)(input, mempool, timestamp);
  input.entityInputs = prioritizeEntityConsensusInputs(input.entityInputs, entityInput =>
    hasVerifiedEntityCommitPrecertificate(env, entityInput));
  applyEntityHeightDurabilityBarrier(env, input, mempool, timestamp);
  (deps.applyEntityTxFrameCap ?? applyEntityTxFrameCap)(input, mempool, state.maxEntityTxsPerFrame ?? 0, timestamp);
  // Wakes and requeued deferred work join the detached mempool outside
  // admission, so even an uncapped Runtime bounds the frame by the per-input
  // limit; the remainder waits for the next frame.
  (deps.applyEntityInputFrameCap ?? applyEntityInputFrameCap)(
    input,
    mempool,
    Math.min(state.maxEntityInputsPerFrame || LIMITS.MAX_RUNTIME_INPUT_ENTITY_INPUTS, LIMITS.MAX_RUNTIME_INPUT_ENTITY_INPUTS),
    timestamp,
  );
  applyJInputFrameCap(input, mempool, timestamp);
  if (!attachCarriedJScanTips(env, input)) {
    // Runtime commands precede Entity work. A full accepted command batch must
    // drain first; never execute a payment against the stale J head, overflow
    // the WAL limit, or move a later Entity input ahead of the blocked prefix.
    mempool.entityInputs = [...input.entityInputs, ...mempool.entityInputs];
    mempool.queuedAt ??= timestamp;
    input.entityInputs = [];
  }
  frame.inputForRequeue = input;

  if (ACCOUNT_CAUSAL_TRACE) {
    const ingress = summarizeRuntimeAccountCausality(input.entityInputs);
    if (causalTraceContainsWork(ingress)) profile.metrics.accountCausality = { ingress, egress: [] };
  }
  profile.metrics.runtimeTxs = input.runtimeTxs.length;
  profile.metrics.entityInputs = input.entityInputs.length;
  profile.metrics.entityTxs = countEntityTxs(input);
  state.inFlightEntityInputs = input.entityInputs.length;
  const kinds = countEntityInputTxKinds(input.entityInputs);
  profile.metrics.txKinds = kinds.txKinds;
  profile.metrics.senders = kinds.senders;
  profile.mark('mempoolFrame');
  return {
    hasInput:
      input.runtimeTxs.length > 0 ||
      input.entityInputs.length > 0 ||
      (input.jInputs?.length ?? 0) > 0,
    jEventPrioritized,
  };
};
