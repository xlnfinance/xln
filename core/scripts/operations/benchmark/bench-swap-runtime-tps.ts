import { applyAccountTx } from '../../../account/tx/apply';
import {
  accountTransitionView,
  beginAccountTransition,
  discardAccountTransition,
  publishAccountTransition,
} from '../../../account/state/candidate-overlay';
import { createEmptyAccountJClaimAccumulator } from '../../../account/j-claims/j-claim-accumulator';
import { getStaticSwapTokenDimensions, ORDERBOOK_PRICE_SCALE, quoteAmountAtPrice, SWAP_LOT_SCALE } from '../../../books/swap';
import type { AccountReplica, AccountTx } from '../../../types/account';
import { getPerfMs } from '../../../support/time';
import { createDefaultDelta } from '../../../account/state/delta';
import {
  PersistentAccountStateMap,
  requirePersistentAccountStateMap,
} from '../../../account/state/persistent-state-map';

type Cli = {
  swaps: number;
  warmup: number;
  minTps: number;
  txsPerFrame: number;
};

type RuntimeSwapBenchmarkResult = {
  benchmark: 'swap-account-runtime';
  sameSwaps: number;
  elapsedMs: number;
  tps: number;
  minTps: number;
  passed: boolean;
  sameTps: number;
  sameOffdelta: string;
  quoteOffdelta: string;
  scope: string;
  peakOpenOffers: number;
  offerFrames: number;
  resolveFrames: number;
  txsPerFrame: number;
  accountFrames: number;
};

const entity = (byte: string): string => `0x${byte.repeat(32)}`;
const addr = (byte: string): string => `0x${byte.repeat(20)}`;

const argValue = (args: string[], name: string, defaultValue: string): string => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] ?? defaultValue : defaultValue;
};

const positiveInt = (args: string[], name: string, defaultValue: number): number => {
  const value = Number.parseInt(argValue(args, name, String(defaultValue)), 10);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`INVALID_ARG:${name}`);
  return value;
};

const nonNegativeInt = (args: string[], name: string, defaultValue: number): number => {
  const value = Number.parseInt(argValue(args, name, String(defaultValue)), 10);
  if (!Number.isFinite(value) || value < 0) throw new Error(`INVALID_ARG:${name}`);
  return value;
};

const parseCli = (args: string[]): Cli => ({
  swaps: positiveInt(args, '--swaps', 50_000),
  warmup: nonNegativeInt(args, '--warmup', 5_000),
  minTps: positiveInt(args, '--min-tps', 10_000),
  txsPerFrame: positiveInt(args, '--txs-per-frame', 5),
});

const makeAccount = (leftEntity: string, rightEntity: string): AccountReplica => ({
  state: {
    leftEntity,
    rightEntity,
    domain: { chainId: 31337, depositoryAddress: addr('de') },
    watchSeed: `0x${'a3'.repeat(32)}`,
    deltas: PersistentAccountStateMap.empty('deltas'),
    locks: PersistentAccountStateMap.empty('locks'),
    pulls: PersistentAccountStateMap.empty('pulls'),
    swapOffers: PersistentAccountStateMap.empty('swapOffers'),
    leftPendingJClaims: createEmptyAccountJClaimAccumulator(),
    rightPendingJClaims: createEmptyAccountJClaimAccumulator(),
    lastFinalizedJHeight: 0,
    disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
    jNonce: 0,
    requestedRebalance: PersistentAccountStateMap.empty('requestedRebalance'),
    requestedRebalanceFeeState: PersistentAccountStateMap.empty('requestedRebalanceFeeState'),
  },
  status: 'active',
  mempool: [],
  currentFrame: {
    height: 1,
    timestamp: 1_000,
    jHeight: 0,
    accountTxs: [],
    prevFrameHash: '',
    accountStateRoot: `0x${'00'.repeat(32)}`,
    stateHash: '',
  },
  currentHeight: 1,
  rollbackCount: 0,
  proofHeader: { fromEntity: leftEntity, toEntity: rightEntity, nextProofNonce: 1 },
  pendingWithdrawals: PersistentAccountStateMap.empty('pendingWithdrawals'),
  shadow: { rebalance: {
    policy: PersistentAccountStateMap.empty('rebalanceShadowPolicy'),
    submittedAtByToken: PersistentAccountStateMap.empty('rebalanceShadowSubmitted'),
  } },
});

const installDelta = (account: AccountReplica, tokenId: number, credit = 10n ** 30n): void => {
  const delta = createDefaultDelta(tokenId);
  delta.leftCreditLimit = credit;
  delta.rightCreditLimit = credit;
  delta.leftHold = 0n;
  delta.rightHold = 0n;
  account.state.deltas = requirePersistentAccountStateMap(
    account.state.deltas,
    'deltas',
  ).updated(tokenId, delta);
};

const priceTicks = 3_000n * ORDERBOOK_PRICE_SCALE;
const wantAmount = quoteAmountAtPrice(2, 1, SWAP_LOT_SCALE, priceTicks);

const sameOfferTx = (index: number): AccountTx => ({
  type: 'swap_offer',
  data: {
    offerId: `same-${index}`,
    giveTokenId: 2,
    wantTokenId: 1,
    ...getStaticSwapTokenDimensions(2, 1),
    giveAmount: SWAP_LOT_SCALE,
    wantAmount,
    maxFee: 0n,
    minNetReceive: wantAmount,
    priceTicks,
    timeInForce: 0,
  },
});

const sameResolveTx = (index: number): AccountTx => ({
  type: 'swap_resolve',
  data: {
    offerId: `same-${index}`,
    fillRatio: 65_535,
    fillNumerator: 1n,
    fillDenominator: 1n,
    cancelRemainder: true,
    executionGiveAmount: SWAP_LOT_SCALE,
    executionWantAmount: wantAmount,
  },
});


const applyAccountFrame = async (
  account: AccountReplica,
  txs: readonly AccountTx[],
  byLeft: boolean,
  frame: number,
): Promise<void> => {
  const owner = beginAccountTransition(account);
  try {
    const draft = accountTransitionView(owner);
    for (const tx of txs) {
      const result = await applyAccountTx(draft, tx, byLeft, 2_000 + frame, 2 + frame);
      if (!result.ok) throw new Error(`SWAP_RUNTIME_BENCH_TX_REJECTED:${result.rejection.message}`);
    }
    publishAccountTransition(account, owner);
  } catch (error) {
    if (owner.lifecycle.status === 'active') discardAccountTransition(owner);
    throw error;
  }
};

// Time both sides of the local transition. Seeding thousands of offers in
// one map bypassed admission and measured a state a live Account cannot reach.
const runPass = async (swaps: number, txsPerFrame: number) => {
  const same = makeAccount(entity('11'), entity('22'));
  installDelta(same, 2);
  installDelta(same, 1);
  let frames = 0;
  let peakOpenOffers = 0;
  const startedAt = getPerfMs();
  for (let index = 0; index < swaps; index += txsPerFrame) {
    const length = Math.min(txsPerFrame, swaps - index);
    const offers = Array.from({ length }, (_, offset) => sameOfferTx(index + offset));
    await applyAccountFrame(same, offers, true, frames++);
    const give = same.state.deltas.get(2);
    if (same.state.swapOffers.size !== length || give?.leftHold !== BigInt(length) * SWAP_LOT_SCALE) {
      throw new Error(`SWAP_RUNTIME_BENCH_OFFER_MISMATCH:${index}`);
    }
    peakOpenOffers = Math.max(peakOpenOffers, same.state.swapOffers.size);
    const fills = Array.from({ length }, (_, offset) => sameResolveTx(index + offset));
    await applyAccountFrame(same, fills, false, frames++);
    if (same.state.swapOffers.size !== 0) throw new Error(`SAME_OFFERS_LEFT:${same.state.swapOffers.size}`);
  }
  const elapsedMs = getPerfMs() - startedAt;
  const base = same.state.deltas.get(2);
  const quote = same.state.deltas.get(1);
  if (base?.offdelta !== -BigInt(swaps) * SWAP_LOT_SCALE || quote?.offdelta !== BigInt(swaps) * wantAmount ||
      base.leftHold !== 0n || base.rightHold !== 0n || quote.leftHold !== 0n || quote.rightHold !== 0n) {
    throw new Error('SWAP_RUNTIME_BENCH_SETTLEMENT_MISMATCH');
  }
  return { elapsedMs, base, quote, frames, peakOpenOffers };
};

export const runSwapRuntimeBenchmark = async (cli: Cli): Promise<RuntimeSwapBenchmarkResult> => {
  if (cli.txsPerFrame > 5) throw new Error(`SWAP_RUNTIME_BENCH_FRAME_TOO_LARGE:${cli.txsPerFrame}:5`);
  if (![cli.txsPerFrame, cli.swaps, cli.minTps].every(n => Number.isSafeInteger(n) && n > 0) ||
      !Number.isSafeInteger(cli.warmup) || cli.warmup < 0) throw new Error('SWAP_RUNTIME_BENCH_ARGUMENT_INVALID');
  if (cli.warmup > 0) await runPass(cli.warmup, cli.txsPerFrame);
  const { elapsedMs, base, quote, frames, peakOpenOffers } = await runPass(cli.swaps, cli.txsPerFrame);
  const elapsedSeconds = Math.max(elapsedMs / 1000, 0.001);
  const tps = cli.swaps / elapsedSeconds;
  const output: RuntimeSwapBenchmarkResult = {
    benchmark: 'swap-account-runtime',
    sameSwaps: cli.swaps,
    elapsedMs: Number(elapsedMs.toFixed(3)),
    tps: Number(tps.toFixed(2)),
    minTps: cli.minTps,
    passed: tps >= cli.minTps,
    sameTps: Number(tps.toFixed(2)),
    sameOffdelta: base.offdelta.toString(),
    quoteOffdelta: quote.offdelta.toString(),
    scope: 'One local Account offer and fill per operation. Excludes matching, signatures, network and WAL.',
    peakOpenOffers,
    offerFrames: frames / 2,
    resolveFrames: frames / 2,
    txsPerFrame: cli.txsPerFrame,
    accountFrames: frames,
  };
  if (!output.passed) {
    throw new Error(`SWAP_RUNTIME_TPS_BELOW_TARGET:same=${tps.toFixed(2)}<${cli.minTps}`);
  }
  return output;
};

if (import.meta.main) {
  console.log(JSON.stringify(await runSwapRuntimeBenchmark(parseCli(globalThis.process.argv.slice(2))), null, 2));
}
