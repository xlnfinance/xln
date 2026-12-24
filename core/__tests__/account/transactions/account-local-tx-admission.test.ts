import { describe, expect, test } from 'bun:test';

import { applyAccountEnqueue } from '../../../account/input/local-tx-admission';
import { applyAccountInput } from '../../../account/consensus/index';
import { proposeAccountFrame } from '../../../account/consensus/proposal/propose';
import { prependUniqueMempoolTxs } from '../../../account/consensus/helpers';
import {
  freezeAccountForDisputePreparation,
  freezeDisputedAccount,
  isDisputeStartedByLeft,
} from '../../../account/consensus/dispute/policy';
import { LIMITS } from '../../../config/constants';
import type { AccountReplica, AccountTx } from '../../../types/account';
import { createEmptyEnv } from '../../../runtime';
import { createAccountConsensusContext } from '../../../entity/account/account-consensus-context';
import { makeAccount as makeCanonicalAccount } from '../../helpers/cross-j';
import {
  isProposedAccountFrame,
  proposeAccountFrameMessage,
} from '../../../account/consensus/result';
import { queuedSwapCancellation } from '../../helpers/consensus/swap-resolve';
import { hasQueuedWork, owedToPayee } from '../../../account/consensus/held-forward';
import VECTORS from '../../rscore/disputed-queue-vectors.json';

const accountContext = () =>
  createAccountConsensusContext(createEmptyEnv('account-local-tx-admission'));

const PAYMENT: Extract<AccountTx, { type: 'direct_payment' }> = {
  type: 'direct_payment',
  data: {
    tokenId: 1,
    amount: 100_000_000n,
    route: ['0xrecipient'],
    fromEntityId: '0xsender',
    toEntityId: '0xrecipient',
    description: 'same user-visible payment bytes',
  },
};

const accountWithPending = (tx: AccountTx): AccountReplica => {
  const account = makeCanonicalAccount('0xsender', '0xrecipient', {
    chainId: 1,
    depositoryAddress: `0x${'11'.repeat(20)}`,
  });
  account.pendingFrame = {
    height: 7,
    timestamp: 1,
    jHeight: 1,
    accountTxs: [structuredClone(tx)],
    prevFrameHash: '0xprev',
    accountStateRoot: '0xroot',
    stateHash: '0xstate',
    deltas: [],
  };
  return account;
};

describe('account mempool multiplicity', () => {
  test('accepts only an exact bilateral dispute starter', () => {
    expect(isDisputeStartedByLeft('0x01', '0x01', '0x02')).toBe(true);
    expect(isDisputeStartedByLeft('0x02', '0x01', '0x02')).toBe(false);
    expect(() => isDisputeStartedByLeft('0x00', '0x01', '0x02'))
      .toThrow('DISPUTE_STARTER_NOT_A_PARTY');
  });

  test('enqueues local transactions without an Account input envelope', async () => {
    const account = accountWithPending(PAYMENT);

    const input = { kind: 'enqueue' as const, txs: [structuredClone(PAYMENT)] };
    const result = await applyAccountInput(accountContext(), account, input, {
      entityTimestamp: 1,
      finalizedJHeight: 0,
      owningEntityIsHub: false,
    });

    expect(result).toMatchObject({ ok: true, admittedAccountTxCount: 1 });
    expect(account.mempool).toEqual([PAYMENT]);
  });

  test('keeps a second authorized payment while identical bytes are pending', () => {
    const account = accountWithPending(PAYMENT);

    const input = { kind: 'enqueue' as const, txs: [structuredClone(PAYMENT)] };
    expect(applyAccountEnqueue(account, input))
      .toMatchObject({ ok: true, admittedAccountTxCount: 1 });
    expect(account.mempool).toEqual([PAYMENT]);
    expect(account.pendingFrame?.accountTxs).toEqual([PAYMENT]);
  });

  test('still deduplicates idempotent lifecycle transactions', () => {
    const lifecycle = queuedSwapCancellation('offer-1');
    const account = accountWithPending(lifecycle);

    const input = { kind: 'enqueue' as const, txs: [structuredClone(lifecycle)] };
    expect(applyAccountEnqueue(account, input))
      .toMatchObject({ ok: true, admittedAccountTxCount: 0 });
    expect(account.mempool).toEqual([]);
  });

  test('moves pending unilateral evidence back to mempool before dispute freeze', () => {
    const fill = queuedSwapCancellation('offer-1');
    const account = accountWithPending(fill);
    account.mempool = [
      {
        type: 'cross_pull_close',
        data: {
          pullId: 'pull-1', binary: '0x1234',
          crossJurisdiction: { orderId: 'order-1', routeHash: `0x${'11'.repeat(32)}`, leg: 'source' },
        },
      },
      structuredClone(PAYMENT),
    ];

    freezeDisputedAccount(account, true);

    expect(account.pendingFrame).toBeUndefined();
    expect(account.mempool.map(tx => tx.type)).toEqual(['swap_resolve', 'cross_pull_close']);
    expect(account.mempool[0]).toEqual(fill);
  });

  test('keeps the unanswered proposal through preparation and drops it after permanent close', () => {
    const claim: AccountTx = {
      type: 'j_event_claim',
      data: {
        jHeight: 3,
        jBlockHash: `0x${'33'.repeat(32)}`,
        events: [],
      },
    };
    const account = accountWithPending(claim);
    account.status = 'dispute_preparing';

    account.mempool = [structuredClone(PAYMENT), structuredClone(claim)];
    const proposed = structuredClone(account.pendingFrame);

    freezeAccountForDisputePreparation(account);

    expect(account.pendingFrame).toEqual(proposed);
    expect(account.mempool).toEqual([claim]);

    account.status = 'disputed';
    freezeDisputedAccount(account, false);

    expect(account.pendingFrame).toBeUndefined();
    expect(account.mempool).toEqual([]);
  });

  // The Rust engine reads the same vectors: crates/engine/tests/account_consensus.rs.
  test('money that a hub holds for the payee stays queued through the whole dispute', () => {
    const [hub, payee] = ['0xsender', '0xrecipient'];
    const work = (label: string): AccountTx => {
      const [kind, value = ''] = label.split(':');
      if (kind === 'claim') return { type: 'j_event_claim', data: { jHeight: 3, jBlockHash: `0x${'33'.repeat(32)}`, events: [] } };
      if (kind === 'evidence') return queuedSwapCancellation(value);
      const data = { ...PAYMENT.data, amount: BigInt(value) };
      if (kind === 'held') return { type: 'direct_payment', data: { ...data, deliveryMode: 'trusted', trustedGatewayEntityId: hub } };
      if (kind === 'payer-leg') return { type: 'direct_payment', data: { ...data, deliveryMode: 'trusted', trustedGatewayEntityId: payee } };
      return { type: 'direct_payment', data };
    };
    const account = accountWithPending(PAYMENT);
    account.pendingFrame!.accountTxs = VECTORS.signedUnanswered.map(work);
    account.mempool = VECTORS.queued.map(work);

    account.status = 'dispute_preparing';
    freezeAccountForDisputePreparation(account);
    expect(account.mempool).toEqual(VECTORS.kept.dispute_preparing.map(work));
    account.status = 'disputed';
    freezeDisputedAccount(account, true);
    expect(account.mempool).toEqual(VECTORS.kept.dispute_started.map(work));
    freezeDisputedAccount(account, false);
    expect(account.mempool).toEqual(VECTORS.kept.dispute_finalized.map(work));
    expect(owedToPayee(account.mempool)).toEqual([{ toEntityId: payee, tokenId: 1, amount: 1_020n }]);
    // It can go nowhere, so it is no work: a node that waited for it would never stop.
    expect(hasQueuedWork(account)).toBe(false);
  });

  test('direct proposal cannot consume deferred work from a preparing Account', async () => {
    const claim: AccountTx = {
      type: 'j_event_claim',
      data: {
        jHeight: 5,
        jBlockHash: `0x${'55'.repeat(32)}`,
        events: [],
      },
    };
    const account = accountWithPending(PAYMENT);
    delete account.pendingFrame;
    account.status = 'dispute_preparing';
    account.mempool = [claim];
    const beforeMempool = structuredClone(account.mempool);
    const beforePendingFrame = account.pendingFrame;

    const result = await proposeAccountFrame(accountContext(), account, 1);

    expect(isProposedAccountFrame(result)).toBe(false);
    expect(result.ok).toBe(false);
    expect('accountInput' in result).toBe(false);
    expect(proposeAccountFrameMessage(result)).toBe('ACCOUNT_PROPOSAL_STATUS_FROZEN:dispute_preparing');
    expect(account.status).toBe('dispute_preparing');
    expect(account.mempool).toEqual(beforeMempool);
    expect(account.pendingFrame).toBe(beforePendingFrame);
  });

  test('counts pending and queued transactions under one outstanding limit', () => {
    const account = accountWithPending(PAYMENT);
    account.mempool = Array.from(
      { length: LIMITS.ACCOUNT_MEMPOOL_SIZE - 1 },
      () => structuredClone(PAYMENT),
    );

    const input = { kind: 'enqueue' as const, txs: [structuredClone(PAYMENT)] };
    expect(() => applyAccountEnqueue(account, input))
      .toThrow('ACCOUNT_MEMPOOL_LIMIT_EXCEEDED');
    expect(account.mempool).toHaveLength(LIMITS.ACCOUNT_MEMPOOL_SIZE - 1);
    expect(account.pendingFrame?.accountTxs).toHaveLength(1);
  });

  test('rejects an oversized local batch without partially admitting it', async () => {
    const account = accountWithPending(PAYMENT);
    account.mempool = Array.from(
      { length: LIMITS.ACCOUNT_MEMPOOL_SIZE - 2 },
      () => structuredClone(PAYMENT),
    );
    const before = structuredClone(account.mempool);
    const input = {
      kind: 'enqueue' as const,
      txs: [structuredClone(PAYMENT), structuredClone(PAYMENT)],
    };

    await expect(applyAccountInput(accountContext(), account, input))
      .rejects.toThrow('ACCOUNT_MEMPOOL_LIMIT_EXCEEDED');
    expect(account.mempool).toEqual(before);
  });

  test('rollback restores identical direct payments with their full multiplicity', () => {
    const account = accountWithPending(PAYMENT);
    account.mempool = [structuredClone(PAYMENT)];

    expect(prependUniqueMempoolTxs(account, [structuredClone(PAYMENT)])).toBe(1);
    expect(account.mempool).toEqual([PAYMENT, PAYMENT]);
  });
});
