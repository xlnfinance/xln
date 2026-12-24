import { encodeRebalancePolicyMemo } from '../../../extensions/rebalance/policy';
import { describe, expect, test } from 'bun:test';
import { buildRuntimeActivityEvents, dedupeRuntimeActivityEvents } from '../../../node/api/public/activity-history';

const alice = `0x${'aa'.repeat(32)}`;
const bob = `0x${'bb'.repeat(32)}`;
const hub = `0x${'cc'.repeat(32)}`;

describe('runtime activity history', () => {
  /** One record of the journal with a frame that the hub proposed to `owner`. */
  const received = (owner: string, accountTxs: unknown[], options: { hash?: string; height?: number; lost?: boolean } = {}) => ({
    height: options.height ?? 7,
    timestamp: 1_700_000_000_000 + (options.height ?? 7),
    runtimeInput: {
      runtimeTxs: [],
      entityInputs: [{ entityId: owner, signerId: owner, entityTxs: [{ type: 'accountInput', data: {
        fromEntityId: hub, toEntityId: owner, proposal: { frame: { height: 3, stateHash: options.hash ?? '0xf1', accountTxs } },
      } }] }],
    },
    logs: options.lost ? [{ id: 1, timestamp: 1, level: 'info', category: 'account', message: 'AccountFrameNotCommitted',
      data: { entityId: owner, counterpartyId: hub, accountFrameHash: options.hash ?? '0xf1' } }] : [],
  }) as unknown as Parameters<typeof buildRuntimeActivityEvents>[0];
  const paid = (owner: string) => ({
    type: 'direct_payment', data: { tokenId: 1, amount: 100n, route: [owner], fromEntityId: hub, toEntityId: owner, deliveryMode: 'direct' },
  });

  test('money of a frame that did not commit is not in the history', () => {
    expect(buildRuntimeActivityEvents(received(alice, [paid(alice)]), { entityId: alice })).toMatchObject([
      { title: 'Payment received', direction: 'in', amount: '100', counterpartyId: hub },
    ]);
    expect(buildRuntimeActivityEvents(received(alice, [paid(alice)], { lost: true }), { entityId: alice })).toEqual([]);
    // A company with several directors decides in a later record than the one that took the frame.
    const lost = new Set<string>();
    const later = received(alice, [], { lost: true, height: 8 });
    expect(buildRuntimeActivityEvents(later, { entityId: alice }, lost)).toEqual([]);
    expect(buildRuntimeActivityEvents(received(alice, [paid(alice)]), { entityId: alice }, lost)).toEqual([]);
  });

  test('a direct payment without a note names the payer, never the text that the Entity signs in place of a note', () => {
    const row = (description: string) => buildRuntimeActivityEvents(received(alice, [{
      type: 'direct_payment', data: { ...paid(alice).data, description },
    }]), { entityId: alice })[0];
    expect(row(`Payment to ${alice}`)).toMatchObject({ direction: 'in', counterpartyId: hub });
    expect(row(`Payment to ${alice}`)?.note).toBeUndefined();
    expect(row(`Payment to ${bob}`)?.note).toBe(`Payment to ${bob}`);
    expect(row('Coffee')?.note).toBe('Coffee');
  });

  test('a frame that came twice is one row', () => {
    const rows = [7, 9].flatMap(height => buildRuntimeActivityEvents(received(alice, [paid(alice)], { height }), { entityId: alice }));
    expect(dedupeRuntimeActivityEvents(rows)).toMatchObject([{ height: 7, amount: '100' }]);
  });

  test('a frame belongs to the Entity that received it, not to its neighbour on the same device', () => {
    const fill = { type: 'swap_resolve', data: { offerId: 'o1', giveTokenId: 1, wantTokenId: 2, giveAmount: 5n, wantAmount: 3n, feeAmount: 0n } };
    expect(buildRuntimeActivityEvents(received(alice, [fill]), { entityId: alice })).toMatchObject([{ status: 'filled' }]);
    expect(buildRuntimeActivityEvents(received(alice, [fill]), { entityId: bob })).toEqual([]);
  });

  test('savings and loans show the amount that the frame settled', () => {
    const settled = (txType: string, amount: bigint) => buildRuntimeActivityEvents({
      ...received(alice, [{ type: txType, data: { hubEntityId: hub, positionId: 'lend-1', tokenId: 1, amount: 515n } }]),
      logs: [{ id: 1, timestamp: 1, level: 'info', category: 'account', message: 'LendingSettled',
        data: { entityId: alice, counterpartyId: hub, txType, orderId: 'lend-1', tokenId: 1, amount } }],
    }, { entityId: alice, types: ['lending'] });
    expect(settled('lending_close_payout', 500n)).toMatchObject([{ title: 'Savings returned', direction: 'in', amount: '500', counterpartyId: hub }]);
    expect(settled('lending_repay', 101n)).toMatchObject([{ title: 'Repaid', direction: 'out', amount: '101' }]);
    expect(settled('lending_disburse', 100n)).toMatchObject([{ title: 'Borrowed', direction: 'in', amount: '100' }]);
    expect(settled('lending_fund', 500n)).toMatchObject([{ title: 'Saved', direction: 'out', amount: '500' }]);
  });

  test('a chain move into the hands of another person is money out and names that person', () => {
    const move = (type: string, data: Record<string, unknown>) => buildRuntimeActivityEvents({
      height: 7, timestamp: 1, logs: [],
      runtimeInput: { runtimeTxs: [], entityInputs: [{ entityId: alice, entityTxs: [{ type, data: { tokenId: 1, amount: 7n, ...data } }] }] },
    } as unknown as Parameters<typeof buildRuntimeActivityEvents>[0], { entityId: alice })[0];
    expect(move('e2r', {})).toMatchObject({ title: 'Deposited', direction: 'in' });
    expect(move('e2r', { targetEntityId: alice })).toMatchObject({ title: 'Deposited', direction: 'in' });
    expect(move('e2r', { targetEntityId: bob })).toMatchObject({ title: 'Sent from your address', direction: 'out', counterpartyId: bob });
    expect(move('r2c', { counterpartyId: hub })).toMatchObject({ title: 'Moved to account', direction: 'neutral', counterpartyId: hub });
    expect(move('r2c', { counterpartyId: hub, receivingEntityId: alice })).toMatchObject({ title: 'Moved to account', direction: 'neutral' });
    expect(move('r2c', { counterpartyId: hub, receivingEntityId: bob })).toMatchObject({
      title: 'Sent from reserve', direction: 'out', counterpartyId: bob,
    });
    const leaveAccount = (next: Record<string, unknown>) => move('settle_propose', {
      counterpartyEntityId: hub, ops: [{ type: 'c2r', tokenId: 1, amount: 7n }], continuation: { actions: [next], broadcast: true },
    });
    expect(leaveAccount({ type: 'r2r', toEntityId: bob })).toMatchObject({ direction: 'out', counterpartyId: bob, amount: '7' });
    expect(leaveAccount({ type: 'r2c', counterpartyId: hub, receivingEntityId: bob })).toMatchObject({ direction: 'out', counterpartyId: bob });
    expect(leaveAccount({ type: 'r2c', counterpartyId: hub })).toMatchObject({ direction: 'neutral', counterpartyId: hub });
  });

  test('describes direct payment from the viewed entity perspective', () => {
    const events = buildRuntimeActivityEvents({
      height: 7,
      timestamp: 1_700_000_000_000,
      runtimeInput: {
        runtimeTxs: [],
        entityInputs: [{
          entityId: alice,
          signerId: alice,
          entityTxs: [{
            type: 'directPayment',
            data: {
              targetEntityId: bob,
              tokenId: 1,
              amount: 123n,
              route: [alice, hub, bob],
            },
          }],
        }],
      },
      logs: [],
    }, { entityId: alice });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      height: 7,
      kind: 'offchain',
      type: 'payment',
      direction: 'out',
      title: 'Payment sent',
      amount: '123',
      tokenId: 1,
      counterpartyId: hub,
      recipientId: bob,
      status: 'queued',
    });
  });

  test('tells only the Entity that gave a command how it ended', () => {
    const rows = (message: string, data: Record<string, unknown>, entityId = alice) => buildRuntimeActivityEvents({
      height: 7,
      timestamp: 1_700_000_000_000,
      runtimeInput: { runtimeTxs: [], entityInputs: [] },
      logs: [{ id: 1, timestamp: 1, level: 'info', category: 'system', message, data }],
    }, { entityId });
    const refused = {
      entityId: alice, txType: 'swap_offer', reason: 'Insufficient capacity', counterpartyId: hub, offerId: 'o1',
      giveTokenId: 1, giveAmount: 5n, wantTokenId: 2, wantAmount: 3n,
    };
    expect(rows('CommandRefused', refused)).toMatchObject([{
      type: 'swap', source: 'runtime_log', rawType: 'swap_offer', status: 'refused', reason: 'Insufficient capacity',
      counterpartyId: hub, orderId: 'o1', tokenId: 1, amount: '5',
    }]);
    expect(rows('CommandRefused', refused, hub)).toEqual([]);
    for (const [txType, type] of [['extendCredit', 'account'], ['lendingOffer', 'lending'], ['cross_pull_lock', 'cross_swap']]) {
      expect(rows('CommandRefused', { entityId: alice, txType, reason: 'X' })).toMatchObject([{ type }]);
    }
    const sent = { entityId: alice, counterpartyId: hub, targetEntityId: bob, tokenId: 1, amount: 9n, deliveryMode: 'trusted' };
    expect(rows('PaymentSent', sent)).toMatchObject([{ type: 'payment', status: 'committed', recipientId: bob, amount: '9' }]);
    expect(rows('PaymentFailed', { ...sent, reason: 'insufficient_capacity' })).toMatchObject([{
      type: 'payment', status: 'failed', recipientId: bob, reason: 'insufficient_capacity',
    }]);
    expect(rows('PaymentSent', sent, bob)).toEqual([]);
  });

  test('includes cross-j swap lifecycle events when route mentions the entity', () => {
    const route = {
      orderId: 'cross-order-1',
      status: 'resting',
      source: { entityId: alice, counterpartyEntityId: hub, tokenId: 1, amount: 1000n },
      target: { entityId: bob, counterpartyEntityId: hub, tokenId: 3, amount: 900n },
    };

    const events = buildRuntimeActivityEvents({
      height: 11,
      timestamp: 1_700_000_010_000,
      runtimeInput: {
        runtimeTxs: [],
        entityInputs: [{
          entityId: hub,
          signerId: hub,
          entityTxs: [{
            type: 'registerCrossJurisdictionSwap',
            data: { route },
          }],
        }],
      },
      logs: [],
    } as any, { entityId: bob, types: ['cross_swap'] });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'offchain',
      type: 'cross_swap',
      direction: 'in',
      title: 'Cross-j swap resting',
      orderId: 'cross-order-1',
      amount: '1000',
      quoteAmount: '900',
    });
  });

  test('filters on-chain logs by entity and kind', () => {
    const events = buildRuntimeActivityEvents({
      height: 15,
      timestamp: 1_700_000_020_000,
      runtimeInput: { runtimeTxs: [], entityInputs: [] },
      logs: [{
        id: 1,
        timestamp: 1_700_000_020_000,
        level: 'info',
        category: 'jurisdiction',
        message: 'JEventReceived',
        entityId: alice,
        data: { entityId: alice, type: 'AccountSettled', amount: 33n, tokenId: 1 },
      }],
    }, { entityId: alice, kind: 'onchain' });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'onchain',
      type: 'j_event',
      title: 'On-chain event received',
      amount: '33',
    });
  });

  test('projects bounded debt J-event logs with exact direction and amount', () => {
    const events = buildRuntimeActivityEvents({
      height: 16,
      timestamp: 1_700_000_021_000,
      runtimeInput: { runtimeTxs: [], entityInputs: [] },
      logs: [{
        id: 2,
        timestamp: 1_700_000_021_000,
        level: 'info',
        category: 'system',
        message: 'JEventReceived',
        data: {
          entityId: alice,
          eventType: 'DebtEnforced',
          debtor: alice,
          creditor: bob,
          tokenId: 1,
          amountPaid: '17',
          blockNumber: 55,
        },
      }],
    }, { entityId: alice, kind: 'onchain' });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'j_event',
      title: 'DebtEnforced',
      rawType: 'DebtEnforced',
      direction: 'out',
      counterpartyId: bob,
      amount: '17',
      tokenId: 1,
    });
    expect(events[0]?.subtitle).toContain('J#55');
  });

  test('exposes htlc receipts as payments while preserving htlc filter alias', () => {
    const journal = {
      height: 21,
      timestamp: 1_700_000_030_000,
      runtimeInput: { runtimeTxs: [], entityInputs: [] },
      logs: [{
        id: 2,
        timestamp: 1_700_000_030_000,
        level: 'info',
        category: 'entity',
        message: 'HtlcReceived',
        entityId: bob,
        data: { entityId: bob, fromEntity: hub, toEntity: bob, amount: 7n * 10n ** 18n, tokenId: 1 },
      }],
    };

    const paymentEvents = buildRuntimeActivityEvents(journal, { entityId: bob, types: ['payment'] });
    const htlcAliasEvents = buildRuntimeActivityEvents(journal, { entityId: bob, types: ['htlc'] });

    expect(paymentEvents).toHaveLength(1);
    expect(paymentEvents[0]).toMatchObject({
      kind: 'offchain',
      type: 'payment',
      title: 'Payment received',
      status: 'received',
      amount: '7000000000000000000',
    });
    expect(htlcAliasEvents).toHaveLength(1);
  });

  test('treats initiated htlc logs as payment activity for sender-side history', () => {
    const events = buildRuntimeActivityEvents({
      height: 22,
      timestamp: 1_700_000_032_000,
      runtimeInput: { runtimeTxs: [], entityInputs: [] },
      logs: [{
        id: 3,
        timestamp: 1_700_000_032_000,
        level: 'info',
        category: 'entity',
        message: 'HtlcInitiated',
        entityId: alice,
        data: { entityId: alice, fromEntity: alice, toEntity: hub, amount: 7n * 10n ** 18n, tokenId: 1 },
      }],
    }, { entityId: alice, types: ['payment'] });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'offchain',
      type: 'payment',
      title: 'Payment started',
      status: 'started',
      amount: '7000000000000000000',
    });
  });

  test('projects HTLC truth only from certified lifecycle logs', () => {
    const rawPayment = {
      type: 'htlcPayment',
      data: {
        targetEntityId: hub,
        tokenId: 1,
        amount: 7n,
        maxSenderDebit: 7n,
        route: [alice, hub],
        deliveryMode: 'instant' as const,
        hashlock: '0xhash',
      },
    };
    const activity = (message: 'HtlcInitiated' | 'HtlcFailed') => buildRuntimeActivityEvents({
      height: 23,
      timestamp: 1_700_000_033_000,
      runtimeInput: {
        runtimeTxs: [],
        entityInputs: [{ entityId: alice, signerId: alice, entityTxs: [rawPayment] }],
      },
      logs: [{
        id: 4,
        timestamp: 1_700_000_033_000,
        level: 'info',
        category: 'entity',
        message,
        entityId: alice,
        data: { entityId: alice, fromEntity: alice, toEntity: hub, amount: '7', tokenId: 1, reason: 'next_hop_offline' },
      }],
    } as any, { entityId: alice, types: ['payment'] });

    expect(activity('HtlcInitiated')).toMatchObject([{
      source: 'runtime_log', title: 'Payment started', status: 'started', amount: '7',
    }]);
    expect(activity('HtlcFailed')).toMatchObject([{
      source: 'runtime_log', title: 'Payment failed', status: 'failed', amount: '7', reason: 'next_hop_offline',
    }]);
  });

  test('expands accountInput frame transactions into payment history', () => {
    const events = buildRuntimeActivityEvents({
      height: 25,
      timestamp: 1_700_000_035_000,
      runtimeInput: {
        runtimeTxs: [],
        entityInputs: [{
          entityId: alice,
          signerId: alice,
          entityTxs: [{
            type: 'accountInput',
            data: {
              kind: 'ack_frame',
              fromEntityId: alice,
              toEntityId: hub,
              proposal: {
                frame: {
                  height: 4,
                timestamp: 1_700_000_035_000,
                jHeight: 9,
                prevFrameHash: '0xprev',
                stateHash: '0xstate',
                accountTxs: [{
                  type: 'htlc_lock',
                  data: {
                    lockId: 'lock-1',
                    hashlock: '0xhash',
                    timelock: 1_700_000_045_000n,
                    revealBeforeHeight: 44,
                    amount: 7n * 10n ** 18n,
                    tokenId: 1,
                  },
                }],
                  deltas: [],
                },
                frameHanko: '0xhanko',
              },
            },
          }],
        }],
      },
      logs: [],
    } as any, { entityId: alice, types: ['payment'] });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'offchain',
      type: 'payment',
      direction: 'out',
      title: 'Payment sent',
      status: 'locked',
      amount: '7000000000000000000',
      tokenId: 1,
      counterpartyId: hub,
      rawType: 'htlc_lock',
    });
  });

  test('names a swap fill by its executed amounts net of the want-token fee, resting tokens and account counterparty', () => {
    const events = buildRuntimeActivityEvents({
      height: 26,
      timestamp: 1_700_000_036_000,
      runtimeInput: {
        runtimeTxs: [],
        entityInputs: [{
          entityId: alice,
          signerId: alice,
          entityTxs: [{
            type: 'accountInput',
            data: {
              kind: 'ack_frame',
              fromEntityId: hub,
              toEntityId: alice,
              proposal: {
                frame: {
                  height: 5,
                  timestamp: 1_700_000_036_000,
                  jHeight: 9,
                  prevFrameHash: '0xprev',
                  stateHash: '0xstate',
                  accountTxs: [{
                    type: 'swap_resolve',
                    data: {
                      offerId: 'swap-1',
                      giveTokenId: 1,
                      wantTokenId: 2,
                      expectedRestingGiveAmount: 29_995_998n,
                      giveAmount: 29_995_998n,
                      wantAmount: 11_996_000_000_000_000n,
                      feeAmount: 1_196_000_000_000n,
                      cancelRemainder: true,
                    },
                  }],
                  deltas: [],
                },
                frameHanko: '0xhanko',
              },
            },
          }],
        }],
      },
      logs: [],
    } as any, { entityId: alice, types: ['swap'] });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      title: 'Swap filled',
      counterpartyId: hub,
      tokenId: 1,
      amount: '29995998',
      quoteTokenId: 2,
      quoteAmount: '11994804000000000',
      orderId: 'swap-1',
    });
  });

  test('deduplicates repeated htlc lifecycle logs by hashlock', () => {
    const first = buildRuntimeActivityEvents({
      height: 31,
      timestamp: 1_700_000_040_000,
      runtimeInput: { runtimeTxs: [], entityInputs: [] },
      logs: [{
        id: 7,
        timestamp: 1_700_000_040_000,
        level: 'info',
        category: 'entity',
        message: 'HtlcFinalized',
        data: { entityId: alice, fromEntity: alice, toEntity: hub, hashlock: '0xhash', amount: 7n * 10n ** 18n, tokenId: 1 },
      }],
    }, { entityId: alice, types: ['payment'] });
    const repeated = buildRuntimeActivityEvents({
      height: 32,
      timestamp: 1_700_000_041_000,
      runtimeInput: { runtimeTxs: [], entityInputs: [] },
      logs: [{
        id: 8,
        timestamp: 1_700_000_041_000,
        level: 'info',
        category: 'entity',
        message: 'HtlcFinalized',
        data: { entityId: alice, fromEntity: alice, toEntity: hub, hashlock: '0xhash', amount: 7n * 10n ** 18n, tokenId: 1 },
      }],
    }, { entityId: alice, types: ['payment'] });

    const events = dedupeRuntimeActivityEvents([...repeated, ...first]);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      height: 31,
      title: 'Payment finalized',
      hash: '0xhash',
    });
  });

  test('names a withdrawal only for the entity that signed it', () => {
    const recipient = `0x${'0'.repeat(24)}${'dd'.repeat(20)}`;
    const journal = {
      height: 12,
      timestamp: 1_700_000_020_000,
      runtimeInput: {
        runtimeTxs: [],
        entityInputs: [{
          entityId: alice,
          signerId: alice,
          entityTxs: [
            { type: 'r2e' as const, data: { receivingEntity: recipient, tokenId: 1, amount: 5n } },
          ],
        }],
      },
      logs: [],
    };
    const own = buildRuntimeActivityEvents(journal, { entityId: alice });
    expect(own.map(event => event.title)).toEqual(['Withdrew']);
    expect(own[0]).toMatchObject({ counterpartyId: recipient, amount: '5', direction: 'out' });
    const other = buildRuntimeActivityEvents(journal, { entityId: hub });
    expect(other.some(event => event.title === 'Withdrew')).toBe(false);
  });

  test('keeps the words of a person and drops the fee terms a hub writes in the same field', () => {
    const note = (description: string) => buildRuntimeActivityEvents({
      height: 13,
      timestamp: 1_700_000_020_000,
      runtimeInput: { runtimeTxs: [], entityInputs: [] },
      logs: [{
        id: 1, timestamp: 1_700_000_020_000, level: 'info' as const, category: 'consensus' as const, message: 'HtlcReceived', entityId: alice,
        data: { fromEntity: hub, toEntity: alice, hashlock: '0xhash', tokenId: 1, amount: 5n, description },
      }],
    }, { entityId: alice })[0]?.note;
    expect(note('Coffee')).toBe('Coffee');
    const terms = { policyVersion: 1, baseFee: 0n, liquidityFeeBps: 0n, gasFee: 0n };
    expect(note(encodeRebalancePolicyMemo('faucet-offchain', terms))).toBeUndefined();
  });
});
