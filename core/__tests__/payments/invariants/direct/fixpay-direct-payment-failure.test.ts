import { expect, test } from 'bun:test';
import { getEntityAccountForWrite } from '../../../../entity/state/persistent-account-map';
import { makeAccount, makeState, makeJurisdiction, entity, openWritableEntityAccounts } from '../../../helpers/cross-j';
import { applyAccountTxToMutableReplica } from '../../../../account/tx/apply';
import { applyDirectPaymentForwardFollowups } from '../../../../entity/tx/handlers/account/committed-htlc-followups';
import { PersistentAccountStateMap } from '../../../../account/state/persistent-state-map';
import { createDefaultDelta } from '../../../../account/state/delta';
import { createEmptyEnv } from '../../../../runtime';
import { createAccountConsensusContext } from '../../../../entity/account/account-consensus-context';
import { proposeAccountFrame } from '../../../../account/consensus';
import { createBookIntentProgram } from '../../../../entity/books/book-intents';
import { endWorkDroppedByFreeze } from '../../../../entity/tx/processing/committed-outcomes';
import type { AccountTx } from '../../../../types/account';

const alice = entity('11');
const hub = entity('22');
const bob = entity('33');
const j = makeJurisdiction('test', 31337, '44', '55');

test('fixpay-9 proposal-time capacity loss retains the failed direct payment and reason for its Entity event', async () => {
  const account = makeAccount(alice, hub, j);
  account.mempool.push({
    type: 'direct_payment',
    data: {
      tokenId: 1,
      amount: 10n ** 31n,
      route: [hub],
      fromEntityId: alice,
      toEntityId: hub,
      deliveryMode: 'direct',
    },
  });
  const result = await proposeAccountFrame(createAccountConsensusContext(createEmptyEnv('fixpay-9')), account, 1000, 0);
  expect(account.mempool).toHaveLength(0);
  expect(result.failedDirectPayments?.map(failure => failure.data)).toEqual([
    { tokenId: 1, amount: 10n ** 31n, route: [hub], fromEntityId: alice,
      toEntityId: hub, deliveryMode: 'direct' },
  ]);
  expect(result).toMatchObject({
    outcome: 'idle',
    failedDirectPayments: [
      {
        data: { amount: 10n ** 31n },
        reason: expect.stringContaining('Insufficient capacity'),
      },
    ],
  });
});

test('fixpay-9 a trusted hub retains the committed upstream payment when its direct forward lacks capacity', async () => {
  const upstream = makeAccount(hub, alice, j);
  const downstream = makeAccount(hub, bob, j);
  downstream.state.deltas = PersistentAccountStateMap.fromEntries('deltas', [[1, createDefaultDelta(1)]]);
  const paid = await applyAccountTxToMutableReplica(
    upstream,
    {
      type: 'direct_payment',
      data: {
        tokenId: 1,
        amount: 100n,
        forwardAmount: 100n,
        route: [hub, bob],
        fromEntityId: alice,
        toEntityId: hub,
        deliveryMode: 'trusted',
        trustedGatewayEntityId: hub,
      },
    },
    true,
    1000,
    0,
  );
  expect(paid.ok).toBe(true);
  if (!paid.ok) throw new Error('upstream payment failed');
  const forwards = (paid.candidateEffects ?? []).filter(output => output.kind === 'directPaymentForward');
  expect(forwards).toHaveLength(1);
  const state = makeState(hub, entity('66'), j, alice);
  openWritableEntityAccounts(state).set(bob, downstream);
  const accountTxs: Array<{ accountId: string; tx: AccountTx }> = [];
  applyDirectPaymentForwardFollowups({ newState: state, state, accountTxs } as never, forwards);
  const forwarded = accountTxs[0];
  if (!forwarded) throw new Error('forward missing');
  const rejected = await applyAccountTxToMutableReplica(downstream, forwarded.tx, true, 1000, 0);
  expect(rejected.ok).toBe(false);
  // Trusted delivery commits each bilateral leg separately: there is no signed
  // atomic refund authority after the hub has received the upstream payment.
  expect(upstream.state.deltas.get(1)?.offdelta).toBe(-100n);
  expect(downstream.state.deltas.get(1)?.offdelta).toBe(0n);
});

// The public reducer always owns an effect collector, even without caller options.
test('fixpay-9 public Entity reducer preserves the full ordered capacity failure without options', async () => {
  const { applyEntityTx } = await import('../../../../entity/tx/apply');
  const state = makeState(alice, entity('66'), j, hub);
  const result = await applyEntityTx(createEmptyEnv('fixpay-no-options'), state, {
    type: 'directPayment', data: { tokenId: 1, amount: 10n ** 31n,
      targetEntityId: hub, route: [alice, hub], deliveryMode: 'direct' },
  });
  expect(result.accountTxs).toEqual([]);
  expect(result.candidateEffects).toEqual([{ kind: 'runtimeEvent', eventName: 'PaymentFailed',
    data: { entityId: alice, targetEntityId: hub, tokenId: 1, amount: 10n ** 31n,
      reason: 'insufficient_capacity' } }]);
});

test('a trusted payment with invalid sender terms is rejected also while its Account is in dispute', async () => {
  const { applyEntityTx } = await import('../../../../entity/tx/apply');
  const pay = (senderAmount: bigint) => {
    const state = makeState(alice, entity('66'), j, hub);
    getEntityAccountForWrite(state.accounts, hub)!.status = 'disputed';
    return applyEntityTx(createEmptyEnv('fixpay-terms-before-dispute'), state, {
      type: 'directPayment', data: { tokenId: 1, amount: 10n, senderAmount, targetEntityId: bob,
        route: [alice, hub, bob], deliveryMode: 'trusted', trustedGatewayEntityId: hub },
    });
  };
  const refused = await pay(9n);
  expect(refused.skippedError).toContain('DIRECT_PAYMENT_SENDER_AMOUNT_INVALID');
  expect(refused.candidateEffects).toEqual([]);
  expect((await pay(10n)).candidateEffects).toMatchObject([{ eventName: 'PaymentFailed', data: { reason: 'account_in_dispute' } }]);
});

// Rust: `a_dispute_that_starts_on_chain_ends_the_payments_of_the_queue`.
test('a freeze ends the payments of the queue, but nothing that the peer may still hold signed', () => {
  const [own, forwarded] = [`0x${'77'.repeat(32)}`, `0x${'66'.repeat(32)}`];
  const lock = (hashlock: string): AccountTx => ({ type: 'htlc_lock', data: {
    lockId: hashlock, hashlock, tokenId: 1, amount: 10n, timelock: 2_000n, revealBeforeHeight: 50,
    envelope: { version: 'xln:htlc-opaque:aes-gcm', ciphertext: 'A'.repeat(64) },
  } });
  const state = makeState(alice, entity('66'), j, hub);
  const slot = createBookIntentProgram().openSlot();
  const entry = { tokenId: 1, amount: 10n, outboundEntity: hub, createdTimestamp: 1 };
  slot.putPaybookEntry(state, own, { ...entry, hashlock: own, originated: true });
  slot.putPaybookEntry(state, forwarded, { ...entry, hashlock: forwarded, inboundEntity: bob });
  const account = makeAccount(alice, hub, j);
  account.mempool.push(
    { type: 'direct_payment', data: { tokenId: 1, amount: 5n, route: [hub], fromEntityId: alice, toEntityId: hub, deliveryMode: 'direct' } },
    lock(own), lock(forwarded),
  );
  account.rollbackCount = 1;
  expect(endWorkDroppedByFreeze(state, hub, account, [], slot, () => true)).toEqual({ candidateEffects: [], accountTxs: [] });
  expect(slot.hasPaybookEntry(state, own) && slot.hasPaybookEntry(state, forwarded)).toBe(true);
  account.rollbackCount = 0;
  const { candidateEffects, accountTxs } = endWorkDroppedByFreeze(state, hub, account, [], slot, () => true);
  expect(candidateEffects).toEqual([
    { kind: 'runtimeEvent', eventName: 'PaymentFailed', data: { entityId: alice, targetEntityId: hub, tokenId: 1, amount: 5n, reason: 'account_in_dispute' } },
    { kind: 'runtimeEvent', eventName: 'HtlcFailed', data: { hashlock: own, lockId: own, reason: 'account_in_dispute', entityId: alice } },
  ]);
  expect(accountTxs).toEqual([{ accountId: bob, tx: {
    type: 'htlc_resolve', data: { lockId: forwarded, outcome: 'error', reason: 'forward_failed:account_in_dispute' },
  } }]);
  expect(slot.hasPaybookEntry(state, own) || slot.hasPaybookEntry(state, forwarded)).toBe(false);
  // The payer's Account has no free slot: the event stands all the same, and the payer's lock ends by its timelock.
  slot.putPaybookEntry(state, forwarded, { ...entry, hashlock: forwarded, inboundEntity: bob });
  expect(endWorkDroppedByFreeze(state, hub, account, [], slot, () => false).accountTxs).toEqual([]);
  expect(slot.hasPaybookEntry(state, forwarded)).toBe(false);
});
