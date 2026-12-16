import { expect, test } from 'bun:test';
import { computeFrameHash } from '../../../../account/consensus/frame/hash';
import { createDefaultDelta } from '../../../../account/state/delta';
import { MAX_SWAP_FILL_RATIO } from '../../../../books/swap/swap-execution';
import type { AccountFrame, AccountTx } from '../../../../types/account';
import { proveAccountExecution } from '../../../fixtures/hlt/parity/native-wal/economy';

const offer: Extract<AccountTx, { type: 'swap_offer' }> = {
  type: 'swap_offer',
  data: {
    offerId: 'placed', giveTokenId: 1, giveTokenDecimals: 6, giveAmount: 100n,
    wantTokenId: 2, wantTokenDecimals: 18, wantAmount: 200n, maxFee: 2n, minNetReceive: 198n,
  },
};
const fill: Extract<AccountTx, { type: 'swap_resolve' }> = {
  type: 'swap_resolve',
  data: {
    offerId: 'placed', restingGiveTokenId: 1, restingWantTokenId: 2, fillRatio: MAX_SWAP_FILL_RATIO,
    fillNumerator: 1n, fillDenominator: 1n, cancelRemainder: true, executionGiveAmount: 100n,
    executionWantAmount: 200n, feeAmount: 2n, feeTokenId: 2,
  },
};

function frame(prevFrameHash: string, height: number, accountTxs: AccountTx[]): AccountFrame {
  const value = {
    prevFrameHash, height, accountTxs, timestamp: height * 10, jHeight: 1,
    accountStateRoot: '0x' + 'ab'.repeat(32), stateHash: '',
  };
  value.stateHash = computeFrameHash(value);
  return value;
}

const balances = (give: bigint, want: bigint, hold = 0n) => new Map([
  [1, { ...createDefaultDelta(1), offdelta: give, leftHold: hold }],
  [2, { ...createDefaultDelta(2), offdelta: want }],
]);

function execute(options: {
  incoming?: AccountTx[];
  outgoing?: AccountTx[];
  traderLeft?: boolean;
  wrongParent?: boolean;
  received?: bigint;
  hold?: bigint;
  reverse?: boolean;
} = {}) {
  const traderLeft = options.traderLeft ?? true;
  const before = { height: 1, hash: frame('genesis', 1, []).stateHash, balances: balances(0n, 0n) };
  const placed = frame(before.hash, 2, options.incoming ?? [offer]);
  const paid = frame(options.wrongParent ? before.hash : placed.stateHash, 3, options.outgoing ?? [fill]);
  const superseded = frame(before.hash, 2, [offer, offer]);
  const proposals = new Map<string, { frame: AccountFrame; origin: 'hub' | 'trader' }>([
    [placed.stateHash, { frame: placed, origin: 'trader' }],
    [superseded.stateHash, { frame: superseded, origin: 'trader' }],
    [paid.stateHash, { frame: paid, origin: options.reverse ? 'trader' : 'hub' }],
  ]);
  const sign = traderLeft ? 1n : -1n;
  const after = { height: 3, hash: paid.stateHash, balances: balances(-100n * sign, (options.received ?? 198n) * sign, options.hold) };
  return proveAccountExecution(before, after, proposals, traderLeft);
}

test('only the hash-linked Account history proves the fill and fee for either trader side', () => {
  for (const traderLeft of [true, false]) {
    const result = execute({ traderLeft });
    expect([...result.placed]).toEqual(['placed']);
    expect(result.fees.get(2)).toBe(2n);
    expect(result.gross.get(1)).toBe(100n);
    expect(result.gross.get(2)).toBe(-200n);
  }
  expect(() => execute({ wrongParent: true })).toThrow('ACCOUNT_CHAIN');
});

test('duplicate offers, replayed resolves and stale IDs cannot inflate proof', () => {
  expect(() => execute({ incoming: [offer, offer] })).toThrow('DUPLICATE_OFFER');
  expect(() => execute({ outgoing: [fill, fill] })).toThrow('UNPAIRED_RESOLVE');
  expect(() => execute({ outgoing: [{ ...fill, data: { ...fill.data, offerId: 'unknown' } }] })).toThrow('UNPAIRED_RESOLVE');
  expect(() => execute({ reverse: true })).toThrow('UNPAIRED_RESOLVE');
  expect(() => execute({ outgoing: [] })).toThrow('UNFILLED_OFFER');
});

test('a partial, overcharged or unpaid order fails even when counts match', () => {
  for (const change of [
    { executionGiveAmount: 99n }, { executionWantAmount: 199n }, { feeAmount: 3n },
    { fillRatio: 0 }, { fillDenominator: 2n }, { feeTokenId: 1 },
  ]) {
    expect(() => execute({ outgoing: [{ ...fill, data: { ...fill.data, ...change } }] })).toThrow('FULL_FILL');
  }
  expect(() => execute({ received: 199n })).toThrow('ACCOUNT_BALANCE');
  expect(() => execute({ hold: 1n })).toThrow('ACCOUNT_BALANCE');
});
