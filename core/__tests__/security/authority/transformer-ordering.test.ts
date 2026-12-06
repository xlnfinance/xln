import { describe, expect, test } from 'bun:test';
import { createEmptyAccountJClaimAccumulator } from '../../../account/j-claims/j-claim-accumulator';
import { buildAccountProofBody } from '../../../protocol/dispute/proof-builder';
import { buildPositionalSwapFillBuckets, sortTransformerEntries } from '../../../protocol/transform/transformer-ordering';
import { asOfferId } from '../../../books/swap/swap-keys';
import type { AccountReplica, SwapOffer } from '../../../types/account';

const MAX_FILL_RATIO = 65535n;
const CLAUSE_EVALUATOR = '0x1111111111111111111111111111111111111111';
const TEST_WATCH_SEED = `0x${'11'.repeat(32)}`;

function makeSwapOffer(
  offerId: string,
  makerIsLeft: boolean,
  giveTokenId: number,
  giveAmount: bigint,
  wantTokenId: number,
  wantAmount: bigint,
): SwapOffer {
  return {
    offerId,
    giveTokenId,
    giveAmount,
    wantTokenId,
    wantAmount,
    makerIsLeft,
    createdHeight: 0,
    quantizedGive: giveAmount,
    quantizedWant: wantAmount,
  };
}

function makeProofAccountMachine(swaps: Array<[string, SwapOffer]>): AccountReplica {
  return {
    state: {
      leftEntity: 'left',
      rightEntity: 'right',
      domain: { chainId: 31_337, depositoryAddress: CLAUSE_EVALUATOR },
      watchSeed: TEST_WATCH_SEED,
      deltas: new Map([
        [1, { tokenId: 1, collateral: 0n, ondelta: 0n, offdelta: 0n, leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n }],
        [2, { tokenId: 2, collateral: 0n, ondelta: 0n, offdelta: 0n, leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n }],
      ]),
      locks: new Map(),
      swapOffers: new Map(swaps),
      requestedRebalance: new Map(),
      requestedRebalanceFeeState: new Map(),
      leftPendingJClaims: createEmptyAccountJClaimAccumulator(),
      rightPendingJClaims: createEmptyAccountJClaimAccumulator(),
      lastFinalizedJHeight: 0,
      disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
      jNonce: 0,
    },
    status: 'active',
    mempool: [],
    currentFrame: {
      height: 0,
      timestamp: 0,
      jHeight: 0,
      accountTxs: [],
      prevFrameHash: '',
      deltas: [],
      stateHash: '',
      byLeft: true,
    },
    currentHeight: 0,
    rollbackCount: 0,
    proofHeader: { fromEntity: 'left', toEntity: 'right', nextProofNonce: 0 },
    pendingWithdrawals: new Map(),
    shadow: { rebalance: { policy: new Map(), submittedAtByToken: new Map() } },
  };
}

const ratioFill = (addAmount: bigint, subAmount: bigint, ratioNum: number) => {
  const ratio = BigInt(ratioNum);
  const give = (addAmount * ratio) / MAX_FILL_RATIO;
  const want = give === 0n ? 0n : (subAmount * ratio + MAX_FILL_RATIO - 1n) / MAX_FILL_RATIO;
  return { give, want };
};

function applyClauseEvaluatorStyleSwaps(
  swaps: Array<{ flags: number; addDeltaIndex: number; addAmount: bigint; subDeltaIndex: number; subAmount: bigint }>,
  leftSwapFills: Array<{ give: bigint; want: bigint }>,
  rightSwapFills: Array<{ give: bigint; want: bigint }>,
): bigint[] {
  const deltas = [0n, 0n];
  let leftIndex = 0;
  let rightIndex = 0;

  for (const swap of swaps) {
    const fill = ((swap.flags & 1) !== 0 ? rightSwapFills[rightIndex++] : leftSwapFills[leftIndex++]) ?? { give: 0n, want: 0n };
    deltas[swap.addDeltaIndex]! += fill.give;
    deltas[swap.subDeltaIndex]! -= fill.want;
  }

  return deltas;
}

describe('transformer ordering', () => {
  test('sortTransformerEntries uses canonical string order, not insertion order', () => {
    const entries = new Map<string, number>([
      ['b2', 1],
      ['a2', 2],
      ['A', 3],
      ['10', 4],
    ]);

    const sortedKeys = sortTransformerEntries(entries.entries()).map(([key]) => key);
    expect(sortedKeys).toEqual(['10', 'A', 'a2', 'b2']);
  });

  test('buildPositionalSwapFillBuckets keeps left/right arrays aligned to canonical sorted swaps', () => {
    const swaps = new Map<string, { makerIsLeft: boolean }>([
      ['b2', { makerIsLeft: false }],
      ['a10', { makerIsLeft: true }],
      ['a2', { makerIsLeft: true }],
      ['b1', { makerIsLeft: false }],
    ]);
    const swapFillsByOfferId = new Map([
      [asOfferId('a10'), { give: 101n, want: 201n }],
      [asOfferId('a2'), { give: 202n, want: 402n }],
      [asOfferId('b1'), { give: 303n, want: 603n }],
      [asOfferId('b2'), { give: 404n, want: 804n }],
    ]);

    const { leftSwapFills, rightSwapFills } = buildPositionalSwapFillBuckets(
      swaps.entries(),
      swapFillsByOfferId,
    );

    expect(leftSwapFills).toEqual([
      { give: 303n, want: 603n },
      { give: 404n, want: 804n },
    ]);
    expect(rightSwapFills).toEqual([
      { give: 101n, want: 201n },
      { give: 202n, want: 402n },
    ]);
  });

  test('proof-body swap order stays aligned with positional fill buckets for mixed sides', () => {
    const accountMachine = makeProofAccountMachine([
      ['b2', makeSwapOffer('b2', false, 2, 400n, 1, 800n)],
      ['a10', makeSwapOffer('a10', true, 1, 100n, 2, 200n)],
      ['a2', makeSwapOffer('a2', true, 1, 200n, 2, 500n)],
      ['b1', makeSwapOffer('b1', false, 2, 300n, 1, 700n)],
    ]);

    const swapFillsByOfferId = new Map([
      [asOfferId('a10'), ratioFill(100n, 200n, 65535)],
      [asOfferId('a2'), ratioFill(200n, 500n, 32768)],
      [asOfferId('b1'), ratioFill(300n, 700n, 16384)],
      [asOfferId('b2'), ratioFill(400n, 800n, 8192)],
    ]);

    const proofBody = buildAccountProofBody(accountMachine, CLAUSE_EVALUATOR);
    const transformer = proofBody.runtimeProofBody.transformers[0];
    expect(transformer).toBeDefined();
    const swaps = transformer.batch.swaps;

    const { leftSwapFills, rightSwapFills } = buildPositionalSwapFillBuckets(
      accountMachine.state.swapOffers.entries(),
      swapFillsByOfferId,
    );

    expect(swaps.map((swap) => swap.addAmount)).toEqual([100n, 200n, 300n, 400n]);
    expect(swaps.map((swap) => (swap.flags & 1) !== 0)).toEqual([true, true, false, false]);
    expect(leftSwapFills).toEqual([
      ratioFill(300n, 700n, 16384),
      ratioFill(400n, 800n, 8192),
    ]);
    expect(rightSwapFills).toEqual([
      ratioFill(100n, 200n, 65535),
      ratioFill(200n, 500n, 32768),
    ]);

    const contractStyleDeltas = applyClauseEvaluatorStyleSwaps(swaps, leftSwapFills, rightSwapFills);

    const expectedByOffer = [0n, 0n];
    for (const [offerId, offer] of sortTransformerEntries(accountMachine.state.swapOffers.entries())) {
      const fill = swapFillsByOfferId.get(asOfferId(offerId))!;
      const addDeltaIndex = offer.giveTokenId - 1;
      const subDeltaIndex = offer.wantTokenId - 1;
      expectedByOffer[addDeltaIndex] += fill.give;
      expectedByOffer[subDeltaIndex] -= fill.want;
    }

    expect(contractStyleDeltas).toEqual(expectedByOffer);
  });
});
