import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { executeEntityRoutingSemanticVectors } from '../../../../rscore/fixtures/entity-routing-semantics/cases';

test('runtime and J routing EntityTx kinds match the shared TypeScript semantic vector', async () => {
  const actual = await executeEntityRoutingSemanticVectors();
  const expected = JSON.parse(readFileSync(
    join(import.meta.dir, '../../../../rscore/fixtures/entity-routing-semantics/parity-v1.json'),
    'utf8',
  ));
  expect(actual).toEqual(expected);
  const { initialSection, steps } = actual.selfContinuation;
  expect(steps.map(step => step.remaining)).toEqual([2, 1, 1, 0, 0]);
  expect(steps.map(step => step.rejection?.split(':').at(-1) ?? null))
    .toEqual(['0<1', null, '1<2', null, '0<1']);
  expect(steps[0]?.section).toBe(initialSection);
  expect(steps[1]?.section).not.toBe(initialSection);
  expect(steps[2]?.section).toBe(steps[1]?.section);
  expect(steps[3]?.section).toBeNull();
  expect(steps[4]?.section).toBeNull();
  expect(actual.cases.map(row => row.txType)).toEqual([
    'e2r',
    'r2e',
    'r2r',
    'r2c',
    'j_rebroadcast',
    'j_abort_sent_batch',
    'j_clear_batch',
    'runtimeOutput',
    'processHtlcTimeouts',
    'j_event',
  ]);
});

test('j_clear_batch pending evidence matches shared Rust rejection vectors', async () => {
  const { executeJClearPendingVectors } = await import('../../../../rscore/fixtures/entity-routing-semantics/j-clear-pending');
  const expected = JSON.parse(readFileSync(
    join(import.meta.dir, '../../../../rscore/fixtures/entity-routing-semantics/j-clear-pending-v1.json'), 'utf8'));
  expect(await executeJClearPendingVectors()).toEqual(expected);
});

test('abort, clear and rebroadcast of a jBatch match the shared Rust vectors', async () => {
  const { executeJBatchRecoveryVectors } = await import('../../../../rscore/fixtures/entity-routing-semantics/j-batch-recovery');
  const expected = JSON.parse(readFileSync(
    join(import.meta.dir, '../../../../rscore/fixtures/entity-routing-semantics/j-batch-recovery-v1.json'), 'utf8'));
  expect(await executeJBatchRecoveryVectors()).toEqual(expected);
});

test('the next batch to broadcast matches the shared Rust vectors', async () => {
  const { executeBroadcastOrderVectors } = await import('../../../../rscore/fixtures/entity-routing-semantics/broadcast-order');
  const expected = JSON.parse(readFileSync(
    join(import.meta.dir, '../../../../rscore/fixtures/entity-routing-semantics/broadcast-order-v1.json'), 'utf8'));
  expect(await executeBroadcastOrderVectors()).toEqual(expected);
});
