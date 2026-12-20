import { FailureDispositionError } from '../../protocol/errors/failure-taxonomy';
import { safeStringify } from '../../protocol/serialization';
import type { AccountInput } from '../../types/account';
import type {
  DeliverableEntityInput,
  RuntimeReplica,
  RoutedEntityInput,
  RuntimeEntityInputsEnvelope,
} from '../types';
import { createStructuredLogger, shortId } from '../../support/logger';
import { normalizeRuntimeId } from '../../protocol/identity/runtime-id';
import { getWallClockMs } from '../../support/time';
import { validateDeliverableEntityInput } from '../delivery/topology/routing-validation';
import {
  isDeliveryDelivered,
  isDeliveryRecipientNotReady,
  isDeliveryRetainable,
  requireDeliveryResult,
} from '../../protocol/payments/delivery-result';
import { restoreOutboundAckPairs, selectPotentialCrossJAccountInputPairs } from '../delivery/topology/entity-routing';
import { buildUnsignedRuntimeEntityInputsEnvelope } from '../admit/entity-input-envelope-auth.ts';
import {
  buildPendingNetworkOutputs,
  buildRoutingDeliveryResult,
  groupAtomicCrossJAdmissionOutputs,
  isCrossJAdmissionSourceProposal,
  mergeRoutedEntityOutput,
  pruneSettledOutputs,
  summarizeAccountEnvelopeOutputs,
  type PlannedRemoteOutput,
  type RuntimeEntityInputRoutingResult,
  type RuntimeOutputRoutingDeps,
} from './pending';
import { enqueueSiblingLegResend } from '../mempool/propose-accounts-now';
import { planEntityOutputs } from './plan';
import { canDeliverCommittedOutput, committedOutboxPaused } from './readiness';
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
};

const buildOutputEnvelopeGroups = (
  env: RuntimeReplica,
  outputs: PlannedRemoteOutput[],
  graph: PreparedOutputGraph,
): OutputEnvelopeGroup[] => {
  const structuralOutputs = outputs.map(({ output }) => ({ ...output, runtimeId: '' }));
  for (const pair of selectPotentialCrossJAccountInputPairs(structuralOutputs, {
    allowDifferentSourceRuntimeFrames: true,
  })) {
    const sourcePlanned = outputs[pair.sourceInputIndex];
    const targetPlanned = outputs[pair.targetInputIndex];
    if (!sourcePlanned || !targetPlanned) {
      throw new Error(`CROSS_J_RUNTIME_PAIR_INDEX_MISSING:${pair.pairKey}`);
    }
    const sourceRuntimeId = normalizeRuntimeId(sourcePlanned.targetRuntimeId);
    const targetRuntimeId = normalizeRuntimeId(targetPlanned.targetRuntimeId);
    if (sourceRuntimeId !== targetRuntimeId) {
      throw new Error(
        `CROSS_J_RUNTIME_TOPOLOGY_INVALID:${pair.pairKey}:SIBLING_RUNTIME_SPLIT:` +
        `${sourceRuntimeId}:${targetRuntimeId}`,
      );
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
        .map(unit => ({ targetRuntimeId: group.targetRuntimeId, ...unit }));
    });
};

/** Reuse dispatch's exact cohort and destination order for the loop wake.
 * A ready socket cannot make a missing sibling dispatchable. New committed
 * inputs or a recipient readiness edge will wake the writer when work changes.
 */
export const hasDeliverableCommittedOutputs = (env: RuntimeReplica): boolean => {
  const state = env.infrastructure;
  if (!state || committedOutboxPaused(state)) return false;
  const outputs = (env.pendingNetworkOutputs ?? []).map(output => {
    if (!output.runtimeId) throw new Error('RUNTIME_NETWORK_OUTBOX_TARGET_MISSING');
    return { output: validateDeliverableEntityInput(output), targetRuntimeId: output.runtimeId };
  });
  // Dispatch stops at the first deferred envelope for each destination. A
  // later envelope to the same peer must not keep waking the writer.
  const blocked = new Set<string>();
  for (const group of buildOutputEnvelopeGroups(env, outputs, createPreparedOutputGraph())) {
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
  const state = deps.ensureRuntimeInfrastructure(env);
  if (state.directEntityInputsDispatch) {
    // A Runtime that owns a duplex direct server has one authoritative peer
    // socket map. Falling through to relay after a direct miss forks transport
    // ordering and can erase Account ACKs after synchronous outbox retirement.
    return dispatchDirectOutputEnvelope(env, group, sendable, envelope, state.directEntityInputsDispatch);
  }
  return dispatchP2POutputEnvelope(env, group, sendable, envelope, deps);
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
    const runtimeId = output.runtimeId;
    if (!runtimeId) throw new Error('RUNTIME_NETWORK_OUTBOX_TARGET_MISSING');
    perTarget.set(runtimeId, (perTarget.get(runtimeId) ?? 0) + 1);
  }
  const targets = [...perTarget].map(([runtimeId, count]) => ({
    runtimeId,
    count,
    deliverable: deferred.has(runtimeId) && canDeliverCommittedOutput(state, runtimeId, deferred.get(runtimeId)),
  }));
  // Every dispatch re-reports the same offline peer; log only when the retained set changes.
  const signature = targets.map(target => `${target.runtimeId}:${target.count}:${target.deliverable}`).join(',');
  if (state.lastRetainedOutboxReport === signature) return;
  state.lastRetainedOutboxReport = signature;
  routeLog.warn('output.retained', { runtimeId: env.runtimeId, retained: retained.length, targets });
};

const ackDeliveryKey = (output: DeliverableEntityInput, input: AccountInput): string =>
  safeStringify([output.runtimeId, output.from, output.entityId, output.signerId, input]);

// A peer-ready retry can put the same signed ACKs behind a deferred pair, one
// bundled with a successor and the other standalone. Once the pair has been
// accepted, send only the successor. Keep the original slots intact on defer.
const omitDeliveredPairAcks = (
  output: DeliverableEntityInput,
  delivered: ReadonlySet<string>,
): DeliverableEntityInput[] => {
  if (!output.entityTxs?.length) return [output];
  const entityTxs: typeof output.entityTxs = [];
  for (const tx of output.entityTxs) {
    if (tx.type === 'accountInput') {
      if (tx.data.kind === 'ack' && delivered.has(ackDeliveryKey(output, tx.data))) continue;
      if (tx.data.kind === 'ack_frame' && tx.data.ack) {
        const { proposal, ack, ...route } = tx.data;
        if (delivered.has(ackDeliveryKey(output, { ...route, kind: 'ack', ack }))) {
          entityTxs.push({ ...tx, data: { ...route, proposal } });
          continue;
        }
      }
    }
    entityTxs.push(tx);
  }
  return entityTxs.length ? [{ ...output, entityTxs }] : [];
};

export const dispatchEntityOutputs = (
  env: RuntimeReplica,
  outputs: PlannedRemoteOutput[],
  deps: RuntimeOutputRoutingDeps,
  graph: PreparedOutputGraph = createPreparedOutputGraph(),
): void => {
  const groups = buildOutputEnvelopeGroups(env, outputs, graph);
  env.pendingNetworkOutputs = outputs.flatMap(({ output }) => graph.split(output));
  const accepted = new Set<string>();
  const deliveredPairAcks = new Set<string>();
  const retire = (group: OutputEnvelopeGroup) => {
    for (const output of group.sources) accepted.add(graph.prepare(output).routeKey);
  };
  // A target whose envelope was retained keeps its later envelopes too, so
  // delivery to it stays in committed order.
  const retainedTargets = new Map<string, DeliverableEntityInput[]>();
  try {
    for (const group of groups) {
      if (!group.complete) {
        reportIncompleteCrossJCohort(group);
        for (const leg of group.outputs) enqueueSiblingLegResend(env, leg);
        continue;
      }
      if (retainedTargets.has(group.targetRuntimeId)) continue;
      const sendable = !group.atomic && deliveredPairAcks.size
        ? group.outputs.flatMap(output => omitDeliveredPairAcks(output, deliveredPairAcks))
        : group.outputs;
      if (sendable.length === 0) {
        retire(group);
        continue;
      }
      const envelope = buildRuntimeEntityInputsEnvelope(env, group.targetRuntimeId, sendable);
      traceAccountDeliveryHop('committed-output', envelope, {
        runtimeId: env.runtimeId,
        targetRuntimeId: group.targetRuntimeId,
        transport: deps.ensureRuntimeInfrastructure(env).directEntityInputsDispatch ? 'direct-server' : 'p2p-client',
      });
      if (group.atomic || sendable.some(isCrossJAdmissionSourceProposal)) {
        routeLog.info('crossj.admission_envelope_dispatch', {
          atomic: group.atomic,
          targetRuntimeId: group.targetRuntimeId,
          sourceRuntimeHeight: envelope.sourceRuntimeHeight,
          inputCount: sendable.length,
          outputs: summarizeAccountEnvelopeOutputs(sendable),
        });
      }
      if (!dispatchOutputEnvelope(env, group, sendable, envelope, deps)) {
        retainedTargets.set(group.targetRuntimeId, sendable);
        continue;
      }
      // Retirement follows exact accepted transport units. A later peer may still
      // be catching up or a send may fail: retain every untouched original slot.
      retire(group);
      if (group.atomic && sendable[0]?.atomicCrossJurisdictionPair?.phase === 'ack') {
        for (const output of sendable) {
          for (const tx of output.entityTxs ?? []) {
            if (tx.type === 'accountInput' && tx.data.kind === 'ack') deliveredPairAcks.add(ackDeliveryKey(output, tx.data));
          }
        }
      }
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
  const pendingBeforePlan = buildPendingNetworkOutputs(pruneSettledOutputs(env, [
    ...(env.pendingNetworkOutputs ?? []),
    originatedInput,
  ]), preparedOutputGraph);
  const { localOutputs, remoteOutputs } = planEntityOutputs(
    env,
    pendingBeforePlan,
    deps,
    preparedOutputGraph,
  );
  if (remoteOutputs.length > 0 && state.recoveryBackupBarrier) {
    throw new Error('DIRECT_NETWORK_SEND_REQUIRES_COMMITTED_RECOVERY_BACKUP');
  }
  dispatchEntityOutputs(env, remoteOutputs, deps, preparedOutputGraph);
  if (localOutputs.length > 0) {
    deps.enqueueRuntimeInputs(env, localOutputs, undefined, undefined, env.state.timestamp);
  }

  return {
    delivery: buildRoutingDeliveryResult({
      remoteCount: remoteOutputs.length,
      localCount: localOutputs.length,
      pendingCount: env.pendingNetworkOutputs?.length ?? 0,
    }),
  };
};
