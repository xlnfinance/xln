/**
 * A Trusted payment to a person whose wallet is closed. The payer is done at once, the hub holds the money, and the
 * person gets it on return, also when the hub was restarted in between.
 */
import { describe, expect, test } from 'bun:test';

import { LIMITS } from '../../../../config/constants';
import { classifyAccountWork } from '../../../../entity/account/account-work-flags';
import { applyAccountEnvelopeUpdate, type AccountEnvelopeUpdate } from '../../../../account/envelope/entity-update';
import { deriveDelta } from '../../../../account/utils';
import { buildAccountProofBodyFromJurisdictions } from '../../../../account/consensus/helpers';
import type { EntityCandidateEffect } from '../../../../entity/types';
import type { JurisdictionEvent } from '../../../../types/jurisdiction-events';
import { applyJEventRange } from '../../../helpers/j-history';
import { readEntityFrameEventMessages } from '../../../../entity/frame-events';
import type { AccountReplica } from '../../../../types/account';
import {
  accountOf, balance, deliver, expectActive, forged, join, local, openNet, pay, putAccount, resend, restart, settle, START, storedAccount,
  type Net, type Party, type Sent,
} from '../../../helpers/consensus/entity-net';

const trusted = ({ env, hub, user, payer }: Net, amount: bigint, timestamp: number, senderAmount = amount): Promise<Sent[]> => local(env, payer, [{
  type: 'directPayment',
  data: {
    targetEntityId: user.id, tokenId: 1, amount, senderAmount, route: [payer.id, hub.id, user.id],
    deliveryMode: 'trusted', trustedGatewayEntityId: hub.id,
  },
}], timestamp);

describe.each([{ side: 'LEFT', userIsLeft: true }, { side: 'RIGHT', userIsLeft: false }])('a $side payee is offline', ({ userIsLeft }) => {
  test.each([{ restarted: false }, { restarted: true }])('the hub holds the money until the payee returns, hub restarted: $restarted', async ({ restarted }) => {
    const net = await openNet(userIsLeft);
    const { hub, user, payer } = net;
    const before = [balance(payer, hub), balance(hub, payer), balance(user, hub)] as const;

    const answers = await deliver(net, await trusted(net, 500n, START + 1), START + 1);
    // Everything for the payee is lost: the wallet is closed.
    await settle(net, answers.filter(({ to }) => to !== user.id), START + 1);
    expect([balance(payer, hub), balance(hub, payer), balance(user, hub)]).toEqual([before[0] - 500n, before[1] + 500n, before[2]]);
    expect(accountOf(hub, user).pendingFrame?.accountTxs.map(tx => tx.type)).toEqual(['direct_payment']);

    if (restarted) restart(hub, user);
    await settle(net, await resend(net, START + 86_400_000), START + 86_400_000);
    expect([balance(payer, hub), balance(user, hub), balance(hub, user)]).toEqual([before[0] - 500n, before[2] + 500n, -before[2] - 500n]);
    expect([accountOf(hub, user).pendingFrame, accountOf(hub, user).mempool]).toEqual([undefined, []]);
    expectActive(net);
  });
});

const room = (owner: Party, peer: Party): bigint => {
  const { state } = accountOf(owner, peer);
  return deriveDelta(state.deltas.get(1)!, owner.id === state.leftEntity).outCapacity;
};
const told = (party: Party, eventName: string) => party.events.filter(event => event.eventName === eventName).map(({ data }) => data);
const held = (net: Net): bigint[] => accountOf(net.hub, net.user).mempool
  .flatMap(tx => tx.type === 'direct_payment' ? [tx.data.amount] : []);

describe.each([{ side: 'LEFT', userIsLeft: true }, { side: 'RIGHT', userIsLeft: false }])('a hub without room towards a $side payee', ({ userIsLeft }) => {
  const withoutRoom = async (): Promise<Net> => {
    const net = await openNet(userIsLeft);
    await settle(net, await pay(net, net.hub, net.user, room(net.hub, net.user), START + 1), START + 1);
    expect(room(net.hub, net.user)).toBe(0n);
    return net;
  };

  test.each([{ restarted: false }, { restarted: true }])('keeps the payment and sends it once when room returns, hub restarted: $restarted', async ({ restarted }) => {
    const net = await withoutRoom();
    const { hub, user, payer } = net;
    const before = [balance(payer, hub), balance(user, hub)] as const;

    await settle(net, await trusted(net, 500n, START + 2), START + 2);
    expect([balance(payer, hub), balance(user, hub), held(net)]).toEqual([before[0] - 500n, before[1], [500n]]);
    expect(told(hub, 'PaymentFailed')).toEqual([]);
    // Nothing to do until the Account changes: no wake, and no reason to keep a node from stopping.
    expect(classifyAccountWork(hub.id, user.id, accountOf(hub, user))).toBe(0 as never);
    expect(await resend(net, START + 3)).toEqual([]);
    if (restarted) restart(hub, user);

    // Too little room for the whole payment: it still waits.
    await settle(net, await pay(net, user, hub, 499n, START + 4), START + 4);
    expect([balance(user, hub), held(net)]).toEqual([before[1] - 499n, [500n]]);
    await settle(net, await pay(net, user, hub, 1n, START + 5), START + 5);
    expect([balance(user, hub), balance(hub, user), held(net), room(hub, user)]).toEqual([before[1], -before[1], [], 0n]);
    await settle(net, await resend(net, START + 6), START + 6);
    expect([balance(payer, hub), balance(user, hub)]).toEqual([before[0] - 500n, before[1]]);
    expectActive(net);
  });

  test('sends it when the payee raises the credit line', async () => {
    const net = await withoutRoom();
    const { hub, user } = net;
    const before = balance(user, hub);
    await settle(net, await trusted(net, 500n, START + 2), START + 2);
    const { state } = accountOf(user, hub);
    const delta = state.deltas.get(1)!;
    const line = user.id === state.leftEntity ? delta.leftCreditLimit : delta.rightCreditLimit;
    await settle(net, await local(net.env, user, [{ type: 'extendCredit', data: {
      counterpartyEntityId: hub.id, tokenId: 1, amount: line + 500n,
    } }], START + 3), START + 3);
    expect([balance(user, hub), held(net)]).toEqual([before + 500n, []]);
  });
});

/** Token 1 above the 40_000 of collateral is bare debt of the hub, and the payee takes none of it. */
const refuseDebt = (net: Net, timestamp: number): Promise<Sent[]> => local(net.env, net.user, [{
  type: 'setAccountCreditPolicy', data: { counterpartyEntityId: net.hub.id, usdCreditLimitMinor: 0n },
}], timestamp);

test.each([{ userIsLeft: true }, { userIsLeft: false }])('a payee that refuses more debt of the hub gets the money later, once: %p', async ({ userIsLeft }) => {
  const net = await openNet(userIsLeft);
  const { hub, user, payer } = net;
  await settle(net, await pay(net, hub, user, 20_000n, START + 1), START + 1);
  await settle(net, await refuseDebt(net, START + 2), START + 2);
  const before = [balance(payer, hub), balance(user, hub)] as const;
  // `settle` stops after 16 rounds, so a refusal that is sent back and forth fails here.
  await settle(net, await trusted(net, 500n, START + 3), START + 3);
  expect([balance(payer, hub), balance(user, hub), held(net)]).toEqual([before[0] - 500n, before[1], [500n]]);
  expect(told(hub, 'PaymentFailed')).toEqual([]);
  expect(await resend(net, START + 4)).toEqual([]);
  restart(hub, user);
  // The Account goes on: other work passes the held payment.
  await settle(net, await pay(net, user, hub, 5_000n, START + 5), START + 5);
  expect([balance(user, hub), held(net)]).toEqual([before[1] - 4_500n, []]);
  expectActive(net);
});

test.each([{ userIsLeft: true }, { userIsLeft: false }])('the hub still owes the money after a dispute with the payee and a restart: %p', async ({ userIsLeft }) => {
  const net = await openNet(userIsLeft);
  const { hub, user, payer } = net;
  await settle(net, await pay(net, hub, user, room(hub, user), START + 1), START + 1);
  await settle(net, await trusted(net, 500n, START + 2), START + 2);
  const paid = balance(payer, hub);
  const stage = (update: AccountEnvelopeUpdate): void => {
    // A copy of its own, as a restarted hub reads it.
    const account = storedAccount(hub, user);
    applyAccountEnvelopeUpdate(account, update);
    putAccount(hub, user, account);
    restart(hub, user);
    expect(held(net)).toEqual([500n]);
    expect(classifyAccountWork(hub.id, user.id, accountOf(hub, user))).toBe(0 as never);
  };
  stage({ type: 'replaceDisputeLifecycle', status: 'dispute_preparing' });
  stage({ type: 'replaceDisputeLifecycle', status: 'disputed' });
  stage({ type: 'applyDisputeFinality', finality: { kind: 'dispute_finalized', finalizedJNonce: 9, finalizedTokenIds: [1] } });
  // The dispute left the credit line, so there is room on paper. A closed Account sends nothing all the same.
  expect(room(hub, user)).toBeGreaterThan(500n);
  expect(await resend(net, START + 3)).toEqual([]);
  expect([balance(payer, hub), held(net)]).toEqual([paid, [500n]]);
  // A payment that comes now is refused, so its payer keeps the money.
  await settle(net, await trusted(net, 70n, START + 4), START + 4);
  expect([balance(payer, hub), held(net)]).toEqual([paid, [500n]]);
});

test('a peer that names itself as the gateway of a longer route ends only its own Account', async () => {
  for (const forwardAmount of [undefined, 7n]) for (const last of ['user', 'hub', 'payer'] as const) {
    const net = await openNet(last === 'user');
    const { hub, user, payer } = net;
    const before = [balance(hub, payer), balance(user, hub)] as const;
    const sent = await forged(net, payer, await pay(net, payer, hub, 7n, START + 1), txs => txs.map(tx => tx.type !== 'direct_payment' ? tx : {
      ...tx, data: {
        ...tx.data, route: [hub.id, net[last].id], deliveryMode: 'trusted', trustedGatewayEntityId: payer.id,
        ...(forwardAmount ? { forwardAmount } : {}),
      },
    }));
    // It signed a frame that no rule allows, so the hub closes this Account on the last good state. It does not stop.
    await settle(net, await deliver(net, sent, START + 1), START + 1);
    expect(readEntityFrameEventMessages(hub.replica.state).join()).toMatch(/Trusted gateway final leg|Only the payer of a trusted payment/);
    expect([accountOf(hub, payer).status, balance(hub, payer), held(net)]).toEqual(['disputed', before[0], []]);
    await settle(net, await pay(net, hub, user, 5n, START + 2), START + 2);
    expect(balance(user, hub)).toBe(before[1] + 5n);
  }
});

test('a payment held behind a signed settlement is no work until the settlement ends', async () => {
  const net = await openNet(true);
  const { hub, user, payer } = net;
  const answers = await deliver(net, await trusted(net, 500n, START + 1), START + 1);
  await settle(net, answers.filter(({ to }) => to !== user.id), START + 1);
  const { pendingFrame, pendingAccountInput: _sent, ...account } = accountOf(hub, user);
  // As before the hub signed it: a proof of its own without a frame would mean that the payee refused.
  const queued: AccountReplica = {
    ...account, mempool: pendingFrame!.accountTxs, currentDisputeProofBodyHash: account.counterpartyDisputeProofBodyHash!,
  };
  expect(classifyAccountWork(hub.id, user.id, queued)).not.toBe(0 as never);
  const settlementWorkspace = { settlementHash: `0x${'5e'.repeat(32)}` } as NonNullable<AccountReplica['state']['settlementWorkspace']>;
  expect(classifyAccountWork(hub.id, user.id, { ...queued, state: { ...queued.state, settlementWorkspace } })).toBe(0 as never);
  expect(balance(payer, hub)).toBeLessThan(0n);
});

test.each([
  { first: 'the payee alone', hubStarts: false }, { first: 'the hub, and the chain confirms it', hubStarts: true },
])('one row names the payment in doubt when the dispute is started by $first', async ({ hubStarts }) => {
  for (const userIsLeft of [true, false]) {
    const net = await openNet(userIsLeft);
    const { env, hub, user } = net;
    const answers = await deliver(net, await trusted(net, 500n, START + 1), START + 1);
    await settle(net, answers.filter(({ to }) => to !== user.id), START + 1);
    const account = accountOf(hub, user);
    const row = { entityId: hub.id, counterpartyId: user.id, tokenId: 1, amount: 500n, accountFrameHash: account.pendingFrame!.stateHash };
    // The proof of the last state that both signed: the payment is not in it.
    const { proofBodyHash, proofBodyStruct: body } = buildAccountProofBodyFromJurisdictions(env.state, account);
    if (hubStarts) await local(env, hub, [{ type: 'prepareDispute', data: { counterpartyEntityId: user.id } }], START + 2);
    const [left, right] = [Number(body.leftResponseSeconds), Number(body.rightResponseSeconds)];
    const effects: EntityCandidateEffect[] = [];
    const { newState } = await applyJEventRange(hub.replica.state, {
      from: hub.signer, jurisdictionRef: hub.replica.state.config.jurisdiction!.name,
      observedAt: 1, blockNumber: 1, blockHash: `0x${'ab'.repeat(32)}`,
      event: { type: 'DisputeStarted', data: {
        sender: hubStarts ? hub.id : user.id, counterentity: hubStarts ? user.id : hub.id,
        nonce: String(account.counterpartyDisputeProofNonce), proposerIsLeft: account.counterpartyDisputeProofProposerIsLeft!,
        proofbodyHash: proofBodyHash, initialProofbody: body, watchSeed: body.watchSeed,
        starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofCommitment: `0x${'00'.repeat(32)}`,
        disputeStartTimestamp: 100, disputeTimeout: 100 + left + right, leftResponseSeconds: left, rightResponseSeconds: right,
      } } as JurisdictionEvent,
    }, env, effects);
    expect(newState.accounts.get(user.id)).toMatchObject({ status: 'disputed', activeDispute: { observedOnChain: true } });
    const observed = effects.flatMap(effect =>
      effect.kind === 'runtimeEvent' && effect.eventName === 'PaymentInDoubt' ? [effect.data] : []);
    expect([told(hub, 'PaymentInDoubt'), observed]).toEqual(hubStarts ? [[row], []] : [[], [row]]);
  }
});

test('a full list refuses the next Trusted payment without loss, and the payer goes on', async () => {
  for (const userIsLeft of [true, false]) {
    const net = await openNet(userIsLeft);
    const { hub, user } = net;
    const second = await join(net, '4', hub);
    await settle(net, await pay(net, hub, user, room(hub, user), START + 1), START + 1);
    await settle(net, await trusted(net, 1n, START + 2), START + 2);
    const [one] = accountOf(hub, user).mempool;
    putAccount(hub, user, { ...accountOf(hub, user), mempool: Array.from({ length: LIMITS.MAX_HELD_TRUSTED_PAYMENTS }, () => one!) });
    for (const payer of [net.payer, second]) {
      const before = balance(payer, hub);
      // One command, three payments: the refused one must not take the others with it.
      await settle(net, await local(net.env, payer, [
        { type: 'directPayment', data: { targetEntityId: hub.id, tokenId: 1, amount: 3n, route: [payer.id, hub.id], deliveryMode: 'direct' } },
        { type: 'directPayment', data: {
          targetEntityId: user.id, tokenId: 1, amount: 500n, senderAmount: 500n, route: [payer.id, hub.id, user.id],
          deliveryMode: 'trusted', trustedGatewayEntityId: hub.id,
        } },
        { type: 'directPayment', data: { targetEntityId: hub.id, tokenId: 1, amount: 4n, route: [payer.id, hub.id], deliveryMode: 'direct' } },
      ], START + 3), START + 3);
      expect([balance(payer, hub), balance(hub, payer)]).toEqual([before - 7n, 7n - before]);
      expect(told(payer, 'PaymentFailed')).toEqual([expect.objectContaining({
        targetEntityId: user.id, amount: 500n, reason: 'TRUSTED_PAYMENT_HUB_REFUSED',
      })]);
      const { mempool, pendingFrame } = accountOf(payer, hub);
      expect([mempool, pendingFrame]).toEqual([[], undefined]);
    }
    expect(held(net)).toHaveLength(LIMITS.MAX_HELD_TRUSTED_PAYMENTS);
  }
});

describe('the fee of the hub', () => {
  const WIDE = 2_000_000_000_000n;
  /** Both Accounts hold as much on each side, so the direction adds half to the published rate; one part per million stays one. */
  const cases = [
    { ppm: 0, baseFee: 0n, amount: 100_000_000n, fee: 0n },
    { ppm: undefined, baseFee: undefined, amount: 999_999n, fee: 0n },
    { ppm: undefined, baseFee: undefined, amount: 1_000_000n, fee: 1n },
    { ppm: 1, baseFee: 0n, amount: 100_000_000n, fee: 100n },
    { ppm: 1, baseFee: 3n, amount: 1n, fee: 3n },
    { ppm: 100, baseFee: 0n, amount: 100_000_000n, fee: 15_002n },
  ];
  const openHub = async (userIsLeft: boolean, routingFeePPM?: number, baseFee?: bigint): Promise<Net> => {
    const net = await openNet(userIsLeft, WIDE);
    if (routingFeePPM !== undefined && baseFee !== undefined) {
      await settle(net, await local(net.env, net.hub, [{ type: 'setHubConfig', data: { routingFeePPM, baseFee } }], START + 1), START + 1);
    }
    return net;
  };

  test.each(cases)('is exactly what the hub keeps, also over its restart and with an offline payee: $ppm ppm + $baseFee of $amount', async ({ ppm, baseFee, amount, fee }) => {
    for (const userIsLeft of [true, false]) {
      const net = await openHub(userIsLeft, ppm, baseFee);
      const { hub, user, payer } = net;
      const before = [balance(payer, hub), balance(user, hub), balance(hub, payer) + balance(hub, user)] as const;
      const answers = await deliver(net, await trusted(net, amount, START + 2, amount + fee), START + 2);
      await settle(net, answers.filter(({ to }) => to !== user.id), START + 2);
      expect([balance(payer, hub), balance(user, hub)]).toEqual([before[0] - amount - fee, before[1]]);
      restart(hub, user);
      await settle(net, await resend(net, START + 86_400_000), START + 86_400_000);
      expect([balance(payer, hub), balance(user, hub), balance(hub, payer) + balance(hub, user)])
        .toEqual([before[0] - amount - fee, before[1] + amount, before[2] + fee]);
      expect(told(payer, 'PaymentSent').slice(1)).toEqual([expect.objectContaining({ targetEntityId: user.id, amount, feeAmount: fee })]);
      expectActive(net);
    }
  });

  test.each(cases.filter(({ fee }) => fee > 0n))('one unit below it the hub refuses, and the payer loses nothing: $ppm ppm + $baseFee of $amount', async ({ ppm, baseFee, amount, fee }) => {
    for (const userIsLeft of [true, false]) {
      const net = await openHub(userIsLeft, ppm, baseFee);
      const { hub, user, payer } = net;
      const before = [balance(payer, hub), balance(user, hub)] as const;
      const command = (senderAmount: bigint) => ({ type: 'directPayment' as const, data: {
        targetEntityId: user.id, tokenId: 1, amount, senderAmount, route: [payer.id, hub.id, user.id],
        deliveryMode: 'trusted' as const, trustedGatewayEntityId: hub.id,
      } });
      // The payment before it and the one after it still arrive.
      await settle(net, await local(net.env, payer, [command(amount + fee), command(amount + fee - 1n), command(amount + fee)], START + 2), START + 2);
      expect([balance(payer, hub), balance(user, hub)]).toEqual([before[0] - 2n * (amount + fee), before[1] + 2n * amount]);
      expect(told(payer, 'PaymentFailed')).toEqual([expect.objectContaining({
        targetEntityId: user.id, amount, reason: 'TRUSTED_PAYMENT_HUB_REFUSED',
      })]);
      const { mempool, pendingFrame } = accountOf(payer, hub);
      expect([mempool, pendingFrame]).toEqual([[], undefined]);
      expectActive(net);
    }
  });
});
