import { describe, expect, test } from 'bun:test';
import { decodeAccountFrame } from '../../../account/validation/frame-validation';
import { decodeAccountTx } from '../../../account/tx-validation';

const hash = `0x${'11'.repeat(32)}`;
const entityId = `0x${'22'.repeat(32)}`;

const decodeTx = (value: unknown, code = 'ACCOUNT_TX') =>
  decodeAccountTx(value, code);

const genesisFrame = (accountTxs: unknown[]) => ({
  height: 0,
  timestamp: 0,
  jHeight: 0,
  accountTxs,
  prevFrameHash: '',
  accountStateRoot: hash,
  stateHash: '',
});

describe('signed Account frame transaction decoder', () => {
  test('rejects malformed money payloads and unknown or extra fields', () => {
    expect(() => decodeTx({
      type: 'direct_payment',
      data: {
        tokenId: 1,
        amount: '10',
        route: [entityId],
        deliveryMode: 'trusted',
        fromEntityId: hash,
        toEntityId: entityId,
      },
    })).toThrow('ACCOUNT_TX_DATA_AMOUNT');

    expect(() => decodeTx({
      type: 'request_collateral',
      data: {
        tokenId: 1,
        amount: 10n,
        feeAmount: 1n,
        policyVersion: 1,
        ignored: true,
      },
    })).toThrow('ACCOUNT_TX_DATA_FIELDS');

    expect(() => decodeTx({ type: 'future_money_tx', data: {} }))
      .toThrow('ACCOUNT_TX_TYPE_UNKNOWN');
  });

  test('rejects malformed nested settlement payloads', () => {
    expect(() => decodeTx({
      type: 'settle_transition',
      data: {
        kind: 'upsert',
        revision: 1,
        executorIsLeft: true,
        ops: [{ type: 'r2c', tokenId: 1, amount: '10' }],
      },
    })).toThrow('ACCOUNT_TX_DATA_OPS_0_AMOUNT');

  });

  test('a cross-j close names its order and carries nothing beside the ladder opening', () => {
    const data = { pullId: 'pull-1', crossJurisdiction: { orderId: 'order-1', routeHash: hash, leg: 'source' }, binary: '0x' };
    expect(decodeTx({ type: 'cross_pull_close', data }).type).toBe('cross_pull_close');
    expect(() => decodeTx({ type: 'cross_pull_close', data: { ...data, proof: {} } })).toThrow('ACCOUNT_TX_DATA');
    expect(() => decodeTx({ type: 'cross_pull_close', data: { pullId: 'pull-1', binary: '0x' } })).toThrow('ACCOUNT_TX_DATA');
    expect(() => decodeTx({ type: 'cross_pull_close', data: { pullId: 'pull-1', crossJurisdiction: { leg: 'source', routeHash: hash }, binary: '0x' } })).toThrow('ACCOUNT_TX_DATA_CROSSJURISDICTION');
    expect(() => decodeTx({ type: 'cross_pull_lock', data: { leg: 'source', route: {} } })).toThrow('ACCOUNT_TX_DATA_ROUTE_FIELDS');
    // Partial lock route missing source/target (which would crash opening validation with TypeError) must fail decoding.
    expect(() => decodeTx({
      type: 'cross_pull_lock',
      data: {
        leg: 'source',
        route: {
          orderId: 'order-1',
          routeHash: hash,
          sourcePull: { fullHash: hash, partialRoot: hash },
          targetPull: { fullHash: hash, partialRoot: hash },
        },
      },
    })).toThrow('ACCOUNT_TX_DATA_ROUTE_FIELDS');

    const validRoute = {
      orderId: 'order-1',
      source: {
        jurisdiction: `stack:1:0x${'22'.repeat(20)}`,
        entityId,
        counterpartyEntityId: hash,
        tokenId: 1,
        amount: 10n,
      },
      target: {
        jurisdiction: `stack:2:0x${'22'.repeat(20)}`,
        entityId: hash,
        counterpartyEntityId: entityId,
        tokenId: 1,
        amount: 10n,
      },
      status: 'resting' as const,
      createdAt: 1,
      updatedAt: 1,
    };
    expect(decodeTx({ type: 'cross_pull_lock', data: { leg: 'source', route: validRoute } }).type).toBe('cross_pull_lock');
    expect(() => decodeTx({ type: 'cross_pull_lock', data: { leg: 'source', route: { ...validRoute, orderId: undefined } } }))
      .toThrow('ACCOUNT_TX_DATA_ROUTE_orderId');
    expect(() => decodeTx({ type: 'cross_pull_lock', data: { leg: 'source', route: { ...validRoute, updatedAt: undefined } } }))
      .toThrow('ACCOUNT_TX_DATA_ROUTE_updatedAt');
  });

  test('accepts representative financial, lending, HTLC, and settlement variants', () => {
    expect(decodeTx({
      type: 'direct_payment',
      data: {
        tokenId: 1,
        amount: 10n,
        route: [entityId],
        deliveryMode: 'trusted',
        fromEntityId: hash,
        toEntityId: entityId,
      },
    }).type).toBe('direct_payment');

    expect(decodeTx({
      type: 'lending_fund',
      data: {
        positionId: 'position-1',
        hubEntityId: entityId,
        lenderEntityId: entityId,
        tokenId: 1,
        amount: 100n,
        termId: '1d',
        interestBps: 125,
      },
    }).type).toBe('lending_fund');

    expect(decodeTx({
      type: 'htlc_resolve',
      data: { lockId: 'lock-1', outcome: 'secret', secret: 'secret' },
    }).type).toBe('htlc_resolve');

    expect(decodeTx({
      type: 'settle_transition',
      data: {
        kind: 'upsert',
        revision: 1,
        executorIsLeft: true,
        ops: [{ type: 'r2c', tokenId: 1, amount: 10n }],
      },
    }).type).toBe('settle_transition');
  });

  test('decodeAccountFrame applies the exact AccountTx boundary', () => {
    expect(() => decodeAccountFrame(genesisFrame([
      { type: 'set_credit_limit', data: { tokenId: 1, amount: '10' } },
    ]))).toThrow('AccountFrame.accountTxs_0_DATA_AMOUNT');

    const decoded = decodeAccountFrame(genesisFrame([
      { type: 'set_credit_limit', data: { tokenId: 1, amount: 10n } },
    ]));
    expect(decoded.accountTxs[0]?.type).toBe('set_credit_limit');
  });

  test('rejects fractional or negative Account frame coordinates', () => {
    expect(() => decodeAccountFrame({
      ...genesisFrame([]),
      height: 0.5,
    })).toThrow('AccountFrame.height');
    expect(() => decodeAccountFrame({
      ...genesisFrame([]),
      jHeight: -1,
    })).toThrow('AccountFrame.jHeight');
    expect(() => decodeAccountFrame({
      ...genesisFrame([]),
      deltas: false,
    })).toThrow('AccountFrame.fields');
    expect(() => decodeAccountFrame({
      ...genesisFrame([]),
      byLeft: 'left',
    })).toThrow('AccountFrame.fields');
  });

  test('requires canonical frame hashes at every committed height', () => {
    expect(() => decodeAccountFrame({
      ...genesisFrame([]),
      height: 1,
      timestamp: 1,
      prevFrameHash: 'genesis',
      stateHash: 'short',
    })).toThrow('AccountFrame.stateHash is invalid for height 1');

    expect(() => decodeAccountFrame({
      ...genesisFrame([]),
      height: 2,
      timestamp: 1,
      prevFrameHash: 'genesis',
      stateHash: hash,
    })).toThrow('AccountFrame.prevFrameHash is invalid for height 2');
  });

});
