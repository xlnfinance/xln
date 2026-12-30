import { describe, expect, test } from 'bun:test';

import { applyAccountEnqueue } from '../../../account/input/local-tx-admission';
import { applyAccountInput } from '../../../account/consensus/index';
import { selectProposalWindow } from '../../../account/consensus/proposal/admission';
import { accountMempoolHeadroom, accountRoomReader, assertAccountMempoolWithinLimit } from '../../../account/input/mempool';
import { accountHasProposableMempool } from '../../../entity/consensus/account/mempool-eligibility';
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

  const end = (lock: number, outcome: 'error' | 'secret' = 'error'): AccountTx => {
    const lockId = `0x${lock.toString(16).padStart(64, '0')}`;
    return { type: 'htlc_resolve', data: outcome === 'error'
      ? { lockId, outcome, reason: 'timeout' }
      : { lockId, outcome, secret: `0x${'5e'.repeat(32)}` } };
  };

  test('a full Account still takes the end of each open payment once, and no other work', () => {
    const account = accountWithPending(PAYMENT);
    account.mempool = Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE - 1 }, () => PAYMENT);
    const ends = Array.from({ length: LIMITS.MAX_ACCOUNT_HTLC_LOCKS }, (_, index) => end(index));
    expect(applyAccountEnqueue(account, { kind: 'enqueue', txs: [...ends, end(0), end(0, 'secret')] }).admittedAccountTxCount)
      .toBe(ends.length + 1);
    expect(applyAccountEnqueue(account, { kind: 'enqueue', txs: ends }).admittedAccountTxCount).toBe(0);
    expect(() => assertAccountMempoolWithinLimit(account, 'reload')).not.toThrow();
    // Room for our own work is there exactly when the queue would take it.
    expect(accountMempoolHeadroom(account)).toBe(0);
    expect(accountMempoolHeadroom({ mempool: account.mempool })).toBe(1);
    const before = account.mempool.length;
    expect(() => applyAccountEnqueue(account, { kind: 'enqueue', txs: [PAYMENT] })).toThrow('ACCOUNT_MEMPOOL_LIMIT_EXCEEDED');
    expect(account.mempool).toHaveLength(before);
  });

  test('room is the same whether new work is queued or staged', () => {
    for (const ordinary of [5, LIMITS.ACCOUNT_MEMPOOL_SIZE - 10, LIMITS.ACCOUNT_MEMPOOL_SIZE]) {
      for (const staged of [[], [PAYMENT], Array.from({ length: 20 }, (_, index) => end(index)), [end(1), PAYMENT]]) {
        const mempool = Array.from({ length: ordinary }, () => PAYMENT);
        expect(accountMempoolHeadroom({ mempool }, staged)).toBe(accountMempoolHeadroom({ mempool: [...mempool, ...staged] }));
      }
    }
    // An end that comes or goes never changes the room, or the engine that proposes first would see another one.
    for (const ends of [0, 1, 9, 10, 20]) {
      const mempool = [...Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE - 10 }, () => PAYMENT),
        ...Array.from({ length: ends }, (_, index) => end(index))];
      expect(accountMempoolHeadroom({ mempool })).toBe(10);
    }
    const nearlyFull = { mempool: Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE - 10 }, () => PAYMENT) };
    expect(accountMempoolHeadroom(nearlyFull, Array.from({ length: 20 }, (_, index) => end(index)))).toBe(10);
  });

  // Counterexample: 10,000 locks waited for the room of one full Account, and each of them counted its 10,000 rows again.
  test('a full queue is counted once for all who ask for its room', () => {
    let reads = 0;
    const row = { get type() { reads += 1; return 'add_delta'; }, data: { tokenId: 1 } } as unknown as AccountTx;
    const full = { mempool: Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE }, () => row) };
    const roomOf = accountRoomReader(accountId => accountId === 'staged' ? [row] : []);
    for (let index = 0; index < 1_000; index += 1) {
      expect([roomOf('full', full), roomOf('staged', { mempool: [] })]).toEqual([0, LIMITS.ACCOUNT_MEMPOOL_SIZE - 1]);
    }
    expect(reads).toBe(LIMITS.ACCOUNT_MEMPOOL_SIZE + 1);
  });

  test('one batch and its rows in any order meet the same limit', () => {
    const admit = (free: number, batches: AccountTx[][]): number | 'refused' => {
      const account = makeCanonicalAccount('0xsender', '0xrecipient', { chainId: 1, depositoryAddress: `0x${'11'.repeat(20)}` });
      account.mempool = Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE - free }, () => PAYMENT);
      try {
        for (const txs of batches) applyAccountEnqueue(account, { kind: 'enqueue', txs });
        return account.mempool.length - LIMITS.ACCOUNT_MEMPOOL_SIZE + free;
      } catch {
        return 'refused';
      }
    };
    for (const [free, expected] of [[1, 2], [0, 'refused']] as const) {
      expect(admit(free, [[PAYMENT, end(1)]])).toBe(expected);
      expect(admit(free, [[PAYMENT], [end(1)]])).toBe(expected);
      expect(admit(free, [[end(1)], [PAYMENT]])).toBe(expected);
    }
  });

  test('ends free an Account whose locks and queue are both full, and its frame keeps its limit', () => {
    const account = makeCanonicalAccount('0xsender', '0xrecipient', { chainId: 1, depositoryAddress: `0x${'11'.repeat(20)}` });
    account.state.locks = new Map(Array.from({ length: LIMITS.MAX_ACCOUNT_HTLC_LOCKS }, (_, index) => [`${index}`, {}])) as never;
    const waiting = { type: 'htlc_lock', data: { hashlock: `0x${'ab'.repeat(32)}` } } as AccountTx;
    account.mempool = Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE }, () => waiting);
    expect(accountHasProposableMempool(account)).toBe(false);
    applyAccountEnqueue(account, { kind: 'enqueue', txs: [end(1), end(2)] });
    expect(accountHasProposableMempool(account)).toBe(true);
    for (const selected of [undefined, [...account.mempool]]) {
      const window = selectProposalWindow(account, selected);
      expect(window).toHaveLength(LIMITS.ACCOUNT_MEMPOOL_SIZE);
      expect(window.slice(-3)).toEqual([waiting, end(1), end(2)]);
    }
  });

  test('a full queue never pushes out the claim that ends a settlement freeze, nor half of a cross-chain close', () => {
    const account = makeCanonicalAccount('0xsender', '0xrecipient', { chainId: 1, depositoryAddress: `0x${'11'.repeat(20)}` });
    const claim = { type: 'j_event_claim', data: {} } as AccountTx;
    const close = { type: 'cross_pull_close', data: {} } as AccountTx;
    const payments = Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE - 1 }, () => PAYMENT);
    account.mempool = [...payments, close, end(1)];
    expect(selectProposalWindow(account, undefined).slice(-2)).toEqual([close, end(1)]);
    const ends = Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE + 5 }, () => end(1));
    account.mempool = [PAYMENT, ...ends, close];
    const onlyEnds = selectProposalWindow(account, undefined);
    expect(onlyEnds).toHaveLength(LIMITS.ACCOUNT_MEMPOOL_SIZE);
    expect([onlyEnds[0], onlyEnds.at(-1)]).toEqual([end(1), close]);
    account.mempool = Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE + 5 }, () => close);
    expect(selectProposalWindow(account, undefined)).toHaveLength(LIMITS.ACCOUNT_MEMPOOL_SIZE);
    account.state.settlementWorkspace = { settlementHash: `0x${'42'.repeat(32)}` } as never;
    account.mempool = [...payments, claim, end(1)];
    expect(selectProposalWindow(account, undefined)).toEqual([claim]);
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
