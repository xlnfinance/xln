import { describe, expect, test } from 'bun:test';

import {
  assertRuntimeInputCapabilitiesAuthorized,
  assertRuntimeTxCapabilitiesAuthorized,
} from '../../../runtime/tx/internal-tx-auth';
import type { RuntimeInput, RuntimeTx } from '../../../runtime/types';

describe('internal-tx-auth capability boundary guards', () => {
  test('rejects non-boolean replay coercion, null/invalid tx, non-array runtimeTxs, and sparse holes', () => {
    const validTx = { type: 'recordRuntimeAdapterCommand', data: {} } as unknown as RuntimeTx;
    expect(() =>
      assertRuntimeTxCapabilitiesAuthorized(validTx, 'false' as unknown as boolean),
    ).toThrow('RUNTIME_TX_CAPABILITY_REPLAY_FLAG_INVALID');

    expect(() =>
      assertRuntimeTxCapabilitiesAuthorized(null as unknown as RuntimeTx, false),
    ).toThrow('RUNTIME_TX_CAPABILITY_TX_INVALID');

    expect(() =>
      assertRuntimeTxCapabilitiesAuthorized({ type: '' } as unknown as RuntimeTx, false),
    ).toThrow('RUNTIME_TX_CAPABILITY_TX_INVALID');

    expect(() =>
      assertRuntimeInputCapabilitiesAuthorized(
        { runtimeTxs: [] } as unknown as RuntimeInput,
        1 as unknown as boolean,
      ),
    ).toThrow('RUNTIME_TX_CAPABILITY_REPLAY_FLAG_INVALID');

    expect(() =>
      assertRuntimeInputCapabilitiesAuthorized(null as unknown as RuntimeInput, false),
    ).toThrow('RUNTIME_INPUT_CAPABILITY_TXS_INVALID');

    // eslint-disable-next-line no-sparse-arrays
    const sparse = [,] as unknown as RuntimeTx[];
    expect(() =>
      assertRuntimeInputCapabilitiesAuthorized({ runtimeTxs: sparse } as unknown as RuntimeInput, false),
    ).toThrow('RUNTIME_TX_CAPABILITY_TX_INVALID');
  });
});
