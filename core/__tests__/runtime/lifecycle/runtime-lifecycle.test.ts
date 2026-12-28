import { describe, expect, test } from 'bun:test';

import {
  assertRuntimeCommandReady,
  haltRuntimeRequiresOperator,
  inferRuntimeLifecyclePhase,
  transitionRuntimeLifecycle,
} from '../../../runtime/replica/lifecycle';
import {
  createEmptyEnv,
  enqueueRuntimeInput,
  resumeRuntimeAfterPersistenceQuiesce,
  resumeRuntimeLoop,
  startRuntimeLoop,
  stopRuntimeLoopAndWait,
  waitForRuntimeProcessingIdle,
} from '../../../runtime';
import type { RuntimeReplica } from '../../../runtime/types';
import { CodedError } from '../../../protocol/errors/coded-error';
import { storageFailure } from '../../../protocol/errors/failure-taxonomy';
import { waitForPromiseBeforeTimeout } from '../../../runtime/loop/loop-drain';
import { reportFatalLoopError } from '../../../runtime/loop/loop-failure';
import { registerRuntimePublishedCallback, type RuntimePublishedNotice } from '../../../runtime/loop/loop-environment';
import { setRuntimeDeliveryReady } from '../../../runtime/envelope/p2p-lifecycle';
import { createCheckpointBarrierRuntimeTx } from '../../../runtime/checkpoint/barrier';
import { requestRuntimeLoopWake } from '../../../runtime/mempool/input-queue';
import { getPerfMs } from '../../../support/time';
import { ensureRuntimeInfrastructure } from '../../../runtime/envelope/replica-envelope';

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

  test('an external halt releases an idle loop without accepting new work', async () => {
    const env = createEmptyEnv('halt-during-idle-wait');
    startRuntimeLoop(env);
    const state = env.infrastructure;
    if (!state) throw new Error('Runtime did not start');
    await Bun.sleep(0);
    expect(state.wakeLoop).toBeFunction();
    haltRuntimeRequiresOperator(env, new Error('EXTERNAL_STOP'));
    expect(await stopRuntimeLoopAndWait(env, 500)).toBe(true);
    expect(state.lifecyclePhase).toBe('halted');
    expect(state.fatalDebugPayload?.message).toBe('EXTERNAL_STOP');
    expect(state.wakeLoop).toBeNull();
    expect(state.loopPromise).toBeNull();
    expect(state.wakeRequested).toBe(false);
  });

  for (const delay of ['frame', 'tick'] as const) {
    test(`halt cancels the ${delay} delay while an ordinary wake leaves it intact`, async () => {
      const env = createEmptyEnv(`halt-during-${delay}-delay`);
      const state = ensureRuntimeInfrastructure(env);
      env.runtimeConfig = { minFrameDelayMs: delay === 'frame' ? 60_000 : 0, loopIntervalMs: 1 };
      state.lastFrameStartedAt = getPerfMs();
      const barrier = createCheckpointBarrierRuntimeTx();
      // Start with work to hit the pre-frame delay. For the tick delay, deliver
      // the work between the empty first pass and the loop's next-work check.
      if (delay === 'tick') startRuntimeLoop(env, { tickDelayMs: 60_000 });
      enqueueRuntimeInput(env, { runtimeTxs: [barrier], entityInputs: [] });
      if (delay === 'frame') startRuntimeLoop(env);
      await Bun.sleep(0);
      requestRuntimeLoopWake(env);
      await Bun.sleep(0);
      expect(state.wakeRequested).toBe(true);
      expect(state.lifecyclePhase).toBe('running');
      haltRuntimeRequiresOperator(env, new Error('STOP_DURING_DELAY'));
      expect(await stopRuntimeLoopAndWait(env, 500)).toBe(true);
      expect(await stopRuntimeLoopAndWait(env, 500)).toBe(true);
      expect(state.loopPromise).toBeNull();
      expect(state.lifecyclePhase).toBe('halted');
      expect(state.wakeRequested).toBe(false);
      expect(env.runtimeMempool?.runtimeTxs).toEqual([barrier]);
    });
  }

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

  test('drain propagates the original failed writer cause instead of returning a timeout', async () => {
    const cause = storageFailure('WAL_COMMIT_UNKNOWN');
    await expect(waitForPromiseBeforeTimeout(Promise.reject(cause), 500)).rejects.toBe(cause);
    await expect(waitForPromiseBeforeTimeout(Promise.resolve(), 500)).resolves.toBe(true);
  });

  test('fatal reports keep typed codes even when different faults share misleading text', async () => {
    const message = 'J_SUBMIT_TRANSIENT: human diagnostic only';
    const reports: string[] = [];
    for (const error of [
      storageFailure('WAL_APPEND_FAILED', message),
      new CodedError('ROOT_CONFLICT', message),
      new Error('RUNTIME_TX_UNKNOWN: invalid type'),
    ]) {
      const env = createEmptyEnv('runtime-fatal-codes');
      await reportFatalLoopError(env, { onFatal: report => { reports.push(report.code); } }, error);
      expect(env.infrastructure?.operatorStatus).toBe('HALTED_REQUIRES_OPERATOR');
      haltRuntimeRequiresOperator(env, new Error('RUNTIME_PROCESS_HALTED'));
      expect(env.infrastructure?.fatalDebugPayload?.message).toBe(error.message);
    }
    expect(reports).toEqual(['WAL_APPEND_FAILED', 'ROOT_CONFLICT', 'RUNTIME_TX_UNKNOWN']);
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
