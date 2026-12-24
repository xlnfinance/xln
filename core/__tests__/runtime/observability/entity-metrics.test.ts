import { describe, expect, test } from 'bun:test';

import { buildSwapCancellation } from '../../../books/swap/swap-execution';
import { createEmptyEnv } from '../../../runtime';
import {
  readRuntimeEntityMetricStats,
  recordCommittedRuntimeEntityMetrics,
} from '../../../runtime/observability/entity-metrics';
import { readRefusals, recordCommittedRefusals } from '../../../runtime/observability/refusals';
import type { RoutedEntityInput } from '../../../runtime/types';
import type { AccountTx } from '../../../types/account';
import type { FrameLogEntry } from '../../../types/logging';

const ENTITY = `0x${'ab'.repeat(32)}`;
const event = (message: string, data: Record<string, unknown>): FrameLogEntry => ({
  id: 1,
  timestamp: 1,
  level: 'info',
  category: 'system',
  message,
  data,
});

describe('post-WAL Entity metrics', () => {
  test('counts exact committed payment and swap events', () => {
    const env = createEmptyEnv('entity-metrics');
    recordCommittedRuntimeEntityMetrics(env, 7, [
      event('HtlcForwardAccepted', { entityId: ENTITY, hashlock: `0x${'12'.repeat(32)}` }),
      event('HtlcReceived', { entityId: ENTITY }),
      event('SwapMatched', { entityId: ENTITY, count: 3 }),
    ]);
    expect(readRuntimeEntityMetricStats(env, ENTITY)).toEqual({
      acceptedPayments: 1,
      completedPayments: 1,
      matchedSwaps: 3,
      updatedAtRuntimeHeight: 7,
    });
  });

  test('ignores debug logs and fails closed on malformed metric events', () => {
    const env = createEmptyEnv('entity-metrics-invalid');
    recordCommittedRuntimeEntityMetrics(env, 1, [event('orderbook.debug', { entityId: ENTITY })]);
    expect(readRuntimeEntityMetricStats(env, ENTITY).completedPayments).toBe(0);
    expect(() => recordCommittedRuntimeEntityMetrics(env, 2, [
      event('SwapMatched', { entityId: ENTITY, count: 0 }),
    ])).toThrow('RUNTIME_ENTITY_METRIC_SWAP_COUNT_INVALID:0');
  });
});

describe('refused payments and orders', () => {
  const HOUR_MS = 3_600_000;
  const PEER = `0x${'cd'.repeat(32)}`;
  const toPeer = (...accountTxs: AccountTx[]): RoutedEntityInput => ({
    entityId: PEER,
    signerId: `0x${'11'.repeat(20)}`,
    entityTxs: [{
      type: 'accountInput',
      data: {
        kind: 'ack_frame', fromEntityId: ENTITY, toEntityId: PEER,
        domain: { chainId: 31337, depositoryAddress: `0x${'44'.repeat(20)}` },
        disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 20 },
        proposal: {
          frame: { height: 1, timestamp: 1, jHeight: 0, accountTxs, prevFrameHash: '', accountStateRoot: '', stateHash: '' },
        },
      },
    }],
  });
  const refuse = (digit: string, reason: string): AccountTx =>
    ({ type: 'htlc_resolve', data: { lockId: `0x${digit.repeat(64)}`, outcome: 'error', reason } });
  const close = (offerId: string, comment: string): Extract<AccountTx, { type: 'swap_resolve' }> => ({
    type: 'swap_resolve',
    data: buildSwapCancellation({ offerId, giveTokenId: 2, wantTokenId: 1, giveAmount: 10n }, comment),
  });

  test('counts each refusal once, for one day, in words without ids or prices', () => {
    const env = createEmptyEnv('refusals');
    env.state.timestamp = 100 * HOUR_MS;
    const filled = close('filled', 'STP:other');
    const frame = [
      toPeer(
        refuse('1', 'next_hop_offline'),
        refuse('2', 'next_hop_offline'),
        refuse('3', 'forward_failed:detail'),
        { type: 'htlc_resolve', data: { lockId: `0x${'4'.repeat(64)}`, outcome: 'secret', secret: `0x${'5'.repeat(64)}` } },
      ),
      toPeer(
        close('far', 'outside-anchor-band:25000000'),
        close('own', `STP:${PEER}:rest`),
        close('strange', 'constructor'),
        close('taken-back', 'cancel_request'),
        { ...filled, data: { ...filled.data, giveAmount: 5n, wantAmount: 5n } },
      ),
    ];
    const expected = [
      { what: 'payment', why: 'The receiver or the next hub was offline', count: 2 },
      { what: 'payment', why: 'The account with the receiver or the next hub did not take it', count: 1 },
      { what: 'swap', why: 'The price was too far from the market', count: 1 },
      { what: 'swap', why: 'It would have traded with an order of the same owner', count: 1 },
      { what: 'swap', why: 'Another reason', count: 1 },
    ] as const;
    recordCommittedRefusals(env, frame);
    recordCommittedRefusals(env, frame);
    expect(readRefusals(env, env.state.timestamp)).toEqual([...expected]);

    env.state.timestamp += 23 * HOUR_MS;
    recordCommittedRefusals(env, [toPeer(refuse('6', 'timeout'))]);
    expect(readRefusals(env, env.state.timestamp)).toHaveLength(expected.length + 1);
    expect(readRefusals(env, env.state.timestamp + HOUR_MS)).toEqual([
      { what: 'payment', why: 'No answer came in time', count: 1 },
    ]);
  });
});
