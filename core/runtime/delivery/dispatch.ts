import { FailureDispositionError } from '../../protocol/errors/failure-taxonomy';
import type {
  DeliverableEntityInput,
  RuntimeReplica,
  RoutedEntityInput,
  RuntimeEntityInputsEnvelope,
} from '../types';
import { createStructuredLogger, shortId } from '../../support/logger';
import { isLocalRuntimeOutput } from './local-outbox';
import { normalizeRuntimeId } from '../../protocol/identity/runtime-id';
import { getWallClockMs } from '../../support/time';
import { nowMicros, recordPerfUs } from '../../support/diagnostics/perf-ring';
import { validateDeliverableEntityInput } from '../delivery/topology/routing-validation';
import {
  isDeliveryDelivered,
  isDeliveryRecipientNotReady,
  isDeliveryRetainable,
  requireDeliveryResult,
} from '../../protocol/payments/delivery-result';
import { peekRuntimeIdForEntity, restoreOutboundAckPairs, selectPotentialCrossJAccountInputPairs } from '../delivery/topology/entity-routing';
import { buildUnsignedRuntimeEntityInputsEnvelope } from '../admit/entity-input-envelope-auth.ts';
import {
  accountLanes,
  buildPendingNetworkOutputs,
  buildRoutingDeliveryResult,
  groupAtomicCrossJAdmissionOutputs,
  mergeRoutedEntityOutput,
  pruneSettledOutputs,
  summarizeAccountEnvelopeOutputs,
  toDeliverableEntityInput,
  type PlannedRemoteOutput,
  type RuntimeEntityInputRoutingResult,
  type RuntimeOutputRoutingDeps,
} from './pending';
import { enqueueSiblingLegResend } from '../mempool/propose-accounts-now';
import { isBoardMessage, planEntityOutputs } from './plan';
import { resolveBoardSeatRuntimeId } from './topology/board-seat';
import {
  awaitsRecipientProfile,
  canDeliverCommittedOutput,
  committedOutboxPaused,
  resolveEffectiveRemoteTarget,
} from './readiness';
import { createPreparedOutputGraph, type PreparedOutputGraph } from './prepared-output';
import { LIMITS } from '../../config/constants';
import { traceAccountDeliveryHop } from '../../support/performance/account-delivery-trace';

const MAX_P2P_ENTITY_INPUTS = LIMITS.MAX_P2P_ENTITY_INPUTS_PER_ENVELOPE;

const routeLog = createStructuredLogger('network.route');

type BatchedOutput = { output: DeliverableEntityInput; sources: RoutedEntityInput[] };
type OutputBatch = { outputs: DeliverableEntityInput[]; sources: RoutedEntityInput[] };

const mergeRuntimeOutputEnvelopes = (
  existing: DeliverableEntityInput,
  incoming: DeliverableEntityInput,
): boolean => {
  const left = existing.entityTxs?.length === 1 && existing.entityTxs[0]?.type === 'runtimeOutput'
    ? existing.entityTxs[0]
    : null;
  const right = incoming.entityTxs?.length === 1 && incoming.entityTxs[0]?.type === 'runtimeOutput'
    ? incoming.entityTxs[0]
    : null;
  if (!left && !right) return false;
  if (!left || !right) throw new Error('ROUTE_RUNTIME_OUTPUT_MIXED_ENVELOPE');
  const leftData = left.data;
  const rightData = right.data;
  if (
    leftData.protocol !== rightData.protocol ||
    leftData.sourceEntityId !== rightData.sourceEntityId ||
    leftData.sourceSignerId !== rightData.sourceSignerId ||
    leftData.targetEntityId !== rightData.targetEntityId
  ) {
    throw new Error('ROUTE_RUNTIME_OUTPUT_AUTHORITY_MISMATCH');
  }
  existing.entityTxs = [{
    type: 'runtimeOutput',
    data: {
      ...leftData,
      entityTxs: [...leftData.entityTxs, ...rightData.entityTxs],
    },
  }];
  return true;
};

const batchOutputsByTarget = (
  outputs: DeliverableEntityInput[],
  graph: PreparedOutputGraph,
): BatchedOutput[] => {
  const batched = new Map<string, BatchedOutput>();

  for (const output of outputs.flatMap(candidate => graph.split(candidate))) {
    const runtimeId = output.runtimeId;
    if (!runtimeId) throw new Error('ROUTE_RUNTIME_OUTPUT_RUNTIME_ID_MISSING');
    const frame = requireOutputRuntimeFrame(output);
    const runtimeOutputTx = output.entityTxs?.length === 1 && output.entityTxs[0]?.type === 'runtimeOutput'
      ? output.entityTxs[0]
      : null;
    // Two local Entities may emit distinct runtimeOutput commands to the same Hub
    // in one Runtime frame. Scope the batching key by authority tuple so distinct
    // sources never collide into mergeRuntimeOutputEnvelopes and halt delivery.
    const authorityScope = runtimeOutputTx
      ? `:ro:${runtimeOutputTx.data.protocol}:${runtimeOutputTx.data.sourceEntityId}:${runtimeOutputTx.data.sourceSignerId}:${runtimeOutputTx.data.targetEntityId}`
      : '';
    const laneKey = `${runtimeId}:${output.entityId}:${output.signerId || ''}:${frame.height}:${frame.timestamp}${authorityScope}`;
    // Only tx-only outputs of one lane merge into a single input; every
    // consensus payload keeps its own input.
    const key = output.entityTxs?.length && !output.proposedFrame && !output.bftMessage && !output.hashPrecommits
      && !output.leaderTimeoutVote && !output.jPrefixAttestations
      ? laneKey
      : `${laneKey}:${graph.prepare(output).routeKey}`;
    const existing = batched.get(key);

    if (existing) {
      if (!mergeRuntimeOutputEnvelopes(existing.output, { ...output, runtimeId })) {
        mergeRoutedEntityOutput(existing.output, output);
      }
      existing.sources.push(output);
      graph.invalidate(existing.output);
      routeLog.debug('batch.merge', { key, txs: existing.output.entityTxs?.length || 0 });
    } else {
      const target = validateDeliverableEntityInput({
        ...output,
        runtimeId,
        ...(output.entityTxs ? { entityTxs: [...output.entityTxs] } : {}),
      });
      graph.adopt(output, target);
      batched.set(key, { output: target, sources: [output] });
    }
  }

  return Array.from(batched.values());
};

const requireOutputRuntimeFrame = (
  output: RoutedEntityInput,
): NonNullable<RoutedEntityInput['sourceRuntimeFrame']> => {
  const frame = output.sourceRuntimeFrame;
  if (
    !frame ||
    !Number.isSafeInteger(frame.height) ||
    frame.height < 0 ||
    !Number.isSafeInteger(frame.timestamp) ||
    frame.timestamp < 0
  ) {
    throw new Error(
      `ROUTE_SOURCE_RUNTIME_FRAME_INVALID:entity=${output.entityId}:` +
      `height=${String(frame?.height)}:timestamp=${String(frame?.timestamp)}`,
    );
  }
  return frame;
};

const outputEnvelopeGroupKey = (output: DeliverableEntityInput): string =>
  normalizeRuntimeId(output.runtimeId);

const runtimeOutputOwnerKey = (output: DeliverableEntityInput): string => {
  const tx = output.entityTxs?.length === 1 && output.entityTxs[0]?.type === 'runtimeOutput'
    ? output.entityTxs[0]
    : null;
  return tx ? `ro:${tx.data.sourceEntityId}:${tx.data.sourceSignerId}` : 'ordinary';
};

const batchOrdinaryOutputsBySourceFrame = (
  outputs: DeliverableEntityInput[],
  graph: PreparedOutputGraph,
): OutputBatch[] => {
  // One transport signature may authenticate many independent Entity lanes;
  // packetize adjacent same-frame inputs that share envelope source authority.
  // Cross-j cohorts were removed before this function and retain their exact
  // two-leg atomic envelopes.
  const runs: Array<{ key: string; batches: BatchedOutput[] }> = [];
  for (const batch of batchOutputsByTarget(outputs, graph)) {
    const frame = requireOutputRuntimeFrame(batch.output);
    const key = `${frame.height}:${frame.timestamp}:${runtimeOutputOwnerKey(batch.output)}`;
    const previous = runs.at(-1);
    if (previous && previous.key === key) {
      previous.batches.push(batch);
    } else {
      runs.push({ key, batches: [batch] });
    }
  }
  return runs.flatMap(({ batches }) => {
    const chunks: OutputBatch[] = [];
    for (let offset = 0; offset < batches.length; offset += MAX_P2P_ENTITY_INPUTS) {
      const chunk = batches.slice(offset, offset + MAX_P2P_ENTITY_INPUTS);
      chunks.push({ outputs: chunk.map(batch => batch.output), sources: chunk.flatMap(batch => batch.sources) });
    }
    return chunks;
  });
};

const buildRuntimeEntityInputsEnvelope = (
  env: RuntimeReplica,
  _targetRuntimeId: string,
  outputs: readonly DeliverableEntityInput[],
): RuntimeEntityInputsEnvelope => {
  const [firstOutput] = outputs;
  if (!firstOutput) throw new Error('ROUTE_ENTITY_INPUTS_ENVELOPE_EMPTY');
  const sourceRuntimeId = normalizeRuntimeId(String(env.runtimeId || ''));
  if (!sourceRuntimeId) throw new Error('ROUTE_SOURCE_RUNTIME_ID_INVALID');
  const firstFrame = requireOutputRuntimeFrame(firstOutput);
  const explicitPair = firstOutput.atomicCrossJurisdictionPair;
  if (explicitPair && !outputs.every(output =>
    output.atomicCrossJurisdictionPair?.phase === explicitPair.phase &&
    output.atomicCrossJurisdictionPair.pairKey === explicitPair.pairKey)) {
    throw new Error('ROUTE_CROSS_J_ATOMIC_COHORT_MISMATCH');
  }
  const structuralPairs = selectPotentialCrossJAccountInputPairs(outputs, {
    allowDifferentSourceRuntimeFrames: true,
  });
  const [firstPair] = structuralPairs;
  const inferredProposalPair = !explicitPair && outputs.length === 2 && structuralPairs.length === 1;
  const atomicCrossJurisdictionPair = explicitPair ?? (inferredProposalPair && firstPair
    ? {
        phase: 'proposal' as const,
        pairKey: firstPair.pairKey,
      }
    : undefined);
  const envelopeFrame = atomicCrossJurisdictionPair
    ? { height: env.state.height, timestamp: env.state.timestamp }
    : firstFrame;
  const entityInputs = outputs.map(output => {
    const frame = requireOutputRuntimeFrame(output);
    if (
      !atomicCrossJurisdictionPair &&
      (frame.height !== firstFrame.height || frame.timestamp !== firstFrame.timestamp)
    ) {
      throw new Error('ROUTE_ENTITY_INPUTS_ENVELOPE_FRAME_MISMATCH');
    }
    const {
      sourceRuntimeFrame: _sourceRuntimeFrame,
      atomicCrossJurisdictionPair: _atomicCrossJurisdictionPair,
      ...input
    } = output;
    return validateDeliverableEntityInput(input);
  });
  return buildUnsignedRuntimeEntityInputsEnvelope(env, {
    sourceRuntimeId,
    sourceRuntimeHeight: envelopeFrame.height,
    sourceRuntimeTimestamp: envelopeFrame.timestamp,
    entityInputs,
    ...(atomicCrossJurisdictionPair ? { atomicCrossJurisdictionPair } : {}),
  });
};

type OutputEnvelopeGroup = {
  targetRuntimeId: string;
  outputs: DeliverableEntityInput[];
  sources: RoutedEntityInput[];
  atomic: boolean;
  complete: boolean;
  split?: boolean;
};

const buildOutputEnvelopeGroups = (
  env: RuntimeReplica,
  outputs: PlannedRemoteOutput[],
  graph: PreparedOutputGraph,
  unroutedOutputs: readonly RoutedEntityInput[] = [],
): OutputEnvelopeGroup[] => {
  // Include already-queued unrouted remote outputs so a routed Cross-J leg does
  // not mistake its unrouted sibling for a missing leg and resend forever.
  // Callers pass this explicitly so readiness checks never double-count rows
  // whose routes were just resolved in memory without mutating the outbox.
  const structuralOutputs = [
    ...outputs.map(({ output }) => ({ ...output, runtimeId: '' })),
    ...unroutedOutputs.map(output => ({ ...output, runtimeId: '' })),
  ];
  const splitRouteKeys = new Set<string>();
  for (const pair of selectPotentialCrossJAccountInputPairs(structuralOutputs, {
    allowDifferentSourceRuntimeFrames: true,
  })) {
    const sourcePlanned = pair.sourceInputIndex < outputs.length ? outputs[pair.sourceInputIndex] : undefined;
    const targetPlanned = pair.targetInputIndex < outputs.length ? outputs[pair.targetInputIndex] : undefined;
    if (pair.sourceInputIndex < outputs.length && !sourcePlanned) {
      throw new Error(`CROSS_J_RUNTIME_PAIR_INDEX_MISSING:${pair.pairKey}`);
    }
    if (pair.targetInputIndex < outputs.length && !targetPlanned) {
      throw new Error(`CROSS_J_RUNTIME_PAIR_INDEX_MISSING:${pair.pairKey}`);
    }
    const sourceRuntimeId = sourcePlanned ? normalizeRuntimeId(sourcePlanned.targetRuntimeId) : '';
    const targetRuntimeId = targetPlanned ? normalizeRuntimeId(targetPlanned.targetRuntimeId) : '';
    if (sourceRuntimeId !== targetRuntimeId) {
      // A peer moving one sibling Entity to a new Runtime (or lacking a route
      // for one leg) must never crash-loop or endlessly resend: hold incomplete.
      routeLog.warn('crossj.sibling_runtime_split', {
        pairKey: pair.pairKey,
        sourceRuntimeId: sourceRuntimeId || null,
        targetRuntimeId: targetRuntimeId || null,
      });
      if (sourcePlanned) splitRouteKeys.add(graph.prepare(sourcePlanned.output).routeKey);
      if (targetPlanned) splitRouteKeys.add(graph.prepare(targetPlanned.output).routeKey);
    }
  }
  const byTarget = new Map<string, {
    targetRuntimeId: string;
    outputs: DeliverableEntityInput[];
  }>();
  for (const { output, targetRuntimeId } of outputs) {
    const key = outputEnvelopeGroupKey(output);
    const group = byTarget.get(key) ?? { targetRuntimeId, outputs: [] };
    if (group.targetRuntimeId !== targetRuntimeId) {
      throw new Error('ROUTE_ENTITY_INPUTS_ENVELOPE_TARGET_MISMATCH');
    }
    group.outputs.push(output);
    byTarget.set(key, group);
  }

  return [...byTarget.values()]
    .flatMap(group => {
      restoreOutboundAckPairs(env, group.outputs);
      const units = groupAtomicCrossJAdmissionOutputs(group.outputs);
      const runs: typeof units = [];
      for (const unit of units) {
        const previous = runs.at(-1);
        // Batch only adjacent ordinary units. Moving a pair ahead of an earlier
        // ACK changes committed delivery order.
        if (!unit.atomic && previous && !previous.atomic) previous.outputs.push(...unit.outputs);
        else runs.push(unit);
      }
      const splitLanes = new Set<string>();
      return runs
        .flatMap(unit =>
          unit.atomic
            ? [{ ...unit, sources: unit.outputs }]
            : batchOrdinaryOutputsBySourceFrame(unit.outputs, graph).map(batch => ({
                ...batch,
                atomic: false,
                complete: true,
              })),
        )
        .map(unit => {
          const lanes = unit.outputs.flatMap(accountLanes);
          const directlySplit = splitRouteKeys.size > 0
            && unit.outputs.some(output => splitRouteKeys.has(graph.prepare(output).routeKey));
          const laneBlockedBySplit = !unit.complete && lanes.some(lane => splitLanes.has(lane));
          const split = directlySplit || laneBlockedBySplit;
          if (split) {
            for (const lane of lanes) splitLanes.add(lane);
          }
          return {
            targetRuntimeId: group.targetRuntimeId,
            ...unit,
            ...(split ? { complete: false, split: true } : {}),
          };
        });
    });
};

/** Reuse dispatch's exact cohort and destination order for the loop wake.
 * A ready socket cannot make a missing sibling dispatchable. New committed
 * inputs or a recipient readiness edge will wake the writer when work changes.
 */
export const hasDeliverableCommittedOutputs = (env: RuntimeReplica): boolean => {
  const state = env.infrastructure;
  if (!state || committedOutboxPaused(state)) return false;
  const localRuntimeId = normalizeRuntimeId(String(env.runtimeId || ''));
  const outputs: PlannedRemoteOutput[] = [];
  const stillUnrouted: RoutedEntityInput[] = [];
  const pending = env.pendingNetworkOutputs ?? [];
  for (const output of pending) {
    if (isLocalRuntimeOutput(env, output)) continue;
    const hasLocalEntity = [...env.state.eReplicas.values()].some(
      replica => replica.entityId.toLowerCase() === output.entityId.toLowerCase(),
    );
    let targetRuntimeId: string;
    if (hasLocalEntity && isBoardMessage(env, output)) {
      const retainedRoute = pending.find(
        other =>
          other.runtimeId &&
          other.entityId.toLowerCase() === output.entityId.toLowerCase() &&
          other.signerId.toLowerCase() === output.signerId.toLowerCase(),
      )?.runtimeId;
      targetRuntimeId = normalizeRuntimeId(
        resolveBoardSeatRuntimeId(env, output.signerId) ?? retainedRoute ?? '',
      );
    } else {
      const rawVerified = state.verifiedProfileRoutes?.get(output.entityId.toLowerCase())?.runtimeId;
      const rawResolved = peekRuntimeIdForEntity(env, output.entityId);
      targetRuntimeId = resolveEffectiveRemoteTarget(
        env.runtimeId,
        output.runtimeId,
        rawVerified,
        rawResolved ?? undefined,
      ).targetRuntimeId;
    }
    if (!targetRuntimeId) {
      stillUnrouted.push(output);
      continue;
    }
    if (localRuntimeId && targetRuntimeId === localRuntimeId) continue;
    outputs.push({
      output: output.runtimeId === targetRuntimeId
        ? validateDeliverableEntityInput(output)
        : toDeliverableEntityInput(output, targetRuntimeId),
      targetRuntimeId,
    });
  }
  // Dispatch stops at the first deferred envelope for each destination. A
  // later envelope to the same peer must not keep waking the writer.
  const blocked = new Set<string>();
  for (const group of buildOutputEnvelopeGroups(env, outputs, createPreparedOutputGraph(), stillUnrouted)) {
    if (!group.complete || blocked.has(group.targetRuntimeId)) continue;
    if (canDeliverCommittedOutput(state, group.targetRuntimeId, group.outputs)) return true;
    blocked.add(group.targetRuntimeId);
  }
  return false;
};

/** A peer-ready recovery marker can re-emit one already-signed Account leg
 * after its original pair was sent. Sibling Entity work may also commit on
 * adjacent Runtime frames. Keep exact bytes in the existing outbox until the
 * pair is complete (or committed Account progress retires the retry). Sending
 * one leg is forbidden; an incomplete retry is not a consensus contradiction.
 */
const reportIncompleteCrossJCohort = (group: OutputEnvelopeGroup): void => {
  routeLog.warn('crossj.cohort_retained', {
    targetRuntimeId: group.targetRuntimeId,
    outputs: summarizeAccountEnvelopeOutputs(group.outputs),
    atomicPairs: group.outputs.map(output => output.atomicCrossJurisdictionPair ?? null),
  });
};

const dispatchDirectOutputEnvelope = (
  env: RuntimeReplica,
  group: OutputEnvelopeGroup,
  sendable: DeliverableEntityInput[],
  envelope: RuntimeEntityInputsEnvelope,
  directDispatch: NonNullable<ReturnType<RuntimeOutputRoutingDeps['ensureRuntimeInfrastructure']>['directEntityInputsDispatch']>,
): boolean => {
  const delivery = requireDeliveryResult(
    directDispatch(
      group.targetRuntimeId,
      envelope,
      envelope.sourceRuntimeTimestamp,
    ),
    'ROUTE_DIRECT_INVALID_DELIVERY_RESULT',
  );
  if (isDeliveryRecipientNotReady(delivery)) return false;
  if (!isDeliveryDelivered(delivery)) {
    env.error?.('network', 'ROUTE_DIRECT_NOT_DELIVERED', {
      targetRuntimeId: group.targetRuntimeId,
      sourceRuntimeHeight: envelope.sourceRuntimeHeight,
      delivery,
      outputs: summarizeAccountEnvelopeOutputs(sendable),
    });
    // A peer that stops reading its socket makes the send drop. The outputs
    // are committed; retain them for this target (Rust retain_failed) instead
    // of a post-commit throw that halted the Hub again on every restart. Only
    // a local contradiction is fatal.
    if (isDeliveryRetainable(delivery)) return false;
    throw new Error(
      `ROUTE_DIRECT_NOT_DELIVERED:runtime=${group.targetRuntimeId}:code=${delivery.code}:` +
      `sourceHeight=${envelope.sourceRuntimeHeight}:inputs=${sendable.length}`,
    );
  }
  routeLog.debug('output.accepted', {
    atMs: getWallClockMs(),
    transport: 'direct',
    code: delivery.code,
    targetRuntimeId: group.targetRuntimeId,
    sourceRuntimeHeight: envelope.sourceRuntimeHeight,
    outputs: summarizeAccountEnvelopeOutputs(sendable),
  });
  return true;
};

const dispatchP2POutputEnvelope = (
  env: RuntimeReplica,
  group: OutputEnvelopeGroup,
  sendable: DeliverableEntityInput[],
  envelope: RuntimeEntityInputsEnvelope,
  deps: RuntimeOutputRoutingDeps,
): boolean => {
  const p2p = deps.getP2P(env);
  if (!p2p) {
    const detail = {
      targetRuntimeId: group.targetRuntimeId,
      outputs: summarizeAccountEnvelopeOutputs(sendable),
    };
    env.error?.('network', 'ROUTE_P2P_UNAVAILABLE', detail);
    throw new Error(`ROUTE_P2P_UNAVAILABLE:${group.targetRuntimeId}`);
  }

  routeLog.debug('p2p.enqueue_envelope', {
    runtime: shortId(group.targetRuntimeId, 8),
    sourceHeight: envelope.sourceRuntimeHeight,
    inputs: envelope.entityInputs.length,
  });
  let sent: unknown;
  try {
    sent = p2p.enqueueEntityInputsDelivery(group.targetRuntimeId, envelope, envelope.sourceRuntimeTimestamp);
  } catch (error) {
    if (!(error instanceof FailureDispositionError) || error.disposition !== 'retry') throw error;
    env.error?.('network', 'ROUTE_SEND_FAILED', {
      runtimeId: group.targetRuntimeId,
      inputCount: sendable.length,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
  const delivery = requireDeliveryResult(sent, 'ROUTE_P2P_INVALID_DELIVERY_RESULT');
  if (isDeliveryRecipientNotReady(delivery)) return false;
  if (isDeliveryDelivered(delivery)) {
    routeLog.debug('output.accepted', {
      atMs: getWallClockMs(),
      transport: 'p2p',
      code: delivery.code,
      targetRuntimeId: group.targetRuntimeId,
      sourceRuntimeHeight: envelope.sourceRuntimeHeight,
      outputs: summarizeAccountEnvelopeOutputs(sendable),
    });
    return true;
  }
  env.error?.('network', 'ROUTE_SEND_FAILED', {
    runtimeId: group.targetRuntimeId,
    inputCount: sendable.length,
    delivery,
  });
  if (isDeliveryRetainable(delivery)) return false;
  throw new Error(
    `ROUTE_SEND_NOT_DELIVERED: runtime=${group.targetRuntimeId} code=${delivery.code} inputs=${sendable.length}`,
  );
};

const dispatchOutputEnvelope = (
  env: RuntimeReplica,
  group: OutputEnvelopeGroup,
  sendable: DeliverableEntityInput[],
  envelope: RuntimeEntityInputsEnvelope,
  deps: RuntimeOutputRoutingDeps,
): boolean => {
  const startedUs = nowMicros();
  try {
    const state = deps.ensureRuntimeInfrastructure(env);
    if (state.directEntityInputsDispatch) {
      // A Runtime that owns a duplex direct server has one authoritative peer
      // socket map. Falling through to relay after a direct miss forks transport
      // ordering and can erase Account ACKs after synchronous outbox retirement.
      return dispatchDirectOutputEnvelope(env, group, sendable, envelope, state.directEntityInputsDispatch);
    }
    return dispatchP2POutputEnvelope(env, group, sendable, envelope, deps);
  } finally {
    recordPerfUs('p2pSend', nowMicros() - startedUs);
  }
};

/**
 * A retained output is not a drop, but it is only safe while a readiness edge
 * can still wake the Runtime writer. Report the exact retained targets and
 * whether each is currently deliverable so a stalled outbox is visible in the
 * log instead of only in a downstream bootstrap timeout.
 */
const reportRetainedNetworkOutbox = (
  env: RuntimeReplica,
  deps: RuntimeOutputRoutingDeps,
  deferred: ReadonlyMap<string, DeliverableEntityInput[]>,
): void => {
  const retained = env.pendingNetworkOutputs ?? [];
  const state = deps.ensureRuntimeInfrastructure(env);
  if (retained.length === 0) {
    delete state.lastRetainedOutboxReport;
    return;
  }
  const perTarget = new Map<string, number>();
  for (const output of retained) {
    const runtimeId = output.runtimeId || '';
    const key = runtimeId || '(pending-profile)';
    perTarget.set(key, (perTarget.get(key) ?? 0) + 1);
  }
  const targets = [...perTarget].map(([runtimeId, count]) => ({
    runtimeId,
    count,
    deliverable: runtimeId !== '(pending-profile)'
      && deferred.has(runtimeId)
      && canDeliverCommittedOutput(state, runtimeId, deferred.get(runtimeId)),
  }));
  // Every dispatch re-reports the same offline peer; log only when the retained set changes.
  const signature = targets.map(target => `${target.runtimeId}:${target.count}:${target.deliverable}`).join(',');
  if (state.lastRetainedOutboxReport === signature) return;
  state.lastRetainedOutboxReport = signature;
  routeLog.warn('output.retained', { runtimeId: env.runtimeId, retained: retained.length, targets });
};

export const dispatchEntityOutputs = (
  env: RuntimeReplica,
  outputs: PlannedRemoteOutput[],
  deps: RuntimeOutputRoutingDeps,
  graph: PreparedOutputGraph = createPreparedOutputGraph(),
): void => {
  const pendingBeforeDispatch = env.pendingNetworkOutputs ?? [];
  const preservedUnroutedOutputs = pendingBeforeDispatch.filter(
    output => !output.runtimeId && !isLocalRuntimeOutput(env, output),
  );
  const groups = buildOutputEnvelopeGroups(env, outputs, graph, preservedUnroutedOutputs);
  const preservedLocalOutputs = pendingBeforeDispatch.filter(output =>
    isLocalRuntimeOutput(env, output) || !output.runtimeId,
  );
  env.pendingNetworkOutputs = [
    ...preservedLocalOutputs,
    ...outputs.flatMap(({ output }) => graph.split(output)),
  ];
  const accepted = new Set<string>();
  // A target whose envelope was retained keeps its later envelopes too, so
  // delivery to it stays in committed order.
  const retainedTargets = new Map<string, DeliverableEntityInput[]>();
  try {
    for (const group of groups) {
      if (!group.complete) {
        reportIncompleteCrossJCohort(group);
        if (!group.split) {
          for (const leg of group.outputs) enqueueSiblingLegResend(env, leg);
        }
        continue;
      }
      if (retainedTargets.has(group.targetRuntimeId)) continue;
      const sendable = group.outputs;
      const envelope = buildRuntimeEntityInputsEnvelope(env, group.targetRuntimeId, sendable);
      traceAccountDeliveryHop('committed-output', envelope, {
        runtimeId: env.runtimeId,
        targetRuntimeId: group.targetRuntimeId,
        transport: deps.ensureRuntimeInfrastructure(env).directEntityInputsDispatch ? 'direct-server' : 'p2p-client',
      });
      if (group.atomic) {
        routeLog.info('crossj.admission_envelope_dispatch', {
          atomic: group.atomic,
          targetRuntimeId: group.targetRuntimeId,
          sourceRuntimeHeight: envelope.sourceRuntimeHeight,
          inputCount: sendable.length,
          outputs: summarizeAccountEnvelopeOutputs(sendable),
        });
      }
      const waits = awaitsRecipientProfile(sendable, group.targetRuntimeId, (entityId, signerId) =>
        deps.resolveRuntimeIdForCrossJurisdictionEntity(env, entityId, signerId));
      if (waits || !dispatchOutputEnvelope(env, group, sendable, envelope, deps)) {
        retainedTargets.set(group.targetRuntimeId, sendable);
        continue;
      }
      // Retirement follows exact accepted transport units. A later peer may still
      // be catching up or a send may fail: retain every untouched original slot.
      for (const output of group.sources) accepted.add(graph.prepare(output).routeKey);
    }
  } finally {
    env.pendingNetworkOutputs = env.pendingNetworkOutputs.filter(
      output => !accepted.has(graph.prepare(output).routeKey),
    );
    reportRetainedNetworkOutbox(env, deps, retainedTargets);
  }
};

export const sendEntityInputWithRouting = (
  env: RuntimeReplica,
  input: RoutedEntityInput,
  deps: RuntimeOutputRoutingDeps,
): RuntimeEntityInputRoutingResult => {
  const state = deps.ensureRuntimeInfrastructure(env);
  const preparedOutputGraph = createPreparedOutputGraph();
  const originatedInput: RoutedEntityInput = input.sourceRuntimeFrame
    ? input
    : {
        ...input,
        sourceRuntimeFrame: {
          height: env.state.height,
          timestamp: env.state.timestamp,
        },
      };
  const pendingBeforePlan = buildPendingNetworkOutputs(
    pruneSettledOutputs(env, [originatedInput]),
    preparedOutputGraph,
  );
  const { localOutputs, remoteOutputs, orderedOutputs } = planEntityOutputs(
    env,
    pendingBeforePlan,
    deps,
    preparedOutputGraph,
  );
  const localKeys = new Set(localOutputs.map(output => preparedOutputGraph.prepare(output).routeKey));
  const unroutedCount = orderedOutputs.filter(
    output => !output.runtimeId && !localKeys.has(preparedOutputGraph.prepare(output).routeKey),
  ).length;
  if ((remoteOutputs.length > 0 || unroutedCount > 0) && state.recoveryBackupBarrier) {
    throw new Error('DIRECT_NETWORK_SEND_REQUIRES_COMMITTED_RECOVERY_BACKUP');
  }
  let directPendingCount = unroutedCount;
  if (remoteOutputs.length > 0) {
    const committedOutbox = env.pendingNetworkOutputs;
    env.pendingNetworkOutputs = [];
    try {
      dispatchEntityOutputs(env, remoteOutputs, deps, preparedOutputGraph);
      directPendingCount += env.pendingNetworkOutputs?.length ?? 0;
    } finally {
      if (committedOutbox === undefined) delete env.pendingNetworkOutputs;
      else env.pendingNetworkOutputs = committedOutbox;
    }
  }
  if (localOutputs.length > 0) {
    deps.enqueueRuntimeInputs(env, localOutputs, undefined, undefined, env.state.timestamp);
  }

  return {
    delivery: buildRoutingDeliveryResult({
      remoteCount: remoteOutputs.length,
      localCount: localOutputs.length,
      pendingCount: directPendingCount,
    }),
  };
};
