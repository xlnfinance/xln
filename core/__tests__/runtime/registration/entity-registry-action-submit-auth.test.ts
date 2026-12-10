import { expect, test } from 'bun:test';

import type { RuntimeTx } from '../../../runtime/types';
import {
  assertEntityRegistryActionRuntimeTxAuthorized,
  markLocalEntityRegistryActionRuntimeTx,
} from '../../../runtime/registration/entity-registry-action-submit-auth';

test('rejects Symbol.for global symbol forgery on entity registry action runtime txs', () => {
  const forged = { type: 'retryEntityRegistryAction', data: {} } as unknown as RuntimeTx;
  Object.defineProperty(forged, Symbol.for('xln.runtime.entity-registry-action-submit.local'), {
    value: true,
    enumerable: false,
  });

  expect(() => assertEntityRegistryActionRuntimeTxAuthorized(forged, false)).toThrow(
    'ENTITY_REGISTRY_ACTION_RUNTIME_TX_EXTERNAL_INGRESS_REJECTED',
  );
});

test('rejects non-boolean replay coercion, prototype-inherited markers, and malformed inputs', () => {
  const unmarked = { type: 'recordEntityRegistryActionSubmitResult', data: {} } as unknown as RuntimeTx;
  const marked = markLocalEntityRegistryActionRuntimeTx({
    type: 'retryEntityRegistryAction',
    data: {},
  } as unknown as Extract<RuntimeTx, { type: 'retryEntityRegistryAction' }>);
  const inherited = Object.assign(Object.create(marked), {
    type: 'retryEntityRegistryAction',
    data: {},
  }) as unknown as RuntimeTx;

  expect(() => assertEntityRegistryActionRuntimeTxAuthorized(marked, false)).not.toThrow();
  expect(() => assertEntityRegistryActionRuntimeTxAuthorized(unmarked, true)).not.toThrow();
  expect(() => assertEntityRegistryActionRuntimeTxAuthorized(inherited, false)).toThrow(
    'ENTITY_REGISTRY_ACTION_RUNTIME_TX_EXTERNAL_INGRESS_REJECTED',
  );

  for (const badReplay of ['false', 'true', 1, {}, [], undefined, null]) {
    expect(() =>
      assertEntityRegistryActionRuntimeTxAuthorized(unmarked, badReplay as unknown as boolean),
    ).toThrow('ENTITY_REGISTRY_ACTION_RUNTIME_TX_EXTERNAL_INGRESS_REJECTED');
  }

  for (const badTx of [null, undefined, 'retryEntityRegistryAction', 42, []]) {
    expect(() =>
      assertEntityRegistryActionRuntimeTxAuthorized(badTx as unknown as RuntimeTx, false),
    ).toThrow('ENTITY_REGISTRY_ACTION_RUNTIME_TX_EXTERNAL_INGRESS_REJECTED');
  }

  expect(() =>
    markLocalEntityRegistryActionRuntimeTx({ type: 'other', data: {} } as unknown as Extract<
      RuntimeTx,
      { type: 'retryEntityRegistryAction' }
    >),
  ).toThrow('ENTITY_REGISTRY_ACTION_RUNTIME_TX_EXTERNAL_INGRESS_REJECTED');
});
