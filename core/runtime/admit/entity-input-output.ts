import type { EntityTx } from '../../types/entity-tx.ts';
import {
  collectRuntimeEntityContext,
  describeEntityInputCommitShape,
} from './entity-context-collection';
import type { RoutedEntityInput, RuntimeReplica } from '../types.ts';
import { safeStringify } from '../../protocol/serialization';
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
import { cacheCommittedAccountJClaimNodeChanges } from '../../entity/account/account-j-claim-node-store';
import {
  applyStorageChanges,
  publishEntityCandidateEffects,
} from '../observability/env-events.ts';
import { captureCommittedEntityParityEvidence } from '../observability/parity-evidence.ts';
import { hasProposableAccount } from '../../entity/consensus/account/work-index';
import { getEntityLeaderState } from '../../entity/consensus/leader';
import { isSingleSignerEntity } from '../../entity/consensus/replica-validation';
import { isProposalDeferrableEntityInput } from '../../entity/consensus/input/consensus';
import type { EntityReplica, EntityState } from '../../entity/types';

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
  externallyCertifiedOwner?: Pick<RoutedEntityInput, 'entityId' | 'signerId'>,
): void => {
  // Coalesce only inside one Entity frame; crossing it breaks causality.
  const commands: CrossJCommand[] = [];
  const indexes = new Map<string, number>();
  for (const output of outputs) {
    // An empty self wake only asks the local proposer to drain work. For a
    // wallet-certified frame the pending Account work remains available to
    // the wallet, while its actual Account proposal follows ordinary routing.
    if (output.entityId === externallyCertifiedOwner?.entityId && output.signerId === externallyCertifiedOwner.signerId &&
        output.entityTxs?.length === 0 && isProposalDeferrableEntityInput(output)) continue;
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
      const index = indexes.get(key);
      if (index === undefined) {
        indexes.set(key, commands.length);
        commands.push(command);
      } else {
        const existing = commands[index]!;
        if (existing.kind !== 'entity-txs') {
          throw new Error('RUNTIME_CROSS_J_COMMAND_KIND_COLLISION');
        }
        existing.entityTxs.push(...command.entityTxs);
      }
    } else {
      context.entityOutbox.push(output);
    }
  }
  context.crossJCommandQueue.push(...commands);
};

export const shouldQueueCommittedAccountWork = (
  entityFrameCommitted: boolean,
  state: EntityState,
  entityConsensusInFlight: boolean,
  causedByAccountWork: boolean,
): boolean =>
  entityFrameCommitted &&
  !entityConsensusInFlight &&
  !causedByAccountWork &&
  hasProposableAccount(state);

export const collectReadyLocalAccountWorkTargets = (
  replicas: Iterable<EntityReplica>,
): Array<{ entityId: string; signerId: string }> => {
  const targets = new Map<string, { entityId: string; signerId: string }>();
  for (const replica of replicas) {
    const entityId = normalizeRuntimeRef(replica.entityId);
    const signerId = normalizeRuntimeRef(replica.signerId);
    const activeValidatorId = normalizeRuntimeRef(
      getEntityLeaderState(replica.state).activeValidatorId,
    );
    if (
      signerId !== activeValidatorId ||
      !shouldQueueCommittedAccountWork(
        true,
        replica.state,
        Boolean(replica.proposal || replica.lockedFrame),
        false,
      )
    ) {
      continue;
    }
    targets.set(`${entityId}\0${signerId}`, { entityId, signerId });
  }
  return [...targets.values()].sort((left, right) =>
    `${left.entityId}\0${left.signerId}`.localeCompare(
      `${right.entityId}\0${right.signerId}`,
    ));
};

const queueCommittedAccountWork = (
  env: RuntimeReplica,
  result: Awaited<ReturnType<typeof applyEntityInputToReplica>>,
  context: RuntimeEntityInputBatchContext,
  causedByAccountWork: boolean,
  externalSigner?: string,
): void => {
  if (!result.entityFrameCommitted || causedByAccountWork) return;
  // Cross-j Account readiness depends on sibling Entity state in this same
  // Runtime. A later sibling commit must therefore re-check every small local
  // Entity cohort, not only the Entity that just committed. This is O(Entity),
  // never O(Account): hubs may own millions of Accounts but ordinarily host at
  // most tens of Entity replicas. Empty previews are discarded before WAL.
  for (const target of collectReadyLocalAccountWorkTargets(
    env.state.eReplicas.values(),
  )) {
    if (target.signerId === externalSigner) continue;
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
  const { appliedInput } = result;
  // A pre-certified local single-signer frame supplies exactly that frame's
  // authority. The WAL preserves its ingress even without wallet config.
  const externallyCertifiedOwner = !appliedInput.from && isSingleSignerEntity(result.nextReplica.state) &&
    appliedInput.proposedFrame?.collectedSigs?.has(appliedInput.signerId) ? appliedInput : undefined;
  env.state.eReplicas.set(replicaKey, result.nextReplica);
  applyStorageChanges(env, result.nextReplica.state, result.storageChanges);
  captureCommittedEntityParityEvidence(env, result.candidateEffects);
  publishEntityCandidateEffects(env, result.nextReplica, result.candidateEffects);
  routeCommittedEntityOutputs(env, result.outputs, context, externallyCertifiedOwner);
  queueCommittedAccountWork(env, result, context, causedByAccountWork, externallyCertifiedOwner?.signerId);
  if (result.jOutputs.length === 0) return;
  entityInputLog.debug('j_outputs.collected', {
    count: result.jOutputs.length,
    replica: shortId(replicaKey, 10),
  });
  context.jOutbox.push(...result.jOutputs);
};

const assertImmediateCascadeWithinBudget = (
  env: RuntimeReplica,
  context: RuntimeEntityInputBatchContext,
  round: number,
): void => {
  // One touched replica may queue one account-work command per input; this
  // bounds runaway cycles without imposing a fixed hub-size limit.
  const replicaCount = env.state.eReplicas.size;
  const roundsWithinBudget = round <= 64 + replicaCount;
  const eventsWithinBudget = context.localEventCount <= 1_000 + 64 * replicaCount;
  if (roundsWithinBudget && eventsWithinBudget) return;
  throw new Error(
    `RUNTIME_CROSS_J_EVENT_CASCADE_LIMIT:rounds=${round}:events=${context.localEventCount}`,
  );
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
 * Apply one sibling command in this Runtime. A sibling's typed reject is the
 * outcome a remote sibling gets (271dfd942, 8e91e6070): the command is
 * dropped (null) and replay re-derives the same reject. A throw here halted
 * the Runtime whenever both siblings lived in it.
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
    const command = context.crossJCommandQueue.shift()!;
    round += 1;
    context.localEventCount += 1;
    assertImmediateCascadeWithinBudget(env, context, round);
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
    cacheCommittedAccountJClaimNodeChanges(env, result.accountJClaimNodeChanges);
  }
};
