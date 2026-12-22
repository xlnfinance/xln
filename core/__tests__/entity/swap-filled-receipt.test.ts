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
    {
      kind: 'runtimeEvent',
      eventName: 'SwapFilled',
      data: {
        entityId: maker,
        counterpartyId: hub,
        offerId: 'filled',
        accountHeight: 8,
        accountFrameHash: filled.stateHash,
        giveAmount: 1n,
        wantAmount: 2n,
      },
    },
  ]);
});

test('committed cancellation without execution never emits a fill receipt', () => {
  const effects: EntityCandidateEffect[] = [];
  applyCommittedAccountFrameFollowups(state(), hub, frame(swapResolveTx(offer)), false, [], undefined, effects);
  expect(effects).toEqual([]);
});
