import type { RuntimeReplica, RoutedEntityInput } from '../types';
import { entityInputHasCrossJurisdictionIntraRuntimeTx } from '../../extensions/cross-j/boundary';
import { createStructuredLogger, shortId } from '../../support/logger';
import { normalizeRuntimeId } from '../../protocol/identity/runtime-id';
import { createPreparedOutputGraph, type PreparedOutputGraph } from './prepared-output';
import { resolveReplayOutputRuntimeRoute } from './replay-output-route';
import { resolveBoardSeatRuntimeId } from './topology/board-seat';
import { getNextAuthority } from '../../entity/consensus/authority/board-activation';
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
  | { kind: 'remote'; output: PlannedRemoteOutput };

const sameRecipient = (left: RoutedEntityInput, right: RoutedEntityInput): boolean =>
  left.entityId.toLowerCase() === right.entityId.toLowerCase() &&
  left.signerId.toLowerCase() === right.signerId.toLowerCase();

/**
 * Entity consensus between the members of one board, one of whom is hosted here.
 * Proposals, votes and precommits are addressed to nobody else. A follower also
 * forwards commands to its leader, and the leader may sit on an activated board.
 */
const isBoardMessage = (env: RuntimeReplica, output: RoutedEntityInput): boolean => {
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
  const retained = outputs.find(other => other.runtimeId && sameRecipient(other, output));
  const targetRuntimeId = normalizeRuntimeId(
    resolveReplayOutputRuntimeRoute(env, output.entityId, output.signerId) ??
    resolveBoardSeatRuntimeId(env, output.signerId) ??
    retained?.runtimeId ?? '',
  );
  if (targetRuntimeId && targetRuntimeId !== normalizeRuntimeId(String(env.runtimeId || ''))) {
    return { kind: 'remote', output: { output: toDeliverableEntityInput(output, targetRuntimeId), targetRuntimeId } };
  }
  env.warn('network', 'ROUTE_BOARD_MEMBER_UNREACHABLE', {
    entityId: output.entityId,
    signerId: output.signerId,
  }, output.entityId);
  return { kind: 'unreachable' };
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

  const resolvedSignerId = deps.resolveSoleLocalSignerForEntity(env, output.entityId);
  if (!resolvedSignerId) return null;
  if (isTriggerOnlyOutput(output)) {
    env.warn('network', 'ROUTE_RETARGET_LOCAL_TRIGGER_SIGNER', {
      entityId: output.entityId,
      inputSignerId: output.signerId,
      resolvedSignerId,
    }, output.entityId);
    return { kind: 'local', output: { ...output, signerId: resolvedSignerId } };
  }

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
  const replay = resolveReplayOutputRuntimeRoute(env, output.entityId, output.signerId);
  if (replay) {
    if (persisted && persisted !== replay) {
      throw new Error(`REPLAY_OUTPUT_RUNTIME_ROUTE_MISMATCH:${output.entityId}:${output.signerId}`);
    }
    return {
      output: persisted ? output : { ...output, runtimeId: replay },
      targetRuntimeId: replay,
    };
  }
  const resolved = deps.resolveRuntimeIdForEntity(env, output.entityId);
  const localRuntimeId = normalizeRuntimeId(String(env.runtimeId || ''));
  const rawVerified = normalizeRuntimeId(
    deps.getP2P(env)?.getVerifiedRuntimeRoute?.(output.entityId)?.runtimeId ?? '',
  );
  // Defense in depth: a peer-gossiped profile claiming our own runtimeId must
  // never overwrite a remote output destination and trigger ROUTE_STALE_SELF_HINT.
  let verified = rawVerified;
  if (localRuntimeId && rawVerified === localRuntimeId) {
    env.warn?.('network', 'ROUTE_SELF_PROFILE_IGNORED', {
      entityId: output.entityId,
      persistedRuntimeId: persisted || null,
      spoofedRuntimeId: rawVerified,
    });
    verified = '';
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
    targetRuntimeId: normalizeRuntimeId(String(routed.runtimeId || '')) || verified || resolved || '',
  };
};

const planRemoteEntityOutput = (
  env: RuntimeReplica,
  initialOutput: RoutedEntityInput,
  deps: RuntimeOutputRoutingDeps,
): PlannedEntityOutput => {
  const signedOutput = alignRemoteOutputSigner(env, initialOutput);
  const { output, targetRuntimeId } = bindVerifiedTargetRuntime(env, signedOutput, deps);
  routeLog.debug('plan.output', {
    entity: shortId(output.entityId),
    runtime: targetRuntimeId ? shortId(targetRuntimeId, 8) : 'unknown',
  });
  if (!targetRuntimeId) {
    const txTypes = (output.entityTxs || []).map(tx => tx.type);
    env.error?.('network', 'ROUTE_TARGET_RUNTIME_UNKNOWN', {
      entityId: output.entityId,
      txTypes,
      output,
    });
    // A committed financial output cannot be parked for an implicit retry:
    // either routing is complete before dispatch or this Runtime halts with
    // the exact unsent output still present in its durable outbox.
    throw new Error(
      'ROUTE_TARGET_RUNTIME_UNKNOWN: entity=' + output.entityId +
      ' txTypes=' + txTypes.join(','),
    );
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
  const runtimeOutput = output.entityTxs?.length === 1 &&
    output.entityTxs[0]?.type === 'runtimeOutput'
    ? output.entityTxs[0]
    : null;
  if (runtimeOutput) {
    // Replay already bound this exact Entity/signer through the hash-verified
    // WAL frame's outbox. Live profile routes are volatile and cannot replace
    // that committed evidence; outside replay the signer-bound profile is required.
    const replayRuntimeId = resolveReplayOutputRuntimeRoute(env, output.entityId, output.signerId);
    const signerBoundRuntimeId = normalizeRuntimeId(
      replayRuntimeId ?? deps.resolveRuntimeIdForCrossJurisdictionEntity(
        env,
        output.entityId,
        output.signerId,
      ) ?? '',
    );
    if (!signerBoundRuntimeId || signerBoundRuntimeId !== targetRuntimeId) {
      throw new Error(
        `CROSS_J_RUNTIME_OUTPUT_TARGET_UNVERIFIED:${output.entityId}:` +
          `${output.signerId}:${targetRuntimeId || 'missing'}`,
      );
    }
  } else if (entityInputHasCrossJurisdictionIntraRuntimeTx(output)) {
    throw new Error(
      'CROSS_J_REMOTE_OUTPUT_FORBIDDEN: entity=' +
      String(output.entityId || '').toLowerCase() + ' targetRuntime=' + targetRuntimeId +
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
  const localOutputs: RoutedEntityInput[] = [];
  const remoteOutputs: PlannedRemoteOutput[] = [];
  const orderedOutputs: RoutedEntityInput[] = [];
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
        localOutputs.push(row);
        // Trigger-only self-wakes carry no signed ACK/proposal payload and
        // belong only in RAM localContinuations, matching Rust BoundEntityOutput::Local.
        if (!isTriggerOnlyOutput(row)) orderedOutputs.push(row);
      }
    } else if (decision.kind === 'remote') {
      graph.prepare(decision.output.output);
      remoteOutputs.push(decision.output);
      orderedOutputs.push(decision.output.output);
    }
  }
  return { localOutputs, remoteOutputs, orderedOutputs, preparedOutputGraph: graph };
};
