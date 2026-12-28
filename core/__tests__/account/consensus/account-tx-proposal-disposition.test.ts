import { describe, expect, test } from 'bun:test';

import { validateProposalTransactions, proposalWindowCanUseOptimisticBatch } from '../../../account/consensus/proposal/transactions';
import type { AccountConsensusContext } from '../../../account/consensus/context';
import { evictRefusedPendingFrame } from '../../../account/consensus/incoming/collision';
import { applyAccountTxToMutableReplica } from '../../../account/tx/apply';
import { ACCOUNT_TX_REJECTION_CODES } from '../../../account/tx/apply-types';
import { hashHtlcSecret } from '../../../protocol/htlc/utils';
import { TOKENS } from '../../../config/constants';
import type { AccountTx } from '../../../types/account';
import { entity, makeAccount } from '../../helpers/cross-j';
import { createEmptyEnv } from '../../../runtime';
import { createAccountConsensusContext } from '../../../entity/account/account-consensus-context';
import { refusedAccountIntentEvents } from '../../../entity/tx/processing/command-refusal';
import { queuedSwapCancellation } from '../../helpers/consensus/swap-resolve';

const LEFT = entity('11');
const RIGHT = entity('22');
const HEX32 = (byte: string): string => `0x${byte.repeat(32)}`;

const consensusContext = (): AccountConsensusContext => ({
  runtimeTimestamp: 1_000,
  quietLogs: true,
  jReplicas: new Map(),
  verifyHanko: async () => ({ valid: true, entityId: null }),
  resolveSettlementBoardAuthority: async () => undefined,
});

const payment = (): Extract<AccountTx, { type: 'direct_payment' }> => ({
  type: 'direct_payment',
  data: {
    tokenId: 1,
    amount: 7n,
    route: [RIGHT],
    fromEntityId: LEFT,
    toEntityId: RIGHT,
    deliveryMode: 'direct',
  },
});

describe('Account tx proposal disposition', () => {
  test('signed settlement freeze defers a payment instead of removing it', async () => {
    const account = makeAccount(LEFT, RIGHT);
    const upserted = await applyAccountTxToMutableReplica(account, {
      type: 'settle_transition',
      data: {
        kind: 'upsert',
        revision: 1,
        ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
        executorIsLeft: false,
      },
    }, true, 1_000);
    expect(upserted.ok).toBe(true);
    account.state.settlementWorkspace!.leftHanko = '0x1234';
    const tx = payment();
    const validation = await validateProposalTransactions({
      consensusContext: consensusContext(),
      account,
      proposalWindow: [tx],
      frameTimestamp: 2_000,
      frameJHeight: 0,
    });
    expect(validation.validTxs).toEqual([]);
    expect(validation.txsToRemove).toEqual([]);
    expect(validation.deferredTxCount).toBe(1);
    expect(validation.events.some((event) => event.includes('SETTLEMENT_SIGNED_ACCOUNT_FROZEN:direct_payment'))).toBe(true);
    expect(account.state.deltas.get(1)?.offdelta).toBe(0n);
  });

  test('invalid add_delta is removed with a typed delta rejection', async () => {
    const account = makeAccount(LEFT, RIGHT);
    const tx: AccountTx = {
      type: 'add_delta',
      data: { tokenId: TOKENS.MAX_TOKEN_ID + 1 },
    };
    const validation = await validateProposalTransactions({
      consensusContext: consensusContext(),
      account,
      proposalWindow: [tx],
      frameTimestamp: 1_000,
      frameJHeight: 0,
    });
    expect(validation.validTxs).toEqual([]);
    expect(validation.txsToRemove).toEqual([tx]);
    expect(validation.deferredTxCount).toBe(0);
    expect(ACCOUNT_TX_REJECTION_CODES.deltaTokenInvalid).toBe('ACCOUNT_DELTA_TOKEN_INVALID');
  });

  test('matcher-generated swap resolve cannot be silently removed', async () => {
    const account = makeAccount(LEFT, RIGHT);
    await expect(validateProposalTransactions({
      consensusContext: consensusContext(),
      account,
      proposalWindow: [queuedSwapCancellation('missing-matcher-offer')],
      frameTimestamp: 1_000,
      frameJHeight: 0,
    })).rejects.toThrow('SWAP_RESOLVE_PROPOSAL_FAILED');
  });

  test('add_delta and payment share one proposal draft without mutating the live Account', async () => {
    const account = makeAccount(LEFT, RIGHT);
    const opening: AccountTx = { type: 'add_delta', data: { tokenId: 3 } };
    const paid = payment();
    const validation = await validateProposalTransactions({
      consensusContext: createAccountConsensusContext(createEmptyEnv('delta-payment-batch')),
      account,
      proposalWindow: [opening, paid],
      frameTimestamp: 1_000,
      frameJHeight: 0,
    });
    expect(validation.optimisticBatch).toBe(true);
    expect(validation.validTxs).toEqual([opening, paid]);
    expect(validation.droppedTransactions).toEqual([]);
    expect(validation.clonedMachine.state.deltas.has(3)).toBe(true);
    expect(validation.clonedMachine.state.deltas.get(1)?.offdelta).toBe(-7n);
    expect(account.state.deltas.has(3)).toBe(false);
    expect(account.state.deltas.get(1)?.offdelta).toBe(0n);
  });

  test('add_delta batch rejection preserves valid input order and applies payment exactly once', async () => {
    const account = makeAccount(LEFT, RIGHT);
    const opening: AccountTx = { type: 'add_delta', data: { tokenId: 3 } };
    const invalid: AccountTx = { type: 'add_delta', data: { tokenId: TOKENS.MAX_TOKEN_ID + 1 } };
    const paid = payment();
    const validation = await validateProposalTransactions({
      consensusContext: createAccountConsensusContext(createEmptyEnv('delta-payment-batch-rejection')),
      account,
      proposalWindow: [opening, invalid, paid],
      frameTimestamp: 1_000,
      frameJHeight: 0,
    });
    expect(validation.validTxs).toEqual([opening, paid]);
    expect(validation.txsToRemove).toEqual([invalid]);
    expect(validation.droppedTransactions).toMatchObject([
      { index: 1, code: ACCOUNT_TX_REJECTION_CODES.deltaTokenInvalid, disposition: 'removed' },
    ]);
    expect(validation.clonedMachine.state.deltas.has(3)).toBe(true);
    expect(validation.clonedMachine.state.deltas.get(1)?.offdelta).toBe(-7n);
    expect(account.state.deltas.has(3)).toBe(false);
    expect(account.state.deltas.get(1)?.offdelta).toBe(0n);
  });

  test('an order that the own Account or the hub refuses leaves the queue with its reason for the person', async () => {
    const order: AccountTx = {
      type: 'swap_offer',
      data: {
        offerId: 'no-money', giveTokenId: 1, giveTokenDecimals: 18, giveAmount: 10n ** 31n,
        wantTokenId: 1, wantTokenDecimals: 18, wantAmount: 10n ** 31n, maxFee: 1n, minNetReceive: 1n,
      },
    };
    const told = (reason: string): ReturnType<typeof refusedAccountIntentEvents> => [{
      kind: 'runtimeEvent',
      eventName: 'CommandRefused',
      data: {
        entityId: LEFT, txType: 'swap_offer', reason, counterpartyId: RIGHT, offerId: 'no-money',
        giveTokenId: 1, giveAmount: 10n ** 31n, wantTokenId: 1, wantAmount: 10n ** 31n,
      },
    }];
    const account = makeAccount(LEFT, RIGHT);
    const validation = await validateProposalTransactions({
      consensusContext: createAccountConsensusContext(createEmptyEnv('refused-order')),
      account,
      proposalWindow: [order],
      frameTimestamp: 1_000,
      frameJHeight: 0,
    });
    expect(validation.txsToRemove).toEqual([order]);
    expect(refusedAccountIntentEvents(LEFT, RIGHT, validation.failed)).toEqual(told(validation.droppedTransactions[0]!.message));

    // The hub refuses the signed frame. What it refused is told, the rest waits for the next frame.
    const opening: AccountTx = { type: 'add_delta', data: { tokenId: 3 } };
    account.pendingFrame = { ...account.currentFrame, height: 1, accountTxs: [opening, order] };
    const evicted = evictRefusedPendingFrame(account, [], 'ACCOUNT_CREDIT_POLICY_PEER_REFUSED');
    expect(account.pendingFrame).toBeUndefined();
    expect(account.mempool).toEqual([opening]);
    expect(refusedAccountIntentEvents(LEFT, RIGHT, evicted)).toEqual(told('ACCOUNT_CREDIT_POLICY_PEER_REFUSED'));
  });

  test('payment then HTLC lock/secret resolve on one Account replica', async () => {
    const account = makeAccount(LEFT, RIGHT);
    const paid = await applyAccountTxToMutableReplica(account, payment(), true, 1_000, 0);
    expect(paid.ok).toBe(true);
    if (!paid.ok) throw new Error('ACCOUNT_TX_L2_PAYMENT');
    expect(paid.outcome).toBe('applied');
    expect(account.state.deltas.get(1)?.offdelta).toBe(-7n);

    const secret = HEX32('44');
    const lockId = hashHtlcSecret(secret);
    const locked = await applyAccountTxToMutableReplica(account, {
      type: 'htlc_lock',
      data: {
        lockId,
        hashlock: lockId,
        timelock: 60_000n,
        revealBeforeHeight: 10,
        amount: 3n,
        tokenId: 1,
      },
    }, true, 1_001, 0);
    expect(locked.ok).toBe(true);
    expect(account.state.locks.has(lockId)).toBe(true);

    const revealed = await applyAccountTxToMutableReplica(account, {
      type: 'htlc_resolve',
      data: { lockId, outcome: 'secret', secret },
    }, false, 1_002, 1);
    expect(revealed.ok).toBe(true);
    if (!revealed.ok || revealed.outcome !== 'htlc_secret') {
      throw new Error('ACCOUNT_TX_L2_HTLC_SECRET');
    }
    expect(revealed.secret).toBe(secret);
    expect(account.state.locks.has(lockId)).toBe(false);
    expect(account.state.deltas.get(1)?.leftHold).toBe(0n);
    expect(account.state.deltas.get(1)?.offdelta).toBe(-10n);
  });

  test('mixed swap+htlc proposal windows share one overlay', () => {
    expect(proposalWindowCanUseOptimisticBatch([
      { type: 'swap_offer', data: {} as never },
    ])).toBe(false);
    expect(proposalWindowCanUseOptimisticBatch([
      { type: 'swap_offer', data: {} as never },
      { type: 'htlc_lock', data: {} as never },
    ])).toBe(true);
    expect(proposalWindowCanUseOptimisticBatch([
      { type: 'swap_offer', data: {} as never },
      { type: 'j_event_claim', data: {} as never },
    ])).toBe(false);
  });
});
