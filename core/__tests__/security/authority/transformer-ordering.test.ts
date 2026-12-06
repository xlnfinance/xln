import { describe, expect, test } from 'bun:test';
import { createEmptyAccountJClaimAccumulator } from '../../../account/j-claims/j-claim-accumulator';
import { buildAccountProofBody } from '../../../protocol/dispute/proof-builder';
import { buildPositionalSwapFillRatioBuckets, sortTransformerEntries } from '../../../protocol/transform/transformer-ordering';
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

function applyClauseEvaluatorStyleSwaps(
  swaps: Array<{ flags: number; addDeltaIndex: number; addAmount: bigint; subDeltaIndex: number; subAmount: bigint }>,
  leftFillRatios: number[],
  rightFillRatios: number[],
): bigint[] {
  const deltas = [0n, 0n];
  let leftIndex = 0;
  let rightIndex = 0;

  for (const swap of swaps) {
    const fillRatio = (swap.flags & 1) !== 0 ? rightFillRatios[rightIndex++] ?? 0 : leftFillRatios[leftIndex++] ?? 0;
    const ratio = BigInt(fillRatio);
    const give = (swap.addAmount * ratio) / MAX_FILL_RATIO;
    const want = give === 0n ? 0n : (swap.subAmount * ratio + MAX_FILL_RATIO - 1n) / MAX_FILL_RATIO;
    deltas[swap.addDeltaIndex] += give;
    deltas[swap.subDeltaIndex] -= want;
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

  test('buildPositionalSwapFillRatioBuckets keeps left/right arrays aligned to canonical sorted swaps', () => {
    const swaps = new Map<string, { makerIsLeft: boolean }>([
      ['b2', { makerIsLeft: false }],
      ['a10', { makerIsLeft: true }],
      ['a2', { makerIsLeft: true }],
      ['b1', { makerIsLeft: false }],
    ]);
    const fillRatiosByOfferId = new Map([
      [asOfferId('a10'), 101],
      [asOfferId('a2'), 202],
      [asOfferId('b1'), 303],
      [asOfferId('b2'), 404],
    ]);

    const { leftFillRatios, rightFillRatios } = buildPositionalSwapFillRatioBuckets(
      swaps.entries(),
      fillRatiosByOfferId,
    );

    expect(leftFillRatios).toEqual([303, 404]);
    expect(rightFillRatios).toEqual([101, 202]);
  });

  test('proof-body swap order stays aligned with positional fill ratios for mixed sides', () => {
    const accountMachine = makeProofAccountMachine([
      ['b2', makeSwapOffer('b2', false, 2, 400n, 1, 800n)],
      ['a10', makeSwapOffer('a10', true, 1, 100n, 2, 200n)],
      ['a2', makeSwapOffer('a2', true, 1, 200n, 2, 500n)],
      ['b1', makeSwapOffer('b1', false, 2, 300n, 1, 700n)],
    ]);

    const fillRatiosByOfferId = new Map([
      [asOfferId('a10'), 65535],
      [asOfferId('a2'), 32768],
      [asOfferId('b1'), 16384],
      [asOfferId('b2'), 8192],
    ]);

    const proofBody = buildAccountProofBody(accountMachine, CLAUSE_EVALUATOR);
    const transformer = proofBody.runtimeProofBody.transformers[0];
    expect(transformer).toBeDefined();
    const swaps = transformer.batch.swaps;

    const { leftFillRatios, rightFillRatios } = buildPositionalSwapFillRatioBuckets(
      accountMachine.state.swapOffers.entries(),
      fillRatiosByOfferId,
    );

    expect(swaps.map((swap) => swap.addAmount)).toEqual([100n, 200n, 300n, 400n]);
    expect(swaps.map((swap) => (swap.flags & 1) !== 0)).toEqual([true, true, false, false]);
    expect(leftFillRatios).toEqual([16384, 8192]);
    expect(rightFillRatios).toEqual([65535, 32768]);

    const contractStyleDeltas = applyClauseEvaluatorStyleSwaps(swaps, leftFillRatios, rightFillRatios);

    const expectedByOffer = [0n, 0n];
    for (const [offerId, offer] of sortTransformerEntries(accountMachine.state.swapOffers.entries())) {
      const ratio = BigInt(fillRatiosByOfferId.get(asOfferId(offerId)) ?? 0);
      const addDeltaIndex = offer.giveTokenId - 1;
      const subDeltaIndex = offer.wantTokenId - 1;
      const give = (offer.giveAmount * ratio) / MAX_FILL_RATIO;
      const want = give === 0n ? 0n : (offer.wantAmount * ratio + MAX_FILL_RATIO - 1n) / MAX_FILL_RATIO;
      expectedByOffer[addDeltaIndex] += give;
      expectedByOffer[subDeltaIndex] -= want;
    }

    expect(contractStyleDeltas).toEqual(expectedByOffer);
  });
});
