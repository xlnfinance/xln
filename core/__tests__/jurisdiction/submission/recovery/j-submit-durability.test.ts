import signedTron from '../../../../../rscore/fixtures/tron-signed-call-v1.json';
import {
  MAX_SUBMIT_FAILURE_MESSAGE_CHARS,
  truncateSubmitFailureMessage,
} from '../../../../runtime/command/submit-identity';
import { decodeBinaryPayload, encodeBinaryPayload } from '../../../../protocol/serialization/binary-codec';
import { describe, expect, test } from 'bun:test';

import { applyRuntimeTx } from '../../../../runtime/tx/tx-handlers';
import {
  completedJSubmitAttempt,
  hasReadyCommittedJOutbox,
  makeJSubmitResultRuntimeTx,
  registerPendingCommittedJOutbox,
  isBoardInputFenced,
} from '../../../../runtime/j-submit/j-submit-state';
import { J_SUBMIT_RESULT_FINGERPRINT_LIMIT } from '../../../../runtime/j-submit/j-submit-result';
import { collectDueJSubmitRuntimeTxs } from '../../../../runtime/j-submit/j-submit-scheduler';
import { submitRuntimeJOutbox } from '../../../../runtime/j-submit/j-submit';
import { ENTITY_J_SUBMIT_RETRY_MS } from '../../../../entity/consensus/leader';
import { canonicalJurisdictionEventsHash, getJEventJurisdictionRef } from '../../../../jurisdiction/machine/event-observation';
import { EMPTY_J_HISTORY_ROOT, foldJHistoryRoot } from '../../../../jurisdiction/machine/history-consensus';
import { recordValidatorJHistory } from '../../../../jurisdiction/machine/local-history';
import { createEmptyBatch } from '../../../../jurisdiction/machine/batch';
import { computeCanonicalEntityHash } from '../../../../node/storage/canonical-hash';
import { buildCanonicalEntityReplicaSnapshot } from '../../../../node/storage/wal/snapshot';
import {
  batchHash,
  commitJSubmitAttempt,
  entityId,
  jurisdictionName,
  makeJSubmitDurabilityFixture,
  signerId,
} from '../../../fixtures/jurisdiction/j-submit-durability-fixture';
import { ensureRuntimeInfrastructure } from '../../../../runtime/envelope/replica-envelope';
import { setRuntimeDeliveryReady } from '../../../../runtime/envelope/p2p-lifecycle';
import { runCommittedRuntimeEffects } from '../../../../runtime/frame/lifecycle/post-commit';
import { replicaDrainStatus } from '../../../../jurisdiction/adapter/operations/backlog-drain-status';
import type { RuntimeReplica } from '../../../../runtime/types';
import type { JAdapter } from '../../../../jurisdiction/adapter/types';

const makeFixture = makeJSubmitDurabilityFixture;
const commitAttempt = commitJSubmitAttempt;

const installSubmitAdapter = (env: RuntimeReplica, adapter: JAdapter): void => {
  env.state.jReplicas = new Map([[jurisdictionName, {
    name: jurisdictionName,
    chainId: 31337,
    blockNumber: 0n,
    stateRoot: null,
    mempool: [],
    blockDelayMs: 0,
    lastBlockTimestamp: 0,
    position: { x: 0, y: 0, z: 0 },
  }]]);
  // These existing submit-only fixtures exercise result handling, not live adapter ownership.
  ensureRuntimeInfrastructure(env).liveJAdapters = new Map([[jurisdictionName, adapter]]);
};

describe('durable validator-local J submit state', () => {
  test('committed batch without an attempt is due immediately', () => {
    const { env } = makeFixture();
    const retries = collectDueJSubmitRuntimeTxs(env, env.state.timestamp);
    expect(retries).toHaveLength(1);
    expect(retries[0]).toMatchObject({
      type: 'retryJSubmit',
      data: { entityId, signerId, batchHash, entityNonce: 1 },
    });
  });

  test('queued retry becomes a no-op after authenticated finality retires its sealed batch', async () => {
    const { env, replica } = makeFixture();
    const [retry] = collectDueJSubmitRuntimeTxs(env, env.state.timestamp);
    if (!retry) throw new Error('retry fixture missing');
    delete replica.state.jBatchState?.sentBatch;

    expect(await applyRuntimeTx(env, retry, { isReplay: true })).toEqual([]);
    expect(replica.jSubmitState).toBeUndefined();
  });

  test('finalized nonce-collision quarantine suppresses retries and reconciles a durable outbox before I/O', async () => {
    const { env, replica, retry, jOutbox } = await commitAttempt();
    const sent = replica.state.jBatchState?.sentBatch;
    if (!sent) throw new Error('quarantine fixture sent batch missing');
    sent.terminalFailure = {
      message: 'J_BATCH_NONCE_CONSUMED_BY_DIFFERENT_HASH:0xdead',
      failedAt: env.state.timestamp,
    };

    expect(collectDueJSubmitRuntimeTxs(env, env.state.timestamp + ENTITY_J_SUBMIT_RETRY_MS)).toEqual([]);
    expect(await applyRuntimeTx(env, retry, { isReplay: true })).toEqual([]);

    const queued: Parameters<typeof applyRuntimeTx>[1][] = [];
    await submitRuntimeJOutbox(env, jOutbox, {
      enqueueRuntimeInputs: (_target, _inputs, runtimeTxs) => {
        queued.push(...(runtimeTxs ?? []));
      },
    });
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      type: 'recordJSubmitResult',
      data: { outcome: 'reconciled', message: 'committed-batch-cancelled-before-submit' },
    });
  });

  test('attempt RuntimeTx records local attempt before exposing external outbox', async () => {
    const { replica, jOutbox } = await commitAttempt();
    const attempt = jOutbox[0]?.jTxs[0]?.type === 'batch'
      ? jOutbox[0].jTxs[0].data.runtimeSubmitAttempt
      : undefined;
    expect(attempt).toMatchObject({ attemptNumber: 1, attemptedAt: 2_000 });
    expect(replica.jSubmitState).toMatchObject({
      batchHash,
      entityNonce: 1,
      submitAttempts: 1,
      lastSubmittedAt: 2_000,
    });
  });

  test('terminal result is local, replayable, and cannot change Entity consensus hash', async () => {
    const { env, replica, jOutbox } = await commitAttempt();
    const batchTx = jOutbox[0]?.jTxs[0];
    if (!batchTx || batchTx.type !== 'batch') throw new Error('batch attempt fixture missing');
    const beforeHash = computeCanonicalEntityHash(replica).hash;
    const resultTx = makeJSubmitResultRuntimeTx(
      batchTx,
      jurisdictionName,
      'terminalFailure',
      { message: 'staticCall revert: E3()' },
    );
    await applyRuntimeTx(env, resultTx, { isReplay: true });

    expect(replica.jSubmitState?.terminalFailure).toMatchObject({ message: 'staticCall revert: E3()' });
    expect(replica.state.jBatchState?.sentBatch?.terminalFailure).toBeUndefined();
    expect(computeCanonicalEntityHash(replica).hash).toBe(beforeHash);
    expect(env.infrastructure?.pendingCommittedJOutbox).toEqual([]);
    expect(collectDueJSubmitRuntimeTxs(env, env.state.timestamp + ENTITY_J_SUBMIT_RETRY_MS * 2)).toEqual([]);
  });

  test('known broadcast hash survives a transient result and the next committed retry', async () => {
    const { env, replica, jOutbox } = await commitAttempt();
    const batchTx = jOutbox[0]?.jTxs[0];
    if (!batchTx || batchTx.type !== 'batch') throw new Error('batch attempt fixture missing');
    const txHash = `0x${'72'.repeat(32)}`;
    await applyRuntimeTx(env, makeJSubmitResultRuntimeTx(batchTx, jurisdictionName, 'transientFailure', {
      message: 'J_SUBMIT_TRANSACTION_NOT_MINED', txHash,
    }), { isReplay: true });
    expect(replica.jSubmitState?.txHash).toBe(txHash);
    env.state.timestamp += ENTITY_J_SUBMIT_RETRY_MS;
    const [retry] = collectDueJSubmitRuntimeTxs(env, env.state.timestamp);
    if (!retry) throw new Error('known hash retry missing');
    await applyRuntimeTx(env, retry, { isReplay: true });
    expect(replica.jSubmitState?.txHash).toBe(txHash);
  });

  test('transient result starts backoff from the persisted attempt timestamp', async () => {
    const { env, jOutbox } = await commitAttempt();
    const batchTx = jOutbox[0]?.jTxs[0];
    if (!batchTx || batchTx.type !== 'batch') throw new Error('batch attempt fixture missing');
    await applyRuntimeTx(env, makeJSubmitResultRuntimeTx(
      batchTx,
      jurisdictionName,
      'transientFailure',
      { message: 'ECONNRESET' },
    ), { isReplay: true });

    expect(collectDueJSubmitRuntimeTxs(env, 2_000 + ENTITY_J_SUBMIT_RETRY_MS - 1)).toEqual([]);
    expect(collectDueJSubmitRuntimeTxs(env, 2_000 + ENTITY_J_SUBMIT_RETRY_MS)).toHaveLength(1);
  });

  test('authenticated J input defers external I/O and makes the batch immediately retryable', async () => {
    const { env, replica, jOutbox } = await commitAttempt();
    let submitCalls = 0;
    env.runtimeMempool!.entityInputs.push({
      entityId,
      signerId,
      entityTxs: [{ type: 'j_event', data: {} as never }],
    });
    installSubmitAdapter(env, {
        pollNow: async () => {},
        submitTx: async () => {
          submitCalls += 1;
          return { success: true, events: [] };
        },
      } as JAdapter);
    const queued: Parameters<typeof applyRuntimeTx>[1][] = [];

    await submitRuntimeJOutbox(env, jOutbox, {
      enqueueRuntimeInputs: (_target, _inputs, runtimeTxs) => queued.push(...(runtimeTxs ?? [])),
    });

    expect(submitCalls).toBe(0);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      type: 'recordJSubmitResult',
      data: { outcome: 'eventBarrier', message: 'authenticated-j-events-before-submit' },
    });
    await applyRuntimeTx(env, queued[0]!, { isReplay: true });
    expect(replica.jSubmitState?.lastResultOutcome).toBe('eventBarrier');
    expect(collectDueJSubmitRuntimeTxs(env, env.state.timestamp)).toHaveLength(1);
  });

  test('a reopened wallet works while its 2-of-2 board waits for the other device before it submits', async () => {
    const { env, replica, jOutbox } = await commitAttempt();
    const { state } = replica;
    state.height = 1;
    state.config = { ...state.config, threshold: 2n, validators: [signerId, `0x${'42'.repeat(20)}`],
      shares: { [signerId]: 1n, [`0x${'42'.repeat(20)}`]: 1n } };
    // While the wallet was closed the chain changed the reserve that this batch spends.
    const jurisdictionRef = getJEventJurisdictionRef(state.config.jurisdiction);
    const hash = (height: number) => `0x${height.toString(16).padStart(64, '0')}`;
    const reserveBlock = (jHeight: number) => {
      const events = [{
        blockNumber: jHeight, blockHash: hash(jHeight), transactionHash: hash(100 + jHeight), logIndex: 0,
        type: 'ReserveUpdated' as const, data: { entity: entityId, tokenId: 1, newBalance: String(jHeight) },
      }];
      return { jurisdictionRef, jHeight, jBlockHash: hash(jHeight), eventsHash: canonicalJurisdictionEventsHash(events), events };
    };
    const observe = (base: number, eventHeight: number) => {
      state.lastFinalizedJHeight = base;
      state.jHistoryFinality = {
        jurisdictionRef, baseHeight: 0, finalizedThroughHeight: base, tipBlockHash: hash(base),
        eventHistoryRoot: foldJHistoryRoot(EMPTY_J_HISTORY_ROOT, base === 10 ? [] : [reserveBlock(12)]),
        proposerSignerId: signerId, proposerSignature: '0xgenesis', entityHeight: state.height,
      };
      replica.jHistory = recordValidatorJHistory(undefined, {
        jurisdictionRef, scannedThroughHeight: 20, tipBlockHash: hash(20),
        headers: Array.from({ length: 20 - base }, (_, i) => ({
          jHeight: base + i + 1, jBlockHash: hash(base + i + 1),
        })),
        blocks: [reserveBlock(eventHeight)],
      }, state);
    };
    observe(10, 12);
    let submitted: string[] = [];
    installSubmitAdapter(env, {
      pollNow: async () => {},
      submitTx: async ({ type }: { type: string }) => { submitted.push(type); return { success: true, events: [] }; },
    } as never);
    const commitFrame = (outbox: typeof jOutbox) => runCommittedRuntimeEffects(env, {
      appliedInput: undefined, changedEntityIds: new Set(), jOutbox: outbox, queuedJSubmitRetries: [],
      outputPlan: { localOutputs: [], remoteOutputs: [] } as never, routing: { ensureRuntimeInfrastructure, getP2P: () => null } as never,
    }, { mark: () => {}, metrics: {} } as never, { reconcileRuntimeInfraEffects: async () => {}, enqueueRuntimeInputs: () => {} });

    expect(replicaDrainStatus(`${entityId}:${signerId}`, replica, env)).toMatchObject({
      entityFinalizedThrough: 10, localScannedThrough: 20, pendingDueFinality: false,
    });
    setRuntimeDeliveryReady(env, false);
    await commitFrame(jOutbox);
    setRuntimeDeliveryReady(env, true);
    await commitFrame(jOutbox);
    expect(submitted).toEqual([]);
    // Nothing spins while the other device is away, and another Entity in this wallet is not held.
    expect(hasReadyCommittedJOutbox(env)).toBe(false);
    const personal = structuredClone(jOutbox);
    personal[0]!.jTxs[0]!.entityId = `0x${'32'.repeat(32)}`;
    expect(isBoardInputFenced(env, personal[0]!)).toBe(false);
    const maintenance = [{ jurisdictionName, jTxs: [{ type: 'debtEnforcement', entityId, data: {} }] }] as never;
    await commitFrame(maintenance);
    expect(submitted).toEqual(['debtEnforcement']);

    // The joint frame finalizes that history. A later stranger's deposit does not close the fence again.
    submitted = [];
    observe(12, 15);
    expect(hasReadyCommittedJOutbox(env)).toBe(true);
    await commitFrame(jOutbox);
    expect(submitted).toEqual(['batch']);
  });

  test('a committed batch waits while its own network is silent, and nothing spins for it', async () => {
    const { env, jOutbox } = await commitAttempt();
    const waits = () => ({ fenced: isBoardInputFenced(env, jOutbox[0]!), ready: hasReadyCommittedJOutbox(env) });
    expect(waits()).toEqual({ fenced: false, ready: true });
    setRuntimeDeliveryReady(env, true, new Set([jurisdictionName]));
    expect(waits()).toEqual({ fenced: true, ready: false });
    setRuntimeDeliveryReady(env, true, new Set(['another-network']));
    expect(waits()).toEqual({ fenced: false, ready: true });
  });

  test('an in-flight preparation alone owns its attempt result, even behind an event barrier', async () => {
    // A non-first preparation is not awaited. Re-driving its attempt while J
    // events were queued recorded an event barrier, and the task's later
    // preflight result for the same attempt halted on DUPLICATE_CONFLICT.
    const { env, jOutbox } = await commitAttempt();
    const batch = jOutbox[0]?.jTxs[0];
    if (batch?.type !== 'batch' || !batch.data.runtimeSubmitAttempt) throw new Error('unsigned attempt fixture missing');
    ensureRuntimeInfrastructure(env).jPreparationTasks = new Map([
      [batch.data.runtimeSubmitAttempt.attemptId, new Promise<void>(() => {})],
    ]);
    env.runtimeMempool!.entityInputs.push({ entityId, signerId, entityTxs: [{ type: 'j_event', data: {} as never }] });
    let submitCalls = 0;
    installSubmitAdapter(env, {
      mode: 'rpc',
      pollNow: async () => {},
      submitTx: async () => {
        submitCalls += 1;
        return { success: true, events: [] };
      },
    } as unknown as JAdapter);
    const queued: Parameters<typeof applyRuntimeTx>[1][] = [];

    await submitRuntimeJOutbox(env, jOutbox, {
      enqueueRuntimeInputs: (_target, _inputs, runtimeTxs) => queued.push(...(runtimeTxs ?? [])),
    });

    expect(queued).toEqual([]);
    expect(submitCalls).toBe(0);
    expect(hasReadyCommittedJOutbox(env)).toBe(false);
  });

  test('authenticated J input arriving during a failed submit defers failure classification', async () => {
    const { env, replica, jOutbox } = await commitAttempt();
    let pollCalls = 0;
    let submitCalls = 0;
    installSubmitAdapter(env, {
      pollNow: async () => {
        pollCalls += 1;
        if (pollCalls !== 2) return;
        env.runtimeMempool!.entityInputs.push({
          entityId,
          signerId,
          entityTxs: [{ type: 'j_event', data: {} as never }],
        });
      },
      submitTx: async () => {
        submitCalls += 1;
        return { success: false, error: 'staticCall revert: E5()' };
      },
    } as JAdapter);
    const queued: Parameters<typeof applyRuntimeTx>[1][] = [];

    await submitRuntimeJOutbox(env, jOutbox, {
      enqueueRuntimeInputs: (_target, _inputs, runtimeTxs) => queued.push(...(runtimeTxs ?? [])),
    });

    expect({ pollCalls, submitCalls }).toEqual({ pollCalls: 2, submitCalls: 1 });
    expect(env.runtimeMempool!.entityInputs[0]?.entityTxs?.[0]?.type).toBe('j_event');
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      type: 'recordJSubmitResult',
      data: { outcome: 'eventBarrier', message: 'authenticated-j-events-after-submit-failure' },
    });
    await applyRuntimeTx(env, queued[0]!, { isReplay: true });
    expect(replica.jSubmitState?.lastResultOutcome).toBe('eventBarrier');
    expect(replica.jSubmitState?.terminalFailure).toBeUndefined();
    env.runtimeMempool!.entityInputs = [];
    const [retry] = collectDueJSubmitRuntimeTxs(env, env.state.timestamp);
    if (!retry) throw new Error('post-barrier retry missing');
    const retryOutbox = await applyRuntimeTx(env, retry, { isReplay: true });
    const terminalResults: Parameters<typeof applyRuntimeTx>[1][] = [];
    await submitRuntimeJOutbox(env, retryOutbox, {
      enqueueRuntimeInputs: (_target, _inputs, runtimeTxs) => terminalResults.push(...(runtimeTxs ?? [])),
    });
    expect(terminalResults).toHaveLength(1);
    expect(terminalResults[0]).toMatchObject({
      type: 'recordJSubmitResult',
      data: { outcome: 'terminalFailure', message: 'staticCall revert: E5()' },
    });
  });

  test('empty J-prefix liveness does not starve an otherwise valid submit', async () => {
    const { env, jOutbox } = await commitAttempt();
    let submitCalls = 0;
    installSubmitAdapter(env, {
        pollNow: async () => {
          env.runtimeMempool!.entityInputs.push({
            entityId,
            signerId,
            jPrefixAttestations: new Map([[signerId, { blocks: [] } as never]]),
          });
        },
        submitTx: async () => {
          submitCalls += 1;
          return { success: true, events: [] };
        },
      } as JAdapter);
    const queued: Parameters<typeof applyRuntimeTx>[1][] = [];

    await submitRuntimeJOutbox(env, jOutbox, {
      enqueueRuntimeInputs: (_target, _inputs, runtimeTxs) => queued.push(...(runtimeTxs ?? [])),
    });

    expect(submitCalls).toBe(1);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      type: 'recordJSubmitResult',
      data: { outcome: 'submitted' },
    });
  });

  test('a watcher poll held by RPC cooldown does not hold the submit and the frame writer', async () => {
    const { env, jOutbox } = await commitAttempt();
    let pollCalls = 0;
    let submitCalls = 0;
    let endCooldown!: () => void;
    const coolingPoll = new Promise<void>(resolve => { endCooldown = resolve; });
    installSubmitAdapter(env, {
      pollNow: () => {
        pollCalls += 1;
        return coolingPoll;
      },
      submitTx: async () => {
        submitCalls += 1;
        return { success: true, events: [] };
      },
    } as JAdapter);
    const queued: Parameters<typeof applyRuntimeTx>[1][] = [];

    await submitRuntimeJOutbox(env, jOutbox, {
      enqueueRuntimeInputs: (_target, _inputs, runtimeTxs) => queued.push(...(runtimeTxs ?? [])),
    });
    endCooldown();

    expect({ pollCalls, submitCalls }).toEqual({ pollCalls: 2, submitCalls: 1 });
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      type: 'recordJSubmitResult',
      data: { outcome: 'submitted' },
    });
  }, 10_000);

  test('structured adapter failure and bounded message survive the durable replica snapshot', async () => {
    const { env, replica, jOutbox } = await commitAttempt();
    const batchTx = jOutbox[0]?.jTxs[0];
    if (!batchTx || batchTx.type !== 'batch') throw new Error('batch attempt fixture missing');
    const oversizedMessage = `NETWORK_ERROR:${'x'.repeat(MAX_SUBMIT_FAILURE_MESSAGE_CHARS * 2)}`;
    const resultTx = makeJSubmitResultRuntimeTx(batchTx, jurisdictionName, 'transientFailure', {
      message: oversizedMessage,
      adapterFailure: {
        category: 'transient',
        code: 'NETWORK_ERROR',
        message: oversizedMessage,
      },
    });
    await applyRuntimeTx(env, resultTx, { isReplay: true });

    const restored = buildCanonicalEntityReplicaSnapshot(replica);
    expect(resultTx.data.message?.length).toBeLessThanOrEqual(MAX_SUBMIT_FAILURE_MESSAGE_CHARS);
    expect(restored.jSubmitState?.lastFailure?.adapterFailure).toMatchObject({
      category: 'transient',
      code: 'NETWORK_ERROR',
    });
    expect(restored.jSubmitState?.lastFailure?.adapterFailure?.message.length)
      .toBeLessThanOrEqual(MAX_SUBMIT_FAILURE_MESSAGE_CHARS);
  });

  test('forged J-submit RuntimeTx is rejected outside replay', async () => {
    const { env } = makeFixture();
    const [retry] = collectDueJSubmitRuntimeTxs(env, env.state.timestamp);
    if (!retry) throw new Error('retry fixture missing');
    const forged = structuredClone(retry);
    await expect(applyRuntimeTx(env, forged)).rejects.toThrow('J_SUBMIT_RUNTIME_TX_EXTERNAL_INGRESS_REJECTED');
    await expect(applyRuntimeTx(env, { type: 'recordJPreparedTransaction', data: {
      jurisdictionName, attemptId: '0x' + '01'.repeat(32), rawTransaction: `0x${signedTron.raw}`,
    } })).rejects.toThrow('J_SUBMIT_RUNTIME_TX_EXTERNAL_INGRESS_REJECTED');
  });

  test('queued retry cannot overlap a durable pending attempt', async () => {
    const { env, replica, retry } = await commitAttempt();
    env.state.timestamp += ENTITY_J_SUBMIT_RETRY_MS;

    expect(await applyRuntimeTx(env, retry, { isReplay: true })).toEqual([]);
    expect(replica.jSubmitState?.submitAttempts).toBe(1);
    expect(env.infrastructure?.pendingCommittedJOutbox).toHaveLength(1);
  });

  test('late result retires only its old pending attempt and cannot corrupt a newer attempt', async () => {
    const { env, replica, jOutbox: firstOutbox } = await commitAttempt();
    const firstBatchTx = firstOutbox[0]?.jTxs[0];
    if (!firstBatchTx || firstBatchTx.type !== 'batch') throw new Error('first attempt fixture missing');

    env.infrastructure!.pendingCommittedJOutbox = [];
    env.state.timestamp += ENTITY_J_SUBMIT_RETRY_MS;
    const [secondRetry] = collectDueJSubmitRuntimeTxs(env, env.state.timestamp);
    if (!secondRetry) throw new Error('second retry fixture missing');
    const secondOutbox = await applyRuntimeTx(env, secondRetry, { isReplay: true });
    registerPendingCommittedJOutbox(env, secondOutbox);
    registerPendingCommittedJOutbox(env, firstOutbox);
    const before = structuredClone(replica.jSubmitState);

    await applyRuntimeTx(env, makeJSubmitResultRuntimeTx(
      firstBatchTx,
      jurisdictionName,
      'reconciled',
    ), { isReplay: true });

    expect(replica.jSubmitState).toEqual(before);
    const pending = env.infrastructure?.pendingCommittedJOutbox ?? [];
    expect(pending).toHaveLength(1);
    const remaining = pending[0]?.jTxs[0];
    expect(remaining?.type === 'batch' ? remaining.data.runtimeSubmitAttempt?.attemptNumber : null).toBe(2);
  });

  test('exact duplicate result is idempotent but a conflicting payload for the same attempt fails closed', async () => {
    const { env, replica, jOutbox } = await commitAttempt();
    const batchTx = jOutbox[0]?.jTxs[0];
    if (!batchTx || batchTx.type !== 'batch') throw new Error('batch attempt fixture missing');
    const resultTx = makeJSubmitResultRuntimeTx(
      batchTx,
      jurisdictionName,
      'terminalFailure',
      { message: 'staticCall revert: E3()' },
    );
    await applyRuntimeTx(env, resultTx, { isReplay: true });
    const afterFirstResult = {
      local: structuredClone(replica.jSubmitState),
      pending: structuredClone(env.infrastructure?.pendingCommittedJOutbox),
    };

    await applyRuntimeTx(env, structuredClone(resultTx), { isReplay: true });
    expect(replica.jSubmitState).toEqual(afterFirstResult.local);
    expect(env.infrastructure?.pendingCommittedJOutbox).toEqual(afterFirstResult.pending);

    const conflicting = structuredClone(resultTx);
    conflicting.data.message = 'staticCall revert: E5()';
    await expect(applyRuntimeTx(env, conflicting, { isReplay: true }))
      .rejects.toThrow('J_SUBMIT_RESULT_DUPLICATE_CONFLICT');
    expect(replica.jSubmitState).toEqual(afterFirstResult.local);
    expect(env.infrastructure?.pendingCommittedJOutbox).toEqual(afterFirstResult.pending);
  });

  test('conflicting duplicate of a prior recorded attempt still fails after a newer result', async () => {
    const { env, replica, jOutbox: firstOutbox } = await commitAttempt();
    const firstBatchTx = firstOutbox[0]?.jTxs[0];
    if (!firstBatchTx || firstBatchTx.type !== 'batch') throw new Error('first attempt fixture missing');
    const firstResult = makeJSubmitResultRuntimeTx(
      firstBatchTx,
      jurisdictionName,
      'transientFailure',
      { message: 'ECONNRESET' },
    );
    await applyRuntimeTx(env, firstResult, { isReplay: true });

    env.state.timestamp += ENTITY_J_SUBMIT_RETRY_MS;
    const [secondRetry] = collectDueJSubmitRuntimeTxs(env, env.state.timestamp);
    if (!secondRetry) throw new Error('second retry fixture missing');
    const secondOutbox = await applyRuntimeTx(env, secondRetry, { isReplay: true });
    registerPendingCommittedJOutbox(env, secondOutbox);
    const secondBatchTx = secondOutbox[0]?.jTxs[0];
    if (!secondBatchTx || secondBatchTx.type !== 'batch') throw new Error('second attempt fixture missing');
    await applyRuntimeTx(env, makeJSubmitResultRuntimeTx(
      secondBatchTx,
      jurisdictionName,
      'submitted',
      { txHash: `0x${'b1'.repeat(32)}` },
    ), { isReplay: true });
    const afterSecondResult = structuredClone(replica.jSubmitState);

    await applyRuntimeTx(env, structuredClone(firstResult), { isReplay: true });
    expect(replica.jSubmitState).toEqual(afterSecondResult);

    const conflicting = structuredClone(firstResult);
    conflicting.data.message = 'ETIMEDOUT';
    await expect(applyRuntimeTx(env, conflicting, { isReplay: true }))
      .rejects.toThrow('J_SUBMIT_RESULT_DUPLICATE_CONFLICT');
    expect(replica.jSubmitState).toEqual(afterSecondResult);
  });

  test('dedupe journal is deterministically bounded and retained across replica restore', async () => {
    const { env, replica } = makeFixture();
    const results: Extract<Parameters<typeof applyRuntimeTx>[1], { type: 'recordJSubmitResult' }>[] = [];
    for (let index = 0; index < J_SUBMIT_RESULT_FINGERPRINT_LIMIT + 8; index += 1) {
      const [retry] = collectDueJSubmitRuntimeTxs(env, env.state.timestamp);
      if (!retry) throw new Error(`retry ${index + 1} missing`);
      const outbox = await applyRuntimeTx(env, retry, { isReplay: true });
      registerPendingCommittedJOutbox(env, outbox);
      const batchTx = outbox[0]?.jTxs[0];
      if (!batchTx || batchTx.type !== 'batch') throw new Error(`attempt ${index + 1} missing`);
      const result = makeJSubmitResultRuntimeTx(
        batchTx,
        jurisdictionName,
        'transientFailure',
        { message: `NETWORK_ERROR:${index + 1}` },
      );
      results.push(result);
      await applyRuntimeTx(env, result, { isReplay: true });
      env.state.timestamp += ENTITY_J_SUBMIT_RETRY_MS;
    }

    const firstAttemptId = results[0]!.data.attemptId;
    const lastAttemptId = results.at(-1)!.data.attemptId;
    expect(replica.jSubmitState?.resultFingerprintOrder).toHaveLength(J_SUBMIT_RESULT_FINGERPRINT_LIMIT);
    expect(Object.keys(replica.jSubmitState?.resultFingerprints ?? {}))
      .toHaveLength(J_SUBMIT_RESULT_FINGERPRINT_LIMIT);
    expect(replica.jSubmitState?.resultFingerprints?.[firstAttemptId]).toBeUndefined();
    expect(replica.jSubmitState?.resultFingerprintOrder?.at(-1)).toBe(lastAttemptId);

    const restored = buildCanonicalEntityReplicaSnapshot(replica);
    expect(restored.jSubmitState?.resultFingerprintOrder).toEqual(replica.jSubmitState?.resultFingerprintOrder);
    const beforeOldReplay = structuredClone(restored.jSubmitState);
    const restoredFixture = makeFixture();
    restoredFixture.env.state.eReplicas.set(`${entityId}:${signerId}`, restored);
    restoredFixture.env.infrastructure = structuredClone(env.infrastructure);
    await applyRuntimeTx(restoredFixture.env, structuredClone(results[0]!), { isReplay: true });
    expect(restored.jSubmitState).toEqual(beforeOldReplay);

    const conflictingRecent = structuredClone(results.at(-1)!);
    conflictingRecent.data.message = 'different recent result';
    await expect(applyRuntimeTx(restoredFixture.env, conflictingRecent, { isReplay: true }))
      .rejects.toThrow('J_SUBMIT_RESULT_DUPLICATE_CONFLICT');
  });

  test('old RPC result retires only its exact old attempt and is idempotent beside a new pending batch', async () => {
    const { env, replica, jOutbox: firstOutbox } = await commitAttempt();
    const firstBatchTx = firstOutbox[0]?.jTxs[0];
    const firstSent = replica.state.jBatchState?.sentBatch;
    if (!firstBatchTx || firstBatchTx.type !== 'batch' || !firstSent) {
      throw new Error('first attempt fixture missing');
    }

    const nextBatch = createEmptyBatch();
    nextBatch.reserveToReserve.push({
      receivingEntity: `0x${'71'.repeat(32)}`,
      tokenId: 2,
      amount: 20n,
    });
    const nextBatchHash = `0x${'81'.repeat(32)}`;
    replica.state.jBatchState!.sentBatch = {
      ...firstSent,
      batch: nextBatch,
      batchHash: nextBatchHash,
      encodedBatch: '0x5678',
      entityNonce: 2,
    };
    replica.hankoWitness!.set(nextBatchHash, {
      hanko: '0x5678',
      type: 'jBatch',
      entityHeight: 2,
      createdAt: env.state.timestamp,
    });
    const [nextRetry] = collectDueJSubmitRuntimeTxs(env, env.state.timestamp);
    if (!nextRetry) throw new Error('next batch retry fixture missing');
    const nextOutbox = await applyRuntimeTx(env, nextRetry, { isReplay: true });
    registerPendingCommittedJOutbox(env, nextOutbox);
    const oldResult = makeJSubmitResultRuntimeTx(firstBatchTx, jurisdictionName, 'submitted', {
      txHash: `0x${'91'.repeat(32)}`,
    });

    await applyRuntimeTx(env, oldResult, { isReplay: true });
    const pendingAfterOldResult = structuredClone(env.infrastructure?.pendingCommittedJOutbox);
    expect(pendingAfterOldResult).toHaveLength(1);
    const remaining = pendingAfterOldResult?.[0]?.jTxs[0];
    expect(remaining?.type === 'batch' ? remaining.data.batchHash : null).toBe(nextBatchHash);
    const localAfterOldResult = structuredClone(replica.jSubmitState);

    await applyRuntimeTx(env, structuredClone(oldResult), { isReplay: true });
    expect(replica.jSubmitState).toEqual(localAfterOldResult);
    expect(env.infrastructure?.pendingCommittedJOutbox).toEqual(pendingAfterOldResult);
  });

  test('queued event barrier fences the same unsigned attempt until its result commits', async () => {
    const { env, jOutbox } = await commitAttempt();
    const batch = jOutbox[0]?.jTxs[0];
    if (batch?.type !== 'batch') throw new Error('queued barrier fixture missing');
    const first = makeJSubmitResultRuntimeTx(batch, jurisdictionName, 'eventBarrier', {
      message: 'authenticated-j-events-after-submit-failure',
    });
    if (!env.runtimeMempool) throw new Error('fixture runtime mempool missing');
    env.runtimeMempool.runtimeTxs.push(first);
    const queued: Parameters<typeof applyRuntimeTx>[1][] = [];
    await submitRuntimeJOutbox(env, jOutbox, {
      enqueueRuntimeInputs: (_env, _inputs, txs) => { queued.push(...(txs ?? [])); },
    });
    expect(queued).toEqual([]);
    expect(env.runtimeMempool.runtimeTxs).toEqual([first]);
    await applyRuntimeTx(env, first, { isReplay: true });
    const conflict = makeJSubmitResultRuntimeTx(batch, jurisdictionName, 'eventBarrier', {
      message: 'authenticated-j-events-before-submit',
    });
    await expect(applyRuntimeTx(env, conflict, { isReplay: true })).rejects.toThrow('J_SUBMIT_RESULT_DUPLICATE_CONFLICT');
  });

  test('completed unsigned event barrier never re-enters submit and cannot change its recorded reason', async () => {
    const { env, jOutbox } = await commitAttempt();
    const batch = jOutbox[0]?.jTxs[0];
    if (batch?.type !== 'batch') throw new Error('event barrier fixture missing');
    const first = makeJSubmitResultRuntimeTx(batch, jurisdictionName, 'eventBarrier', {
      message: 'authenticated-j-events-after-submit-failure',
    });
    await applyRuntimeTx(env, first, { isReplay: true });
    expect(completedJSubmitAttempt(env, batch)).toBe(true);
    const queued: Parameters<typeof applyRuntimeTx>[1][] = [];
    await submitRuntimeJOutbox(env, jOutbox, {
      enqueueRuntimeInputs: (_env, _inputs, txs) => { queued.push(...(txs ?? [])); },
    });
    expect(queued).toEqual([]);
    const second = makeJSubmitResultRuntimeTx(batch, jurisdictionName, 'eventBarrier', {
      message: 'authenticated-j-events-before-submit',
    });
    await expect(applyRuntimeTx(env, second, { isReplay: true })).rejects.toThrow('J_SUBMIT_RESULT_DUPLICATE_CONFLICT');
  });

  test('stale pre-preparation outbox cannot contradict a committed result after authenticated finality', async () => {
    const { env, replica, jOutbox } = await commitAttempt();
    const staleOutbox = structuredClone(jOutbox);
    const batch = jOutbox[0]?.jTxs[0];
    if (batch?.type !== 'batch' || !batch.data.runtimeSubmitAttempt) throw new Error('prepared fixture missing');
    batch.data.runtimeSubmitAttempt.rawTransaction = `0x${signedTron.raw}`;
    const submitted = makeJSubmitResultRuntimeTx(batch, jurisdictionName, 'submitted');
    await applyRuntimeTx(env, submitted, { isReplay: true });
    delete replica.state.jBatchState?.sentBatch;
    const queued: Parameters<typeof applyRuntimeTx>[1][] = [];
    await submitRuntimeJOutbox(env, staleOutbox, {
      enqueueRuntimeInputs: (_env, _inputs, txs) => { queued.push(...(txs ?? [])); },
    });
    expect(queued).toEqual([]);
    const contradiction = makeJSubmitResultRuntimeTx(batch, jurisdictionName, 'reconciled');
    await expect(applyRuntimeTx(env, contradiction, { isReplay: true })).rejects.toThrow('J_SUBMIT_RESULT_DUPLICATE_CONFLICT');
  });

  test('prepared bytes survive transient and submitted results and move once into the next attempt', async () => {
    for (const outcome of ['transientFailure', 'submitted', 'eventBarrier'] as const) {
      const { env, replica, jOutbox } = await commitAttempt();
      const batch = jOutbox[0]?.jTxs[0];
      if (batch?.type !== 'batch' || !batch.data.runtimeSubmitAttempt) throw new Error('prepared fixture missing');
      // The signed-wire codec has its own genuine SDK vector tests; this tests ownership/lifetime.
      const raw = `0x${signedTron.raw}`;
      batch.data.runtimeSubmitAttempt.rawTransaction = raw;
      const result = makeJSubmitResultRuntimeTx(batch, jurisdictionName, outcome,
        outcome === 'transientFailure' ? { message: 'transaction was not mined' } : {});
      await applyRuntimeTx(env, result, { isReplay: true });
      await applyRuntimeTx(env, structuredClone(result), { isReplay: true });
      expect(env.infrastructure?.pendingCommittedJOutbox).toHaveLength(1);
      expect(hasReadyCommittedJOutbox(env)).toBe(false);
      env.state.timestamp += ENTITY_J_SUBMIT_RETRY_MS;
      const [retry] = collectDueJSubmitRuntimeTxs(env, env.state.timestamp);
      if (!retry) throw new Error('prepared retry missing');
      const next = await applyRuntimeTx(env, retry, { isReplay: true });
      registerPendingCommittedJOutbox(env, next);
      const pending = env.infrastructure?.pendingCommittedJOutbox?.flatMap(input => input.jTxs);
      expect(pending).toHaveLength(1);
      const moved = pending?.[0];
      expect(moved?.type === 'batch' ? moved.data.runtimeSubmitAttempt?.rawTransaction : null).toBe(raw);
      expect(moved?.type === 'batch' ? moved.data.runtimeSubmitAttempt?.attemptNumber : null).toBe(2);
      expect(replica.jSubmitState?.submitAttempts).toBe(2);
    }
  });

  test('pending outbox rejects a conflicting payload that reuses an attempt id', async () => {
    const { env, jOutbox } = await commitAttempt();
    const before = structuredClone(env.infrastructure?.pendingCommittedJOutbox);
    const conflicting = structuredClone(jOutbox);
    const conflictingBatch = conflicting[0]?.jTxs[0];
    if (!conflictingBatch || conflictingBatch.type !== 'batch') {
      throw new Error('conflicting pending fixture missing');
    }
    conflictingBatch.data.batchHash = `0x${'a1'.repeat(32)}`;

    expect(() => registerPendingCommittedJOutbox(env, conflicting))
      .toThrow('J_SUBMIT_PENDING_ATTEMPT_ID_MISMATCH');
    expect(env.infrastructure?.pendingCommittedJOutbox).toEqual(before);
  });
});

test('a submit failure message reads back from the WAL exactly as it was committed', () => {
  // Replay compares the stored text; half a surrogate pair came back as U+FFFD and stopped the restart.
  for (const message of ['\uD800', `a${'\u{1F600}'.repeat(3_000)}`, '\u{1F600}'.repeat(3_000), 'revert \u{1F600}', `\uFEFF\uFEFF${'a'.repeat(70)}`]) {
    const bounded = truncateSubmitFailureMessage(message);
    expect(truncateSubmitFailureMessage(bounded)).toBe(bounded);
    expect(bounded.length).toBeLessThanOrEqual(MAX_SUBMIT_FAILURE_MESSAGE_CHARS);
    expect(decodeBinaryPayload(encodeBinaryPayload({ bounded }))).toEqual({ bounded });
  }
  expect(truncateSubmitFailureMessage('revert \u{1F600}')).toBe('revert \u{1F600}');
});
