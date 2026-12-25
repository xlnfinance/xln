import type { EntityTx } from '../../types/entity-tx.ts';
import {
  collectRuntimeEntityContext,
  describeEntityInputCommitShape,
} from './entity-context-collection';
import type { RoutedEntityInput, RuntimeReplica } from '../types.ts';
import { compareStableText, safeStringify } from '../../protocol/serialization';
import { getPerfMs } from '../../support/time.ts';
import { createStructuredLogger, shortId } from '../../support/logger.ts';
import {
  assertRuntimeEntityIngress,
  findEntityReplicaKey,
} from './entity-input-admission.ts';
import {
  entityInputLog,
  entityInputProfileEnabled,
  entityInputSlowMs,
  RuntimeEntityInputApplyError,
  type CrossJCommand,
  type RuntimeEntityInputApplyOptions,
  type RuntimeEntityInputBatchContext,
} from './entity-input-contract.ts';
import {
  applyEntityInputToReplica,
  type AppliedEntityReplicaInput,
} from './entity-input-replica.ts';
import {
  applyStorageChanges,
  publishEntityCandidateEffects,
} from '../observability/env-events.ts';
import { captureCommittedEntityParityEvidence } from '../observability/parity-evidence.ts';
import { isSelfRuntimeContinuationOutput } from '../../entity/auth/authorization';
import { entityTxContainsAccountTransition, entityTxContainsCrossJSetup } from '../../entity/transition/cross-j-proposer-materialization';
import { hasProposableAccount } from '../../entity/consensus/account/work-index';
import { isOnLatestBoard } from '../../entity/consensus/authority/board-activation';
import { getEntityLeaderState } from '../../entity/consensus/leader';
import type { EntityReplica } from '../../entity/types';

const runtimeCrossJLog = createStructuredLogger('runtime.cross_j');

export const recordEntityInputProfile = (
  context: RuntimeEntityInputBatchContext,
  input: RoutedEntityInput,
  signerId: string,
  elapsedMs: number,
  result: AppliedEntityReplicaInput,
  immediate?: { localEventRound: number },
): void => {
  if (!entityInputProfileEnabled() && elapsedMs < entityInputSlowMs()) return;
  context.profiledInputs.push({
    elapsedMs,
    entity: String(input.entityId || '').slice(-8),
    signer: signerId.slice(-8),
    txs: Number(input.entityTxs?.length || 0),
    txTypes: Array.from(
      new Set((input.entityTxs || []).map(tx => tx.type)),
    ).slice(0, 8),
    proposedFrame: Boolean(input.proposedFrame),
    hashPrecommits: Number(input.hashPrecommits?.size || 0),
    ...(immediate
      ? { immediateCrossJ: true, localEventRound: immediate.localEventRound }
      : {}),
    outputs: result.outputs.length,
    jOutputs: result.jOutputs.length,
  });
};

type CrossJCommandEnvelope = RoutedEntityInput & {
  entityTxs: [Extract<EntityTx, { type: 'runtimeOutput' }>];
};

const isCrossJCommandEnvelope = (
  output: RoutedEntityInput,
): output is CrossJCommandEnvelope =>
  !output.proposedFrame &&
  !output.bftMessage &&
  !output.hashPrecommits &&
  !output.leaderTimeoutVote &&
  Array.isArray(output.entityTxs) &&
  output.entityTxs.length === 1 &&
  output.entityTxs[0]?.type === 'runtimeOutput' &&
  output.entityTxs[0].data.protocol === 'cross-j';

const normalizeRuntimeRef = (value: unknown): string =>
  String(value || '')
    .trim()
    .toLowerCase();

const decodeCrossJCommand = (
  env: RuntimeReplica,
  output: RoutedEntityInput,
): Extract<CrossJCommand, { kind: 'entity-txs' }> => {
  if (!isCrossJCommandEnvelope(output)) {
    throw new Error(
      `RUNTIME_CROSS_J_COMMAND_ENVELOPE_INVALID:entity=${output.entityId}`,
    );
  }
  const localRuntimeId = normalizeRuntimeRef(env.runtimeId);
  const outputRuntimeId = normalizeRuntimeRef(output.runtimeId);
  if (
    outputRuntimeId &&
    localRuntimeId &&
    outputRuntimeId !== localRuntimeId
  ) {
    throw new Error(
      `RUNTIME_CROSS_J_COMMAND_REMOTE_RUNTIME_FORBIDDEN:${outputRuntimeId}`,
    );
  }
  const fromRuntimeId = normalizeRuntimeRef(output.from);
  if (fromRuntimeId && localRuntimeId && fromRuntimeId !== localRuntimeId) {
    throw new Error(
      `RUNTIME_CROSS_J_COMMAND_REMOTE_SOURCE_FORBIDDEN:${fromRuntimeId}`,
    );
  }
  const wrapper = output.entityTxs[0];
  const sourceEntityId = String(wrapper.data.sourceEntityId || '')
    .trim()
    .toLowerCase();
  const sourceSignerId = String(wrapper.data.sourceSignerId || '')
    .trim()
    .toLowerCase();
  const targetEntityId = String(wrapper.data.targetEntityId || '')
    .trim()
    .toLowerCase();
  const targetSignerId = String(output.signerId || '').trim().toLowerCase();
  if (
    !sourceEntityId ||
    !sourceSignerId ||
    !targetEntityId ||
    !targetSignerId ||
    targetEntityId !== String(output.entityId || '').toLowerCase()
  ) {
    throw new Error(
      `RUNTIME_CROSS_J_COMMAND_ROUTE_INVALID:source=${sourceEntityId || 'missing'}:` +
        `target=${targetEntityId || 'missing'}:envelope=${output.entityId}`,
    );
  }
  if (!findEntityReplicaKey(env, targetEntityId, targetSignerId)) {
    throw new Error(
      `RUNTIME_CROSS_J_COMMAND_TARGET_NOT_LOCAL:${targetEntityId}:${targetSignerId}`,
    );
  }
  if (
    !Array.isArray(wrapper.data.entityTxs) ||
    wrapper.data.entityTxs.length === 0
  ) {
    throw new Error(`RUNTIME_CROSS_J_COMMAND_TXS_MISSING:${targetEntityId}`);
  }
  return {
    kind: 'entity-txs',
    sourceEntityId,
    sourceSignerId,
    targetEntityId,
    targetSignerId,
    entityTxs: structuredClone(wrapper.data.entityTxs),
  };
};

const commandToEntityInput = (
  command: CrossJCommand,
): RoutedEntityInput => command.kind === 'account-work'
  ? {
      entityId: command.targetEntityId,
      signerId: command.targetSignerId,
      entityTxs: [],
    }
  : {
      entityId: command.targetEntityId,
      signerId: command.targetSignerId,
      entityTxs: [{
        type: 'runtimeOutput',
        data: {
          protocol: 'cross-j',
          sourceEntityId: command.sourceEntityId,
          sourceSignerId: command.sourceSignerId,
          targetEntityId: command.targetEntityId,
          entityTxs: structuredClone(command.entityTxs),
        },
      }],
    };

const routeCommittedEntityOutputs = (
  env: RuntimeReplica,
  outputs: RoutedEntityInput[],
  context: RuntimeEntityInputBatchContext,
): void => {
  // Coalesce only inside one Entity frame; crossing it breaks causality. A setup and an Account step never share a
  // frame, and a sibling's command is never put off, so between the two begins the next command.
  const commands: CrossJCommand[] = [];
  const open = new Map<string, { entityTxs: EntityTx[]; setup: boolean; step: boolean }>();
  for (const output of outputs) {
    if (isCrossJCommandEnvelope(output)) {
      const targetIsLocal = findEntityReplicaKey(
        env,
        output.entityId,
        output.signerId,
      );
      if (!targetIsLocal) {
        context.entityOutbox.push(output);
        continue;
      }
      const command = decodeCrossJCommand(env, output);
      const key = `${command.kind}\0${command.sourceEntityId}\0${command.sourceSignerId}\0` +
        `${command.targetEntityId}\0${command.targetSignerId}`;
      for (const tx of command.entityTxs) {
        const setup = entityTxContainsCrossJSetup(tx);
        const step = entityTxContainsAccountTransition(tx);
        let last = open.get(key);
        if (!last || (last.setup && step) || (last.step && setup)) {
          last = { entityTxs: [], setup, step };
          open.set(key, last);
          commands.push({ ...command, entityTxs: last.entityTxs });
        }
        last.entityTxs.push(tx);
        last.setup ||= setup;
        last.step ||= step;
      }
    } else {
      context.entityOutbox.push(output);
    }
  }
  context.crossJCommandQueue.push(...commands);
};

export const collectReadyLocalAccountWorkTargets = (
  env: RuntimeReplica,
): Array<{ entityId: string; signerId: string }> => {
  const targets = new Map<string, { entityId: string; signerId: string }>();
  for (const replica of env.state.eReplicas.values()) {
    const entityId = normalizeRuntimeRef(replica.entityId);
    const signerId = normalizeRuntimeRef(replica.signerId);
    const activeValidatorId = normalizeRuntimeRef(
      getEntityLeaderState(replica.state).activeValidatorId,
    );
    if (
      signerId !== activeValidatorId ||
      replica.proposal ||
      replica.lockedFrame ||
      !hasProposableAccount(env, replica.state)
    ) {
      continue;
    }
    targets.set(`${entityId}\0${signerId}`, { entityId, signerId });
  }
  return [...targets.values()].sort((left, right) =>
    compareStableText(
      `${left.entityId}\0${left.signerId}`,
      `${right.entityId}\0${right.signerId}`,
    ));
};

const queueCommittedAccountWork = (
  env: RuntimeReplica,
  result: Awaited<ReturnType<typeof applyEntityInputToReplica>>,
  context: RuntimeEntityInputBatchContext,
  causedByAccountWork: boolean,
): void => {
  if (!result.entityFrameCommitted || causedByAccountWork) return;
  // Cross-j Account readiness depends on sibling Entity state in this same
  // Runtime. A later sibling commit must therefore re-check every small local
  // Entity cohort, not only the Entity that just committed. This is O(Entity),
  // never O(Account): hubs may own millions of Accounts but ordinarily host at
  // most tens of Entity replicas. Empty previews are discarded before WAL.
  for (const target of collectReadyLocalAccountWorkTargets(env)) {
    if (context.crossJCommandQueue.some(command =>
      command.kind === 'account-work' &&
      command.targetEntityId === target.entityId &&
      command.targetSignerId === target.signerId
    )) {
      continue;
    }
    context.crossJCommandQueue.push({
      kind: 'account-work',
      sourceEntityId: target.entityId,
      targetEntityId: target.entityId,
      targetSignerId: target.signerId,
    });
  }
};

export const collectCommittedEntityResult = (
  env: RuntimeReplica,
  replicaKey: string,
  result: Awaited<ReturnType<typeof applyEntityInputToReplica>>,
  context: RuntimeEntityInputBatchContext,
  causedByAccountWork = false,
): void => {
  env.state.eReplicas.set(replicaKey, result.nextReplica);
  applyStorageChanges(env, result.nextReplica.state, result.storageChanges);
  captureCommittedEntityParityEvidence(env, result.candidateEffects);
  publishEntityCandidateEffects(env, result.nextReplica, result.candidateEffects);
  routeCommittedEntityOutputs(env, result.outputs, context);
  queueCommittedAccountWork(env, result, context, causedByAccountWork);
  if (result.jOutputs.length === 0) return;
  entityInputLog.debug('j_outputs.collected', {
    count: result.jOutputs.length,
    replica: shortId(replicaKey, 10),
  });
  context.jOutbox.push(...result.jOutputs);
};

/**
 * A drain ends with an empty queue, so a cycle can only run inside one drain. Never add up the drains of a frame: every
 * cross-market pair has its own, and several hundred users who answer at once would stop the Hub.
 * The rounds of one drain level off with the orders of an Account (1, 5, 10 and 18 take 8, 10, 10 and 10) and grow with
 * the local Entities: with n of them, cancelling one order to each other one takes 4n - 3. So the limit multiplies by them.
 */
const assertCascadeEnds = (env: RuntimeReplica, round: number): void => {
  if (round <= 64 * env.state.eReplicas.size) return;
  throw new Error(`RUNTIME_CROSS_J_EVENT_CASCADE_LIMIT:rounds=${round}`);
};

const rememberImmediateCommand = (
  fingerprints: Set<string>,
  command: CrossJCommand,
  round: number,
  entityId: string,
): void => {
  if (command.kind !== 'entity-txs') return;
  const fingerprint = safeStringify(command);
  if (fingerprints.has(fingerprint)) {
    throw new Error(
      `RUNTIME_CROSS_J_EVENT_CYCLE:round=${round}:entity=${entityId}`,
    );
  }
  fingerprints.add(fingerprint);
};

type LocalCrossJApplyResult = Awaited<ReturnType<typeof applyEntityInputToReplica>>;

/**
 * A board that cannot commit at once, because it needs other devices or the chain just changed it, keeps two of these
 * commands in the queue of its seat: the Entity's next work, which its state already holds, and the dispute of the
 * other half of a swap, which must start within a day. A seat that lost its place on the board keeps nothing.
 */
const mayWaitForBoard = (env: RuntimeReplica, command: CrossJCommand, replica: EntityReplica): boolean =>
  command.kind === 'entity-txs' &&
  isOnLatestBoard(env, replica, replica.signerId) &&
  (isSelfRuntimeContinuationOutput(command.sourceEntityId, command.targetEntityId, command.entityTxs) ||
    command.entityTxs.every(({ type }) => type === 'crossJurisdictionForceSiblingDispute'));

/**
 * Apply one sibling command in this Runtime. A sibling's typed reject is the
 * outcome a remote sibling gets (271dfd942, 8e91e6070): the command is
 * dropped (null) without a trace, and replay drops it the same way. A throw
 * here halted the Runtime whenever both siblings lived in it.
 */
const applyLocalCrossJCommand = async (
  env: RuntimeReplica,
  options: RuntimeEntityInputApplyOptions,
  context: RuntimeEntityInputBatchContext,
  command: CrossJCommand,
  input: ReturnType<typeof commandToEntityInput>,
  replica: EntityReplica,
  replicaKey: string,
  round: number,
): Promise<LocalCrossJApplyResult | null> => {
  const dropRejected = (code: string): null => {
    runtimeCrossJLog.warn('local_event.rejected', { entity: input.entityId, round, code });
    return null;
  };
  let result: LocalCrossJApplyResult;
  try {
    result = await applyEntityInputToReplica(
      env,
      replica,
      replicaKey,
      input,
      command.targetSignerId,
      options.isReplay,
      true,
      command.kind === 'entity-txs' ? 'cross-j' : 'account-work',
      false,
      undefined,
      { kind: 'local-event', ordinal: context.localEventCount },
    );
    if (
      result.outcome.kind === 'rejected' &&
      result.outcome.code === 'ENTITY_BOARD_REPLACED' &&
      mayWaitForBoard(env, command, replica)
    ) {
      // Without this lane the command joins the queue, and the board votes on it like on any other.
      result = await applyEntityInputToReplica(
        env,
        replica,
        replicaKey,
        input,
        command.targetSignerId,
        options.isReplay,
        true,
        undefined,
        false,
        undefined,
        { kind: 'local-event', ordinal: context.localEventCount },
      );
    }
  } catch (error) {
    if (!(error instanceof RuntimeEntityInputApplyError) || error.failureKind !== 'malformed-ingress') throw error;
    return dropRejected(error.rejectionCode);
  }
  if (result.outcome.kind === 'rejected') {
    return dropRejected(result.outcome.code);
  }
  if (result.outcome.kind !== 'committed') {
    throw new Error(
      `RUNTIME_CROSS_J_LOCAL_EVENT_NOT_COMMITTED:entity=${input.entityId}:` +
        `round=${round}:outcome=${result.outcome.kind}:detail=${result.outcome.reason}`,
    );
  }
  return result;
};

export const drainImmediateCrossJurisdictionOutputs = async (
  env: RuntimeReplica,
  options: RuntimeEntityInputApplyOptions,
  context: RuntimeEntityInputBatchContext,
): Promise<void> => {
  const fingerprints = new Set<string>();
  let round = 0;
  while (context.crossJCommandQueue.length > 0) {
    const command = context.crossJCommandQueue.shift();
    if (!command) break;
    round += 1;
    context.localEventCount += 1;
    assertCascadeEnds(env, round);
    const signerId = command.targetSignerId;
    const input = commandToEntityInput(command);
    rememberImmediateCommand(fingerprints, command, round, input.entityId);
    const replicaKey = findEntityReplicaKey(env, input.entityId, signerId);
    assertRuntimeEntityIngress(
      replicaKey,
      'RUNTIME_CROSS_J_LOCAL_REPLICA_NOT_FOUND',
      'Immediate cross-j target replica disappeared',
      { entityId: input.entityId, signerId },
    );
    const replica = env.state.eReplicas.get(replicaKey);
    assertRuntimeEntityIngress(
      replica,
      'RUNTIME_CROSS_J_LOCAL_REPLICA_EMPTY',
      'Immediate cross-j target replica has no state',
      { replicaKey },
    );
    options.beforeEntityApply?.(input.entityId);
    const startedAt = getPerfMs();
    const result = await applyLocalCrossJCommand(env, options, context, command, input, replica, replicaKey, round);
    if (!result) continue;
    // Proposal construction reads public infrastructure before a quorum may
    // commit. Journal that exact context now so replay can rebuild the same
    // live proposal; committed frames naturally reuse the same keyed value.
    if (result.entityContext) {
      collectRuntimeEntityContext(
        context.entityContexts,
        input.entityId,
        replicaKey,
        result.entityContext,
        describeEntityInputCommitShape({ ...input, from: command.kind }),
        context.entityCommitInputShapes,
      );
    }
    context.localCrossJurisdictionEventTrace.push(result.appliedInput);
    context.entityFrameCommitted ||= result.entityFrameCommitted;
    const elapsedMs = Math.round(getPerfMs() - startedAt);
    context.immediateCrossJApplyMs += elapsedMs;
    recordEntityInputProfile(
      context,
      input,
      signerId,
      elapsedMs,
      result,
      { localEventRound: round },
    );
    collectCommittedEntityResult(
      env,
      replicaKey,
      result,
      context,
      command.kind === 'account-work',
    );
  }
};
