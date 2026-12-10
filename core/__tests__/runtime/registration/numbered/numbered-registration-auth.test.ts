import { expect, test } from 'bun:test';

import type { RuntimeTx } from '../../../../runtime/types';
import {
  assertNumberedRegistrationTxAuthorized,
  markLocalNumberedRegistrationTx,
} from '../../../../runtime/registration/numbered/numbered-registration-auth';

test('rejects non-boolean replay coercion, prototype-inherited markers, and malformed inputs', () => {
  const unmarked = { type: 'recordNumberedRegistrationIntent', data: {} } as unknown as RuntimeTx;
  const marked = markLocalNumberedRegistrationTx({
    type: 'resolveNumberedRegistrationIntent',
    data: {},
  } as unknown as Extract<RuntimeTx, { type: 'resolveNumberedRegistrationIntent' }>);
  const inherited = Object.assign(Object.create(marked), {
    type: 'replaceNumberedRegistrationIntent',
    data: {},
  }) as unknown as RuntimeTx;

  expect(() => assertNumberedRegistrationTxAuthorized(marked, false)).not.toThrow();
  expect(() => assertNumberedRegistrationTxAuthorized(unmarked, true)).not.toThrow();
  expect(() => assertNumberedRegistrationTxAuthorized(inherited, false)).toThrow(
    'NUMBERED_REGISTRATION_EXTERNAL_RUNTIME_TX_REJECTED',
  );

  for (const badReplay of ['false', 'true', 1, {}, [], undefined, null]) {
    expect(() =>
      assertNumberedRegistrationTxAuthorized(unmarked, badReplay as unknown as boolean),
    ).toThrow('NUMBERED_REGISTRATION_EXTERNAL_RUNTIME_TX_REJECTED');
  }

  for (const badTx of [null, undefined, 'recordNumberedRegistrationIntent', 42, []]) {
    expect(() =>
      assertNumberedRegistrationTxAuthorized(badTx as unknown as RuntimeTx, false),
    ).toThrow('NUMBERED_REGISTRATION_EXTERNAL_RUNTIME_TX_REJECTED');
  }

  expect(() =>
    markLocalNumberedRegistrationTx({ type: 'other', data: {} } as unknown as Extract<
      RuntimeTx,
      { type: 'recordNumberedRegistrationIntent' }
    >),
  ).toThrow('NUMBERED_REGISTRATION_EXTERNAL_RUNTIME_TX_REJECTED');
});
