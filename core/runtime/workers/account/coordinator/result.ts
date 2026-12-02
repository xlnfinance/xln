import { parseWorkerPhaseResult, type WorkerRequestResult } from '../coordinator-client';
import { compareStableText } from '../../../../protocol/serialization';
import { getPerfMs } from '../../../../support/time';
import { TsAccountCanonicalRoot, tsAccountWorkerForShard } from '../sharding';
import type {
  TsAccountWorkerBatchResult,
  TsAccountWorkerEffect,
  TsAccountWorkerPhaseMetrics,
  TsAccountWorkerPhaseResult,
  TsAccountWorkerSubroot,
} from '../protocol';

type AggregateOptions = Readonly<{
  responses: readonly Readonly<{
    workerIndex: number;
    response: WorkerRequestResult;
  }>[];
  logicalShardToWorker: readonly number[];
  includePostAccounts: boolean;
  expectedEffects: readonly ExpectedWorkerEffect[];
  needShardRoot: boolean;
  rootTree: TsAccountCanonicalRoot;
  dispatchMs: number;
  joinMs: number;
}>;

export type ExpectedWorkerEffect = Readonly<{
  workerIndex: number;
  phase: TsAccountWorkerEffect['phase'];
  accountId: string;
}>;

const collectOrderedWorkerEffects = (
  result: Pick<TsAccountWorkerPhaseResult, 'effects' | 'skippedProposals'>,
  workerIndex: number,
  expectedEffects: readonly ExpectedWorkerEffect[],
  effects: Array<TsAccountWorkerEffect | undefined>,
  skippedProposals: Map<number, string>,
): void => {
  for (const effect of result.effects) {
    if (!Number.isSafeInteger(effect.order) || effect.order < 0 || effect.order >= effects.length) {
      throw new Error(`TS_ACCOUNT_WORKER_EFFECT_ORDER_RANGE:${workerIndex}:${effect.order}:${effects.length}`);
    }
    if (effects[effect.order] !== undefined) {
      throw new Error(`TS_ACCOUNT_WORKER_EFFECT_ORDER_DUPLICATE:${effect.order}`);
    }
    const expected = expectedEffects[effect.order];
    if (
      expected === undefined
      || expected.workerIndex !== workerIndex
      || expected.phase !== effect.phase
      || expected.accountId !== effect.accountId
    ) {
      throw new Error(
        `TS_ACCOUNT_WORKER_EFFECT_BINDING:${effect.order}:${workerIndex}:${effect.phase}:${effect.accountId}`,
      );
    }
    effects[effect.order] = effect;
  }
  for (const skipped of result.skippedProposals) {
    const expected = expectedEffects[skipped.order];
    if (
      !Number.isSafeInteger(skipped.order)
      || expected === undefined
      || expected.workerIndex !== workerIndex
      || expected.phase !== 'outbound-proposal'
      || expected.accountId !== skipped.accountId
      || effects[skipped.order] !== undefined
      || skippedProposals.has(skipped.order)
    ) {
      throw new Error(
        `TS_ACCOUNT_WORKER_SKIPPED_PROPOSAL_BINDING:${workerIndex}:${skipped.order}:${skipped.accountId}`,
      );
    }
    skippedProposals.set(skipped.order, skipped.accountId);
  }
};

const workerPhaseMetrics = (
  workerIndex: number,
  result: TsAccountWorkerPhaseResult,
  response: WorkerRequestResult,
): TsAccountWorkerPhaseMetrics => {
  const workMs = result.elapsedUs / 1_000;
  const roundTripMs = response.roundTripMs;
  return {
    workerIndex,
    operations: result.operations,
    elapsedUs: result.elapsedUs,
    heapUsedBytes: result.heapUsedBytes,
    requestBytes: response.requestBytes,
    responseBytes: response.responseBytes,
    encodeMs: response.encodeMs,
    decodeMs: response.decodeMs,
    roundTripMs,
    workMs,
    waitMs: Math.max(0, roundTripMs - workMs),
    transitionMs: result.timings.transitionUs / 1_000,
    proposalMs: result.timings.proposalUs / 1_000,
    rootMs: result.timings.rootUs / 1_000,
    materializeMs: result.timings.materializeUs / 1_000,
    workerEncodeMs: response.workerEncodeMs,
    threadCpuUserMs: result.threadCpuUserUs / 1_000,
    threadCpuSystemMs: result.threadCpuSystemUs / 1_000,
    shardRows: result.shardRows,
    operationsProfile: result.operationsProfile,
  };
};

export const aggregateWorkerPhaseResults = (
  options: AggregateOptions,
): TsAccountWorkerBatchResult => {
  const effects: Array<TsAccountWorkerEffect | undefined> = Array.from({
    length: options.expectedEffects.length,
  });
  const skippedProposals = new Map<number, string>();
  const subroots = new Map<number, TsAccountWorkerSubroot>();
  const metrics: TsAccountWorkerPhaseMetrics[] = [];
  const postAccounts = new Map<string, Readonly<{ account: Record<string, unknown>; entityAccountLeaf: string }>>();
  for (const { workerIndex, response } of options.responses) {
    const result = parseWorkerPhaseResult(response.value, workerIndex);
    collectOrderedWorkerEffects(result, workerIndex, options.expectedEffects, effects, skippedProposals);
    for (const subroot of result.subroots) {
      if (!options.needShardRoot) {
        throw new Error(`TS_ACCOUNT_WORKER_UNREQUESTED_SUBROOT:${workerIndex}:${subroot.shardId}`);
      }
      if (tsAccountWorkerForShard(subroot.shardId, options.logicalShardToWorker) !== workerIndex) {
        throw new Error(`TS_ACCOUNT_WORKER_PHASE_SUBROOT_OWNER:${workerIndex}:${subroot.shardId}`);
      }
      if (subroots.has(subroot.shardId)) {
        throw new Error(`TS_ACCOUNT_WORKER_PHASE_SUBROOT_DUPLICATE:${subroot.shardId}`);
      }
      subroots.set(subroot.shardId, subroot);
    }
    if (options.includePostAccounts !== (result.postAccounts !== undefined)) {
      throw new Error(`TS_ACCOUNT_WORKER_POST_ACCOUNTS_RESPONSE_MISMATCH:${workerIndex}`);
    }
    if (result.postAccounts) {
      for (const change of result.postAccounts) {
        if (postAccounts.has(change.accountId)) {
          throw new Error(`TS_ACCOUNT_WORKER_POST_ACCOUNT_DUPLICATE:${change.accountId}`);
        }
        postAccounts.set(change.accountId, {
          account: change.account,
          entityAccountLeaf: change.entityAccountLeaf,
        });
      }
    }
    metrics.push(workerPhaseMetrics(workerIndex, result, response));
  }
  const missingOrder = effects.findIndex((effect, order) =>
    effect === undefined && !skippedProposals.has(order));
  if (missingOrder >= 0) {
    throw new Error(`TS_ACCOUNT_WORKER_EFFECT_ORDER_MISSING:${missingOrder}:${effects.length}`);
  }
  const denseEffects = effects.filter((effect): effect is TsAccountWorkerEffect => effect !== undefined);
  const foldStart = getPerfMs();
  const changedSubroots: TsAccountWorkerSubroot[] = [...subroots.values()]
    .sort((left, right) => left.shardId - right.shardId);
  if (options.needShardRoot) options.rootTree.update(changedSubroots);
  return {
    ...(options.needShardRoot ? { accountsRoot: options.rootTree.root } : {}),
    effects: denseEffects,
    skippedProposals: [...skippedProposals]
      .sort(([left], [right]) => left - right)
      .map(([order, accountId]) => ({ order, accountId })),
    changedSubroots,
    ...(options.includePostAccounts
      ? {
          postAccounts: [...postAccounts]
            .sort(([left], [right]) => compareStableText(left, right))
            .map(([accountId, value]) => ({ accountId, ...value })),
        }
      : {}),
    workers: metrics.sort((left, right) => left.workerIndex - right.workerIndex),
    ipc: {
      requestBytes: metrics.reduce((sum, metric) => sum + metric.requestBytes, 0),
      responseBytes: metrics.reduce((sum, metric) => sum + metric.responseBytes, 0),
    },
    timings: {
      encodeMs: metrics.reduce((sum, metric) => sum + metric.encodeMs, 0),
      decodeMs: metrics.reduce((sum, metric) => sum + metric.decodeMs, 0),
      foldMs: getPerfMs() - foldStart,
      dispatchMs: options.dispatchMs,
      joinMs: options.joinMs,
    },
  };
};
