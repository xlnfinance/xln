import { hasVerifiedEntityCommitPrecertificate } from '../../../entity/consensus/commit/precheck';
import { mergeEntityInputs } from '../../../entity/consensus';
import { retireAppliedLocalOutputs } from '../../delivery/local-outbox';
import { cumulativeMarksToPhases } from '../../../support/performance/profile';
import { createStructuredLogger } from '../../../support/logger';
import type { RuntimeReplica, RoutedEntityInput, RuntimeInput, RuntimeTx } from '../../types';
import type { JInput } from '../../../jurisdiction/machine/input';
import { DEBUG } from '../../../support/debug-flags';
import { getPerfMs } from '../../../support/time';
import { attachEventEmitters } from '../../observability/env-events';
import { applyMergedEntityInputs } from '../../mempool/entity-inputs';
import type { RuntimeEntityRoutingDeps } from '../../delivery/topology/entity-routing';
import { applyRuntimeTx } from '../../tx/tx-handlers';
import {
  atomicCrossJPairIndexesThatDidNotCommit,
  admitAtomicCrossJAccountInputs,
  markPotentialAtomicCrossJInputPairs,
} from '../cross-j/atomic-admission';
import {
  markCommittedAtomicCrossJAckOutputs,
  recordRejectedAtomicCrossJInputs,
  summarizeAtomicCrossJAccountInput,
} from '../cross-j/evidence';
import { validateRuntimeInputIngress, type RuntimeInputAdmissionDeps } from './admission';
import type { RuntimeInputLimitOptions } from '../../mempool/input-validation';
import type { RejectedEntityIngressEvidence } from './discard';
import { advanceAppliedRuntimeFrame, buildAppliedRuntimeInput } from './finalize';
import { safeStringify } from '../../../protocol/serialization';
import { canonicalConsensusValuesEqual } from '../../../protocol/serialization/binary-codec';
import { nodeProcess } from '../../../support/process/runtime-process';
import type { EntityInfraContext } from '../../../types/entity/infra-context';

const runtimeLog = createStructuredLogger('runtime');
const APPLY_PROFILE_ENABLED = nodeProcess?.env?.['XLN_RUNTIME_APPLY_PROFILE'] === '1';
const APPLY_SLOW_MS = Math.max(0, Number(nodeProcess?.env?.['XLN_RUNTIME_APPLY_SLOW_MS'] || '500'));

export type RuntimeInputReducerDeps = RuntimeInputAdmissionDeps & {
  assertApplyAllowed(env: RuntimeReplica): void;
  isReplay(env: RuntimeReplica): boolean;
  getRoutingDeps(): RuntimeEntityRoutingDeps;
  installAccountWorkerAuthority(env: RuntimeReplica): void;
};

type AppliedRuntimeInput = {
  entityContexts: Map<string, EntityInfraContext>;
  entityOutbox: RoutedEntityInput[];
  mergedInputs: RoutedEntityInput[];
  jOutbox: JInput[];
  appliedRuntimeInput: RuntimeInput;
  /**
   * Typed rejections this transition decided and already dropped per tx. The
   * transition never reads the reject policy for them: the Runtime loop
   * applies fail-fast or log-and-drop once, after the frame has settled
   * (`core/runtime/frame/process.ts`). Replay reports none — a committed WAL
   * frame re-derives the identical evictions in every environment, so no
   * policy read may reach it.
   */
  rejectedIngress: readonly RejectedEntityIngressEvidence[];
  /** Inputs this frame did not attempt; the frame owner requeues them first. */
  deferredEntityInputs: readonly RoutedEntityInput[];
};

export type RuntimeInputReducer = {
  (env: RuntimeReplica, runtimeInput: RuntimeInput): Promise<AppliedRuntimeInput>;
  validate(env: RuntimeReplica, runtimeInput: RuntimeInput, options?: RuntimeInputLimitOptions): void;
};

type ApplyProfiler = {
  mark(label: string): void;
  finish(env: RuntimeReplica, result: AppliedRuntimeInput, runtimeTxs: RuntimeTx[]): void;
};

const markRuntimeApplyPhase = (env: RuntimeReplica, phase: string): void => {
  if (env.infrastructure) env.infrastructure.runtimeFramePhase = phase;
};

const createApplyProfiler = (): ApplyProfiler => {
  const start = getPerfMs();
  const marks: Record<string, number> = {};
  return {
    mark: label => {
      marks[label] = Math.round(getPerfMs() - start);
    },
    finish: (env, result, runtimeTxs) => {
      const elapsedMs = Math.round(getPerfMs() - start);
      if (APPLY_PROFILE_ENABLED || elapsedMs >= APPLY_SLOW_MS) {
        runtimeLog.info('apply.profile', {
          height: env.state.height,
          elapsedMs,
          runtimeTxs: runtimeTxs.length,
          entityInputs: result.appliedRuntimeInput.entityInputs.length,
          entityTxs: result.appliedRuntimeInput.entityInputs.reduce(
            (sum, input) => sum + (input.entityTxs?.length ?? 0),
            0,
          ),
          outputs: result.entityOutbox.length,
          jOutputs: result.jOutbox.length,
          phases: cumulativeMarksToPhases(marks, elapsedMs),
        });
      }
      if (DEBUG) runtimeLog.debug('tick.completed', { height: env.state.height - 1, elapsedMs });
    },
  };
};

const applyRuntimeTransactions = async (
  env: RuntimeReplica,
  runtimeTxs: RuntimeTx[],
  isReplay: boolean,
): Promise<JInput[]> => {
  const jOutbox: JInput[] = [];
  for (const runtimeTx of runtimeTxs) {
    markRuntimeApplyPhase(env, `apply.runtime-tx:${runtimeTx.type}`);
    jOutbox.push(...(await applyRuntimeTx(env, runtimeTx, { isReplay })));
  }
  return jOutbox;
};

const logAtomicCrossJCommit = (
  prepared: Awaited<ReturnType<typeof admitAtomicCrossJAccountInputs>>,
  batch: Awaited<ReturnType<typeof applyMergedEntityInputs>>,
): void => {
  if (prepared.pairs.length === 0) return;
  runtimeLog.info('crossj.atomic_pair_commit', {
    pairCount: prepared.pairs.length,
    outcomeCount: batch.inputOutcomes.length,
    outcomes: batch.inputOutcomes.slice(0, 8).map(({ outcome }, inputIndex) => ({
      inputIndex,
      entityId: prepared.inputs[inputIndex]?.entityId ?? 'missing',
      kind: outcome.kind,
    })),
    outputCount: batch.entityOutbox.length,
    outputSummary: safeStringify(
      batch.entityOutbox.slice(0, 8).map((output, outputIndex) => ({
        outputIndex,
        ...summarizeAtomicCrossJAccountInput(output, outputIndex),
      })),
    ),
  });
};

type PreparedRuntimeIngress = ReturnType<typeof validateRuntimeInputIngress>;
type AppliedEntityBatch = Awaited<ReturnType<typeof applyMergedEntityInputs>>;
type PreparedAtomicCrossJ = Awaited<ReturnType<typeof admitAtomicCrossJAccountInputs>>;

const applyRuntimeEntityBatch = async (
  env: RuntimeReplica,
  ingress: PreparedRuntimeIngress,
  mergedInputs: RoutedEntityInput[],
  journaledFailures: RuntimeInput['failedEntityProposals'],
  isReplay: boolean,
  deps: RuntimeInputReducerDeps,
  profile: ApplyProfiler,
): Promise<{ prepared: PreparedAtomicCrossJ; batch: AppliedEntityBatch }> => {
  markRuntimeApplyPhase(env, 'apply.runtime-txs');
  const runtimeJOutbox = await applyRuntimeTransactions(env, ingress.runtimeTxs, isReplay);
  profile.mark('runtimeTxs');

  const initialJOutbox = [...ingress.jOutbox, ...runtimeJOutbox];
  const routingDeps = deps.getRoutingDeps();
  markRuntimeApplyPhase(env, 'apply.atomic-admission');
  const prepared = admitAtomicCrossJAccountInputs(env, mergedInputs, isReplay);
  profile.mark('atomicCrossJAdmission');
  markRuntimeApplyPhase(env, 'apply.entity-inputs');
  const batch = await applyMergedEntityInputs(env, prepared.inputs, initialJOutbox, {
    isReplay,
    routingDeps,
    ...(isReplay && journaledFailures ? { journaledFailures } : {}),
  });
  const [rejection] = batch.rejectedAtomicPairs;
  if (rejection) {
    // entityIds are always a cross-J atomic pair's own two legs (see the
    // atomicCrossJurisdictionPair assertion in applyAtomicEntityInputPair) —
    // surfaced here so this incident is directly verifiable as scoped to
    // cross-jurisdiction swap entities, never a payment sender/receiver.
    const evidence = {
      rejectedInputIndexes: rejection.inputIndexes,
      rejectedEntityIds: rejection.entityIds,
      detail: rejection.detail,
    };
    if (rejection.code === 'CROSS_J_ACCOUNT_PAIR_HEIGHT_CONTESTED') {
      // Both sides proposed at once: no protocol fault.
      env.info('network', rejection.code, evidence);
    } else {
      env.warn('network', rejection.code, evidence);
      const pairScope = [...new Set(
        rejection.entityIds.map(entityId => entityId.trim().toLowerCase()).filter(Boolean),
      )].sort().join(':');
      recordRejectedAtomicCrossJInputs(env, rejection.code, rejection.detail, 'warning', pairScope);
    }
  }
  // A rejected or refused pair ends the frame, so no later pair was attempted either. A refused one has no outcome:
  // its halves come back alone in the next frame.
  const attempted = new Set(batch.inputOutcomes.map(({ inputIndex }) => inputIndex));
  const accepted = {
    ...prepared,
    pairs: prepared.pairs.filter(({ sourceInputIndex }) =>
      attempted.has(sourceInputIndex) && (!rejection || sourceInputIndex < rejection.inputIndexes[0])),
  };
  logAtomicCrossJCommit(accepted, batch);
  profile.mark('entityApply');
  return { prepared: accepted, batch };
};

const finalizeRuntimeInputApply = (
  env: RuntimeReplica,
  runtimeInput: RuntimeInput,
  ingress: PreparedRuntimeIngress,
  prepared: PreparedAtomicCrossJ,
  batch: AppliedEntityBatch,
  profile: ApplyProfiler,
  isReplay: boolean,
): AppliedRuntimeInput => {
  if (atomicCrossJPairIndexesThatDidNotCommit(prepared.pairs, batch.inputOutcomes).size) {
    throw new Error('RUNTIME_CROSS_J_ACCOUNT_PAIR_COMMIT_DIVERGED_FROM_ADMISSION');
  }
  markCommittedAtomicCrossJAckOutputs(batch.entityOutbox, prepared.pairs);
  advanceAppliedRuntimeFrame(
    env,
    ingress.runtimeTxs,
    batch.appliedEntityInputs,
    batch.entityFrameCommitted,
    batch.entityOutbox,
    batch.jOutbox,
    batch.queuedTxRefused,
  );
  profile.mark('finalize');
  const appliedRuntimeInput = buildAppliedRuntimeInput(
    runtimeInput, ingress.runtimeTxs, batch.appliedEntityInputs, batch.failedEntityProposals,
  );
  if (isReplay && !canonicalConsensusValuesEqual(
    appliedRuntimeInput.failedEntityProposals ?? [], runtimeInput.failedEntityProposals ?? [],
  )) throw new Error('RUNTIME_REPLAY_FAILED_PROPOSALS_MISMATCH');
  retireAppliedLocalOutputs(env, batch.appliedEntityInputs);
  return {
    // collectRuntimeEntityContext already snapshots each committed context.
    // Cloning the HTLC graph again every Runtime frame doubled Hub CPU and
    // re-introduced Bun repeated-ref aliasing of forward innerEnvelope.
    entityContexts: new Map(batch.entityContexts),
    entityOutbox: batch.entityOutbox,
    mergedInputs: batch.appliedEntityInputs,
    jOutbox: batch.jOutbox,
    appliedRuntimeInput,
    rejectedIngress: isReplay ? [] : batch.rejectedIngress,
    deferredEntityInputs: batch.deferredEntityInputs,
  };
};

const applyRuntimeInputPhases = async (
  env: RuntimeReplica,
  runtimeInput: RuntimeInput,
  deps: RuntimeInputReducerDeps,
  profile: ApplyProfiler,
  isReplay: boolean,
  ingress: PreparedRuntimeIngress,
): Promise<{ result: AppliedRuntimeInput; profiledRuntimeTxs: RuntimeTx[] }> => {
  // Install the TS executor before any frame input is applied.
  deps.installAccountWorkerAuthority(env);
  markRuntimeApplyPhase(env, 'apply.merge');
  const cohortIsolatedInputs = markPotentialAtomicCrossJInputPairs(ingress.entityInputs);
  const mergedInputs = mergeEntityInputs(cohortIsolatedInputs, input =>
    hasVerifiedEntityCommitPrecertificate(env, input),
  );
  profile.mark('validateMerge');
  const { prepared, batch } = await applyRuntimeEntityBatch(
    env, ingress, mergedInputs, runtimeInput.failedEntityProposals, isReplay, deps, profile,
  );
  const result = finalizeRuntimeInputApply(env, runtimeInput, ingress, prepared, batch, profile, isReplay);
  return { result, profiledRuntimeTxs: ingress.runtimeTxs };
};

export const createRuntimeInputReducer = (
  deps: RuntimeInputReducerDeps,
): RuntimeInputReducer => {
  let preparedIngress:
    | { env: RuntimeReplica; runtimeInput: RuntimeInput; prepared: PreparedRuntimeIngress }
    | null = null;

  const takePreparedIngress = (
    env: RuntimeReplica,
    runtimeInput: RuntimeInput,
    isReplay: boolean,
  ): PreparedRuntimeIngress => {
    const cached = preparedIngress;
    preparedIngress = null;
    if (cached && cached.env === env && cached.runtimeInput === runtimeInput) {
      return cached.prepared;
    }
    return validateRuntimeInputIngress(env, runtimeInput, isReplay, deps);
  };

  const reducer: RuntimeInputReducer = async (env, runtimeInput) => {
    deps.assertApplyAllowed(env);
    if (!env.emit) attachEventEmitters(env);
    const profile = createApplyProfiler();
    const isReplay = deps.isReplay(env);

    try {
      if (isReplay) {
        runtimeLog.debug('input.replay.apply', {
          runtimeTxs: runtimeInput.runtimeTxs.length,
          entityInputs: runtimeInput.entityInputs.length,
        });
      }
      const { result, profiledRuntimeTxs } = await applyRuntimeInputPhases(
        env,
        runtimeInput,
        deps,
        profile,
        isReplay,
        takePreparedIngress(env, runtimeInput, isReplay),
      );
      profile.finish(env, result, profiledRuntimeTxs);
      return result;
    } catch (error) {
      preparedIngress = null;
      if (env.strictScenario) throw error;
      runtimeLog.error('apply_input.failed', {
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof Error && error.stack ? { stack: error.stack } : {}),
      });
      throw error;
    }
  };
  reducer.validate = (env, runtimeInput, options): void => {
    preparedIngress = {
      env,
      runtimeInput,
      prepared: validateRuntimeInputIngress(env, runtimeInput, deps.isReplay(env), deps, options),
    };
  };
  return reducer;
};
