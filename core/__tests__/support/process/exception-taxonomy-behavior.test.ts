import { expect, test } from 'bun:test';

import {
  entityInputFailureDisposition,
  MalformedEntityFrameInputError,
} from '../../../entity/tx/processing/invariant-errors';
import { FailureDispositionError, StorageFailureError } from '../../../protocol/errors/failure-taxonomy';
import { clearSignerKeys } from '../../../account/crypto';
import { closeInfraDb, closeRuntimeDb, createEmptyEnv, enqueueRuntimeInput, processRuntime } from '../../../runtime';
import { createCheckpointBarrierRuntimeTx } from '../../../runtime/checkpoint/barrier';
import { primeEntityIngressBestEffort } from '../../../runtime/admit/ingress-priming';
import { RuntimeEntityInputApplyError } from '../../../runtime/admit/entity-input-contract';
import type { FrameExecutionState } from '../../../runtime/frame/intake/execution-state';
import {
  applyRejectedIngressPolicy,
  discardRejectedEntityInput,
} from '../../../runtime/frame/intake/discard';
import { handleRuntimeFrameStorageFailure } from '../../../runtime/frame/lifecycle/storage-failure';
import { evictRejectedProposalTx } from '../../../runtime/mempool/entity-inputs';
import { waitForProcessingCycle } from '../../../runtime/loop/loop-drain';
import { settleNumberedRegistrationInFlight } from '../../../runtime/registration/numbered/numbered-registration-driver';
import type { NumberedRegistrationCommandResult, RoutedEntityInput, RuntimeInput, RuntimeReplica, RuntimeTx } from '../../../runtime/types';
import { registerStructuredLogSink } from '../../../support/logger';
import { readRuntimeFrameObservation, RUNTIME_FRAME_OBSERVATION_OFF } from '../../../support/performance/runtime-flags';
import type { EntityTx } from '../../../types/entity-tx';

const withRejectFlag = (value: string, body: () => void): void => {
  const previous = process.env['XLN_REJECT_FAIL_FAST'];
  process.env['XLN_REJECT_FAIL_FAST'] = value;
  try {
    body();
  } finally {
    if (previous === undefined) delete process.env['XLN_REJECT_FAIL_FAST'];
    else process.env['XLN_REJECT_FAIL_FAST'] = previous;
  }
};

const runtimeId = (byte: string): string => `0x${byte.repeat(20)}`;

const inputOf = (byte: string): RoutedEntityInput => ({
  entityId: runtimeId(byte),
  signerId: runtimeId(byte),
  from: runtimeId(byte === 'ab' ? 'cd' : 'ef'),
  entityTxs: [],
});

test('sender failure is reject, storage and invariant failures halt, retry stays retry', () => {
  expect(entityInputFailureDisposition('malformed-ingress')).toBe('reject');
  expect(entityInputFailureDisposition('unroutable-ingress')).toBe('reject');
  expect(entityInputFailureDisposition('retryable-ingress')).toBe('retry');
  expect(entityInputFailureDisposition('storage')).toBe('halt_runtime');
  expect(entityInputFailureDisposition('state-machine-invariant')).toBe('halt_runtime');
  expect(entityInputFailureDisposition('local-bug')).toBe('halt_runtime');
});

test('drop mode evicts only the rejected ingress and keeps sibling inputs and runtime txs', () => {
  const sibling = inputOf('11');
  const rejected = inputOf('22');
  const runtimeTx = { type: 'noop' } as RuntimeTx;
  const input: RuntimeInput = {
    runtimeTxs: [runtimeTx],
    entityInputs: [rejected, sibling],
    timestamp: 5,
  };
  const error = new RuntimeEntityInputApplyError(
    rejected,
    false,
    new MalformedEntityFrameInputError('chat', 'SENDER_TX_INVALID'),
  );
  const env = {} as RuntimeReplica;

  withRejectFlag('0', () => {
    const remaining = discardRejectedEntityInput(env, input, error);
    expect(remaining?.runtimeTxs).toEqual([runtimeTx]);
    expect(remaining?.entityInputs).toEqual([sibling]);
    expect(remaining?.timestamp).toBe(5);
    expect(discardRejectedEntityInput(env, input, new Error('WAL_DIVERGED'))).toBeNull();
    const storage = new RuntimeEntityInputApplyError(
      rejected,
      false,
      new StorageFailureError('WAL_ROOT_DIVERGED'),
    );
    expect(discardRejectedEntityInput(env, input, storage)).toBeNull();
  });
});

test('fail-fast surfaces one typed sender halt and does not surface a deferral', () => {
  const sender = {
    origin: 'peer-evidence' as const,
    entityId: 'entity-a',
    signerId: 'signer-a',
    sourceRuntimeId: undefined,
    rejectionCode: 'SENDER_TX_INVALID',
  };
  const other = { ...sender, signerId: 'signer-b', rejectionCode: 'OTHER_TX_INVALID' };
  const deferral = { ...sender, origin: 'deferral' as const, rejectionCode: 'ENTITY_FLUSH_EVICTION_CAP' };

  withRejectFlag('1', () => {
    expect(() => applyRejectedIngressPolicy([deferral])).not.toThrow();
    try {
      applyRejectedIngressPolicy([sender, other]);
      throw new Error('REJECT_POLICY_DID_NOT_SURFACE');
    } catch (error) {
      expect(error).toBeInstanceOf(FailureDispositionError);
      const typed = error as FailureDispositionError;
      expect(typed.code).toBe('REMOTE_INPUT_REJECTED');
      expect(typed.disposition).toBe('halt_runtime');
      expect(typed.message).toContain('SENDER_TX_INVALID');
      expect(typed.message).toContain('rejected=2');
    }
  });

  withRejectFlag('0', () => {
    expect(() => applyRejectedIngressPolicy([sender, other])).not.toThrow();
  });
});

test('unknown WAL durability fail-stops and keeps the original error', async () => {
  let stopped = 0;
  const live = {
    state: { height: 4, timestamp: 40 },
    infrastructure: {
      stopLoop: () => {
        stopped += 1;
      },
    },
  } as RuntimeReplica;
  const frame = { transaction: {}, commitDisposition: 'undurable' } as FrameExecutionState;

  await handleRuntimeFrameStorageFailure(
    'unknown',
    new Error('append confirmation timed out'),
    live,
    live,
    frame,
  );

  expect(frame.commitDisposition).toBe('unknown');
  expect(live.infrastructure?.lifecyclePhase).toBe('halted');
  expect(live.infrastructure?.operatorStatus).toBe('HALTED_REQUIRES_OPERATOR');
  expect(live.infrastructure?.fatalDebugPayload?.message).toBe('append confirmation timed out');
  expect(live.infrastructure?.fatalDebugPayload?.height).toBe(4);
  expect(stopped).toBe(1);
});

test('a refused WAL append does not become a halt or a commit', async () => {
  const live = {
    state: { height: 2, timestamp: 20 },
    infrastructure: {},
  } as RuntimeReplica;
  const frame = { transaction: {}, commitDisposition: 'undurable' } as FrameExecutionState;

  await handleRuntimeFrameStorageFailure(
    'not-committed',
    new Error('append rejected'),
    live,
    live,
    frame,
  );

  expect(frame.commitDisposition).toBe('undurable');
  expect(live.infrastructure?.lifecyclePhase).toBeUndefined();
  expect(live.infrastructure?.operatorStatus).toBeUndefined();
});

test('one malformed EntityTx leaves its sibling in the same signer lane', () => {
  const entityId = runtimeId('aa');
  const signerId = runtimeId('bb');
  const bad = { type: 'chat' } as EntityTx;
  const sibling = { type: 'setHubConfig' } as EntityTx;
  const input: RoutedEntityInput = {
    entityId,
    signerId,
    from: runtimeId('cc'),
    entityTxs: [bad, sibling],
  };
  const replica = { entityId, mempool: [bad, sibling] };
  const env = {
    state: { eReplicas: new Map([[`${entityId}:${signerId}`, replica]]) },
  } as RuntimeReplica;
  const cause = new MalformedEntityFrameInputError('chat', 'SENDER_TX_INVALID');
  cause.frameTx = bad;
  const rejected = new RuntimeEntityInputApplyError(input, false, cause, 'malformed-ingress');

  const outcome = evictRejectedProposalTx(env, input, rejected, 0, 0, []);
  expect(outcome.retry).toBe(true);
  expect(replica.mempool).toEqual([sibling]);

  const storageReplica = { entityId, mempool: [bad, sibling] };
  const storageEnv = {
    state: { eReplicas: new Map([[`${entityId}:${signerId}`, storageReplica]]) },
  } as RuntimeReplica;
  const storage = new RuntimeEntityInputApplyError(
    input,
    false,
    new StorageFailureError('WAL_ROOT_DIVERGED'),
    'storage',
  );
  expect(() => evictRejectedProposalTx(storageEnv, input, storage, 0, 0, [])).toThrow(RuntimeEntityInputApplyError);
  expect(storageReplica.mempool).toEqual([bad, sibling]);
});

test('a throwing log sink cannot escape priming or registration settlement', async () => {
  const previousLevel = process.env['XLN_LOG_LEVEL'];
  const previousScopes = process.env['XLN_LOG_SCOPES'];
  process.env['XLN_LOG_LEVEL'] = 'debug';
  process.env['XLN_LOG_SCOPES'] = '';
  const seen: string[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  const stop = registerStructuredLogSink(event => {
    seen.push(String(event.message));
    throw new Error('SINK_DOWN');
  });
  try {
    const entityId = runtimeId('ab');
    const env = {
      state: {
        eReplicas: new Map([[
          'replica',
          { entityId, state: { entityEncryptionPublicKey: '0x01' } },
        ]]),
      },
    } as RuntimeReplica;
    expect(() => primeEntityIngressBestEffort(
      entityId,
      [{ type: 'chat' } as EntityTx],
      env,
    )).not.toThrow();

    const task = Promise.reject(new Error('REGISTRATION_FAILED'));
    const observed = task.then(
      () => {
        throw new Error('REGISTRATION_SHOULD_HAVE_FAILED');
      },
      (error: unknown) => error,
    );
    const inFlight = new Map<string, Promise<NumberedRegistrationCommandResult>>();
    inFlight.get = () => {
      throw new Error('MAP_BROKEN');
    };
    settleNumberedRegistrationInFlight(inFlight, 'intent', task);
    const settled = await observed;
    if (!(settled instanceof Error)) throw new Error('REGISTRATION_ERROR_MISSING');
    expect(settled.message).toBe('REGISTRATION_FAILED');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(unhandled).toEqual([]);
    expect(seen).toContain('prime_failed');
    expect(seen).toContain('inflight_release_failed');
    expect(seen).toContain('detached_chain_settled');
  } finally {
    stop();
    process.off('unhandledRejection', onUnhandled);
    if (previousLevel === undefined) delete process.env['XLN_LOG_LEVEL'];
    else process.env['XLN_LOG_LEVEL'] = previousLevel;
    if (previousScopes === undefined) delete process.env['XLN_LOG_SCOPES'];
    else process.env['XLN_LOG_SCOPES'] = previousScopes;
  }
});

test('a throwing log sink cannot escape drain cycle settlement', async () => {
  const previousLevel = process.env['XLN_LOG_LEVEL'];
  const previousScopes = process.env['XLN_LOG_SCOPES'];
  process.env['XLN_LOG_LEVEL'] = 'debug';
  process.env['XLN_LOG_SCOPES'] = '';
  const seen: string[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  const stop = registerStructuredLogSink(event => {
    seen.push(String(event.message));
    throw new Error('SINK_DOWN');
  });
  try {
    const cycle = Promise.reject(new Error('CYCLE_FAILED'));
    const observedCycle = cycle.then(
      () => {
        throw new Error('CYCLE_SHOULD_HAVE_FAILED');
      },
      (error: unknown) => error,
    );
    const drainEnv = {
      infrastructure: { processingPromise: cycle },
    } as RuntimeReplica;
    await waitForProcessingCycle(drainEnv, 1_000);
    const settledCycle = await observedCycle;
    if (!(settledCycle instanceof Error)) throw new Error('CYCLE_ERROR_MISSING');
    expect(settledCycle.message).toBe('CYCLE_FAILED');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(unhandled).toEqual([]);
    expect(seen).toContain('processing_cycle_settled');
  } finally {
    stop();
    process.off('unhandledRejection', onUnhandled);
    if (previousLevel === undefined) delete process.env['XLN_LOG_LEVEL'];
    else process.env['XLN_LOG_LEVEL'] = previousLevel;
    if (previousScopes === undefined) delete process.env['XLN_LOG_SCOPES'];
    else process.env['XLN_LOG_SCOPES'] = previousScopes;
  }
});

test('a blank slow-ms flag keeps the default threshold', () => {
  const previousApply = process.env['XLN_RUNTIME_APPLY_SLOW_MS'];
  const previousProcess = process.env['XLN_RUNTIME_PROCESS_SLOW_MS'];
  const restore = (name: string, previous: string | undefined): void => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  };
  try {
    process.env['XLN_RUNTIME_APPLY_SLOW_MS'] = '';
    process.env['XLN_RUNTIME_PROCESS_SLOW_MS'] = '   ';
    const blank = readRuntimeFrameObservation();
    expect(blank.applySlowMs).toBe(500);
    expect(blank.processSlowMs).toBe(1_000);
    process.env['XLN_RUNTIME_APPLY_SLOW_MS'] = '0';
    process.env['XLN_RUNTIME_PROCESS_SLOW_MS'] = '0';
    const zero = readRuntimeFrameObservation();
    expect(zero.applySlowMs).toBe(0);
    expect(zero.processSlowMs).toBe(0);
  } finally {
    restore('XLN_RUNTIME_APPLY_SLOW_MS', previousApply);
    restore('XLN_RUNTIME_PROCESS_SLOW_MS', previousProcess);
  }
});

test('processRuntime with XLN_RUNTIME_FRAME_LOG=1 logs the frame from the live snapshot', async () => {
  const previous = process.env['XLN_RUNTIME_FRAME_LOG'];
  process.env['XLN_RUNTIME_FRAME_LOG'] = '1';
  const seen: string[] = [];
  const stop = registerStructuredLogSink(event => {
    seen.push(String(event.message));
  });
  const env = createEmptyEnv(`taxonomy-frame-log-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);
  try {
    expect(readRuntimeFrameObservation().frameLog).toBe(true);
    expect(RUNTIME_FRAME_OBSERVATION_OFF.frameLog).toBe(false);
    enqueueRuntimeInput(env, {
      runtimeTxs: [createCheckpointBarrierRuntimeTx()],
      entityInputs: [],
      timestamp: 1,
    });
    await processRuntime(env);
    expect(env.state.height).toBe(1);
    expect(seen).toContain('frame');
  } finally {
    stop();
    await closeRuntimeDb(env);
    await closeInfraDb(env);
    clearSignerKeys(env);
    if (previous === undefined) delete process.env['XLN_RUNTIME_FRAME_LOG'];
    else process.env['XLN_RUNTIME_FRAME_LOG'] = previous;
  }
});
