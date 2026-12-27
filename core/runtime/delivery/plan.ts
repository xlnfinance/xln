import type { RuntimeReplica, RoutedEntityInput } from '../types';
import { entityInputHasCrossJurisdictionIntraRuntimeTx } from '../../extensions/cross-j/boundary';
import { createStructuredLogger, shortId } from '../../support/logger';
import { normalizeRuntimeId } from '../../protocol/identity/runtime-id';
import { compareStableText } from '../../protocol/serialization';
import { createPreparedOutputGraph, type PreparedOutputGraph } from './prepared-output';
import { resolveReplayOutputRuntimeRouteContext } from './replay-output-route';
import { validateDeliverableEntityInput } from './topology/routing-validation';
import { resolveBoardSeatRuntimeId } from './topology/board-seat';
import { getNextAuthority } from '../../entity/consensus/authority/board-activation';
import { resolveEffectiveRemoteTarget } from './readiness';
import {
  isTriggerOnlyOutput,
  isTxBearingOutput,
  dedupeEntityOutputs,
  resolveGossipBoardSignerIds,
  toDeliverableEntityInput,
  type PlannedRemoteOutput,
  type RuntimeOutputRoutingDeps,
} from './pending';

const routeLog = createStructuredLogger('network.route');

type PlannedEntityOutput =
  | { kind: 'local'; output: RoutedEntityInput }
  | { kind: 'remote'; output: PlannedRemoteOutput }
  | { kind: 'unrouted'; output: RoutedEntityInput };

const sameRecipient = (left: RoutedEntityInput, right: RoutedEntityInput): boolean =>
  left.entityId.toLowerCase() === right.entityId.toLowerCase() &&
  left.signerId.toLowerCase() === right.signerId.toLowerCase();

/**
 * Entity consensus between the members of one board, one of whom is hosted here.
 * Proposals, votes and precommits are addressed to nobody else. A follower also
 * forwards commands to its leader, and the leader may sit on an activated board.
 */
export const isBoardMessage = (env: RuntimeReplica, output: RoutedEntityInput): boolean => {
  if (isTriggerOnlyOutput(output)) return false;
  if (!isTxBearingOutput(output)) return true;
  if (entityInputHasCrossJurisdictionIntraRuntimeTx(output)) return false;
  const isMember = (board: { validators: readonly string[] }): boolean =>
    board.validators.some(validator => validator.toLowerCase() === output.signerId.toLowerCase());
  return [...env.state.eReplicas.values()].some(replica =>
    replica.entityId.toLowerCase() === output.entityId.toLowerCase() &&
    (isMember(replica.state.config) || isMember(getNextAuthority(env, replica).replica.state.config)));
};

/**
 * A co-signer normally runs its own wallet, and may never have opened it. Its
 * route is the one that seat signed for itself: an Entity-level route names this Runtime.
 * Without one the message is dropped, not parked and not a halt. Each replica keeps its own
 * part of the open height and sends it again once that seat is reachable (board-sync.ts).
 * The choice is made for the whole plan at once from evidence that replay has too.
 */
const planBoardMessage = (
  env: RuntimeReplica,
  output: RoutedEntityInput,
  outputs: readonly RoutedEntityInput[],
): PlannedEntityOutput | { kind: 'unreachable' } => {
  const persisted = normalizeRuntimeId(String(output.runtimeId || ''));
  const replay = resolveReplayOutputRuntimeRouteContext(
    env,
    output.entityId,
    output.signerId,
    output.sourceRuntimeFrame?.height,
  );
  let targetRuntimeId: string;
  if (replay.active) {
    if (replay.kind === 'retained') {
      targetRuntimeId = persisted;
    } else if (replay.route === undefined) {
      // Unreachable board messages are dropped live and omitted from WAL.
      if (persisted) {
        throw new Error(`REPLAY_OUTPUT_RUNTIME_ROUTE_MISSING:${output.entityId}:${output.signerId}`);
      }
      targetRuntimeId = '';
    } else if (replay.route === null) {
      throw new Error(`REPLAY_OUTPUT_RUNTIME_ROUTE_MISMATCH:${output.entityId}:${output.signerId}`);
    } else {
      if (persisted && persisted !== replay.route) {
        throw new Error(`REPLAY_OUTPUT_RUNTIME_ROUTE_MISMATCH:${output.entityId}:${output.signerId}`);
      }
      targetRuntimeId = replay.route;
    }
  } else {
    const retained = outputs.find(other => other.runtimeId && sameRecipient(other, output));
    targetRuntimeId = normalizeRuntimeId(
      resolveBoardSeatRuntimeId(env, output.signerId) ??
      retained?.runtimeId ?? '',
    );
  }
  if (targetRuntimeId && targetRuntimeId !== normalizeRuntimeId(String(env.runtimeId || ''))) {
    return { kind: 'remote', output: { output: toDeliverableEntityInput(output, targetRuntimeId), targetRuntimeId } };
  }
  env.warn('network', 'ROUTE_BOARD_MEMBER_UNREACHABLE', {
    entityId: output.entityId,
    signerId: output.signerId,
  }, output.entityId);
  return { kind: 'unreachable' };
};

const resolveFirstLocalSignerForEntity = (
  env: RuntimeReplica,
  entityId: string,
  deps: RuntimeOutputRoutingDeps,
): string | null => {
  const target = entityId.toLowerCase();
  const candidates: string[] = [];
  for (const replica of env.state.eReplicas.values()) {
    if (replica.entityId.toLowerCase() !== target) continue;
    if (deps.hasLocalSignerForEntitySigner(env, entityId, replica.signerId)) {
      candidates.push(replica.signerId);
    }
  }
  candidates.sort((left, right) => compareStableText(left.toLowerCase(), right.toLowerCase()));
  return candidates[0] ?? null;
};

const resolveLocalEntityOutput = (
  env: RuntimeReplica,
  output: RoutedEntityInput,
  outputs: readonly RoutedEntityInput[],
  deps: RuntimeOutputRoutingDeps,
): PlannedEntityOutput | { kind: 'unreachable' } | null => {
  if (deps.hasLocalSignerForEntitySigner(env, output.entityId, output.signerId)) {
    return { kind: 'local', output };
  }
  if (!deps.hasLocalSignerForEntity(env, output.entityId)) return null;
  if (isBoardMessage(env, output)) return planBoardMessage(env, output, outputs);

  if (isTriggerOnlyOutput(output)) {
    const triggerSignerId =
      deps.resolveSoleLocalSignerForEntity(env, output.entityId) ??
      resolveFirstLocalSignerForEntity(env, output.entityId, deps);
    if (triggerSignerId) {
      env.warn('network', 'ROUTE_RETARGET_LOCAL_TRIGGER_SIGNER', {
        entityId: output.entityId,
        inputSignerId: output.signerId,
        resolvedSignerId: triggerSignerId,
      }, output.entityId);
      return { kind: 'local', output: { ...output, signerId: triggerSignerId } };
    }
  }

  const resolvedSignerId = deps.resolveSoleLocalSignerForEntity(env, output.entityId);
  if (!resolvedSignerId) return null;

  const txTypes = (output.entityTxs || []).map(tx => tx.type);
  env.error?.('network', 'ROUTE_LOCAL_SIGNER_MISMATCH', {
    entityId: output.entityId,
    signerId: output.signerId,
    txTypes,
  }, output.entityId);
  throw new Error(
    'ROUTE_LOCAL_SIGNER_MISMATCH: entity=' + output.entityId +
    ' signer=' + output.signerId + ' txTypes=' + txTypes.join(','),
  );
};

const alignRemoteOutputSigner = (
  env: RuntimeReplica,
  output: RoutedEntityInput,
): RoutedEntityInput => {
  const gossipSignerIds = resolveGossipBoardSignerIds(env, output.entityId);
  const preferredSignerId = gossipSignerIds[0] || '';
  const outputSignerId = String(output.signerId || '').trim();
  if (!preferredSignerId || preferredSignerId.toLowerCase() === outputSignerId.toLowerCase()) {
    return output;
  }
  if (isTriggerOnlyOutput(output)) {
    env.warn?.('network', 'ROUTE_RETARGET_REMOTE_PROFILE_SIGNER', {
      entityId: output.entityId,
      inputSignerId: output.signerId,
      resolvedSignerId: preferredSignerId,
    }, output.entityId);
    return { ...output, signerId: preferredSignerId };
  }

  const signerKnown = gossipSignerIds.some(
    signerId => signerId.toLowerCase() === outputSignerId.toLowerCase(),
  );
  if (!isTxBearingOutput(output) || signerKnown) return output;
  // A tx-bearing output's signer comes from the counterparty's certified
  // Account Hanko. After a board rotation the gossip Profile can lag behind
  // it, in either order; the certified signer is authoritative (Rust binds
  // the route-table signer). A throw here halted the sender on every
  // frame-start re-plan of the retained output.
  env.warn?.('network', 'ROUTE_REMOTE_SIGNER_PROFILE_STALE', {
    entityId: output.entityId,
    signerId: output.signerId,
    profileSignerIds: gossipSignerIds,
    txTypes: (output.entityTxs || []).map(tx => tx.type),
  }, output.entityId);
  return output;
};

const bindVerifiedTargetRuntime = (
  env: RuntimeReplica,
  output: RoutedEntityInput,
  deps: RuntimeOutputRoutingDeps,
): { output: RoutedEntityInput; targetRuntimeId: string } => {
  const persisted = normalizeRuntimeId(String(output.runtimeId || ''));
  const replay = resolveReplayOutputRuntimeRouteContext(
    env,
    output.entityId,
    output.signerId,
    output.sourceRuntimeFrame?.height,
  );
  if (replay.active) {
    if (replay.kind === 'retained') {
      if (persisted) return { output, targetRuntimeId: persisted };
      const { runtimeId: _unused, ...unrouted } = output;
      return { output: unrouted, targetRuntimeId: '' };
    }
    if (replay.route === undefined) {
      throw new Error(`REPLAY_OUTPUT_RUNTIME_ROUTE_MISSING:${output.entityId}:${output.signerId}`);
    }
    if (replay.route === null) {
      if (persisted) {
        throw new Error(`REPLAY_OUTPUT_RUNTIME_ROUTE_MISMATCH:${output.entityId}:${output.signerId}`);
      }
      const { runtimeId: _unused, ...unrouted } = output;
      return { output: unrouted, targetRuntimeId: '' };
    }
    if (persisted && persisted !== replay.route) {
      throw new Error(`REPLAY_OUTPUT_RUNTIME_ROUTE_MISMATCH:${output.entityId}:${output.signerId}`);
    }
    return {
      output: persisted ? output : { ...output, runtimeId: replay.route },
      targetRuntimeId: replay.route,
    };
  }
  const rawResolved = deps.resolveRuntimeIdForEntity(env, output.entityId);
  const rawVerified = deps.getP2P(env)?.getVerifiedRuntimeRoute?.(output.entityId)?.runtimeId
    ?? env.infrastructure?.verifiedProfileRoutes?.get(output.entityId.toLowerCase())?.runtimeId;
  const { targetRuntimeId, verified, resolved, spoofedSelf } = resolveEffectiveRemoteTarget(
    env.runtimeId,
    persisted,
    rawVerified ?? undefined,
    rawResolved ?? undefined,
  );
  // Defense in depth: a peer-gossiped profile claiming our own runtimeId must
  // never overwrite a remote output destination and trigger ROUTE_STALE_SELF_HINT.
  if (spoofedSelf) {
    env.warn?.('network', 'ROUTE_SELF_PROFILE_IGNORED', {
      entityId: output.entityId,
      persistedRuntimeId: persisted || null,
      spoofedRuntimeId: spoofedSelf,
    });
  }
  let routed = output;

  // A transport-authenticated profile supersedes durable destinations and
  // short-lived hints after a peer moves to a new Runtime.
  if (verified && persisted !== verified) {
    const routeBindingData = {
      entityId: output.entityId,
      persistedRuntimeId: persisted || null,
      resolvedRuntimeId: verified,
    };
    if (persisted) env.warn?.('network', 'ROUTE_TARGET_RUNTIME_REBOUND', routeBindingData);
    else env.info?.('network', 'ROUTE_TARGET_RUNTIME_BOUND', routeBindingData);
    routed = { ...output, runtimeId: verified };
  } else if (persisted && resolved && persisted !== resolved) {
    // `verified` is either empty or equal to `persisted` on this branch, so
    // the change can never be verified here; it is only reported.
    env.warn?.('network', 'ROUTE_TARGET_RUNTIME_CHANGE_UNVERIFIED', {
      entityId: output.entityId,
      persistedRuntimeId: persisted,
      resolvedRuntimeId: resolved,
    });
  }
  return {
    output: routed,
    targetRuntimeId,
  };
};

const planRemoteEntityOutput = (
  env: RuntimeReplica,
  initialOutput: RoutedEntityInput,
  deps: RuntimeOutputRoutingDeps,
): PlannedEntityOutput => {
  const signedOutput = alignRemoteOutputSigner(env, initialOutput);
  // A `runtimeOutput` waits in the outbox for the profile of its recipient (awaitsRecipientProfile).
  const isRuntimeOutput = signedOutput.entityTxs?.length === 1 && signedOutput.entityTxs[0]?.type === 'runtimeOutput';
  if (!isRuntimeOutput && entityInputHasCrossJurisdictionIntraRuntimeTx(signedOutput)) {
    throw new Error(
      'CROSS_J_REMOTE_OUTPUT_FORBIDDEN: entity=' +
      String(signedOutput.entityId || '').toLowerCase() +
      ' txTypes=' + (signedOutput.entityTxs || []).map(tx => tx.type).join(','),
    );
  }
  const { output, targetRuntimeId } = bindVerifiedTargetRuntime(env, signedOutput, deps);
  routeLog.debug('plan.output', {
    entity: shortId(output.entityId),
    runtime: targetRuntimeId ? shortId(targetRuntimeId, 8) : 'unknown',
  });
  if (!targetRuntimeId) {
    const txTypes = (output.entityTxs || []).map(tx => tx.type);
    // Keep the committed output in the durable outbox with runtimeId omitted so
    // an absent peer profile never halts a Hub; the writer wakes once the signed
    // profile arrives (rememberVerifiedProfileRoute).
    env.warn?.('network', 'ROUTE_TARGET_RUNTIME_PENDING', {
      entityId: output.entityId,
      txTypes,
    });
    const { runtimeId: _unused, ...unrouted } = output;
    return { kind: 'unrouted', output: unrouted };
  }

  const localRuntimeId = normalizeRuntimeId(String(env.runtimeId || ''));
  if (localRuntimeId && targetRuntimeId === localRuntimeId) {
    env.error?.('network', 'ROUTE_STALE_SELF_HINT', {
      entityId: output.entityId,
      runtimeId: targetRuntimeId,
    });
    throw new Error(
      'ROUTE_STALE_SELF_HINT: entity=' + output.entityId + ' runtime=' + targetRuntimeId +
      ' txTypes=' + (output.entityTxs || []).map(tx => tx.type).join(','),
    );
  }
  return {
    kind: 'remote',
    output: { output: toDeliverableEntityInput(output, targetRuntimeId), targetRuntimeId },
  };
};

export const planEntityOutputs = (
  env: RuntimeReplica,
  outputs: RoutedEntityInput[],
  deps: RuntimeOutputRoutingDeps,
  graph: PreparedOutputGraph = createPreparedOutputGraph(),
): {
  localOutputs: RoutedEntityInput[];
  remoteOutputs: PlannedRemoteOutput[];
  orderedOutputs: RoutedEntityInput[];
  preparedOutputGraph: PreparedOutputGraph;
} => {
  const rawLocalOutputs: RoutedEntityInput[] = [];
  const rawOrderedOutputs: RoutedEntityInput[] = [];
  for (const output of dedupeEntityOutputs(outputs, graph)) {
    const decision = resolveLocalEntityOutput(env, output, outputs, deps) ??
      planRemoteEntityOutput(env, output, deps);
    if (decision.kind === 'local') {
      const runtimeId = normalizeRuntimeId(String(env.runtimeId ?? ''));
      if (!runtimeId) throw new Error('ROUTE_LOCAL_RUNTIME_ID_MISSING');
      const local = { ...decision.output, runtimeId };
      // A Runtime tx cap may admit just one tx from this lane. Each local
      // outbox row must therefore be independently retireable after commit.
      const txs = local.entityTxs ?? [];
      const rows = txs.length > 1 ? txs.map(tx => ({ ...local, entityTxs: [tx] })) : [local];
      for (const row of rows) {
        graph.prepare(row);
        rawLocalOutputs.push(row);
        // Trigger-only self-wakes carry no signed ACK/proposal payload and
        // belong only in RAM localContinuations, matching Rust BoundEntityOutput::Local.
        if (!isTriggerOnlyOutput(row)) rawOrderedOutputs.push(row);
      }
    } else if (decision.kind === 'remote') {
      graph.prepare(decision.output.output);
      rawOrderedOutputs.push(decision.output.output);
    } else if (decision.kind === 'unrouted') {
      graph.prepare(decision.output);
      rawOrderedOutputs.push(decision.output);
    }
  }
  const localOutputs = dedupeEntityOutputs(rawLocalOutputs, graph);
  const orderedOutputs = dedupeEntityOutputs(rawOrderedOutputs, graph);
  const localRouteKeys = new Set(localOutputs.map(row => graph.prepare(row).routeKey));
  const remoteOutputs: PlannedRemoteOutput[] = [];
  for (const row of orderedOutputs) {
    if (!row.runtimeId || localRouteKeys.has(graph.prepare(row).routeKey)) continue;
    const deliverable = validateDeliverableEntityInput(row);
    remoteOutputs.push({ output: deliverable, targetRuntimeId: deliverable.runtimeId });
  }
  return { localOutputs, remoteOutputs, orderedOutputs, preparedOutputGraph: graph };
};
