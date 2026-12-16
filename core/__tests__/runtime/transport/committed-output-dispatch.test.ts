import { describe, expect, test } from 'bun:test';
import retryVector from '../../fixtures/storage/cross-j-proposal-retry.json';
import { decodeBuffer, encodeBuffer } from '../../../node/storage/codec/codec';
import { decodeRuntimeEntityInputsEnvelope } from '../../../node/network/p2p/auth/entity-input-envelope';
import { validateDeliverableEntityInput } from '../../../runtime/delivery/topology/routing-validation';
import { dispatchEntityOutputs, hasDeliverableCommittedOutputs } from '../../../runtime/delivery/dispatch';
import { groupAtomicCrossJAdmissionOutputs } from '../../../runtime/delivery/pending';

import { createEmptyEnv, processRuntime } from '../../../runtime.ts';
import { resolveRuntimeAdapterRead } from '../../../node/api/runtime-adapter/resolve';
import { createPreparedOutputGraph } from '../../../runtime/delivery/prepared-output';
import { dispatchCommittedEntityOutputs } from '../../../runtime/frame/dispatch';
import { notifyRuntimeStateChanged } from '../../../runtime/frame/notifications';
import { createRuntimeRoutingApi } from '../../../runtime/loop/loop-routing';
import { deliveryAccepted, deliveryDeferred } from '../../../protocol/payments/delivery-result';
import type { RoutedEntityInput } from '../../../runtime/types';

const targetRuntimeId = `0x${'22'.repeat(20)}`;
const targetEntityId = `0x${'33'.repeat(32)}`;
const routing = createRuntimeRoutingApi({ notifyEnvChange: notifyRuntimeStateChanged }).getRuntimeOutputRoutingDeps();

const output = (): RoutedEntityInput => ({
  runtimeId: targetRuntimeId,
  entityId: targetEntityId,
  signerId: `0x${'44'.repeat(20)}`,
  entityTxs: [],
  sourceRuntimeFrame: { height: 1, timestamp: 1 },
});

const planFor = (pending: RoutedEntityInput) => ({
  remoteOutputs: [{ output: pending, targetRuntimeId }],
  preparedOutputGraph: createPreparedOutputGraph(),
});

describe('committed Runtime output dispatch', () => {
  test('a wallet retains the outbox through P2P startup until catch-up releases delivery', async () => {
    const env = createEmptyEnv('committed-output-j-catchup');
    const pending = output();
    env.pendingNetworkOutputs = [pending];
    env.infrastructure!.entityInputsReady = false;
    const errors: string[] = [];
    env.error = ((_scope: string, code: string) => errors.push(code)) as never;
    await expect(dispatchCommittedEntityOutputs(env, new Set(), planFor(pending), routing)).resolves.toBeUndefined();
    expect(env.pendingNetworkOutputs).toEqual([pending]);
    expect(errors).toEqual([]);
    // Transport may become ready while catch-up still owns the outbox.
    let attempts = 0;
    env.infrastructure!.p2p = {
      canDeliver: () => true,
      prepareEntityRoutes: () => true,
      enqueueEntityInputsDelivery: () => {
        attempts += 1;
        return deliveryAccepted();
      },
    } as never;
    await dispatchCommittedEntityOutputs(env, new Set(), planFor(pending), routing);
    expect(attempts).toBe(0);
    expect(env.pendingNetworkOutputs).toEqual([pending]);
    expect(hasDeliverableCommittedOutputs(env)).toBe(false);
    env.infrastructure!.entityInputsReady = true;
    expect(hasDeliverableCommittedOutputs(env)).toBe(true);
    await dispatchCommittedEntityOutputs(env, new Set(), planFor(pending), routing);
    expect(attempts).toBe(1);
    expect(env.pendingNetworkOutputs).toEqual([]);
  });

  test('retains the committed outbox without halting when lazy route bootstrap is not ready', async () => {
    const env = createEmptyEnv('committed-output-bootstrap-refused');
    const pending = output();
    env.pendingNetworkOutputs = [pending];
    let ready = false;
    let attempts = 0;
    env.infrastructure!.p2p = {
      prepareEntityRoutes: () => ready,
      enqueueEntityInputsDelivery: () => {
        attempts += 1;
        return ready
          ? deliveryAccepted()
          : deliveryDeferred({
              outcome: 'deferred',
              code: 'P2P_DIRECT_RECIPIENT_NOT_READY',
            });
      },
    } as never;

    await expect(dispatchCommittedEntityOutputs(
      env,
      new Set(),
      planFor(pending),
      routing,
    )).resolves.toBeUndefined();
    expect(env.pendingNetworkOutputs).toEqual([pending]);
    expect(attempts).toBe(1);
    ready = true;
    await dispatchCommittedEntityOutputs(env, new Set(), planFor(pending), routing);
    expect(attempts).toBe(2);
    expect(env.pendingNetworkOutputs).toEqual([]);
  });

  test('a cold outbox leaves committed reads available and sends once after peer readiness', async () => {
    const env = createEmptyEnv('committed-reader-cold-peer');
    const pending = output();
    env.pendingNetworkOutputs = [pending];
    const preparation = Promise.withResolvers<void>();
    const handshake = Promise.withResolvers<void>();
    const delivered: RoutedEntityInput[][] = [];
    let ready = false;
    env.infrastructure!.p2p = {
      prepareEntityRoutes: () => { preparation.resolve(); return ready; },
      bootstrapEntityRoutes: async () => { preparation.resolve(); await handshake.promise; return ready; },
      canDeliver: () => ready,
      enqueueEntityInputsDelivery: (_target: string, envelope: { entityInputs: RoutedEntityInput[] }) => {
        if (!ready) return deliveryDeferred({ outcome: 'deferred', code: 'P2P_DIRECT_RECIPIENT_NOT_READY' });
        delivered.push(envelope.entityInputs);
        return deliveryAccepted();
      },
    } as never;
    const initialHeight = env.state.height;
    const flush = processRuntime(env);
    try {
      await preparation.promise;
      // Only the event-loop turn advances. The peer remains offline throughout the read.
      const read = resolveRuntimeAdapterRead({ env }, 'head').then(() => true);
      expect(await Promise.race([read, new Promise<boolean>(resolve => setImmediate(() => resolve(false)))])).toBe(true);
      await flush;
      expect(env.pendingNetworkOutputs).toEqual([pending]);
      expect(delivered).toHaveLength(0);
    } finally {
      ready = true;
      handshake.resolve();
      await flush;
    }
    await processRuntime(env);
    await processRuntime(env);
    const { sourceRuntimeFrame: _frame, ...input } = pending;
    expect(delivered).toEqual([[input]]);
    expect(env.pendingNetworkOutputs).toEqual([]);
    expect(env.state.height).toBe(initialHeight);
  });

  test('propagates lazy route bootstrap errors and retains the forensic outbox', async () => {
    const env = createEmptyEnv('committed-output-bootstrap-error');
    const pending = output();
    env.pendingNetworkOutputs = [pending];
    env.infrastructure!.p2p = {
      prepareEntityRoutes: () => {
        throw new Error('TEST_ROUTE_BOOTSTRAP_FAILED');
      },
    } as never;

    await expect(dispatchCommittedEntityOutputs(
      env,
      new Set(),
      planFor(pending),
      routing,
    )).rejects.toThrow('TEST_ROUTE_BOOTSTRAP_FAILED');
    expect(env.pendingNetworkOutputs).toEqual([pending]);
  });
});

test('cross-J retry fixture passes the authenticated plaintext decoder with signed Pull deadlines', () => {
  for (const frame of retryVector.rows) {
    const entityInputs = frame.rowsBase64.map(row =>
      validateDeliverableEntityInput(decodeBuffer(Buffer.from(row, 'base64'))));
    const source = entityInputs[0]?.sourceRuntimeFrame;
    if (!source) throw new Error('CROSS_J_RETRY_SOURCE_FRAME_MISSING');
    // Dispatch moves the source frame and the cohort marker onto the envelope.
    const wireInputs = entityInputs.map(({ sourceRuntimeFrame: _frame, atomicCrossJurisdictionPair: _pair, ...input }) => input);
    expect(decodeRuntimeEntityInputsEnvelope({
      sourceRuntimeId: retryVector.runtimeId,
      sourceRuntimeHeight: source.height,
      sourceRuntimeTimestamp: source.timestamp,
      entityInputs: wireInputs,
    }).entityInputs).toEqual(wireInputs);
  }
});

test('an incomplete cross-J half stays private and holds back only its own Account', () => {
  const [completeFrame, retryFrame] = retryVector.rows;
  if (!completeFrame || !retryFrame) throw new Error('CROSS_J_RETRY_VECTOR_MISSING');
  const complete = completeFrame.rowsBase64.map(row =>
    validateDeliverableEntityInput(decodeBuffer(Buffer.from(row, 'base64'))),
  );
  const retries = retryFrame.rowsBase64.map(row =>
    validateDeliverableEntityInput(decodeBuffer(Buffer.from(row, 'base64'))),
  );
  const retry = retries[0];
  if (!retry || retries.length !== 1) throw new Error('CROSS_J_RETRY_VECTOR_SHAPE');
  const original = complete.find(row => row.entityId === retry.entityId);
  const sibling = complete.find(row => row.entityId !== retry.entityId);
  if (!original || !sibling) throw new Error('CROSS_J_RETRY_ORIGINAL_PAIR_MISSING');
  const { sourceRuntimeFrame: _originalFrame, ...originalBytes } = original;
  const { sourceRuntimeFrame: _retryFrame, ...retryBytes } = retry;
  expect(encodeBuffer(retryBytes)).toEqual(encodeBuffer(originalBytes));
  expect(groupAtomicCrossJAdmissionOutputs(complete).map(unit => [unit.atomic, unit.complete])).toEqual([[true, true]]);
  expect(groupAtomicCrossJAdmissionOutputs(retries).map(unit => [unit.atomic, unit.complete])).toEqual([[true, false]]);

  const env = createEmptyEnv('captured-cross-j-pending-retry');
  const [retryTx] = retry.entityTxs ?? [];
  if (retryTx?.type !== 'accountInput' || retryTx.data.kind !== 'ack_frame') throw new Error('CROSS_J_RETRY_TX_SHAPE');
  const { proposal } = retryTx.data;
  const sameAccount = {
    ...retry,
    entityTxs: [{ ...retryTx, data: { ...retryTx.data, proposal: { ...proposal, frame: { ...proposal.frame, accountTxs: [] } } } }],
  };
  const unrelated = { ...output(), runtimeId: retry.runtimeId, sourceRuntimeFrame: retry.sourceRuntimeFrame };
  const pending = [retry, sameAccount, unrelated];
  const delivered: RoutedEntityInput[][] = [];
  env.infrastructure!.p2p = {
    canDeliver: () => true,
    enqueueEntityInputsDelivery: (_target: string, envelope: { entityInputs: RoutedEntityInput[] }) => {
      delivered.push(envelope.entityInputs);
      return deliveryAccepted();
    },
  } as never;
  expect(() =>
    dispatchEntityOutputs(
      env,
      pending.map(row => ({ output: row, targetRuntimeId: retry.runtimeId })),
      routing,
    ),
  ).not.toThrow();
  expect(delivered.flat().map(({ entityId }) => entityId)).toEqual([targetEntityId]);
  expect(env.pendingNetworkOutputs).toEqual([retry, sameAccount]);
  expect(hasDeliverableCommittedOutputs(env)).toBe(false);
  expect(encodeBuffer(retryBytes)).toEqual(encodeBuffer(originalBytes));
  const paired = groupAtomicCrossJAdmissionOutputs([retry, sibling]);
  expect(paired).toHaveLength(1);
  expect(paired[0]?.complete).toBe(true);
  expect(paired[0]?.outputs).toHaveLength(2);
});
