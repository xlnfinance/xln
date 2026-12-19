import { describe, expect, test } from 'bun:test';

import {
  assertRuntimeCommandReady,
  haltRuntimeRequiresOperator,
  inferRuntimeLifecyclePhase,
  transitionRuntimeLifecycle,
} from '../../../runtime/replica/lifecycle';
import {
  createEmptyEnv,
  resumeRuntimeAfterPersistenceQuiesce,
  resumeRuntimeLoop,
  startRuntimeLoop,
  stopRuntimeLoopAndWait,
  waitForRuntimeProcessingIdle,
} from '../../../runtime';
import type { RuntimeReplica } from '../../../runtime/types';
import { reportFatalLoopError } from '../../../runtime/loop/loop-failure';
import { registerRuntimePublishedCallback, type RuntimePublishedNotice } from '../../../runtime/loop/loop-environment';
import { setRuntimeDeliveryReady } from '../../../runtime/envelope/p2p-lifecycle';

describe('runtime lifecycle', () => {
  test('uses one explicit phase as the lifecycle source of truth', () => {
    const state: NonNullable<RuntimeReplica['infrastructure']> = {
      lifecyclePhase: 'booting',
      loopActive: false,
      halted: false,
    };

    expect(transitionRuntimeLifecycle(state, 'running')).toBe('running');
    expect(state).toMatchObject({ lifecyclePhase: 'running', loopActive: true, halted: false });
    expect(transitionRuntimeLifecycle(state, 'quiescing')).toBe('quiescing');
    expect(state).toMatchObject({ lifecyclePhase: 'quiescing', loopActive: false, persistenceQuiescing: true });
    expect(transitionRuntimeLifecycle(state, 'stopped')).toBe('stopped');
    expect(inferRuntimeLifecyclePhase(state)).toBe('stopped');
    expect(transitionRuntimeLifecycle(state, 'quiescing')).toBe('quiescing');
    expect(transitionRuntimeLifecycle(state, 'stopped')).toBe('stopped');
  });

  test('halted is terminal and cannot self-resurrect', () => {
    const state: NonNullable<RuntimeReplica['infrastructure']> = { lifecyclePhase: 'halted', halted: true };
    expect(() => transitionRuntimeLifecycle(state, 'running')).toThrow(
      /RUNTIME_LIFECYCLE_INVALID_TRANSITION: halted->running/,
    );
  });

  test('halts only the failed Runtime and keeps the host process live', async () => {
    const failed = createEmptyEnv('runtime-failed');
    const healthy = createEmptyEnv('runtime-healthy');
    healthy.infrastructure = { lifecyclePhase: 'running', loopActive: true };
    await reportFatalLoopError(
      failed,
      undefined,
      new Error('MONEY_INVARIANT_BROKEN'),
    );

    expect(failed.infrastructure).toMatchObject({
      lifecyclePhase: 'halted',
      halted: true,
      operatorStatus: 'HALTED_REQUIRES_OPERATOR',
    });
    expect(() => assertRuntimeCommandReady(failed)).toThrow(
      'RUNTIME_COMMAND_NOT_READY:HALTED_REQUIRES_OPERATOR',
    );
    expect(healthy.infrastructure?.lifecyclePhase).toBe('running');
    expect(healthy.infrastructure?.halted).not.toBe(true);
    expect(() => assertRuntimeCommandReady(healthy)).not.toThrow();
  });

  test('a terminal halt publishes readiness without exposing the uncommitted next frame', () => {
    const env = createEmptyEnv('runtime-halt-publication');
    env.infrastructure = { lifecyclePhase: 'running', loopActive: true };
    env.state.height = 4;
    env.state.timestamp = 100;
    const notices: RuntimePublishedNotice[] = [];
    const unsubscribe = registerRuntimePublishedCallback(env, notice => notices.push(notice));
    // Transport can fail while H+1 is being built. Observers must retain H.
    env.infrastructure.stateMutationInFlight = true;
    env.state.height = 5;
    env.state.timestamp = 200;
    haltRuntimeRequiresOperator(env, new Error('DIRECT_DUPLICATE_RUNTIME_SESSION'));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ height: 4, timestamp: 100,
      lifecyclePhase: 'halted', commandReady: false, commandReadyReason: 'HALTED_REQUIRES_OPERATOR' });
    expect(Object.isFrozen(notices[0])).toBe(true);
    unsubscribe();
    expect(env.infrastructure.runtimeHaltCallbacks?.size).toBe(0);
    expect(env.infrastructure.envChangeCallbacks?.size).toBe(0);
  });

  test('admits commands only while running without a persistence fence', () => {
    const env = createEmptyEnv('runtime-command-readiness');

    for (const phase of ['booting', 'quiescing', 'stopped', 'halted'] as const) {
      env.infrastructure = { lifecyclePhase: phase };
      expect(() => assertRuntimeCommandReady(env)).toThrow(
        `RUNTIME_COMMAND_NOT_READY:phase=${phase}`,
      );
    }

    env.infrastructure = { lifecyclePhase: 'running', loopActive: true };
    expect(() => assertRuntimeCommandReady(env)).not.toThrow();

    env.infrastructure.persistencePaused = true;
    expect(() => assertRuntimeCommandReady(env)).toThrow(
      'RUNTIME_COMMAND_NOT_READY:persistence-fenced',
    );
  });

  test('requires explicit resume after a quiesced loop drains', async () => {
    const env = createEmptyEnv('runtime-explicit-resume');
    startRuntimeLoop(env);
    expect(await stopRuntimeLoopAndWait(env)).toBe(true);
    expect(env.infrastructure?.lifecyclePhase).toBe('quiescing');

    resumeRuntimeLoop(env);

    expect(env.infrastructure?.lifecyclePhase).toBe('running');
    env.infrastructure?.stopLoop?.();
  });

  test('closes new commands through J catchup without changing committed state', () => {
    const env = createEmptyEnv('runtime-j-catchup-readiness');
    env.infrastructure = { lifecyclePhase: 'running', loopActive: true };
    const committedState = env.state;
    setRuntimeDeliveryReady(env, false);
    expect(() => assertRuntimeCommandReady(env)).toThrow('RUNTIME_COMMAND_NOT_READY:j-catchup');
    expect(env.state).toBe(committedState);
    setRuntimeDeliveryReady(env, true);
    expect(() => assertRuntimeCommandReady(env)).not.toThrow();
    expect(env.state).toBe(committedState);
  });

  test('a supervised restore holds even bootstrap commands until the local watcher drain releases it', () => {
    const env = createEmptyEnv('supervised-watcher-command-hold');
    env.infrastructure = { lifecyclePhase: 'running', loopActive: true, supervisedObservation: true };
    const join = {
      entityInputs: [],
      runtimeTxs: [{ type: 'importJ' as const, data: { name: 'local', chainId: 31_337, ticker: 'SIM', rpcs: [] } }],
    };
    setRuntimeDeliveryReady(env, false);
    expect(() => assertRuntimeCommandReady(env, join)).toThrow('RUNTIME_COMMAND_NOT_READY:j-catchup');
    expect(() => setRuntimeDeliveryReady(env, true)).toThrow('STARTUP_HOLD_NOT_RELEASED');
    expect(env.infrastructure.entityInputsReady).toBe(false);
    delete env.infrastructure.supervisedObservation;
    expect(() => assertRuntimeCommandReady(env, join)).not.toThrow();
    expect(() => assertRuntimeCommandReady(env)).toThrow('RUNTIME_COMMAND_NOT_READY:j-catchup');
    setRuntimeDeliveryReady(env, true);
    expect(() => assertRuntimeCommandReady(env)).not.toThrow();
  });

  test('durable resume clears the persistence fence before restarting the loop', async () => {
    const env = createEmptyEnv('runtime-durable-resume');
    env.infrastructure ??= {};
    env.infrastructure.lifecyclePhase = 'quiescing';
    env.infrastructure.persistenceQuiescing = true;
    env.infrastructure.persistencePaused = true;

    resumeRuntimeAfterPersistenceQuiesce(env);

    expect(env.infrastructure.persistencePaused).toBe(false);
    expect(env.infrastructure.persistenceQuiescing).toBe(false);
    expect(env.infrastructure.lifecyclePhase).toBe('running');
    env.infrastructure.stopLoop?.();
  });

  test('durable resume fails loudly if a running loop still has a persistence fence', () => {
    const env = createEmptyEnv('runtime-invalid-durable-resume');
    env.infrastructure ??= {};
    env.infrastructure.lifecyclePhase = 'running';
    env.infrastructure.loopActive = true;
    env.infrastructure.persistencePaused = true;

    expect(() => resumeRuntimeAfterPersistenceQuiesce(env)).toThrow(
      'RUNTIME_DURABLE_RESUME_RUNNING_WITH_PERSISTENCE_FENCE',
    );
  });

  test('propagates a rejected runtime loop instead of treating shutdown as drained', async () => {
    const env = createEmptyEnv('runtime-loop-rejection');
    env.infrastructure = {
      lifecyclePhase: 'running',
      loopActive: true,
      loopPromise: Promise.reject(new Error('LOOP_REJECTED_DURING_SHUTDOWN')),
    };

    await expect(stopRuntimeLoopAndWait(env, 20)).rejects.toThrow('LOOP_REJECTED_DURING_SHUTDOWN');
  });

  test('propagates a rejected processing task instead of reporting idle', async () => {
    const env = createEmptyEnv('runtime-processing-rejection');
    env.infrastructure = {
      processingPromise: Promise.reject(new Error('PROCESSING_REJECTED_DURING_SHUTDOWN')),
    };

    await expect(waitForRuntimeProcessingIdle(env, 20)).rejects.toThrow(
      'PROCESSING_REJECTED_DURING_SHUTDOWN',
    );
  });

});
