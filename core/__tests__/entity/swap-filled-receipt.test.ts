import { expect, test } from 'bun:test';
import { makeState } from '../helpers/cross-j';
import { applyCommittedAccountFrameFollowups } from '../../entity/tx/handlers/account/committed-frame-followups';
import type { EntityCandidateEffect } from '../../entity/types';
import type { AccountFrame, AccountTx } from '../../types/account';
import { swapResolveTx } from '../helpers/consensus/swap-resolve';

const maker = `0x${'11'.repeat(32)}`;
const hub = `0x${'22'.repeat(32)}`;
const state = () =>
  makeState(maker, `0x${'33'.repeat(20)}`, {
    name: 'test',
    chainId: 31337,
    depositoryAddress: `0x${'44'.repeat(20)}`,
  });
const offer = { offerId: 'filled', giveTokenId: 1, wantTokenId: 2, giveAmount: 100_000n };
const frame = (tx: AccountTx): AccountFrame => ({
  height: 8,
  timestamp: 1000,
  jHeight: 1,
  prevFrameHash: `0x${'55'.repeat(32)}`,
  stateHash: `0x${'66'.repeat(32)}`,
  accountStateRoot: `0x${'77'.repeat(32)}`,
  accountTxs: [tx],
});

test('committed exact fills emit scoped receipt however small the share', () => {
  const filled = frame(swapResolveTx(offer, { giveAmount: 1n, wantAmount: 2n }));
  const effects: EntityCandidateEffect[] = [];
  applyCommittedAccountFrameFollowups(state(), hub, filled, false, [], undefined, effects);
  expect(effects).toEqual([
    // The history makes the row of the frame from this record.
    {
      kind: 'runtimeEvent',
      eventName: 'AccountFrameReceived',
      data: { entityId: maker, counterpartyId: hub, accountFrameHash: filled.stateHash, accountTxs: filled.accountTxs },
    },
    {
      kind: 'runtimeEvent',
      eventName: 'SwapFilled',
      data: {
        entityId: maker,
        counterpartyId: hub,
        offerId: 'filled',
        makerEntityId: maker,
        accountHeight: 8,
        accountFrameHash: filled.stateHash,
        giveTokenId: 1,
        wantTokenId: 2,
        giveAmount: 1n,
        wantAmount: 2n,
        feeAmount: 0n,
        remainingGiveAmount: 99_999n,
        closed: false,
      },
    },
  ]);
});

test('a close without execution is told with its reason and never as a fill', () => {
  const closed = frame(swapResolveTx(offer, { cancelRemainder: true, comment: 'post-only-reject:no fill' }));
  const effects: EntityCandidateEffect[] = [];
  applyCommittedAccountFrameFollowups(state(), hub, closed, false, [], undefined, effects);
  expect(effects.slice(1)).toEqual([
    {
      kind: 'runtimeEvent',
      eventName: 'SwapClosed',
      data: {
        entityId: maker,
        counterpartyId: hub,
        offerId: 'filled',
        makerEntityId: maker,
        accountHeight: 8,
        accountFrameHash: closed.stateHash,
        giveTokenId: 1,
        wantTokenId: 2,
        remainingGiveAmount: 100_000n,
        closed: true,
        reason: 'post-only-reject:no fill',
      },
    },
  ]);
});

test('a direct or trusted payment is told as sent by its payer only, when its own leg commits', () => {
  const payee = `0x${'88'.repeat(32)}`;
  const leg = (fromEntityId: string, toEntityId: string, route: string[]): AccountFrame => frame({
    type: 'direct_payment',
    data: {
      tokenId: 1, amount: 7n, route, fromEntityId, toEntityId, deliveryMode: 'trusted', trustedGatewayEntityId: hub,
    },
  });
  const effects: EntityCandidateEffect[] = [];
  applyCommittedAccountFrameFollowups(state(), hub, leg(maker, hub, [hub, payee]), true, [], undefined, effects);
  expect(effects).toEqual([
    {
      kind: 'runtimeEvent',
      eventName: 'PaymentSent',
      data: {
        entityId: maker, counterpartyId: hub, targetEntityId: payee, tokenId: 1, amount: 7n, deliveryMode: 'trusted',
      },
    },
  ]);
  const gateway: EntityCandidateEffect[] = [];
  const hubState = { ...state(), entityId: hub };
  applyCommittedAccountFrameFollowups(hubState, payee, leg(hub, payee, [payee]), true, [], undefined, gateway);
  expect(gateway).toEqual([]);
});
