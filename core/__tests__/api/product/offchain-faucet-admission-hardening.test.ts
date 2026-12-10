import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  describeOffchainFaucetAccountState,
  shouldRejectOffchainFaucetForSettledCapacity,
} from '../../../node/api/server/faucet/offchain-admission';
import type { AccountReplica } from '../../../types/account';

const makeSettledAccount = (overrides: Record<string, unknown> = {}): AccountReplica =>
  ({
    currentHeight: 1,
    currentFrame: { height: 1 },
    mempool: [],
    ...overrides,
  }) as unknown as AccountReplica;

describe('offchain-faucet-admission security hardening', () => {
  it('recognizes valid settled account snapshots and rejects insufficient capacity', () => {
    const account = makeSettledAccount();
    assert.deepEqual(describeOffchainFaucetAccountState(account), {
      exists: true,
      currentHeight: 1,
      pendingFrameHeight: null,
      mempool: 0,
      settledCapacitySnapshot: true,
    });
    assert.equal(
      shouldRejectOffchainFaucetForSettledCapacity({
        account,
        senderOutCapacity: 99n,
        amount: 100n,
      }),
      true,
    );
    assert.equal(
      shouldRejectOffchainFaucetForSettledCapacity({
        account,
        senderOutCapacity: 100n,
        amount: 100n,
      }),
      false,
    );
  });

  it('does not treat missing, non-array, or sparse mempool as settled', () => {
    const missingMempool = makeSettledAccount();
    delete (missingMempool as unknown as Record<string, unknown>)['mempool'];
    assert.equal(describeOffchainFaucetAccountState(missingMempool).settledCapacitySnapshot, false);

    const fakeMempool = makeSettledAccount({ mempool: { length: 0 } });
    assert.equal(describeOffchainFaucetAccountState(fakeMempool).settledCapacitySnapshot, false);

    const sparse = new Array(1);
    const sparseMempool = makeSettledAccount({ mempool: sparse });
    assert.equal(describeOffchainFaucetAccountState(sparseMempool).settledCapacitySnapshot, false);
  });

  it('guards against Symbol, NaN, Infinity, negative, and string height coercions without throwing', () => {
    for (const badHeight of [Symbol('h'), Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5, '1']) {
      const state = describeOffchainFaucetAccountState(
        makeSettledAccount({ currentHeight: badHeight, pendingFrame: { height: badHeight } }),
      );
      assert.equal(state.currentHeight, 0);
      assert.equal(state.pendingFrameHeight, 0);
      assert.equal(state.settledCapacitySnapshot, false);
    }
  });

  it('rejects prototype-inherited account properties', () => {
    const proto = makeSettledAccount();
    const inherited = Object.create(proto) as AccountReplica;
    assert.equal(describeOffchainFaucetAccountState(inherited).settledCapacitySnapshot, false);
  });

  it('fails closed in shouldRejectOffchainFaucetForSettledCapacity on malformed inputs, non-bigint amounts, or invalid signs', () => {
    const account = makeSettledAccount();
    assert.equal(
      shouldRejectOffchainFaucetForSettledCapacity(null as unknown as Parameters<typeof shouldRejectOffchainFaucetForSettledCapacity>[0]),
      true,
    );
    assert.equal(
      shouldRejectOffchainFaucetForSettledCapacity({
        account,
        senderOutCapacity: undefined as unknown as bigint,
        amount: 100n,
      }),
      true,
    );
    assert.equal(
      shouldRejectOffchainFaucetForSettledCapacity({
        account,
        senderOutCapacity: 1000n,
        amount: '100' as unknown as bigint,
      }),
      true,
    );
    assert.equal(
      shouldRejectOffchainFaucetForSettledCapacity({
        account,
        senderOutCapacity: -1n,
        amount: 10n,
      }),
      true,
    );
    assert.equal(
      shouldRejectOffchainFaucetForSettledCapacity({
        account,
        senderOutCapacity: 100n,
        amount: 0n,
      }),
      true,
    );
  });
});
