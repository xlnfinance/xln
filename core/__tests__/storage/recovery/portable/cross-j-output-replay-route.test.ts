import { expect, test } from 'bun:test';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../../account/crypto';
import { createEmptyEnv } from '../../../../runtime';
import { createRuntimeRoutingApi } from '../../../../runtime/loop/loop-routing';
import { notifyRuntimeStateChanged } from '../../../../runtime/frame/notifications';
import { planEntityOutputs } from '../../../../runtime/delivery/plan';
import {
  clearReplayOutputRuntimeRoutes,
  installReplayOutputRuntimeRoutes,
} from '../../../../runtime/delivery/replay-output-route';
import {
  assertRecoveryOutboxMatches,
  selectRetainedRecoveryOutbox,
} from '../../../../node/storage/recovery/journal/verification';
import { computeRuntimeOutputCommitment } from '../../../../node/storage/wal/outbox-payload';
import { materializeSeatOutputs } from '../../../../entity/consensus/output/publication';
import { applyRecoveryRuntimeOutputPlan } from '../../../../runtime/delivery/recovery-output';
import { boardSeatEntityId } from '../../../../runtime/delivery/topology/board-seat';
import type { RoutedEntityInput } from '../../../../runtime/types';

test('replay preserves the exact WAL cross-j target without volatile profile authority', () => {
  const env = createEmptyEnv('cross-j-wal-route-evidence');
  const deps = createRuntimeRoutingApi({ notifyEnvChange: notifyRuntimeStateChanged }).getRuntimeOutputRoutingDeps();
  const output: RoutedEntityInput = {
    entityId: `0x${'22'.repeat(32)}`, signerId: `0x${'33'.repeat(20)}`,
    runtimeId: `0x${'44'.repeat(20)}`, sourceRuntimeFrame: { height: 19, timestamp: 1900 },
    entityTxs: [{ type: 'runtimeOutput', data: {
      protocol: 'cross-j', sourceEntityId: `0x${'11'.repeat(32)}`, sourceSignerId: env.runtimeId!,
      targetEntityId: `0x${'22'.repeat(32)}`,
      entityTxs: [{ type: 'crossJurisdictionFillNotice', data: {
        orderId: 'wal-cross-route', fillSeq: 1,
      } }],
    } }],
  };
  installReplayOutputRuntimeRoutes(env, [output]);
  try {
    expect(planEntityOutputs(env, [output], deps).remoteOutputs[0]?.output).toEqual(output);
    expect(env.infrastructure?.verifiedProfileRoutes?.size ?? 0).toBe(0);
    expect(() => planEntityOutputs(env, [{ ...output, runtimeId: `0x${'66'.repeat(20)}` }], deps))
      .toThrow('REPLAY_OUTPUT_RUNTIME_ROUTE_MISMATCH');
  } finally {
    clearReplayOutputRuntimeRoutes(env);
  }
});

test('replay and recovery retain an unrouted output without volatile gossip or throw', () => {
  const env = createEmptyEnv('cross-j-wal-unrouted-evidence');
  const deps = createRuntimeRoutingApi({ notifyEnvChange: notifyRuntimeStateChanged }).getRuntimeOutputRoutingDeps();
  const peerEntity = `0x${'22'.repeat(32)}`;
  const peerSigner = `0x${'33'.repeat(20)}`;
  const unrouted: RoutedEntityInput = {
    entityId: peerEntity, signerId: peerSigner,
    sourceRuntimeFrame: { height: 19, timestamp: 1900 },
    entityTxs: [{ type: 'runtimeOutput', data: {
      protocol: 'cross-j', sourceEntityId: `0x${'11'.repeat(32)}`, sourceSignerId: env.runtimeId!,
      targetEntityId: peerEntity,
      entityTxs: [{ type: 'crossJurisdictionFillNotice', data: {
        orderId: 'wal-cross-unrouted', fillSeq: 1,
      } }],
    } }],
  };
  // Retained unrouted row from an earlier frame survives WAL verification.
  const retained = selectRetainedRecoveryOutbox([unrouted], [unrouted], 20);
  expect(retained).toHaveLength(1);
  expect(retained[0]?.runtimeId).toBeUndefined();

  // Even if live gossip knows a runtime, replay must reproduce both current and retained unrouted rows unrouted.
  env.infrastructure = {
    verifiedProfileRoutes: new Map([[peerEntity.toLowerCase(), {
      runtimeId: `0x${'44'.repeat(20)}`,
      runtimeSignerId: peerSigner,
      runtimeEncPubKey: `0x${'55'.repeat(32)}`,
      lastUpdated: 2000,
    }]]),
  };
  installReplayOutputRuntimeRoutes(env, [unrouted], 19);
  try {
    const plan = planEntityOutputs(env, [unrouted], deps);
    expect(plan.remoteOutputs).toEqual([]);
    expect(plan.localOutputs).toEqual([]);
    expect(plan.orderedOutputs).toHaveLength(1);
    expect(plan.orderedOutputs[0]?.runtimeId).toBeUndefined();
    expect(() => planEntityOutputs(env, [{ ...unrouted, runtimeId: `0x${'66'.repeat(20)}` }], deps))
      .toThrow('REPLAY_OUTPUT_RUNTIME_ROUTE_MISMATCH');
  } finally {
    clearReplayOutputRuntimeRoutes(env);
  }

  // Height 20 with NO fresh row for the peer: retained h=19 unrouted row must NOT leak live gossip.
  installReplayOutputRuntimeRoutes(env, [unrouted], 20);
  try {
    const plan = planEntityOutputs(env, retained, deps);
    expect(plan.remoteOutputs).toEqual([]);
    expect(plan.orderedOutputs).toHaveLength(1);
    expect(plan.orderedOutputs[0]?.runtimeId).toBeUndefined();
    expect(() => assertRecoveryOutboxMatches(
      [unrouted],
      plan.orderedOutputs,
      computeRuntimeOutputCommitment([unrouted]),
      20,
    )).not.toThrow();
  } finally {
    clearReplayOutputRuntimeRoutes(env);
  }
});

test('height-scoped replay preserves retained route A alongside fresh unrouted or route B', () => {
  const env = createEmptyEnv('cross-j-wal-mixed-height-routes');
  const deps = createRuntimeRoutingApi({ notifyEnvChange: notifyRuntimeStateChanged }).getRuntimeOutputRoutingDeps();
  const peerEntity = `0x${'22'.repeat(32)}`;
  const peerSigner = `0x${'33'.repeat(20)}`;
  const runtimeA = `0x${'44'.repeat(20)}`;
  const runtimeB = `0x${'66'.repeat(20)}`;
  const makeOutput = (height: number, orderId: string, runtimeId?: string): RoutedEntityInput => ({
    entityId: peerEntity,
    signerId: peerSigner,
    ...(runtimeId ? { runtimeId } : {}),
    sourceRuntimeFrame: { height, timestamp: height * 100 },
    entityTxs: [{ type: 'runtimeOutput', data: {
      protocol: 'cross-j', sourceEntityId: `0x${'11'.repeat(32)}`, sourceSignerId: env.runtimeId!,
      targetEntityId: peerEntity,
      entityTxs: [{ type: 'crossJurisdictionFillNotice', data: { orderId, fillSeq: 1 } }],
    } }],
  });

  // Case 1: retained h=19 routed A + fresh h=20 unrouted.
  const retainedA = makeOutput(19, 'ord-a', runtimeA);
  const freshUnrouted = makeOutput(20, 'ord-b');
  installReplayOutputRuntimeRoutes(env, [retainedA, freshUnrouted], 20);
  try {
    const plan = planEntityOutputs(env, [retainedA, freshUnrouted], deps);
    expect(plan.orderedOutputs.map(row => row.runtimeId)).toEqual([runtimeA, undefined]);
    expect(plan.remoteOutputs.map(row => row.targetRuntimeId)).toEqual([runtimeA]);
    expect(() => assertRecoveryOutboxMatches(
      [retainedA, freshUnrouted],
      plan.orderedOutputs,
      computeRuntimeOutputCommitment([retainedA, freshUnrouted]),
      20,
    )).not.toThrow();
  } finally {
    clearReplayOutputRuntimeRoutes(env);
  }

  // Case 2: retained h=19 routed A + fresh h=20 routed B.
  const freshB = makeOutput(20, 'ord-c', runtimeB);
  installReplayOutputRuntimeRoutes(env, [retainedA, freshB], 20);
  try {
    const plan = planEntityOutputs(env, [retainedA, freshB], deps);
    expect(plan.orderedOutputs.map(row => row.runtimeId)).toEqual([runtimeA, runtimeB]);
    expect(plan.remoteOutputs.map(row => row.targetRuntimeId)).toEqual([runtimeA, runtimeB]);
  } finally {
    clearReplayOutputRuntimeRoutes(env);
  }

  // Case 3: current-frame row absent from recorded routes fails loudly instead of consulting gossip.
  env.infrastructure = {
    verifiedProfileRoutes: new Map([[peerEntity.toLowerCase(), {
      runtimeId: runtimeA,
      runtimeSignerId: peerSigner,
      runtimeEncPubKey: `0x${'55'.repeat(32)}`,
      lastUpdated: 2000,
    }]]),
  };
  installReplayOutputRuntimeRoutes(env, [retainedA], 20);
  try {
    expect(() => planEntityOutputs(env, [retainedA, freshUnrouted], deps))
      .toThrow('REPLAY_OUTPUT_RUNTIME_ROUTE_MISSING');
  } finally {
    clearReplayOutputRuntimeRoutes(env);
  }
});

test('board message replay checks missing, null, and conflicting routes strictly', () => {
  const env = createEmptyEnv('board-msg-replay-routes');
  const entityId = `0x${'71'.repeat(32)}`;
  const localSeat = `0x${'72'.repeat(20)}`;
  const peerSeat = `0x${'73'.repeat(20)}`;
  const runtimeA = `0x${'74'.repeat(20)}`;
  const runtimeB = `0x${'75'.repeat(20)}`;
  env.state.eReplicas.set(`${entityId}:${localSeat}`, {
    entityId,
    signerId: localSeat,
    state: { config: { validators: [localSeat, peerSeat] } },
  } as any);
  const baseDeps = createRuntimeRoutingApi({ notifyEnvChange: notifyRuntimeStateChanged }).getRuntimeOutputRoutingDeps();
  const deps = {
    ...baseDeps,
    hasLocalSignerForEntity: (_env: typeof env, id: string) => id.toLowerCase() === entityId,
    hasLocalSignerForEntitySigner: (_env: typeof env, id: string, signer: string) =>
      id.toLowerCase() === entityId && signer.toLowerCase() === localSeat,
  };
  const makeBoardMsg = (runtimeId?: string): RoutedEntityInput => ({
    entityId,
    signerId: peerSeat,
    ...(runtimeId ? { runtimeId } : {}),
    sourceRuntimeFrame: { height: 10, timestamp: 1000 },
    bftMessage: { kind: 'sync', signerId: localSeat, ask: true },
  });

  // Unpersisted + absent from WAL -> dropped silently (offline co-signer live parity).
  installReplayOutputRuntimeRoutes(env, [], 10);
  try {
    const plan = planEntityOutputs(env, [makeBoardMsg()], deps);
    expect(plan.remoteOutputs).toEqual([]);
    expect(plan.orderedOutputs).toEqual([]);
    // Persisted route absent from WAL -> REPLAY_OUTPUT_RUNTIME_ROUTE_MISSING.
    expect(() => planEntityOutputs(env, [makeBoardMsg(runtimeA)], deps))
      .toThrow('REPLAY_OUTPUT_RUNTIME_ROUTE_MISSING');
  } finally {
    clearReplayOutputRuntimeRoutes(env);
  }

  // Explicitly null route in WAL -> REPLAY_OUTPUT_RUNTIME_ROUTE_MISMATCH.
  installReplayOutputRuntimeRoutes(env, [makeBoardMsg()], 10);
  try {
    expect(() => planEntityOutputs(env, [makeBoardMsg(runtimeA)], deps))
      .toThrow('REPLAY_OUTPUT_RUNTIME_ROUTE_MISMATCH');
  } finally {
    clearReplayOutputRuntimeRoutes(env);
  }

  // Conflicting A/B -> MISMATCH; matching A/A -> routed A.
  installReplayOutputRuntimeRoutes(env, [makeBoardMsg(runtimeB)], 10);
  try {
    expect(() => planEntityOutputs(env, [makeBoardMsg(runtimeA)], deps))
      .toThrow('REPLAY_OUTPUT_RUNTIME_ROUTE_MISMATCH');
  } finally {
    clearReplayOutputRuntimeRoutes(env);
  }

  installReplayOutputRuntimeRoutes(env, [makeBoardMsg(runtimeA)], 10);
  try {
    const plan = planEntityOutputs(env, [makeBoardMsg(runtimeA)], deps);
    expect(plan.remoteOutputs.map(row => row.targetRuntimeId)).toEqual([runtimeA]);
  } finally {
    clearReplayOutputRuntimeRoutes(env);
  }
});

test('multi-seat board self-wake stays local so replay never hits mismatch or conflict', () => {
  const entityId = `0x${'81'.repeat(32)}`;
  const seed = 'multi-seat-wake-replay-test';
  const seatA = deriveSignerAddressSync(seed, 'seatA').toLowerCase();
  const seatB = deriveSignerAddressSync(seed, 'seatB').toLowerCase();
  const seatC = deriveSignerAddressSync(seed, 'seatC').toLowerCase();
  const observerD = deriveSignerAddressSync(seed, 'observerD').toLowerCase();
  const [lowerLocalSeat, higherLocalSeat] = seatB < seatC ? [seatB, seatC] : [seatC, seatB];
  const runtimeA = `0x${'86'.repeat(20)}`;
  const seatAEntityId = boardSeatEntityId(seatA);
  if (!seatAEntityId) throw new Error('BOARD_SEAT_ENTITY_ID_MISSING');

  const boardState = {
    entityId,
    config: { validators: [seatA, seatB, seatC], threshold: 2n, shares: { [seatA]: 1n, [seatB]: 1n, [seatC]: 1n } },
  } as any;
  const emptyWake = { entityId, signerId: seatA, entityTxs: [] };

  // materializeSeatOutputs binds empty self-wake to emitting board seats and drops for non-board observer.
  const wakeB = materializeSeatOutputs([emptyWake], boardState, seatB, seatB);
  const wakeC = materializeSeatOutputs([emptyWake], boardState, seatC, seatB);
  const wakeD = materializeSeatOutputs([emptyWake], boardState, observerD, seatB);
  expect(wakeB.map(row => row.signerId)).toEqual([seatB]);
  expect(wakeC.map(row => row.signerId)).toEqual([seatC]);
  expect(wakeD).toEqual([]);

  // Single-validator entity retains unchanged wake emission.
  const singleWake = materializeSeatOutputs(
    [emptyWake],
    { entityId, config: { validators: [seatA] } } as any,
    seatA,
    seatA,
  );
  expect(singleWake).toEqual([emptyWake]);

  const makeEnv = (withSeatARoute: boolean) => {
    const env = createEmptyEnv(`multi-seat-wake-${withSeatARoute ? 'routed' : 'offline'}`);
    env.state.height = 12;
    env.state.timestamp = 1200;
    registerSignerKey(env, seatB, deriveSignerKeySync(seed, 'seatB'));
    registerSignerKey(env, seatC, deriveSignerKeySync(seed, 'seatC'));
    // Insert the higher signer id before the lower one so deterministic selection cannot depend on Map order.
    env.state.eReplicas.set(`${entityId}:${higherLocalSeat}`, { entityId, signerId: higherLocalSeat, state: boardState } as any);
    env.state.eReplicas.set(`${entityId}:${lowerLocalSeat}`, { entityId, signerId: lowerLocalSeat, state: boardState } as any);
    if (withSeatARoute) {
      env.infrastructure = {
        verifiedProfileRoutes: new Map([[seatAEntityId, {
          runtimeId: runtimeA,
          runtimeSignerId: seatA,
          runtimeEncPubKey: `0x${'87'.repeat(32)}`,
          lastUpdated: 1200,
        }]]),
      };
    }
    return env;
  };
  const deps = createRuntimeRoutingApi({ notifyEnvChange: notifyRuntimeStateChanged }).getRuntimeOutputRoutingDeps();
  const boardMsgForA: RoutedEntityInput = {
    entityId,
    signerId: seatA,
    sourceRuntimeFrame: { height: 12, timestamp: 1200 },
    bftMessage: { kind: 'sync', signerId: seatB, ask: true },
  };

  // Case (a): seat A unreachable -> WAL has 0 rows, replay matches exactly (no MISMATCH).
  const liveA = makeEnv(false);
  const livePlanA = applyRecoveryRuntimeOutputPlan(
    liveA,
    [...wakeB.map(row => ({ ...row, signerId: row.signerId ?? seatB })), boardMsgForA],
    deps,
    () => {},
  );
  expect(livePlanA.orderedOutputs).toEqual([]);
  const replayA = makeEnv(false);
  installReplayOutputRuntimeRoutes(replayA, livePlanA.orderedOutputs, 12);
  try {
    const replayPlanA = applyRecoveryRuntimeOutputPlan(
      replayA,
      [...wakeB.map(row => ({ ...row, signerId: row.signerId ?? seatB })), boardMsgForA],
      deps,
      () => {},
    );
    expect(() => assertRecoveryOutboxMatches(
      livePlanA.orderedOutputs,
      replayPlanA.orderedOutputs,
      computeRuntimeOutputCommitment(livePlanA.orderedOutputs),
      12,
    )).not.toThrow();
  } finally {
    clearReplayOutputRuntimeRoutes(replayA);
  }

  // Case (b): only seat A route known -> WAL has only boardMsg to runtimeA, replay matches (no CONFLICT).
  const liveB = makeEnv(true);
  const livePlanB = applyRecoveryRuntimeOutputPlan(
    liveB,
    [...wakeB.map(row => ({ ...row, signerId: row.signerId ?? seatB })), boardMsgForA],
    deps,
    () => {},
  );
  expect(livePlanB.orderedOutputs).toHaveLength(1);
  expect(livePlanB.orderedOutputs[0]?.runtimeId).toBe(runtimeA);
  const replayB = makeEnv(true);
  installReplayOutputRuntimeRoutes(replayB, livePlanB.orderedOutputs, 12);
  try {
    const replayPlanB = applyRecoveryRuntimeOutputPlan(
      replayB,
      [...wakeB.map(row => ({ ...row, signerId: row.signerId ?? seatB })), boardMsgForA],
      deps,
      () => {},
    );
    expect(() => assertRecoveryOutboxMatches(
      livePlanB.orderedOutputs,
      replayPlanB.orderedOutputs,
      computeRuntimeOutputCommitment(livePlanB.orderedOutputs),
      12,
    )).not.toThrow();
  } finally {
    clearReplayOutputRuntimeRoutes(replayB);
  }

  // Defense-in-depth: explicit trigger-only wake targeting absent seat A with 2 local seats routes locally
  // to the lexicographically lowest local signer regardless of eReplicas insertion order.
  const directEnv = makeEnv(false);
  const directPlan = planEntityOutputs(
    directEnv,
    [{ entityId, signerId: seatA, sourceRuntimeFrame: { height: 12, timestamp: 1200 }, entityTxs: [] }],
    deps,
  );
  expect(directPlan.orderedOutputs).toEqual([]);
  expect(directPlan.localOutputs.map(row => row.signerId)).toEqual([lowerLocalSeat]);
});
