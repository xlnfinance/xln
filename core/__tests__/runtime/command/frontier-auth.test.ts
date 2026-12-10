import { describe, expect, test } from 'bun:test';

import {
  assertRuntimeAdapterCommandTxAuthorized,
  markLocalRuntimeAdapterCommandTx,
} from '../../../runtime/command/frontier-auth';
import type { RuntimeTx } from '../../../runtime/types';

describe('frontier-auth runtime capability guards', () => {
  const makeCmd = () => ({ type: 'recordRuntimeAdapterCommand', data: {} }) as unknown as Extract<RuntimeTx, { type: 'recordRuntimeAdapterCommand' }>;

  test('authorizes locally marked command and valid boolean replay=true', () => {
    const marked = markLocalRuntimeAdapterCommandTx(makeCmd());
    expect(() => assertRuntimeAdapterCommandTxAuthorized(marked, false)).not.toThrow();
    expect(() => assertRuntimeAdapterCommandTxAuthorized(makeCmd(), true)).not.toThrow();
  });

  test('rejects non-boolean replay coercion, inherited marker spoofing, and null tx', () => {
    expect(() =>
      assertRuntimeAdapterCommandTxAuthorized(makeCmd(), 'false' as unknown as boolean),
    ).toThrow('RADAPTER_COMMAND_RUNTIME_TX_UNAUTHORIZED');
    expect(() =>
      assertRuntimeAdapterCommandTxAuthorized(makeCmd(), 1 as unknown as boolean),
    ).toThrow('RADAPTER_COMMAND_RUNTIME_TX_UNAUTHORIZED');
    expect(() =>
      assertRuntimeAdapterCommandTxAuthorized(null as unknown as RuntimeTx, false),
    ).toThrow('RADAPTER_COMMAND_RUNTIME_TX_UNAUTHORIZED');

    const markedProto = markLocalRuntimeAdapterCommandTx(makeCmd());
    const spoofed = Object.assign(Object.create(markedProto), {
      type: 'recordRuntimeAdapterCommand',
    }) as RuntimeTx;
    expect(() => assertRuntimeAdapterCommandTxAuthorized(spoofed, false)).toThrow(
      'RADAPTER_COMMAND_RUNTIME_TX_UNAUTHORIZED',
    );
  });
});
