/**
 * K1 entitlement differential: what the TypeScript mirror says each side is
 * entitled to at dispute finalization equals what Depository pays out.
 *
 * TS side: `deriveDisputeTokenFinalization` (core/protocol/dispute/finalization.ts),
 * the canonical pure mirror of Depository._applyAccountDelta + _settleShortfall.
 * Chain side: the production processBatch path (helpers/entitlement-chain.ts) on
 * seeded single-token states (helpers/entitlement-cases.ts). Each account carries
 * up to MAX_DISPUTE_PROOF_TOKENS (128) independent token states in one proof; token
 * ids never repeat, so cases cannot interfere.
 *
 * Prior FIFO debt needs DepositoryDebtHarness (Depository + debt seeding only).
 * The mirror leaves FIFO routing to its caller; entitlement-cases.ts is that caller.
 *
 * Seed: XLN_ENTITLEMENT_SEED (hex) overrides the fixed default; it is logged.
 * Size: XLN_ENTITLEMENT_GROUPS (accounts of 128 states) overrides the default 24.
 */
import { expect } from 'chai';
import hre from 'hardhat';
import { UINT256_MAX } from '../../../core/protocol/boundary/integer-ranges.ts';
import { createEmptyAccountJClaimAccumulator } from '../../../core/account/j-claims/j-claim-accumulator';
import { deriveDisputeTokenFinalization } from '../../../core/protocol/dispute/finalization.ts';
import { lendingExitAmount } from '../../../core/protocol/dispute/lending-covenant.ts';
import { buildAccountProofBody } from '../../../core/protocol/dispute/proof-builder.ts';
import { buildDisputeArgumentsFromState } from '../../../core/protocol/dispute/arguments.ts';
import { PROOF_BODY_ABI } from '../../../core/protocol/dispute/proof-body.ts';
import { makeAccount } from '../../../core/__tests__/helpers/cross-j.ts';
import { beginAccountStateDraft, prepareAccountStateDraft } from '../../../core/account/state/account-state-draft.ts';
import { handleSwapOffer } from '../../../core/account/tx/handlers/swap/offer/index.ts';
import { handleSwapResolve } from '../../../core/account/tx/handlers/swap/resolve/index.ts';
import { buildSwapResolveDataFromOrderbookFill, deriveSwapOffdeltaChanges } from '../../../core/books/swap/swap-execution.ts';
import { hashHtlcSecret } from '../../../core/protocol/htlc/utils.ts';
import { createDefaultDelta } from '../../../core/account/state/delta.ts';
import { encodeInt512 } from '../../../core/protocol/crypto/abi-money.ts';
import {
  buildSingleSignerHanko,
  emptyBatch,
} from '../helpers/hanko.ts';
import { batchAddCounterDispute, initJBatch } from '../../../core/jurisdiction/machine/batch/index.ts';
import { hashDisputeProofHankoPayload } from '../../../core/hanko/onchain-domain.ts';
import type { AccountReplica, HtlcLock } from '../../../core/types/account.ts';
import {
  DELTA_REGIMES,
  boundaryStates,
  createRng,
  expectEntitlement,
  generateCase,
  type EntitlementCase,
  type EntitlementExpectation,
  type PriorKind,
  type Rng,
} from '../helpers/entitlement-cases.ts';
import {
  THIRD_CREDITOR,
  WATCH_SEED,
  createdDebtRows,
  deployStand,
  disputeAndFinalize,
  fundGroup,
  pairFor,
  readOutcome,
  submit,
  type ChainCase,
  type Outcome,
  type Pair,
  type Stand,
} from '../helpers/entitlement-chain.ts';

const { ethers, networkHelpers } = await hre.network.getOrCreate('hardhat');
const abi = ethers.AbiCoder.defaultAbiCoder();

const DEFAULT_SEED = 0x6b31_656e_7469_746cn; // "k1entitl"
const SEED = BigInt(process.env.XLN_ENTITLEMENT_SEED ?? DEFAULT_SEED);
const GROUP_SIZE = 128; // Account.MAX_DISPUTE_PROOF_TOKENS
// 24 accounts × 128 tokens = 3,072 on-chain states in ~25 s. A campaign of
// 79 groups (10,112 states) runs in ~75 s: XLN_ENTITLEMENT_GROUPS=79.
const PRODUCTION_GROUPS = Number(process.env.XLN_ENTITLEMENT_GROUPS ?? 24);
if (!Number.isSafeInteger(PRODUCTION_GROUPS) || PRODUCTION_GROUPS < 1) throw new Error(`ENTITLEMENT_GROUPS_INVALID:${PRODUCTION_GROUPS}`);
const DEEP_QUEUE_CASES = 40;

type Planned = ChainCase & Readonly<{ expected: EntitlementExpectation }>;
type Mismatch = Readonly<{ tokenId: number; state: EntitlementCase; expected: Outcome; actual: Outcome }>;

const expectedOutcome = (pair: Pair, item: Planned): Outcome => {
  const { mirror, debtorSide, sweep, newDebtIndex } = item.expected;
  const newDebt = debtorSide === 'left' ? mirror.newDebt.leftToRight : mirror.newDebt.rightToLeft;
  const creditor = debtorSide === 'left' ? pair.right.entityId : pair.left.entityId;
  const third = item.state.priorDebt?.creditor === 'third' && sweep !== null ? sweep.paid : 0n;
  return {
    leftReserve: mirror.after.reserves.left.toString(),
    rightReserve: mirror.after.reserves.right.toString(),
    leftDebtOutstanding: mirror.after.debtOutstanding.left.toString(),
    rightDebtOutstanding: mirror.after.debtOutstanding.right.toString(),
    collateral: mirror.after.collateral.toString(),
    ondelta: mirror.after.ondelta.toString(),
    newDebtRow: newDebt > 0n ? `${newDebtIndex}:${creditor}:${newDebt}` : 'none',
    thirdReserve: third.toString(),
  };
};

const runGroup = async (stand: Stand, group: number, firstTokenId: number, states: readonly EntitlementCase[]) => {
  const pair = pairFor(stand, group);
  const items = states.map((state, index): Planned => {
    const tokenId = firstTokenId + index;
    return { state, tokenId, expected: expectEntitlement(state, tokenId) };
  });
  await fundGroup(stand, pair, items);
  const receipt = await disputeAndFinalize(stand, pair, items);
  const debtRows = createdDebtRows(stand, receipt);
  const mismatches: Mismatch[] = [];
  for (const item of items) {
    const expected = expectedOutcome(pair, item);
    const actual = await readOutcome(stand, pair, item, debtRows);
    if (JSON.stringify(actual) !== JSON.stringify(expected)) mismatches.push({ tokenId: item.tokenId, state: item.state, expected, actual });
  }
  return { items, mismatches, gasUsed: receipt.gasUsed };
};

const bitSize = (state: EntitlementCase): number =>
  [state.collateral, state.ondelta, state.offdelta, state.leftReserve, state.rightReserve]
    .reduce((total, value) => total + (value < 0n ? -value : value).toString(2).length, 0);

const coverageKey = (item: Planned): string => {
  const { mirror, debtorSide, sweep } = item.expected;
  if (debtorSide === null) return item.state.regime;
  const shortfall = debtorSide === 'left' ? mirror.shortfall.leftToRight : mirror.shortfall.rightToLeft;
  const reserve = mirror.before.reserves[debtorSide];
  const debt = mirror.before.debtOutstanding[debtorSide];
  const free = reserve > debt ? reserve - debt : 0n;
  const kind = free === 0n ? 'reserve-zero' : free < shortfall ? 'reserve-partial' : free === shortfall ? 'reserve-exact' : 'reserve-full';
  // Reserve locked by unswept FIFO debt (O(1) _settleShortfall never sweeps prior queues).
  const lockedTail =
    (sweep !== null && sweep.reserve > 0n && sweep.outstanding > 0n) ||
    (sweep === null && reserve > 0n && debt > 0n)
      ? '/locked-tail'
      : '';
  return `${item.state.regime}/${kind}${lockedTail}`;
};

const runCampaign = async (label: string, stand: Stand, states: readonly EntitlementCase[]) => {
  const started = performance.now();
  const coverage = new Map<string, number>();
  const mismatches: Mismatch[] = [];
  const gas: bigint[] = [];
  for (let group = 0; group * GROUP_SIZE < states.length; group++) {
    const slice = states.slice(group * GROUP_SIZE, (group + 1) * GROUP_SIZE);
    const result = await runGroup(stand, group, 1 + group * GROUP_SIZE, slice);
    result.items.forEach(item => coverage.set(coverageKey(item), (coverage.get(coverageKey(item)) ?? 0) + 1));
    mismatches.push(...result.mismatches);
    gas.push(result.gasUsed);
  }
  const wallMs = Math.round(performance.now() - started);
  console.log(`[entitlement] ${label} seed=0x${SEED.toString(16)} cases=${states.length} mismatches=${mismatches.length} wallMs=${wallMs} maxFinalizeGas=${gas.reduce((a, b) => (a > b ? a : b), 0n)}`);
  console.log(`[entitlement] ${label} coverage ${JSON.stringify(Object.fromEntries([...coverage].sort()))}`);
  if (mismatches.length > 0) {
    const smallest = [...mismatches].sort((a, b) => bitSize(a.state) - bitSize(b.state))[0]!;
    console.log(`[entitlement] ${label} smallest counterexample ${JSON.stringify(smallest, (_, value) => typeof value === 'bigint' ? value.toString() : value)}`);
  }
  return { coverage, mismatches };
};

const seededStates = (rng: Rng, count: number, prior: PriorKind): EntitlementCase[] =>
  Array.from({ length: count }, (_, index) => generateCase(rng, DELTA_REGIMES[index % DELTA_REGIMES.length]!, prior));

/** 33 prior slots: Depository sweeps only DEBT_ENFORCEMENT_CHUNK (32) before the shortfall. */
const chunkBoundaryStates = (): EntitlementCase[] => [1000n, 325n].map(leftReserve => ({
  regime: 'left-debt', collateral: 100n, ondelta: 40n, offdelta: -90n,
  leftCreditLimit: 50n, rightCreditLimit: 0n, leftReserve, rightReserve: 7n,
  priorDebt: { side: 'left', creditor: 'third', amounts: Array.from({ length: 33 }, () => 10n) },
}));

const startAccountDispute = async (
  stand: Stand,
  pair: Pair,
  account: AccountReplica,
  args: ReturnType<typeof buildDisputeArgumentsFromState>,
) => {
  expect(args.warnings).to.deep.equal([]);
  const proof = buildAccountProofBody(account, stand.clauseEvaluatorAddress);
  const startHash = hashDisputeProofHankoPayload(stand.domain, pair.accountKey, 1n, false, proof.proofBodyHash, WATCH_SEED);
  const startReceipt = await submit(stand, pair.left, emptyBatch({
    disputeStarts: [{
      counterentity: pair.right.entityId,
      nonce: 1n,
      proposerIsLeft: false,
      proofbodyHash: proof.proofBodyHash,
      initialProofbody: proof.proofBodyStruct,
      watchSeed: WATCH_SEED,
      sig: buildSingleSignerHanko(pair.right.entityId, startHash, pair.right.privateKey),
      starterInitialArguments: args.leftArguments,
      starterCounterArguments: '0x',
      starterCounterProofCommitment: ethers.ZeroHash,
    }],
  }));

  const startBlock = await ethers.provider.getBlock(startReceipt.blockNumber);
  if (!startBlock) throw new Error(`Missing dispute start block ${startReceipt.blockNumber}`);
  const disputeStartMs = Number(startBlock.timestamp) * 1000;
  const timeout = (await stand.target._accounts(pair.accountKey)).disputeTimeout;
  const finalize = () => submit(stand, pair.right, emptyBatch({
    disputeFinalizations: [{
      counterentity: pair.left.entityId,
      initialNonce: 1n,
      finalNonce: 1n,
      proposerIsLeft: false,
      initialProofbodyHash: proof.proofBodyHash,
      finalProofbody: proof.proofBodyStruct,
      starterArguments: args.leftArguments,
      otherArguments: args.rightArguments,
      sig: '0x',
      startedByLeft: true,
      cooperative: false,
    }],
  }));
  return { disputeStartMs, timeout, finalize };
};

describe('Dispute entitlement: TS mirror == Depository finalization', () => {
  it('settles seeded single-token states exactly as deriveDisputeTokenFinalization', async function () {
    this.timeout(180_000);
    const stand = await deployStand(SEED, false);
    const fixed = boundaryStates();
    const states = [...fixed, ...seededStates(createRng(SEED), PRODUCTION_GROUPS * GROUP_SIZE - fixed.length, 'none')];
    const { coverage, mismatches } = await runCampaign('production', stand, states);
    for (const regime of ['left-debt', 'right-debt']) {
      for (const kind of ['reserve-zero', 'reserve-partial', 'reserve-exact', 'reserve-full']) {
        expect(coverage.get(`${regime}/${kind}`) ?? 0, `${regime}/${kind} coverage`).to.be.greaterThan(0);
      }
    }
    expect(states.some(state => state.collateral === 0n), 'collateral 0 coverage').to.equal(true);
    expect(states.some(state => state.collateral === UINT256_MAX), 'collateral max coverage').to.equal(true);
    expect(mismatches).to.deep.equal([]);
  });

  it('leaves prior FIFO debt unswept in O(1) _settleShortfall, then settles as the mirror says', async function () {
    this.timeout(120_000);
    const stand = await deployStand(SEED, true);
    const rng = createRng(SEED ^ 0xdeb7n);
    // Group 0: 128 shallow/wide queues. Group 1: queues longer than one FIFO chunk.
    const states = [
      ...chunkBoundaryStates(),
      ...seededStates(rng, (GROUP_SIZE - 2) / 2, 'shallow'),
      ...seededStates(rng, (GROUP_SIZE - 2) / 2, 'wide'),
      ...seededStates(rng, DEEP_QUEUE_CASES, 'deep'),
    ];
    const { coverage, mismatches } = await runCampaign('prior-debt', stand, states);
    const lockedTail = [...coverage].filter(([key]) => key.endsWith('/locked-tail')).reduce((total, [, count]) => total + count, 0);
    expect(lockedTail, 'reserve locked by an unswept FIFO tail').to.be.greaterThan(1);
    expect(mismatches).to.deep.equal([]);
  });

  it('settles combined HTLC + Swap (clamped want) + Pull + TermLoan buildAccountProofBody through Depository identically to TS', async function () {
    this.timeout(60_000);
    const stand = await deployStand(SEED ^ 0xa11ce5n, false);
    const pair = pairFor(stand, 0);
    const nowSec = await networkHelpers.time.latest();

    const baseToken1: EntitlementCase = {
      regime: 'left-debt', collateral: 100n, ondelta: 40n, offdelta: 10n,
      leftCreditLimit: 500n, rightCreditLimit: 500n, leftReserve: 50n, rightReserve: 500n, priorDebt: null,
    };
    const baseToken2: EntitlementCase = {
      regime: 'zero', collateral: 0n, ondelta: 0n, offdelta: 0n,
      leftCreditLimit: 500n, rightCreditLimit: 500n, leftReserve: 200n, rightReserve: 0n, priorDebt: null,
    };
    await fundGroup(stand, pair, [
      { tokenId: 1, state: baseToken1 },
      { tokenId: 2, state: baseToken2 },
    ]);

    const secret = ethers.encodeBytes32String('parity-multi-clause-secret');
    const hashlock = hashHtlcSecret(secret);
    const pullSecret = ethers.encodeBytes32String('parity-pull-full');
    const pullFullHash = ethers.keccak256(pullSecret);
    const covenantId = 'loan-0000000000000001';
    const covenant = {
      kind: 'loan' as const,
      tokenId: 1,
      creditorIsLeft: false,
      principal: 150n,
      interestBps: 1_000,
      openedAt: nowSec * 1000,
      accruedAt: nowSec * 1000,
      accruedInterest: 0n,
      interestRemainder: 0n,
      termMs: 86_400_000,
      lateMs: 3_600_000,
    };

    const htlc: HtlcLock = {
      lockId: hashlock,
      hashlock,
      timelock: BigInt(nowSec + 1200) * 1000n,
      revealBeforeHeight: 100,
      amount: 30n,
      tokenId: 1,
      senderIsLeft: true,
      createdHeight: 1,
      createdTimestamp: nowSec * 1000,
    };

    const account: AccountReplica = {
      state: {
        leftEntity: pair.left.entityId,
        rightEntity: pair.right.entityId,
        domain: {
          chainId: Number(stand.domain.chainId),
          depositoryAddress: stand.domain.depositoryAddress,
        },
        watchSeed: WATCH_SEED,
        deltas: new Map([
          [1, { ...createDefaultDelta(1), collateral: baseToken1.collateral, ondelta: baseToken1.ondelta, offdelta: baseToken1.offdelta }],
          [2, { ...createDefaultDelta(2), collateral: baseToken2.collateral, ondelta: baseToken2.ondelta, offdelta: baseToken2.offdelta }],
        ]),
        locks: new Map([[htlc.lockId, htlc]]),
        swapOffers: new Map([[
          'swap-parity-1',
          {
            offerId: 'swap-parity-1',
            giveTokenId: 2,
            giveAmount: 100n,
            wantTokenId: 1,
            wantAmount: 200n,
            makerIsLeft: false,
            createdHeight: 1,
            quantizedGive: 100n,
            quantizedWant: 200n,
          },
        ]]),
        pulls: new Map([[
          'pull-parity-1',
          {
            pullId: 'pull-parity-1',
            tokenId: 2,
            amount: 40n,
            claimedRatio: 65_535,
            deadline: BigInt(nowSec + 600),
            fullHash: pullFullHash,
            partialRoot: pullFullHash,
          },
        ]]),
        subcontracts: new Map([[covenantId, covenant]]),
        lendingIntents: new Map([[`disburse:${covenantId}`, 'disburse']]),
        requestedRebalance: new Map(),
        requestedRebalanceFeeState: new Map(),
        leftPendingJClaims: createEmptyAccountJClaimAccumulator(),
        rightPendingJClaims: createEmptyAccountJClaimAccumulator(),
        lastFinalizedJHeight: 0,
        disputeConfig: { leftResponseSeconds: 50, rightResponseSeconds: 50 },
        jNonce: 0,
      },
      status: 'active',
      mempool: [{
        type: 'swap_resolve',
        data: {
          offerId: 'swap-parity-1',
          fillRatio: 65_535,
          executionGiveAmount: 100n,
          executionWantAmount: 250n, // exceeds maxWant (200n) -> buildDisputeArgumentsFromState clamps to 200n
        },
      }],
      currentFrame: {
        height: 1,
        timestamp: nowSec * 1000,
        jHeight: 1,
        accountTxs: [],
        prevFrameHash: '',
        deltas: [],
        stateHash: '',
        byLeft: true,
      },
      currentHeight: 1,
      pendingSignatures: [],
      rollbackCount: 0,
      proofHeader: { fromEntity: pair.left.entityId, toEntity: pair.right.entityId, nextProofNonce: 2 },
      proofBody: { tokenIds: [], deltas: [] },
      pendingWithdrawals: new Map(),
      shadow: { rebalance: { policy: new Map(), submittedAtByToken: new Map() } },
    };

    await submit(stand, pair.right, emptyBatch({
      revealSecrets: [{ transformer: stand.clauseEvaluatorAddress, secret }],
    }));

    const args = buildDisputeArgumentsFromState(account, { secretsSide: 'right' }, [secret]);
    const { disputeStartMs, timeout, finalize } = await startAccountDispute(stand, pair, account, args);
    const pullDeadline = BigInt(nowSec + 600);
    const finalizeAt = (timeout > pullDeadline ? timeout : pullDeadline) + 1n;
    await networkHelpers.time.increaseTo(Number(finalizeAt));

    const finalizeReceipt = await finalize();

    const swapDiff = deriveSwapOffdeltaChanges(false, 100n, 200n);
    const loanExit = lendingExitAmount(covenant, disputeStartMs);
    const postOffdelta1 = baseToken1.offdelta - htlc.amount + swapDiff.want - loanExit;
    const postOffdelta2 = baseToken2.offdelta + swapDiff.give; // pull fullHash not revealed -> 0n
    const tsToken1 = deriveDisputeTokenFinalization({
      tokenId: 1,
      collateral: baseToken1.collateral,
      ondelta: baseToken1.ondelta,
      offdelta: postOffdelta1,
      leftReserve: baseToken1.leftReserve,
      rightReserve: baseToken1.rightReserve,
    });
    const tsToken2 = deriveDisputeTokenFinalization({
      tokenId: 2,
      collateral: baseToken2.collateral,
      ondelta: baseToken2.ondelta,
      offdelta: postOffdelta2,
      leftReserve: baseToken2.leftReserve,
      rightReserve: baseToken2.rightReserve,
    });

    const debtRows = createdDebtRows(stand, finalizeReceipt);
    const actual1 = await readOutcome(stand, pair, { tokenId: 1, state: baseToken1 }, debtRows);
    const actual2 = await readOutcome(stand, pair, { tokenId: 2, state: baseToken2 }, debtRows);
    expect(actual1).to.deep.equal({
      leftReserve: tsToken1.after.reserves.left.toString(),
      rightReserve: tsToken1.after.reserves.right.toString(),
      leftDebtOutstanding: tsToken1.after.debtOutstanding.left.toString(),
      rightDebtOutstanding: tsToken1.after.debtOutstanding.right.toString(),
      collateral: tsToken1.after.collateral.toString(),
      ondelta: tsToken1.after.ondelta.toString(),
      newDebtRow: tsToken1.newDebt.leftToRight > 0n ? `0:${pair.right.entityId}:${tsToken1.newDebt.leftToRight}` : 'none',
      thirdReserve: '0',
    });
    expect(actual2).to.deep.equal({
      leftReserve: tsToken2.after.reserves.left.toString(),
      rightReserve: tsToken2.after.reserves.right.toString(),
      leftDebtOutstanding: tsToken2.after.debtOutstanding.left.toString(),
      rightDebtOutstanding: tsToken2.after.debtOutstanding.right.toString(),
      collateral: tsToken2.after.collateral.toString(),
      ondelta: tsToken2.after.ondelta.toString(),
      newDebtRow: tsToken2.newDebt.rightToLeft > 0n ? `0:${pair.left.entityId}:${tsToken2.newDebt.rightToLeft}` : 'none',
      thirdReserve: '0',
    });
  });

  it('matches TS entitlement mirror across 20 seeded multi-token multi-clause states', async function () {
    this.timeout(120_000);
    const stand = await deployStand(SEED ^ 0xc1a05en, false);
    const rng = createRng(SEED ^ 0x5ea100n);

    for (let index = 0; index < 20; index++) {
      const pair = pairFor(stand, index);
      const nowSec = await networkHelpers.time.latest();
      const baseToken1: EntitlementCase = {
        regime: 'left-debt',
        collateral: 40n + rng.below(300n),
        ondelta: rng.below(40n),
        offdelta: BigInt(rng.below(120n)) - 60n,
        leftCreditLimit: 2_000n,
        rightCreditLimit: 2_000n,
        leftReserve: rng.below(400n),
        rightReserve: rng.below(400n),
        priorDebt: null,
      };
      const baseToken2: EntitlementCase = {
        regime: 'inside',
        collateral: 40n + rng.below(300n),
        ondelta: rng.below(40n),
        offdelta: BigInt(rng.below(120n)) - 60n,
        leftCreditLimit: 2_000n,
        rightCreditLimit: 2_000n,
        leftReserve: rng.below(400n),
        rightReserve: rng.below(400n),
        priorDebt: null,
      };
      await fundGroup(stand, pair, [
        { tokenId: 1, state: baseToken1 },
        { tokenId: 2, state: baseToken2 },
      ]);

      const secret = ethers.encodeBytes32String(`fuzz-secret-${index}`);
      const hashlock = hashHtlcSecret(secret);
      const revealHtlc = rng.chance(1, 2);
      const htlcSenderIsLeft = rng.chance(1, 2);
      const htlcAmount = 10n + rng.below(50n);

      const makerIsLeft = rng.chance(1, 2);
      const giveAmount = 60n + rng.below(80n);
      const wantAmount = 80n + rng.below(120n);
      const clampedWant = rng.chance(1, 2);
      const execWant = clampedWant ? wantAmount + 50n : wantAmount;

      const creditorIsLeft = rng.chance(1, 2);
      const pastTermDeadline = index % 2 === 1;
      const covenantId = `loan-00000000000000${String(index + 10)}`;
      const termMs = pastTermDeadline ? 30_000 : 120_000;
      const openedAt = pastTermDeadline ? (nowSec - 60) * 1000 : nowSec * 1000;
      const covenant = {
        kind: 'loan' as const,
        tokenId: 1,
        creditorIsLeft,
        principal: 40n + rng.below(160n),
        interestBps: 500 + Number(rng.below(2_000n)),
        openedAt,
        accruedAt: openedAt,
        accruedInterest: 0n,
        interestRemainder: 0n,
        termMs,
        lateMs: 10_000,
      };
      const htlc: HtlcLock = {
        lockId: hashlock,
        hashlock,
        timelock: BigInt(nowSec + 1200) * 1000n,
        revealBeforeHeight: 100,
        amount: htlcAmount,
        tokenId: 1,
        senderIsLeft: htlcSenderIsLeft,
        createdHeight: 1,
        createdTimestamp: nowSec * 1000,
      };

      const account: AccountReplica = {
        state: {
          leftEntity: pair.left.entityId,
          rightEntity: pair.right.entityId,
          domain: { chainId: Number(stand.domain.chainId), depositoryAddress: stand.domain.depositoryAddress },
          watchSeed: WATCH_SEED,
          deltas: new Map([
            [1, { ...createDefaultDelta(1), collateral: baseToken1.collateral, ondelta: baseToken1.ondelta, offdelta: baseToken1.offdelta }],
            [2, { ...createDefaultDelta(2), collateral: baseToken2.collateral, ondelta: baseToken2.ondelta, offdelta: baseToken2.offdelta }],
          ]),
          locks: new Map([[htlc.lockId, htlc]]),
          swapOffers: new Map([[
            `swap-${index}`,
            {
              offerId: `swap-${index}`,
              giveTokenId: 2,
              giveAmount,
              wantTokenId: 1,
              wantAmount,
              makerIsLeft,
              createdHeight: 1,
              quantizedGive: giveAmount,
              quantizedWant: wantAmount,
            },
          ]]),
          pulls: new Map(),
          subcontracts: new Map([[covenantId, covenant]]),
          lendingIntents: new Map([[`disburse:${covenantId}`, 'disburse']]),
          requestedRebalance: new Map(),
          requestedRebalanceFeeState: new Map(),
          leftPendingJClaims: createEmptyAccountJClaimAccumulator(),
          rightPendingJClaims: createEmptyAccountJClaimAccumulator(),
          lastFinalizedJHeight: 0,
          disputeConfig: { leftResponseSeconds: 50, rightResponseSeconds: 50 },
          jNonce: 0,
        },
        status: 'active',
        mempool: [{
          type: 'swap_resolve',
          data: {
            offerId: `swap-${index}`,
            fillRatio: 65_535,
            executionGiveAmount: giveAmount,
            executionWantAmount: execWant,
          },
        }],
        currentFrame: {
          height: 1,
          timestamp: nowSec * 1000,
          jHeight: 1,
          accountTxs: [],
          prevFrameHash: '',
          deltas: [],
          stateHash: '',
          byLeft: true,
        },
        currentHeight: 1,
        pendingSignatures: [],
        rollbackCount: 0,
        proofHeader: { fromEntity: pair.left.entityId, toEntity: pair.right.entityId, nextProofNonce: 2 },
        proofBody: { tokenIds: [], deltas: [] },
        pendingWithdrawals: new Map(),
        shadow: { rebalance: { policy: new Map(), submittedAtByToken: new Map() } },
      };

      const revealer = htlcSenderIsLeft ? pair.right : pair.left;
      const secretsSide = htlcSenderIsLeft ? 'right' : 'left';
      if (revealHtlc) {
        await submit(stand, revealer, emptyBatch({
          revealSecrets: [{ transformer: stand.clauseEvaluatorAddress, secret }],
        }));
      }

      const args = buildDisputeArgumentsFromState(account, { secretsSide }, revealHtlc ? [secret] : []);
      const { disputeStartMs, timeout, finalize } = await startAccountDispute(stand, pair, account, args);
      if (pastTermDeadline) {
        expect(disputeStartMs).to.be.greaterThan(covenant.openedAt + covenant.termMs + covenant.lateMs);
      } else {
        expect(disputeStartMs).to.be.lessThan(covenant.openedAt + covenant.termMs);
      }
      // An unrevealed payment holds the dispute open until its deadline has passed.
      const earliest = revealHtlc ? timeout : htlc.timelock / 1000n + 1n;
      const finalizeAt = index % 2 === 0 ? earliest : earliest + 1n;
      await networkHelpers.time.setNextBlockTimestamp(Number(finalizeAt));

      const finalizeReceipt = await finalize();
      const finalizeBlock = await ethers.provider.getBlock(finalizeReceipt.blockNumber);
      expect(Number(finalizeBlock!.timestamp)).to.equal(Number(finalizeAt));

      const htlcDelta = revealHtlc ? (htlcSenderIsLeft ? -htlcAmount : htlcAmount) : 0n;
      const swapDiff = deriveSwapOffdeltaChanges(makerIsLeft, giveAmount, wantAmount);
      const loanRaw = lendingExitAmount(covenant, disputeStartMs);
      const loanDelta = creditorIsLeft ? loanRaw : -loanRaw;
      const tsToken1 = deriveDisputeTokenFinalization({
        tokenId: 1,
        collateral: baseToken1.collateral,
        ondelta: baseToken1.ondelta,
        offdelta: baseToken1.offdelta + htlcDelta + swapDiff.want + loanDelta,
        leftReserve: baseToken1.leftReserve,
        rightReserve: baseToken1.rightReserve,
      });
      const tsToken2 = deriveDisputeTokenFinalization({
        tokenId: 2,
        collateral: baseToken2.collateral,
        ondelta: baseToken2.ondelta,
        offdelta: baseToken2.offdelta + swapDiff.give,
        leftReserve: baseToken2.leftReserve,
        rightReserve: baseToken2.rightReserve,
      });

      const debtRows = createdDebtRows(stand, finalizeReceipt);
      const actual1 = await readOutcome(stand, pair, { tokenId: 1, state: baseToken1 }, debtRows);
      const actual2 = await readOutcome(stand, pair, { tokenId: 2, state: baseToken2 }, debtRows);
      const row1 = tsToken1.newDebt.leftToRight > 0n
        ? `0:${pair.right.entityId}:${tsToken1.newDebt.leftToRight}`
        : tsToken1.newDebt.rightToLeft > 0n
          ? `0:${pair.left.entityId}:${tsToken1.newDebt.rightToLeft}`
          : 'none';
      const row2 = tsToken2.newDebt.leftToRight > 0n
        ? `0:${pair.right.entityId}:${tsToken2.newDebt.leftToRight}`
        : tsToken2.newDebt.rightToLeft > 0n
          ? `0:${pair.left.entityId}:${tsToken2.newDebt.rightToLeft}`
          : 'none';

      expect(actual1, `seed ${index} token1`).to.deep.equal({
        leftReserve: tsToken1.after.reserves.left.toString(),
        rightReserve: tsToken1.after.reserves.right.toString(),
        leftDebtOutstanding: tsToken1.after.debtOutstanding.left.toString(),
        rightDebtOutstanding: tsToken1.after.debtOutstanding.right.toString(),
        collateral: tsToken1.after.collateral.toString(),
        ondelta: tsToken1.after.ondelta.toString(),
        newDebtRow: row1,
        thirdReserve: '0',
      });
      expect(actual2, `seed ${index} token2`).to.deep.equal({
        leftReserve: tsToken2.after.reserves.left.toString(),
        rightReserve: tsToken2.after.reserves.right.toString(),
        leftDebtOutstanding: tsToken2.after.debtOutstanding.left.toString(),
        rightDebtOutstanding: tsToken2.after.debtOutstanding.right.toString(),
        collateral: tsToken2.after.collateral.toString(),
        ondelta: tsToken2.after.ondelta.toString(),
        newDebtRow: row2,
        thirdReserve: '0',
      });
    }
  });

  for (const askIsLeft of [true, false]) {
    it(`settles mixed swap slots and both debt rows with a ${askIsLeft ? 'LEFT' : 'RIGHT'} partial ask`, async () => {
      const stand = await deployStand(SEED ^ 0x5a9n, false);
      const pair = pairFor(stand, Number(askIsLeft));
      const state: EntitlementCase = {
        regime: 'inside', collateral: 100_000n, ondelta: 50_000n, offdelta: 0n,
        leftCreditLimit: 1_000_000n, rightCreditLimit: 1_000_000n,
        leftReserve: 10_000n, rightReserve: 10_000n, priorDebt: null,
      };
      const items = [1, 2].map(tokenId => ({ tokenId, state }));
      await fundGroup(stand, pair, items);
      const owner = beginAccountStateDraft(makeAccount(pair.left.entityId, pair.right.entityId, {
        chainId: Number(stand.domain.chainId), depositoryAddress: stand.domain.depositoryAddress,
      }));
      const { draft } = owner;
      draft.state.watchSeed = WATCH_SEED;
      draft.state.disputeConfig = { leftResponseSeconds: 50, rightResponseSeconds: 50 };
      for (const { tokenId } of items) {
        draft.state.deltas.put(tokenId, {
          ...createDefaultDelta(tokenId, { left: state.leftCreditLimit, right: state.rightCreditLimit }),
          collateral: state.collateral, ondelta: state.ondelta, offdelta: state.offdelta,
        });
      }

      // Insert out of proof order. Slot a gets no evidence. Slot b consumes the
      // opposite side's argument list. Slots c and d have the same wire ratio.
      const ask = { giveTokenId: 2, giveAmount: 100_000n, wantTokenId: 1, wantAmount: 200_000n };
      const bid = { giveTokenId: 1, giveAmount: 200_000n, wantTokenId: 2, wantAmount: 100_000n };
      const orders = [
        { ...ask, offerId: 'd-fok', timeInForce: 2 },
        { ...ask, offerId: 'c-gtc', timeInForce: 0 },
        { ...bid, offerId: 'b-bid', timeInForce: 2 },
        { ...ask, offerId: 'a-idle', timeInForce: 0, giveAmount: 10_000n, wantAmount: 20_000n },
      ] as const;
      for (const order of orders) {
        const data = { ...order, giveTokenDecimals: 6, wantTokenDecimals: 6, maxFee: 0n, minNetReceive: order.wantAmount };
        const byLeft = order.giveTokenId === 2 ? askIsLeft : !askIsLeft;
        const admission = await handleSwapOffer(draft, { type: 'swap_offer', data }, byLeft, 1);
        if (!admission.ok) throw new Error(admission.rejection.message);
      }
      const { account } = prepareAccountStateDraft(owner, draft);
      const resolved = beginAccountStateDraft(account).draft;
      const left: AccountReplica = { ...account, mempool: [] };
      const right: AccountReplica = { ...account, mempool: [] };
      for (const [offerId, base, quote] of [
        ['d-fok', 99_999n, 200_000n],
        ['b-bid', 100_000n, 180_000n],
        ['c-gtc', 99_999n, 199_998n],
      ] as const) {
        const offer = account.state.swapOffers.get(offerId);
        if (!offer) throw new Error(`Missing admitted offer ${offerId}`);
        const fill = buildSwapResolveDataFromOrderbookFill(offer, base, quote, false);
        if (offer.giveTokenId === 2) expect(fill.fillRatio).to.equal(65_535);
        const tx = { type: 'swap_resolve' as const, data: { offerId, ...fill } };
        (offer.makerIsLeft ? right : left).mempool.push(tx);
        const result = await handleSwapResolve(resolved, tx, !offer.makerIsLeft, 2);
        expect(result.ok, offerId).to.equal(offerId !== 'd-fok');
        if (!result.ok) expect(result.rejection.message).to.contain('FOK');
      }
      expect(resolved.state.swapOffers.get('c-gtc')?.giveAmount).to.equal(1n);
      expect(resolved.state.swapOffers.get('d-fok')?.giveAmount).to.equal(100_000n);
      expect(resolved.state.swapOffers.has('b-bid')).to.equal(false);

      // Sign the pre-resolution state. Solidity must consume only the valid
      // exact fills and produce the payouts and debts from the TS transitions.
      const starter = buildDisputeArgumentsFromState(left, { secretsSide: 'none' }, []);
      const responder = buildDisputeArgumentsFromState(right, { secretsSide: 'none' }, []);
      expect(starter.rightArguments).to.equal('0x');
      expect(responder.leftArguments).to.equal('0x');
      const args = {
        leftArguments: starter.leftArguments,
        rightArguments: responder.rightArguments,
        warnings: [...starter.warnings, ...responder.warnings],
      };
      const { timeout, finalize } = await startAccountDispute(stand, pair, account, args);
      await networkHelpers.time.setNextBlockTimestamp(Number(timeout));
      const debtRows = createdDebtRows(stand, await finalize());
      expect(debtRows.size).to.equal(2);
      const [seller, buyer] = askIsLeft ? [pair.left, pair.right] : [pair.right, pair.left];
      // Each debtor covers 50,000 from collateral and 10,000 from reserves.
      expect(debtRows.get(1n)).to.equal(`0:${seller.entityId}:319998`);
      expect(debtRows.get(2n)).to.equal(`0:${buyer.entityId}:139999`);
      for (const item of items) {
        const delta = resolved.state.deltas.get(item.tokenId);
        if (!delta) throw new Error(`Missing settled token ${item.tokenId}`);
        const expected = expectEntitlement({ ...state, offdelta: delta.offdelta }, item.tokenId);
        expect(await readOutcome(stand, pair, item, debtRows), `token ${item.tokenId}`)
          .to.deep.equal(expectedOutcome(pair, { ...item, expected }));
      }
    });
  }

  it('matches sparse FIFO debt sweep with non-head forgiveDebt holes across the 32-slot chunk boundary', async function () {
    this.timeout(60_000);
    const stand = await deployStand(SEED ^ 0xf04917en, true);
    const pair = pairFor(stand, 1);
    const tokenId = 1;
    const rawAmounts = Array.from({ length: 34 }, () => 10n);
    const holeIndices = [1, 2, 5, 10];
    const baseState: EntitlementCase = {
      regime: 'left-debt', collateral: 100n, ondelta: 40n, offdelta: -90n,
      leftCreditLimit: 50n, rightCreditLimit: 0n, leftReserve: 400n, rightReserve: 0n,
      priorDebt: null,
    };
    await fundGroup(stand, pair, [{ tokenId, state: baseState }]);
    for (let index = 0; index < rawAmounts.length; index++) {
      await stand.harness!.harnessAddDebt(pair.left.entityId, tokenId, THIRD_CREDITOR, rawAmounts[index]!);
    }
    const forged = new Set(holeIndices);
    for (const holeIndex of holeIndices) {
      await stand.harness!.harnessForgiveDebt(pair.left.entityId, THIRD_CREDITOR, tokenId, holeIndex, holeIndex + 1);
    }

    // Court.enforceDebts advances steps before checking if amount == 0,
    // so only 32 raw slots (including holes) are visited in one chunk.
    const liveAmounts = rawAmounts.map((amount, index) => (forged.has(index) ? 0n : amount));
    let reserveLeft = baseState.leftReserve;
    let paidThird = 0n;
    for (let cursor = 0; cursor < Math.min(32, liveAmounts.length); cursor++) {
      const due = liveAmounts[cursor]!;
      if (due === 0n) continue;
      const pay = due < reserveLeft ? due : reserveLeft;
      reserveLeft -= pay;
      paidThird += pay;
      liveAmounts[cursor] = due - pay;
      if (pay < due) break;
    }
    const remainingDebt = liveAmounts.reduce((total, amount) => total + amount, 0n);
    const mirror = deriveDisputeTokenFinalization({
      tokenId,
      collateral: baseState.collateral,
      ondelta: baseState.ondelta,
      offdelta: baseState.offdelta,
      leftReserve: reserveLeft,
      rightReserve: baseState.rightReserve,
      existingDebtOutstanding: { left: remainingDebt, right: 0n },
    });

    // Explicitly call enforceDebts(32) before finalizing: O(1) _settleShortfall
    // never sweeps prior FIFO debts, so slots 32..33 remain unswept.
    await stand.target.enforceDebts(pair.left.entityId, tokenId, 32);
    const receipt = await disputeAndFinalize(stand, pair, [{ tokenId, state: baseState }]);
    const debtRows = createdDebtRows(stand, receipt);
    const actual = await readOutcome(stand, pair, { tokenId, state: baseState }, debtRows);
    expect(actual).to.deep.equal({
      leftReserve: mirror.after.reserves.left.toString(),
      rightReserve: mirror.after.reserves.right.toString(),
      leftDebtOutstanding: mirror.after.debtOutstanding.left.toString(),
      rightDebtOutstanding: mirror.after.debtOutstanding.right.toString(),
      collateral: mirror.after.collateral.toString(),
      ondelta: mirror.after.ondelta.toString(),
      newDebtRow: mirror.newDebt.leftToRight > 0n ? `34:${pair.right.entityId}:${mirror.newDebt.leftToRight}` : 'none',
      thirdReserve: '0',
    });
    expect((await stand.target._reserves(THIRD_CREDITOR, tokenId)).toString()).to.equal(paidThird.toString());
  });

  it('selects equal-nonce LEFT counter-dispute over RIGHT starter proof',
    () => finalizeSelectedCounter(1, 60n)).timeout(60_000);

  it('selects the same counter-proof in TS and EVM after nonce advances, LEFT ties and replay',
    () => finalizeSelectedCounter(2, 35n)).timeout(60_000);

  async function finalizeSelectedCounter(finalNonce: 1 | 2, finalOffdelta: bigint): Promise<void> {
    const stand = await deployStand(SEED ^ 0x1ef7n, false);
    const pair = pairFor(stand, 2);
    const state: EntitlementCase = {
      regime: 'inside', collateral: 100n, ondelta: 20n, offdelta: finalOffdelta,
      leftCreditLimit: 0n, rightCreditLimit: 0n, leftReserve: 0n, rightReserve: 0n, priorDebt: null,
    };
    await fundGroup(stand, pair, [{ tokenId: 1, state }]);

    const rightProof = {
      watchSeed: WATCH_SEED,
      leftResponseSeconds: 50,
      rightResponseSeconds: 50,
      offdeltas: [encodeInt512(-10n)],
      tokenIds: [1n],
      transformers: [],
    };
    const leftProof = { ...rightProof, offdeltas: [encodeInt512(60n)] };
    const finalProof = { ...leftProof, offdeltas: [encodeInt512(finalOffdelta)] };
    const hashBody = (body: typeof rightProof) => ethers.keccak256(abi.encode([PROOF_BODY_ABI], [body]));
    const rightProofHash = hashBody(rightProof);
    const finalProofHash = hashBody(finalProof);
    const rightStartDigest = hashDisputeProofHankoPayload(stand.domain, pair.accountKey, 1n, false, rightProofHash, WATCH_SEED);

    await submit(stand, pair.right, emptyBatch({
      disputeStarts: [{
        counterentity: pair.left.entityId,
        nonce: 1n,
        proposerIsLeft: false,
        proofbodyHash: rightProofHash,
        initialProofbody: rightProof,
        watchSeed: WATCH_SEED,
        sig: buildSingleSignerHanko(pair.left.entityId, rightStartDigest, pair.left.privateKey),
        starterInitialArguments: abi.encode(['bytes[]'], [[]]),
        starterCounterArguments: '0x',
        starterCounterProofCommitment: ethers.ZeroHash,
      }],
    }));
    const batch = initJBatch();
    const eventTopic = stand.target.interface.getEvent('CounterDisputeRegistered')!.topicHash;
    const sequence = [
      [1, true, leftProof, true],    // LEFT wins the initial tie.
      [2, false, rightProof, true],  // A higher nonce wins from either side.
      [2, true, finalProof, true],   // A different LEFT body wins the new tie.
      [2, true, finalProof, false],  // Exact replay preserves the selection.
    ] as const;
    const steps = sequence.filter(([nonce]) => nonce <= finalNonce).map(([nonce, proposerIsLeft, body, emitted]) => {
      const bodyHash = hashBody(body);
      const digest = hashDisputeProofHankoPayload(stand.domain, pair.accountKey, BigInt(nonce), proposerIsLeft, bodyHash, WATCH_SEED);
      const counter = {
        counterentity: pair.right.entityId, initialNonce: 1, initialProofbodyHash: rightProofHash,
        counterNonce: nonce, proposerIsLeft, counterProofbody: body,
        sig: buildSingleSignerHanko(pair.right.entityId, digest, pair.right.privateKey),
      };
      return { counter, bodyHash, emitted };
    });
    const assertSelection = async (nonce: number, proposerIsLeft: boolean, bodyHash: string) => {
      const expected = [BigInt(nonce), proposerIsLeft, bodyHash];
      expect(batch.batch.counterDisputes).to.have.length(1);
      const queued = batch.batch.counterDisputes[0]!;
      const queuedHash = ethers.keccak256(abi.encode([PROOF_BODY_ABI], [queued.counterProofbody]));
      expect([BigInt(queued.counterNonce), queued.proposerIsLeft, queuedHash]).to.deep.equal(expected);
      const chain = await stand.target._accounts(pair.accountKey);
      expect([chain.disputeCounterNonce, chain.disputeCounterProposerIsLeft, chain.disputeCounterProofbodyHash]).to.deep.equal(expected);
    };
    for (const { counter, bodyHash, emitted } of steps) {
      batchAddCounterDispute(batch, counter);
      const receipt = await submit(stand, pair.left, emptyBatch({ counterDisputes: [counter] }));
      await assertSelection(counter.counterNonce, counter.proposerIsLeft, bodyHash);
      expect(receipt.logs.filter(log => log.topics[0] === eventTopic)).to.have.length(emitted ? 1 : 0);
    }

    if (finalNonce === 2) {
      // Re-submit the original signed counter through an actor copy; the rejected outer batch consumes no entity nonce.
      const stale = steps[0]!.counter;
      expect(() => batchAddCounterDispute(batch, stale)).to.throw('J_COUNTER_DISPUTE_NONCE_REGRESSION');
      await expect(submit(stand, { ...pair.left }, emptyBatch({ counterDisputes: [stale] })))
        .to.be.revertedWithCustomError(stand.target, 'E2');
      await assertSelection(2, true, finalProofHash);
    }

    const timeout = (await stand.target._accounts(pair.accountKey)).disputeTimeout;
    await networkHelpers.time.increaseTo(Number(timeout + 1n));

    const finalizeReceipt = await submit(stand, pair.left, emptyBatch({
      disputeFinalizations: [{
        counterentity: pair.right.entityId,
        initialNonce: 1n,
        finalNonce: BigInt(finalNonce),
        proposerIsLeft: true,
        initialProofbodyHash: rightProofHash,
        finalProofbody: finalProof,
        starterArguments: '0x',
        otherArguments: abi.encode(['bytes[]'], [[]]),
        sig: '0x',
        startedByLeft: false,
        cooperative: false,
      }],
    }));
    const events = finalizeReceipt.logs.map(log => stand.target.interface.parseLog(log))
      .filter(event => event?.name === 'DisputeFinalized');
    expect(events).to.have.length(1);
    const finalized = events[0]!.args;
    expect([finalized.nonce, finalized.finalization.finalNonce, finalized.finalization.proposerIsLeft, finalized.finalProofbodyHash])
      .to.deep.equal([1n, BigInt(finalNonce), true, finalProofHash]);
    const mirror = deriveDisputeTokenFinalization({
      tokenId: 1,
      collateral: state.collateral,
      ondelta: state.ondelta,
      offdelta: state.offdelta,
      leftReserve: state.leftReserve,
      rightReserve: state.rightReserve,
    });
    const actual = await readOutcome(stand, pair, { tokenId: 1, state }, createdDebtRows(stand, finalizeReceipt));
    expect([actual.leftReserve, actual.rightReserve]).to.deep.equal(finalNonce === 1 ? ['80', '20'] : ['55', '45']);
    expect(actual).to.deep.equal({
      leftReserve: mirror.after.reserves.left.toString(),
      rightReserve: mirror.after.reserves.right.toString(),
      leftDebtOutstanding: mirror.after.debtOutstanding.left.toString(),
      rightDebtOutstanding: mirror.after.debtOutstanding.right.toString(),
      collateral: mirror.after.collateral.toString(),
      ondelta: mirror.after.ondelta.toString(),
      newDebtRow: 'none',
      thirdReserve: '0',
    });
  }
});
