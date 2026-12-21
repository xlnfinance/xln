import { encodeInt768, decodeInt768, encodeSignedAmount } from '../../../core/protocol/crypto/abi-money.ts';
import { expect } from "chai";
import hre from "hardhat";
import type { ClauseEvaluator } from "../../typechain-types/index.js";
import { buildAccountProofBody } from "../../../core/protocol/dispute/proof-builder.ts";
import { deriveDisputeTokenFinalization } from "../../../core/protocol/dispute/finalization.ts";
import { lendingExitAmount, settleLendingPayment } from "../../../core/protocol/dispute/lending-covenant.ts";
import { createEmptyAccountJClaimAccumulator } from "../../../core/account/j-claims/j-claim-accumulator";
import { isHtlcDeadlineExpired } from "../../../core/account/htlc-deadline.ts";
import { isHtlcSecretEnforcementWindowClosed } from "../../../core/account/consensus/dispute/deadline-policy.ts";
import { handleHtlcResolve } from "../../../core/account/tx/handlers/htlc/resolve.ts";
import { applySwapResolveFinancials } from "../../../core/account/tx/handlers/swap/resolve/settlement.ts";
import { beginAccountStateDraft } from "../../../core/account/state/account-state-draft.ts";
import { createDefaultDelta } from "../../../core/account/state/delta.ts";
import { PersistentAccountStateMap } from "../../../core/account/state/persistent-state-map.ts";
import { hashHtlcSecret } from "../../../core/protocol/htlc/utils.ts";
import { buildPositionalSwapFillBuckets } from "../../../core/protocol/transform/transformer-ordering";
import { handleSwapResolve } from "../../../core/account/tx/handlers/swap/resolve/index.ts";
import { asOfferId } from "../../../core/books/swap/swap-keys.ts";
import { deriveSide } from "../../../core/books/swap/types.ts";
import { deriveSwapOffdeltaChanges } from "../../../core/books/swap/swap-execution.ts";
import type { AccountReplica, HtlcLock, SwapOffer } from "../../../core/types/account.ts";

const { ethers, networkHelpers } = await hre.network.getOrCreate("hardhat");
const { loadFixture, time } = networkHelpers;
const MAX_FILL_RATIO = 65535n;
const TEST_WATCH_SEED = `0x${"11".repeat(32)}`;
const LEFT_ENTITY = `0x${"0a".repeat(32)}`;
const RIGHT_ENTITY = `0x${"0b".repeat(32)}`;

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

function makeProofAccountReplica(swaps: Array<[string, SwapOffer]>): AccountReplica {
  return {
    state: {
      leftEntity: "left",
      rightEntity: "right",
      domain: {
        chainId: 31_337,
        depositoryAddress: "0x1111111111111111111111111111111111111111",
      },
      watchSeed: TEST_WATCH_SEED,
      deltas: new Map([
        [1, { tokenId: 1, collateral: 0n, ondelta: 0n, offdelta: 111n, leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n }],
        [2, { tokenId: 2, collateral: 0n, ondelta: 0n, offdelta: -222n, leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n }],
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
    status: "active",
    mempool: [],
    currentFrame: {
      height: 0,
      timestamp: 0,
      jHeight: 0,
      accountTxs: [],
      prevFrameHash: "",
      deltas: [],
      stateHash: "",
      byLeft: true,
    },
    currentHeight: 0,
    pendingSignatures: [],
    rollbackCount: 0,
    proofHeader: { fromEntity: "left", toEntity: "right", nextProofNonce: 0 },
    proofBody: { tokenIds: [], deltas: [] },
    pendingWithdrawals: new Map(),
    shadow: { rebalance: { policy: new Map(), submittedAtByToken: new Map() } },
  };
}

type SwapFillInput = { give: bigint; want: bigint };

const ratioToSwapFill = (addAmount: bigint, subAmount: bigint, fillRatio: number): SwapFillInput => {
  const ratio = BigInt(fillRatio);
  const give = (addAmount * ratio) / MAX_FILL_RATIO;
  const want = give === 0n ? 0n : (subAmount * ratio + MAX_FILL_RATIO - 1n) / MAX_FILL_RATIO;
  return { give, want };
};

function encodeWrappedDisputeArguments(swapFills: readonly SwapFillInput[]): string {
  const inner = encodeTransformerArguments(swapFills);
  return ethers.AbiCoder.defaultAbiCoder().encode(["bytes[]"], [[inner]]);
}

// Cross-j pulls take no dispute arguments: their ratio comes from the
// Depository reveal registry, so the transformer argument tuple carries only
// same-jurisdiction swap fills and payment secrets.
function encodeTransformerArguments(swapFills: readonly SwapFillInput[], secrets: string[] = []): string {
  return ethers.AbiCoder.defaultAbiCoder().encode(
    ["tuple(tuple(uint256 give, uint256 want)[] swapFills, bytes32[] secrets)"],
    [{
      swapFills: swapFills.map((fill) => ({ give: fill.give, want: fill.want })),
      secrets,
    }],
  );
}

function secret(label: string): string {
  return ethers.keccak256(ethers.toUtf8Bytes(label));
}

function hashNode(node: string): string {
  return ethers.keccak256(node);
}

function hashSteps(node: string, steps: number): string {
  let current = node;
  for (let i = 0; i < steps; i++) current = hashNode(current);
  return current;
}

function nibbles(fillRatio: number): number[] {
  return [
    (fillRatio >> 12) & 0x0f,
    (fillRatio >> 8) & 0x0f,
    (fillRatio >> 4) & 0x0f,
    fillRatio & 0x0f,
  ];
}

function buildPullProof(label: string, fillRatio: number) {
  const fullSecret = secret(`${label}:full`);
  const bases = [0, 1, 2, 3].map((index) => secret(`${label}:n${index}`));
  const roots = bases.map((base) => hashSteps(base, 15));
  const reveals = nibbles(fillRatio).map((digit, index) => hashSteps(bases[index], 15 - digit));
  return {
    fullSecret,
    fullHash: hashNode(fullSecret),
    partialRoot: ethers.keccak256(ethers.solidityPacked(["bytes32", "bytes32", "bytes32", "bytes32"], roots)),
    reveals,
  };
}

function unwrapWrappedDisputeArguments(wrapped: string): string {
  const decoded = ethers.AbiCoder.defaultAbiCoder().decode(["bytes[]"], wrapped)[0] as string[];
  return decoded[0] || "0x";
}

function applyExpectedSwapBatch(
  initialDeltas: bigint[],
  swaps: Array<{ ownerIsLeft?: boolean; flags?: number; addDeltaIndex: number; addAmount: bigint; subDeltaIndex: number; subAmount: bigint }>,
  leftSwapFills: readonly SwapFillInput[],
  rightSwapFills: readonly SwapFillInput[],
): bigint[] {
  const deltas = [...initialDeltas];
  let leftIndex = 0;
  let rightIndex = 0;
  for (const swap of swaps) {
    const ownerIsLeft = swap.flags !== undefined ? (swap.flags & 1) !== 0 : Boolean(swap.ownerIsLeft);
    const fill = (ownerIsLeft ? rightSwapFills[rightIndex++] : leftSwapFills[leftIndex++]) ?? { give: 0n, want: 0n };
    const change = deriveSwapOffdeltaChanges(
      ownerIsLeft,
      fill.give,
      fill.want,
    );
    deltas[swap.addDeltaIndex] += change.give;
    deltas[swap.subDeltaIndex] += change.want;
  }
  return deltas;
}

describe("ClauseEvaluator", function () {
  async function deployFixture() {
    const factory = await ethers.getContractFactory("ClauseEvaluator");
    const transformer = await factory.deploy();
    await transformer.waitForDeployment();
    const registryFactory = await ethers.getContractFactory("MockRevealRegistry");
    const registry = await registryFactory.deploy();
    await registry.waitForDeployment();
    return { transformer: transformer as ClauseEvaluator, registry };
  }

  // Payments and pulls read the reveal registry at msg.sender. A direct call
  // has none, so payments and pulls fail loud there.
  async function applyWithoutRegistry(
    transformer: ClauseEvaluator,
    deltas: Array<bigint | number>,
    encodedBatch: string,
    leftArguments: string,
    rightArguments: string,
    leftArgumentsTimestamp?: number,
    rightArgumentsTimestamp?: number,
    tokenIds: Array<bigint | number> = deltas.map((_, index) => index + 1),
  ) {
    const currentTimestamp = await time.latest();
    const disputeStartTimestamp = Math.max(1, currentTimestamp - 3);
    const disputeTimeout = disputeStartTimestamp + 2;
    return (await transformer.applyBatch.staticCall(
      deltas.map(value => encodeInt768(BigInt(value))),
      tokenIds,
      encodedBatch,
      leftArguments,
      rightArguments,
      leftArgumentsTimestamp ?? currentTimestamp,
      rightArgumentsTimestamp ?? currentTimestamp,
      LEFT_ENTITY,
      RIGHT_ENTITY,
      disputeStartTimestamp,
      disputeTimeout,
      1,
      1,
    )).map(decodeInt768);
  }

  // Applies through a fresh registry that holds no on-chain reveals.
  async function applyCanonical(
    transformer: ClauseEvaluator,
    deltas: Array<bigint | number>,
    encodedBatch: string,
    leftArguments: string,
    rightArguments: string,
    leftArgumentsTimestamp?: number,
    rightArgumentsTimestamp?: number,
    tokenIds: Array<bigint | number> = deltas.map((_, index) => index + 1),
  ) {
    const registry = await (await ethers.getContractFactory("MockRevealRegistry")).deploy();
    await registry.waitForDeployment();
    const currentTimestamp = await time.latest();
    const disputeStartTimestamp = Math.max(1, currentTimestamp - 3);
    return (await registry.applyBatchViaRegistry.staticCall(
      await transformer.getAddress(),
      deltas.map(value => encodeInt768(BigInt(value))),
      tokenIds,
      encodedBatch,
      leftArguments,
      rightArguments,
      leftArgumentsTimestamp ?? currentTimestamp,
      rightArgumentsTimestamp ?? currentTimestamp,
      LEFT_ENTITY,
      RIGHT_ENTITY,
      disputeStartTimestamp,
      disputeStartTimestamp + 2,
      1,
      1,
    )).map(decodeInt768);
  }

  async function applyViaRegistry(
    registry: Awaited<ReturnType<typeof deployFixture>>["registry"],
    transformer: ClauseEvaluator,
    deltas: Array<bigint | number>,
    encodedBatch: string,
    leftArguments: string,
    rightArguments: string,
    tokenIds: Array<bigint | number> = deltas.map((_, index) => index + 1),
    disputeClock?: {
      startTs: number;
      timeoutTs: number;
      leftResponseSeconds?: number;
      rightResponseSeconds?: number;
    },
  ) {
    const currentTimestamp = await time.latest();
    // Default: dispute already past full T (seconds) so pull settlement can run.
    const startTs = disputeClock?.startTs ?? Math.max(1, currentTimestamp - 200);
    const timeoutTs = disputeClock?.timeoutTs ?? currentTimestamp - 1;
    const totalWindow = timeoutTs - startTs;
    const leftResponseSeconds = disputeClock?.leftResponseSeconds ?? Math.floor(totalWindow / 2);
    const rightResponseSeconds = disputeClock?.rightResponseSeconds ?? totalWindow - leftResponseSeconds;
    return (await registry.applyBatchViaRegistry.staticCall(
      await transformer.getAddress(),
      deltas.map(value => encodeInt768(BigInt(value))),
      tokenIds,
      encodedBatch,
      leftArguments,
      rightArguments,
      currentTimestamp,
      currentTimestamp,
      LEFT_ENTITY,
      RIGHT_ENTITY,
      startTs,
      timeoutTs,
      leftResponseSeconds,
      rightResponseSeconds,
    )).map(decodeInt768);
  }

  it("decodes swap fill ratios from uint16 calldata arguments", async function () {
    const { transformer } = await loadFixture(deployFixture);

    const batch = {
      payment: [],
      swap: [
        {
          flags: 1,
          addDeltaIndex: 0,
          addAmount: 1_000,
          subDeltaIndex: 1,
          subAmount: 2_000,
        },
      ],
      loans: [], pull: [],
    };
    const encodedBatch = await transformer.encodeBatch(batch);
    const rightArguments = encodeTransformerArguments([ratioToSwapFill(1_000n, 2_000n, 32767)]);

    const result = await applyCanonical(transformer, [0, 0], encodedBatch, "0x", rightArguments);

    expect(result[0]).to.equal(-499);
    expect(result[1]).to.equal(1000);
  });

  it("enforces Fill-or-Kill swaps strictly along giveIsBase (partial becomes 0, price-improved bid FOK fills)", async function () {
    const { transformer } = await loadFixture(deployFixture);
    // Ask (giveIsBase = true => flags: 1 | 2 | 4 = 7): partial give rejected to 0%, exact give fills.
    const askBatch = await transformer.encodeBatch({
      payment: [],
      swap: [
        {
          flags: 7,
          addDeltaIndex: 0,
          addAmount: 1_000,
          subDeltaIndex: 1,
          subAmount: 2_000,
        },
      ],
      loans: [],
      pull: [],
    });
    const askPartial = await applyCanonical(
      transformer, [0, 0], askBatch, "0x", encodeTransformerArguments([{ give: 500n, want: 1_000n }]),
    );
    expect(askPartial[0]).to.equal(0);
    expect(askPartial[1]).to.equal(0);

    const askFull = await applyCanonical(
      transformer, [0, 0], askBatch, "0x", encodeTransformerArguments([{ give: 1_000n, want: 2_000n }]),
    );
    expect(askFull[0]).to.equal(-1_000);
    expect(askFull[1]).to.equal(2_000);

    // Bid (!giveIsBase => flags: 1 | 2 = 3): price-improved full base fill (want == subAmount, give < addAmount) fills!
    const bidBatch = await transformer.encodeBatch({
      payment: [],
      swap: [
        {
          flags: 3,
          addDeltaIndex: 0,
          addAmount: 2_000,
          subDeltaIndex: 1,
          subAmount: 1_000,
        },
      ],
      loans: [],
      pull: [],
    });
    const bidImproved = await applyCanonical(
      transformer, [0, 0], bidBatch, "0x", encodeTransformerArguments([{ give: 1_500n, want: 1_000n }]),
    );
    expect(bidImproved[0]).to.equal(-1_500);
    expect(bidImproved[1]).to.equal(1_000);
  });

  it("treats malformed adversarial argument blobs as empty evidence", async function () {
    const { transformer } = await loadFixture(deployFixture);

    const batch = {
      payment: [],
      swap: [
        {
          flags: 1,
          addDeltaIndex: 0,
          addAmount: 1_000,
          subDeltaIndex: 1,
          subAmount: 2_000,
        },
      ],
      loans: [], pull: [],
    };
    const encodedBatch = await transformer.encodeBatch(batch);

    const result = await applyCanonical(transformer, [0, 0], encodedBatch, "0x", "0x1234");

    expect(result[0]).to.equal(0);
    expect(result[1]).to.equal(0);
  });

  it("requires token IDs to stay aligned one-to-one with deltas", async function () {
    const { transformer } = await loadFixture(deployFixture);
    const encodedBatch = await transformer.encodeBatch({ payment: [], swap: [], loans: [], pull: [] });
    const timestamp = await time.latest();
    const disputeStartTimestamp = Math.max(1, timestamp - 2);

    await expect(
      transformer.applyBatch.staticCall(
        [encodeInt768(0n), encodeInt768(0n)],
        [1n],
        encodedBatch,
        "0x",
        "0x",
        timestamp,
        timestamp,
        LEFT_ENTITY,
        RIGHT_ENTITY,
        disputeStartTimestamp,
        disputeStartTimestamp + 2,
        1,
        1,
      ),
    ).to.be.revertedWithCustomError(transformer, "ContextLengthMismatch");
  });

  it("reverts on out-of-bounds swap delta indices", async function () {
    const { transformer } = await loadFixture(deployFixture);

    const batch = {
      payment: [],
      swap: [
        {
          flags: 1,
          addDeltaIndex: 1,
          addAmount: 1,
          subDeltaIndex: 0,
          subAmount: 1,
        },
      ],
      loans: [], pull: [],
    };
    const encodedBatch = await transformer.encodeBatch(batch);
    const rightArguments = encodeTransformerArguments([{ give: 1n, want: 1n }]);

    await expect(
      applyCanonical(transformer, [0], encodedBatch, "0x", rightArguments),
    ).to.revert(ethers);
  });

  it("settles pulls only from evidence within signed absolute deadlines", async function () {
    const { transformer, registry } = await loadFixture(deployFixture);
    const partialRatio = 0x1234;
    const partialProof = buildPullProof("delta-partial", partialRatio);
    const fullProof = buildPullProof("delta-full", 0xffff);
    const ladderHash = (proof: { fullHash: string; partialRoot: string }): string =>
      ethers.keccak256(ethers.solidityPacked(["bytes32", "bytes32"], [proof.fullHash, proof.partialRoot]));
    const nowTs = await time.latest();
    const openStart = nowTs;
    const openTimeout = nowTs + 100; // T=100s still open
    const settledStart = Math.max(1, nowTs - 200);
    const settledTimeout = nowTs; // T already elapsed
    const timelyRevealAt = settledStart + 10; // within the signed absolute deadline

    const batch = {
      payment: [],
      swap: [],
      loans: [], pull: [
        {
          deltaIndex: 0,
          amount: encodeSignedAmount(BigInt(MAX_FILL_RATIO)),
          claimedRatio: 0,
          deadline: nowTs - 1,
          fullHash: partialProof.fullHash,
          partialRoot: partialProof.partialRoot,
          targetRole: false,
        },
        {
          deltaIndex: 1,
          amount: encodeSignedAmount(BigInt(-1234)),
          claimedRatio: 0,
          deadline: nowTs - 1,
          fullHash: fullProof.fullHash,
          partialRoot: fullProof.partialRoot,
          targetRole: false,
        },
      ],
    };
    const encodedBatch = await transformer.encodeBatch(batch);

    // Timely registry writes but dispute still open → barrier.
    await registry.setReveal(LEFT_ENTITY, RIGHT_ENTITY, ladderHash(partialProof), false, partialRatio, timelyRevealAt);
    await registry.setReveal(RIGHT_ENTITY, LEFT_ENTITY, ladderHash(fullProof), false, 0xffff, timelyRevealAt);
    await expect(
      applyViaRegistry(registry, transformer, [0, 0], encodedBatch, "0x", "0x", [1, 2], {
        startTs: openStart,
        timeoutTs: openTimeout,
      }),
    ).to.be.revertedWithCustomError(transformer, "RevealWindowActive");

    // Past full T: same timely records settle.
    const result = await applyViaRegistry(registry, transformer, [0, 0], encodedBatch, "0x", "0x", [1, 2], {
      startTs: settledStart,
      timeoutTs: settledTimeout,
    });
    expect(result[0]).to.equal(BigInt(partialRatio));
    expect(result[1]).to.equal(-1234n);

    // A Source record at its signed absolute D+1 contributes zero.
    const sourceDeadline = settledStart + 100;
    const lateProof = buildPullProof("delta-late", 0x0100);
    const lateBatch = await transformer.encodeBatch({
      payment: [],
      swap: [],
      loans: [], pull: [{
        deltaIndex: 0,
        amount: encodeSignedAmount(BigInt(MAX_FILL_RATIO)),
        claimedRatio: 0,
        deadline: sourceDeadline,
        fullHash: lateProof.fullHash,
        partialRoot: lateProof.partialRoot,
          targetRole: false,
      }],
    });
    const sourceBeneficiaryWindow = 100;
    await registry.setReveal(
      LEFT_ENTITY,
      RIGHT_ENTITY,
      ladderHash(lateProof),
      false,
      0x0100,
      sourceDeadline + 1,
    );
    const late = await applyViaRegistry(registry, transformer, [0], lateBatch, "0x", "0x", [1], {
      startTs: settledStart,
      timeoutTs: settledTimeout,
      leftResponseSeconds: sourceBeneficiaryWindow,
      rightResponseSeconds: 100,
    });
    expect(late[0]).to.equal(0n);

    // Timely publication before dispute start remains valid.
    const staleProof = buildPullProof("delta-stale-prior-dispute", 0x0110);
    const staleBatch = await transformer.encodeBatch({
      payment: [],
      swap: [],
      loans: [], pull: [{
        deltaIndex: 0,
        amount: encodeSignedAmount(BigInt(MAX_FILL_RATIO)),
        claimedRatio: 0,
        deadline: nowTs - 1,
        fullHash: staleProof.fullHash,
        partialRoot: staleProof.partialRoot,
        targetRole: false,
      }],
    });
    await registry.setReveal(
      LEFT_ENTITY,
      RIGHT_ENTITY,
      ladderHash(staleProof),
      false,
      0x0110,
      settledStart - 1,
    );
    const stale = await applyViaRegistry(
      registry,
      transformer,
      [0],
      staleBatch,
      "0x",
      "0x",
      [1],
      { startTs: settledStart, timeoutTs: settledTimeout },
    );
    expect(stale[0]).to.equal(0x0110n);

    // Asymmetric response periods cannot change the Target absolute deadline.
    const targetProof = buildPullProof("delta-target", 0x0200);
    const targetBatch = await transformer.encodeBatch({
      payment: [],
      swap: [],
      loans: [], pull: [{
        deltaIndex: 0,
        amount: encodeSignedAmount(BigInt(MAX_FILL_RATIO)),
        claimedRatio: 0,
        deadline: settledStart + 30,
        fullHash: targetProof.fullHash,
        partialRoot: targetProof.partialRoot,
        targetRole: true,
      }],
    });
    const asymmetricClock = {
      startTs: settledStart,
      timeoutTs: settledTimeout,
      leftResponseSeconds: 30,
      rightResponseSeconds: 170,
    };
    // The signed absolute Target D is independent of the Account clock.
    await registry.setReveal(
      LEFT_ENTITY, RIGHT_ENTITY, ladderHash(targetProof), true, 0x0200,
      settledStart,
    );
    const immediateTarget = await applyViaRegistry(
      registry, transformer, [0], targetBatch, "0x", "0x", [1], asymmetricClock,
    );
    expect(immediateTarget[0]).to.equal(0x0200n);
    await registry.setReveal(
      LEFT_ENTITY, RIGHT_ENTITY, ladderHash(targetProof), true, 0x0200,
      settledStart + 30,
    );
    const deadlineTarget = await applyViaRegistry(
      registry, transformer, [0], targetBatch, "0x", "0x", [1], asymmetricClock,
    );
    expect(deadlineTarget[0]).to.equal(0x0200n);
    await registry.setReveal(
      LEFT_ENTITY, RIGHT_ENTITY, ladderHash(targetProof), true, 0x0200,
      settledStart + 31,
    );
    const lateTarget = await applyViaRegistry(
      registry, transformer, [0], targetBatch, "0x", "0x", [1], asymmetricClock,
    );
    expect(lateTarget[0]).to.equal(0n);

    // No record at all settles as 0 once the barrier has cleared.
    const noneProof = buildPullProof("delta-none", 0x0100);
    const noneBatch = await transformer.encodeBatch({
      payment: [],
      swap: [],
      loans: [], pull: [{
        deltaIndex: 0,
        amount: encodeSignedAmount(BigInt(MAX_FILL_RATIO)),
        claimedRatio: 0,
        deadline: nowTs - 1,
        fullHash: noneProof.fullHash,
        partialRoot: noneProof.partialRoot,
        targetRole: false,
      }],
    });
    const none = await applyViaRegistry(registry, transformer, [0], noneBatch, "0x", "0x", [1], {
      startTs: settledStart,
      timeoutTs: settledTimeout,
    });
    expect(none[0]).to.equal(0n);

    // Telescoping: a partially claimed pull applies only the increment.
    const previouslyClaimed = 0x1000;
    const cumulativeBatch = await transformer.encodeBatch({
      payment: [],
      swap: [],
      loans: [], pull: [{
        deltaIndex: 0,
        amount: encodeSignedAmount(BigInt(MAX_FILL_RATIO)),
        claimedRatio: previouslyClaimed,
        deadline: nowTs - 1,
        fullHash: partialProof.fullHash,
        partialRoot: partialProof.partialRoot,
        targetRole: false,
      }],
    });
    const cumulative = await applyViaRegistry(registry, transformer, [0], cumulativeBatch, "0x", "0x", [1], {
      startTs: settledStart,
      timeoutTs: settledTimeout,
    });
    expect(cumulative[0]).to.equal(BigInt(partialRatio - previouslyClaimed));

    // Pulls without a registry behind msg.sender fail loud, never silent-zero.
    await expect(
      applyWithoutRegistry(transformer, [0], cumulativeBatch, "0x", "0x"),
    ).to.be.revertedWithCustomError(transformer, "PullRevealRegistryUnavailable");
  });

  it("uses timestamp deadlines for payment secrets from arguments and on-chain reveals", async function () {
    const { transformer, registry } = await loadFixture(deployFixture);

    const secretValue = ethers.encodeBytes32String("payment-secret");
    const hash = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["bytes32"], [secretValue]));
    const deadline = (await time.latest()) + 60;
    const batch = {
      payment: [{
        deltaIndex: 0,
        amount: encodeSignedAmount(BigInt(7)),
        revealedUntilTimestamp: deadline,
        hash,
      }],
      swap: [],
      loans: [], pull: [],
    };
    const encodedBatch = await transformer.encodeBatch(batch);
    const leftArguments = encodeTransformerArguments([], [secretValue]);

    const beforeDeadline = await applyCanonical(
      transformer,
      [0],
      encodedBatch,
      leftArguments,
      "0x",
      deadline,
      deadline + 1,
    );
    expect(beforeDeadline[0]).to.equal(7n);
    // A registry that cannot answer is no evidence that the secret is unrevealed.
    await expect(
      applyWithoutRegistry(transformer, [0], encodedBatch, "0x", "0x", deadline + 1, deadline + 1),
    ).to.be.revertedWithCustomError(transformer, "PullRevealRegistryUnavailable");
    // Unrevealed, the payment holds the dispute open until its deadline has passed.
    await expect(
      applyCanonical(transformer, [0], encodedBatch, "0x", "0x"),
    ).to.be.revertedWithCustomError(transformer, "RevealWindowActive");

    await registry.revealSecret(secretValue);
    const revealedAt = await registry.secretReveals(hash);
    expect(revealedAt > 0n).to.equal(true);
    expect(revealedAt <= BigInt(deadline)).to.equal(true);

    await time.increaseTo(deadline + 1);
    const afterDeadline = await applyCanonical(
      transformer,
      [0],
      encodedBatch,
      leftArguments,
      "0x",
      deadline + 1,
      deadline + 1,
    );
    expect(afterDeadline[0]).to.equal(0n);

    const onChainReveal = (await registry.applyBatchViaRegistry.staticCall(
      await transformer.getAddress(),
      [encodeInt768(0n)],
      [1],
      encodedBatch,
      "0x",
      "0x",
      deadline + 1,
      deadline + 1,
      LEFT_ENTITY,
      RIGHT_ENTITY,
      Math.max(1, deadline - 3),
      Math.max(1, deadline - 3) + 2,
      1,
      1,
    )).map(decodeInt768);
    expect(onChainReveal[0]).to.equal(7n);
  });

  it("stores the first secret reveal timestamp in the reveal registry and treats exact retries as no-ops", async function () {
    const { registry } = await loadFixture(deployFixture);

    const secret = ethers.encodeBytes32String("secret");
    const hash = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["bytes32"], [secret]));

    await registry.revealSecret(secret);
    const firstRevealAt = await registry.secretReveals(hash);

    expect(firstRevealAt > 0n).to.equal(true);
    await time.increase(15);
    await expect(registry.revealSecret(secret)).not.to.revert(ethers);
    expect(await registry.secretReveals(hash)).to.equal(firstRevealAt);
  });

  it("applies mixed-side positional fill ratio arrays exactly in batch order", async function () {
    const { transformer } = await loadFixture(deployFixture);

    const batch = {
      payment: [],
      swap: [
        {
          flags: 1,
          addDeltaIndex: 0,
          addAmount: 1000,
          subDeltaIndex: 1,
          subAmount: 2000,
        },
        {
          flags: 1,
          addDeltaIndex: 0,
          addAmount: 2000,
          subDeltaIndex: 1,
          subAmount: 5000,
        },
        {
          flags: 0,
          addDeltaIndex: 1,
          addAmount: 3000,
          subDeltaIndex: 0,
          subAmount: 7000,
        },
        {
          flags: 0,
          addDeltaIndex: 1,
          addAmount: 4000,
          subDeltaIndex: 0,
          subAmount: 8000,
        },
      ],
      loans: [], pull: [],
    };

    const encodedBatch = await transformer.encodeBatch(batch);
    const leftSwapFills = [
      ratioToSwapFill(3000n, 7000n, 16384),
      ratioToSwapFill(4000n, 8000n, 8192),
    ];
    const rightSwapFills = [
      ratioToSwapFill(1000n, 2000n, 65535),
      ratioToSwapFill(2000n, 5000n, 32768),
    ];
    const leftArguments = encodeTransformerArguments(leftSwapFills);
    const rightArguments = encodeTransformerArguments(rightSwapFills);

    const result = await applyCanonical(transformer, [0, 0], encodedBatch, leftArguments, rightArguments);

    let expected0 = 0n;
    let expected1 = 0n;
    let leftIndex = 0;
    let rightIndex = 0;
    for (const swap of batch.swap) {
      const ownerIsLeft = (swap.flags & 1) !== 0;
      const fill = (ownerIsLeft ? rightSwapFills[rightIndex++] : leftSwapFills[leftIndex++])!;
      const change = deriveSwapOffdeltaChanges(ownerIsLeft, fill.give, fill.want);
      if (swap.addDeltaIndex === 0) expected0 += change.give;
      if (swap.addDeltaIndex === 1) expected1 += change.give;
      if (swap.subDeltaIndex === 0) expected0 += change.want;
      if (swap.subDeltaIndex === 1) expected1 += change.want;
    }

    expect(result[0]).to.equal(expected0);
    expect(result[1]).to.equal(expected1);
  });

  it("keeps proof body swaps, positional fill buckets, wrapped dispute args, and contract deltas aligned end-to-end", async function () {
    const { transformer } = await loadFixture(deployFixture);
    const transformerAddress = await transformer.getAddress();

    const accountReplica = makeProofAccountReplica([
      ["b2", makeSwapOffer("b2", false, 2, 400n, 1, 800n)],
      ["a10", makeSwapOffer("a10", true, 1, 100n, 2, 200n)],
      ["a2", makeSwapOffer("a2", true, 1, 200n, 2, 500n)],
      ["b1", makeSwapOffer("b1", false, 2, 300n, 1, 700n)],
    ]);

    const swapFillsByOfferId = new Map([
      [asOfferId("a10"), ratioToSwapFill(100n, 200n, 65535)],
      [asOfferId("a2"), ratioToSwapFill(200n, 500n, 32768)],
      [asOfferId("b1"), ratioToSwapFill(300n, 700n, 16384)],
      [asOfferId("b2"), ratioToSwapFill(400n, 800n, 8192)],
    ]);

    const proofBody = buildAccountProofBody(accountReplica, transformerAddress);
    const proofTransformer = proofBody.proofBodyStruct.transformers[0];
    const runtimeTransformer = proofBody.runtimeProofBody.transformers[0];
    if (!proofTransformer || !runtimeTransformer) {
      throw new Error("EXPECTED_CLAUSE_EVALUATOR_PROOF");
    }

    const { leftSwapFills, rightSwapFills } = buildPositionalSwapFillBuckets(
      accountReplica.state.swapOffers.entries(),
      swapFillsByOfferId,
    );

    const leftWrappedArguments = encodeWrappedDisputeArguments(leftSwapFills);
    const rightWrappedArguments = encodeWrappedDisputeArguments(rightSwapFills);
    const leftArguments = unwrapWrappedDisputeArguments(leftWrappedArguments);
    const rightArguments = unwrapWrappedDisputeArguments(rightWrappedArguments);

    const initialDeltas = [...proofBody.runtimeProofBody.offdeltas];
    const expected = applyExpectedSwapBatch(
      initialDeltas,
      runtimeTransformer.batch.swaps,
      leftSwapFills,
      rightSwapFills,
    );

    const result = await applyCanonical(
      transformer,
      [...initialDeltas],
      proofTransformer.encodedBatch,
      leftArguments,
      rightArguments,
      undefined,
      undefined,
      [...proofBody.runtimeProofBody.tokenIds],
    );

    expect([...result]).to.deep.equal(expected);
  });

  it("matches TS timestamp-only HTLC expiry even when fast-chain jHeight exceeds revealBeforeHeight", async function () {
    const { transformer } = await loadFixture(deployFixture);
    const nowSec = await time.latest();
    const deadlineSec = nowSec + 120;
    const deadlineMs = BigInt(deadlineSec) * 1000n;
    const paymentSecret = secret("fast-chain-htlc-secret");
    const hashlock = hashHtlcSecret(paymentSecret);
    const amount = 500n;
    const lock: HtlcLock = {
      lockId: hashlock,
      hashlock,
      timelock: deadlineMs,
      revealBeforeHeight: 50,
      amount,
      tokenId: 1,
      senderIsLeft: true,
      createdHeight: 1,
      createdTimestamp: nowSec * 1000,
    };

    // Fast chain: jHeight=200 > revealBeforeHeight=50 while timestamp is 60s before timelock.
    const fastClock = { timestamp: (deadlineSec - 60) * 1000, jHeight: 200 };
    expect(isHtlcDeadlineExpired(lock, fastClock)).to.equal(false);
    expect(isHtlcSecretEnforcementWindowClosed(lock, {
      entityTimestamp: fastClock.timestamp,
      finalizedJHeight: fastClock.jHeight,
      owningEntityIsHub: false,
      verifyHanko: async () => ({ valid: true, entityId: LEFT_ENTITY }),
    })).to.equal(false);

    const makeReplica = (): AccountReplica => ({
      ...makeProofAccountReplica([]),
      state: {
        ...makeProofAccountReplica([]).state,
        deltas: PersistentAccountStateMap.fromEntries("deltas", [
          [1, { ...createDefaultDelta(1), collateral: 1_000n, leftHold: amount }],
        ]),
        locks: PersistentAccountStateMap.fromEntries("locks", [[hashlock, lock]]),
        swapOffers: PersistentAccountStateMap.empty("swapOffers"),
        requestedRebalance: PersistentAccountStateMap.empty("requestedRebalance"),
        requestedRebalanceFeeState: PersistentAccountStateMap.empty("requestedRebalanceFeeState"),
      },
      pendingWithdrawals: PersistentAccountStateMap.empty("pendingWithdrawals"),
      shadow: {
        rebalance: {
          policy: PersistentAccountStateMap.empty("rebalanceShadowPolicy"),
          submittedAtByToken: PersistentAccountStateMap.empty("rebalanceShadowSubmitted"),
        },
      },
    });

    const prematureCancel = await handleHtlcResolve(
      beginAccountStateDraft(makeReplica()).draft.state,
      { type: "htlc_resolve", data: { lockId: hashlock, outcome: "error", reason: "timeout" } },
      true,
      fastClock.jHeight,
      fastClock.timestamp,
    );
    expect(prematureCancel.ok).to.equal(false);

    const revealDraft = beginAccountStateDraft(makeReplica()).draft.state;
    const tsReveal = await handleHtlcResolve(
      revealDraft,
      { type: "htlc_resolve", data: { lockId: hashlock, outcome: "secret", secret: paymentSecret } },
      false,
      fastClock.jHeight,
      fastClock.timestamp,
    );
    expect(tsReveal.ok).to.equal(true);
    const tsOffdelta = revealDraft.deltas.get(1)!.offdelta;

    const batch = await transformer.encodeBatch({
      payment: [{ deltaIndex: 0, amount: encodeSignedAmount(-amount), revealedUntilTimestamp: deadlineSec, hash: hashlock }],
      swap: [],
      pull: [],
      loans: [],
    });
    const solBefore = await applyCanonical(
      transformer,
      [0n],
      batch,
      "0x",
      encodeTransformerArguments([], [paymentSecret]),
      deadlineSec - 60,
      deadlineSec - 60,
      [1],
    );
    expect(solBefore[0]).to.equal(tsOffdelta);
    expect(solBefore[0]).to.equal(-amount);

    const expiredClock = { timestamp: (deadlineSec + 1) * 1000, jHeight: 201 };
    expect(isHtlcDeadlineExpired(lock, expiredClock)).to.equal(true);
    const lateTs = await handleHtlcResolve(
      beginAccountStateDraft(makeReplica()).draft.state,
      { type: "htlc_resolve", data: { lockId: hashlock, outcome: "secret", secret: paymentSecret } },
      false,
      expiredClock.jHeight,
      expiredClock.timestamp,
    );
    expect(lateTs.ok).to.equal(false);
    await time.increaseTo(deadlineSec + 1);
    const solAfter = await applyCanonical(
      transformer,
      [0n],
      batch,
      "0x",
      encodeTransformerArguments([], [paymentSecret]),
      deadlineSec + 1,
      deadlineSec + 1,
      [1],
    );
    expect(solAfter[0]).to.equal(0n);
  });

  it("matches Depository entitlement mirror when dispute swap fill exceeds cooperative outCapacity", async function () {
    const { transformer } = await loadFixture(deployFixture);
    const giveAmount = 1_000n;
    const wantAmount = 2_000n;
    const base = makeProofAccountReplica([]);
    const replica: AccountReplica = {
      ...base,
      state: {
        ...base.state,
        deltas: PersistentAccountStateMap.fromEntries("deltas", [
          [1, { ...createDefaultDelta(1), collateral: giveAmount, ondelta: giveAmount, leftHold: giveAmount }],
          [2, { ...createDefaultDelta(2), collateral: 0n, ondelta: 0n }],
        ]),
        locks: PersistentAccountStateMap.empty("locks"),
        swapOffers: PersistentAccountStateMap.empty("swapOffers"),
        requestedRebalance: PersistentAccountStateMap.empty("requestedRebalance"),
        requestedRebalanceFeeState: PersistentAccountStateMap.empty("requestedRebalanceFeeState"),
      },
      pendingWithdrawals: PersistentAccountStateMap.empty("pendingWithdrawals"),
      shadow: {
        rebalance: {
          policy: PersistentAccountStateMap.empty("rebalanceShadowPolicy"),
          submittedAtByToken: PersistentAccountStateMap.empty("rebalanceShadowSubmitted"),
        },
      },
    };

    // Cooperative TS refuses filling when counterparty has zero outCapacity in token 2.
    const cooperative = applySwapResolveFinancials(
      beginAccountStateDraft(replica).draft.state,
      {
        offer: makeSwapOffer("offer-credit-invariant", true, 1, giveAmount, 2, wantAmount),
        filledGive: giveAmount,
        filledWant: wantAmount,
        canonicalQuantizedGive: giveAmount,
        feeAmount: 0n,
        effectiveFeeTokenId: 2,
        isFullFill: true,
        isZeroFill: false,
      } as never,
      [],
    );
    expect("rejection" in cooperative).to.equal(true);

    // On-chain dispute: ClauseEvaluator.applySwap fills 100% without outCapacity view;
    // maker's secured token-1 collateral transfers to taker and token-2 shortfall becomes FIFO debt.
    const batch = await transformer.encodeBatch({
      payment: [],
      swap: [{ flags: 1, addDeltaIndex: 0, addAmount: giveAmount, subDeltaIndex: 1, subAmount: wantAmount }],
      pull: [],
      loans: [],
    });
    const postDispute = await applyCanonical(
      transformer,
      [giveAmount, 0n],
      batch,
      "0x",
      encodeTransformerArguments([{ give: giveAmount, want: wantAmount }]),
      undefined,
      undefined,
      [1, 2],
    );
    expect([...postDispute]).to.deep.equal([0n, wantAmount]);

    const giveSettlement = deriveDisputeTokenFinalization({
      tokenId: 1,
      leftReserve: 0n,
      rightReserve: 0n,
      collateral: giveAmount,
      ondelta: giveAmount,
      offdelta: postDispute[0]! - giveAmount,
    });
    expect(giveSettlement.after.reserves.left).to.equal(0n);
    expect(giveSettlement.after.reserves.right).to.equal(giveAmount);
    expect(giveSettlement.newDebt.rightToLeft).to.equal(0n);

    const wantSettlement = deriveDisputeTokenFinalization({
      tokenId: 2,
      leftReserve: 0n,
      rightReserve: 0n,
      collateral: 0n,
      ondelta: 0n,
      offdelta: postDispute[1]!,
    });
    expect(wantSettlement.after.reserves.left).to.equal(0n);
    expect(wantSettlement.shortfall.rightToLeft).to.equal(wantAmount);
    expect(wantSettlement.newDebt.rightToLeft).to.equal(wantAmount);
  });

  it("matches TS lendingExitAmount across mid-term accrual, fractional remainder, late cap, and both sides", async function () {
    const { transformer, registry } = await loadFixture(deployFixture);
    const nowSec = await time.latest();
    const openedSec = nowSec - 1_000;
    const termSec = 10_000;
    const lateSec = 2_000;
    const baseClock = {
      principal: 1_000_003n,
      interestBps: 735,
      openedAt: openedSec * 1000,
      accruedAt: openedSec * 1000,
      accruedInterest: 0n,
      interestRemainder: 0n,
      termMs: termSec * 1000,
      lateMs: lateSec * 1000,
    };
    // Partial repayment in TS produces a non-zero fractional interestRemainder that must carry over identically in Solidity.
    const partial = settleLendingPayment(baseClock, 50_000n, (openedSec + 3_333) * 1000);
    expect(partial.clock.interestRemainder > 0n).to.equal(true);
    const clock = partial.clock;

    const checkpointsSec = [
      openedSec + 3_333,          // exact accruedAt boundary (elapsed = 0)
      openedSec + 7_777,          // mid-term accrual with remainder carry
      openedSec + termSec + 900,  // inside lateMs window
      openedSec + termSec + lateSec + 5_000, // beyond end: capped at openedAt + termMs + lateMs
    ];

    for (const creditorIsLeft of [true, false]) {
      const batch = await transformer.encodeBatch({
        payment: [],
        swap: [],
        pull: [],
        loans: [{
          deltaIndex: 0,
          creditorIsLeft,
          principal: clock.principal,
          interestBps: clock.interestBps,
          openedAt: clock.openedAt,
          accruedAt: clock.accruedAt,
          accruedInterest: clock.accruedInterest,
          interestRemainder: clock.interestRemainder,
          termMs: clock.termMs,
          lateMs: clock.lateMs,
        }],
      });
      for (const disputeStartSec of checkpointsSec) {
        const tsExpectedAmount = lendingExitAmount(clock, disputeStartSec * 1000);
        const expectedDelta = creditorIsLeft ? tsExpectedAmount : -tsExpectedAmount;
        const solDeltas = await applyViaRegistry(registry, transformer, [0n], batch, "0x", "0x", [1], {
          startTs: disputeStartSec,
          timeoutTs: disputeStartSec + 60,
        });
        expect(solDeltas[0]).to.equal(expectedDelta);
      }
    }
  });

  it("matches TS entitlement mirror across mixed HTLC + Swap + partial Pull + TermLoan in one 3-token batch", async function () {
    const { transformer, registry } = await loadFixture(deployFixture);
    const nowSec = await time.latest();
    const startSec = Math.max(10_000, nowSec - 500);
    const timeoutSec = nowSec; // pull window elapsed

    // 1) Timely HTLC payment (left -> right, token 1)
    const paySecret = secret("mixed-batch-htlc-secret");
    const payHash = hashHtlcSecret(paySecret);
    const payAmount = 700n;
    // 2) Partial swap (token 1 -> token 2)
    const swapGive = 1_000n;
    const swapWant = 3_000n;
    const swapRatio = 0x5555; // ~33.33%
    const swapFill = ratioToSwapFill(swapGive, swapWant, swapRatio);
    const swapExpected = applyExpectedSwapBatch(
      [0n, 0n],
      [{ ownerIsLeft: true, addDeltaIndex: 0, addAmount: swapGive, subDeltaIndex: 1, subAmount: swapWant }],
      [],
      [swapFill],
    );
    // 3) Partial cross-j pull on token 3 with non-trivial dust truncation
    const pullRatio = 0x4001;
    const pullAmount = 100_007n;
    const pullProof = buildPullProof("mixed-batch-pull", pullRatio);
    const ladderHash = ethers.keccak256(
      ethers.solidityPacked(["bytes32", "bytes32"], [pullProof.fullHash, pullProof.partialRoot]),
    );
    await registry.setReveal(LEFT_ENTITY, RIGHT_ENTITY, ladderHash, false, pullRatio, startSec + 5);
    const expectedPullDelta = (pullAmount * BigInt(pullRatio)) / MAX_FILL_RATIO;
    // 4) TermLoan on token 3 (right is creditor)
    const loanClock = {
      principal: 50_000n,
      interestBps: 500,
      openedAt: (startSec - 4_000) * 1000,
      accruedAt: (startSec - 4_000) * 1000,
      accruedInterest: 0n,
      interestRemainder: 0n,
      termMs: 8_000_000,
      lateMs: 1_000_000,
    };
    const expectedLoanOwed = lendingExitAmount(loanClock, startSec * 1000);

    const encodedBatch = await transformer.encodeBatch({
      payment: [{
        deltaIndex: 0,
        amount: encodeSignedAmount(-payAmount),
        revealedUntilTimestamp: nowSec + 60,
        hash: payHash,
      }],
      swap: [{
        flags: 1,
        addDeltaIndex: 0,
        addAmount: swapGive,
        subDeltaIndex: 1,
        subAmount: swapWant,
      }],
      pull: [{
        deltaIndex: 2,
        amount: encodeSignedAmount(pullAmount),
        claimedRatio: 0,
        deadline: nowSec - 1,
        fullHash: pullProof.fullHash,
        partialRoot: pullProof.partialRoot,
        targetRole: false,
      }],
      loans: [{
        deltaIndex: 2,
        creditorIsLeft: false,
        principal: loanClock.principal,
        interestBps: loanClock.interestBps,
        openedAt: loanClock.openedAt,
        accruedAt: loanClock.accruedAt,
        accruedInterest: loanClock.accruedInterest,
        interestRemainder: loanClock.interestRemainder,
        termMs: loanClock.termMs,
        lateMs: loanClock.lateMs,
      }],
    });

    const solDeltas = await applyViaRegistry(
      registry,
      transformer,
      [1_500n, 0n, 10_000n],
      encodedBatch,
      "0x",
      encodeTransformerArguments([swapFill], [paySecret]),
      [1, 2, 3],
      { startTs: startSec, timeoutTs: timeoutSec },
    );

    expect(solDeltas[0]).to.equal(1_500n - payAmount + swapExpected[0]!);
    expect(solDeltas[1]).to.equal(swapExpected[1]!);
    expect(solDeltas[2]).to.equal(10_000n + expectedPullDelta - expectedLoanOwed);

    // Mirror finalization conservation across all 3 tokens, including credit beyond collateral & existing debt lock.
    const t3 = deriveDisputeTokenFinalization({
      tokenId: 3,
      leftReserve: 12_000n,
      rightReserve: 5_000n,
      collateral: 8_000n,
      ondelta: 0n,
      offdelta: solDeltas[2]!,
      existingDebtOutstanding: { left: 10_000n, right: 0n },
    });
    expect(t3.conservation.conserved).to.equal(true);
    // Left had 12_000 reserve with 10_000 already locked to older FIFO debt => only 2_000 spendable.
    if (solDeltas[2]! < 0n) {
      expect(t3.collateralAllocation.right).to.equal(8_000n);
      expect(t3.reservePaid.leftToRight).to.equal(2_000n);
      expect(t3.newDebt.leftToRight).to.equal(-solDeltas[2]! - 2_000n);
    }
  });

  it("5A: rejects/zeroes zero-leg or maker-limit-violating wei fills without overflowing 512-bit cross-multiplication", async function () {
    const { transformer } = await loadFixture(deployFixture);
    const MAX = (1n << 256n) - 1n;

    // 1) Non-zero give within limit at MAX uint256 scale applies without overflow.
    // 2) Zero give with non-zero want degrades to 0 (never charges taker for nothing).
    // 3) Limit violation (want * addAmount < give * subAmount) degrades to 0 even at uint256.max scale.
    const encodedBatch = await transformer.encodeBatch({
      payment: [],
      swap: [
        {
          flags: 1, // ownerIsLeft
          addDeltaIndex: 0,
          addAmount: MAX,
          subDeltaIndex: 1,
          subAmount: MAX,
        },
        {
          flags: 0, // !ownerIsLeft
          addDeltaIndex: 1,
          addAmount: 100n,
          subDeltaIndex: 0,
          subAmount: 500n,
        },
        {
          flags: 0, // !ownerIsLeft, maker asks 2:1 (100 for 200)
          addDeltaIndex: 1,
          addAmount: 100n,
          subDeltaIndex: 0,
          subAmount: 200n,
        },
      ],
      pull: [],
      loans: [],
    });

    const halfMax = MAX / 2n;
    const solDeltas = await applyCanonical(
      transformer,
      [0, 0],
      encodedBatch,
      encodeTransformerArguments([
        { give: 0n, want: 10n }, // zero give => rejected to 0
        { give: 50n, want: 99n }, // 99*100 = 9900 < 50*200 = 10000 => rejected to 0
      ]),
      encodeTransformerArguments([
        { give: halfMax, want: halfMax + 1n }, // satisfies wide mul512 without overflow
      ]),
    );

    expect(solDeltas[0]).to.equal(-halfMax);
    expect(solDeltas[1]).to.equal(halfMax + 1n);
  });

  it("differential TS=Solidity parity: GTC partials, price-improved FOK bid, FOK ask, and maker-limit violation", async function () {
    const { transformer } = await loadFixture(deployFixture);
    const transformerAddress = await transformer.getAddress();

    const cases = [
      // (a) GTC ask (giveIsBase=true, token 2 WETH -> token 1 USDC): partial exact wei fill
      { label: "gtc-ask-partial", makerIsLeft: true, giveTokenId: 2, giveAmount: 1_000n, wantTokenId: 1, wantAmount: 2_000n, timeInForce: 0 as const, execGive: 250n, execWant: 505n, fillRatio: 16_384, cancelRemainder: false, expectTsOk: true },
      // (b) Price-improved FOK bid (giveIsBase=false, token 1 USDC -> token 2 WETH): want == wantAmount, give < giveAmount
      { label: "fok-bid-improved", makerIsLeft: false, giveTokenId: 1, giveAmount: 2_000n, wantTokenId: 2, wantAmount: 1_000n, timeInForce: 2 as const, execGive: 1_800n, execWant: 1_000n, fillRatio: 58_982, cancelRemainder: false, expectTsOk: true },
      // (c) Partial FOK ask (giveIsBase=true, token 2 WETH -> token 1 USDC): give < giveAmount rejected in TS and 0 in Solidity
      { label: "fok-ask-partial-reject", makerIsLeft: true, giveTokenId: 2, giveAmount: 1_000n, wantTokenId: 1, wantAmount: 2_000n, timeInForce: 2 as const, execGive: 999n, execWant: 2_000n, fillRatio: 65_469, cancelRemainder: false, expectTsOk: false },
      // (d) Maker limit violation (want * giveAmount < give * wantAmount): rejected in TS and 0 in Solidity
      { label: "limit-violation-reject", makerIsLeft: true, giveTokenId: 2, giveAmount: 1_000n, wantTokenId: 1, wantAmount: 2_000n, timeInForce: 0 as const, execGive: 500n, execWant: 999n, fillRatio: 32_768, cancelRemainder: false, expectTsOk: false },
    ];

    for (const c of cases) {
      const swapOffer: SwapOffer = {
        offerId: c.label,
        makerIsLeft: c.makerIsLeft,
        giveTokenId: c.giveTokenId,
        giveTokenDecimals: 6,
        giveAmount: c.giveAmount,
        wantTokenId: c.wantTokenId,
        wantTokenDecimals: 6,
        wantAmount: c.wantAmount,
        maxFee: 0n,
        minNetReceive: c.wantAmount,
        createdHeight: 0,
        priceTicks: 20_000n,
        quantizedGive: c.giveAmount,
        quantizedWant: c.wantAmount,
        timeInForce: c.timeInForce,
      };
      const replica: AccountReplica = {
        ...makeProofAccountReplica([]),
        state: {
          ...makeProofAccountReplica([]).state,
          deltas: PersistentAccountStateMap.fromEntries("deltas", [
            [1, { ...createDefaultDelta(1), collateral: 100_000n, leftCreditLimit: 100_000n, rightCreditLimit: 100_000n, ...(c.makerIsLeft && c.giveTokenId === 1 ? { leftHold: c.giveAmount } : !c.makerIsLeft && c.giveTokenId === 1 ? { rightHold: c.giveAmount } : {}) }],
            [2, { ...createDefaultDelta(2), collateral: 100_000n, leftCreditLimit: 100_000n, rightCreditLimit: 100_000n, ...(c.makerIsLeft && c.giveTokenId === 2 ? { leftHold: c.giveAmount } : !c.makerIsLeft && c.giveTokenId === 2 ? { rightHold: c.giveAmount } : {}) }],
          ]),
          locks: PersistentAccountStateMap.empty("locks"),
          swapOffers: PersistentAccountStateMap.fromEntries("swapOffers", [[c.label, swapOffer]]),
          requestedRebalance: PersistentAccountStateMap.empty("requestedRebalance"),
          requestedRebalanceFeeState: PersistentAccountStateMap.empty("requestedRebalanceFeeState"),
        },
        pendingWithdrawals: PersistentAccountStateMap.empty("pendingWithdrawals"),
        shadow: {
          rebalance: {
            policy: PersistentAccountStateMap.empty("rebalanceShadowPolicy"),
            submittedAtByToken: PersistentAccountStateMap.empty("rebalanceShadowSubmitted"),
          },
        },
      };
      const draftReplica = beginAccountStateDraft(replica).draft;
      const tsRes = await handleSwapResolve(
        draftReplica,
        {
          type: "swap_resolve",
          data: {
            offerId: c.label,
            fillRatio: c.fillRatio,
            executionGiveAmount: c.execGive,
            executionWantAmount: c.execWant,
            cancelRemainder: c.cancelRemainder,
          },
        },
        !c.makerIsLeft,
        0,
      );
      if (tsRes.ok !== c.expectTsOk) throw new Error(`${c.label}: unexpected tsRes=${JSON.stringify(tsRes)}`);
      expect(tsRes.ok).to.equal(c.expectTsOk);

      const proof = buildAccountProofBody(replica, transformerAddress);
      const swapStruct = proof.runtimeProofBody.transformers[0]!;
      expect("batch" in swapStruct).to.equal(true);
      const giveIsBaseFlag = deriveSide(c.giveTokenId, c.wantTokenId) === 1 ? 4 : 0;
      if ("batch" in swapStruct) {
        expect((swapStruct.batch.swaps[0]!.flags & 4)).to.equal(giveIsBaseFlag);
      }

      const counterpartyArg = encodeTransformerArguments([{ give: c.execGive, want: c.execWant }]);
      const solDeltas = await applyCanonical(
        transformer,
        [0n, 0n],
        proof.proofBodyStruct.transformers[0]!.encodedBatch,
        c.makerIsLeft ? "0x" : counterpartyArg,
        c.makerIsLeft ? counterpartyArg : "0x",
        undefined,
        undefined,
        proof.runtimeProofBody.tokenIds,
      );
      const expectedTs1 = draftReplica.state.deltas.get(1)!.offdelta;
      const expectedTs2 = draftReplica.state.deltas.get(2)!.offdelta;
      expect(solDeltas[0]!).to.equal(c.expectTsOk ? expectedTs1 : 0n);
      expect(solDeltas[1]!).to.equal(c.expectTsOk ? expectedTs2 : 0n);
    }
  });

  it("degrades swapFill.want > swap.subAmount to 0% so over-limit asks cannot consume sibling allowance", async function () {
    const { transformer } = await loadFixture(deployFixture);
    const batch = {
      payment: [],
      swap: [
        {
          flags: 1 | 4, // left maker, giveIsBase
          addDeltaIndex: 0,
          addAmount: 1_000,
          subDeltaIndex: 1,
          subAmount: 2_000,
        },
        {
          flags: 1 | 4,
          addDeltaIndex: 0,
          addAmount: 1_000,
          subDeltaIndex: 1,
          subAmount: 2_000,
        },
      ],
      loans: [],
      pull: [],
    };
    const encodedBatch = await transformer.encodeBatch(batch);
    const rightArguments = encodeTransformerArguments([
      { give: 1_000n, want: 5_000n }, // exceeds subAmount = 2_000 -> must degrade to 0%
      { give: 500n, want: 1_000n },
    ]);

    const result = await applyCanonical(transformer, [0, 0], encodedBatch, "0x", rightArguments);
    expect(result[0]).to.equal(-500);
    expect(result[1]).to.equal(1000);
  });

});
