import { encodeInt512, encodeSignedAmount } from '../../../core/protocol/crypto/abi-money.ts';
import { PROOF_BODY_ABI } from '../../../core/protocol/dispute/proof-body.ts';
import { expect } from 'chai';
import hre from 'hardhat';

const { ethers, networkHelpers } = await hre.network.getOrCreate('hardhat');
const { loadFixture, time } = networkHelpers;

import type { HardhatEthersSigner } from '@nomicfoundation/hardhat-ethers/signers.js';
import type { Depository } from '../../typechain-types/index.js';

import {
  buildSingleSignerHanko,
  canonicalAccountKey,
  computeDepositoryBatchHash,
  deployEntityRegistry,
  deriveHardhatPrivateKey,
  emptyBatch,
  encodeBatch,
  singleSignerLazyEntityId,
  mintListedReserve,
} from '../helpers/hanko.ts';

const abi = ethers.AbiCoder.defaultAbiCoder();

const DISPUTE_PROOF = 1;
const MAX_FILL_RATIO = 65535n;
const TEST_WATCH_SEED = ethers.keccak256(ethers.toUtf8Bytes('xln:test-watch-seed'));
// ClauseEvaluator SOURCE_REVEAL_SECONDS / TARGET_OPEN_SECONDS: a Pull names no
// time itself; its window starts with the dispute that settles it.
const SOURCE_WINDOW = 86_400;
const TARGET_WINDOW = 3 * 86_400;


type TestActor = {
  signer: HardhatEthersSigner;
  entityId: string;
  privateKey: string;
};

function lazyActor(signer: HardhatEthersSigner, signerIndex: number): TestActor {
  return {
    signer,
    entityId: singleSignerLazyEntityId(signer.address),
    privateKey: deriveHardhatPrivateKey(signerIndex),
  };
}

function orderedActors(a: TestActor, b: TestActor): [TestActor, TestActor] {
  return BigInt(a.entityId) < BigInt(b.entityId) ? [a, b] : [b, a];
}

async function signDepositoryBatch(
  depository: Depository,
  entityId: string,
  privateKey: string,
  batch: Record<string, unknown>,
  nonce?: bigint,
): Promise<{ entityId: string; encodedBatch: string; hankoData: string; nonce: bigint; batchHash: string }> {
  const encodedBatch = encodeBatch(batch);
  const nextNonce = nonce ?? (await depository.entityNonces(entityId)) + 1n;
  const batchHash = await computeDepositoryBatchHash(depository, entityId, encodedBatch, nextNonce);
  return {
    entityId,
    encodedBatch,
    hankoData: buildSingleSignerHanko(entityId, batchHash, privateKey),
    nonce: nextNonce,
    batchHash,
  };
}

function proofBodyHash(proofbody: Record<string, unknown>): string {
  return ethers.keccak256(abi.encode([PROOF_BODY_ABI], [proofbody]));
}

function proofBody(offdeltas: bigint[], tokenIds: bigint[], transformers: unknown[] = []): Record<string, unknown> {
  return {
    watchSeed: TEST_WATCH_SEED,
    leftResponseSeconds: 50,
    rightResponseSeconds: 50,
    offdeltas: offdeltas.map(encodeInt512),
    tokenIds,
    transformers,
  };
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
  return [(fillRatio >> 12) & 0x0f, (fillRatio >> 8) & 0x0f, (fillRatio >> 4) & 0x0f, fillRatio & 0x0f];
}

function buildHashLadderProof(label: string, fillRatio: number) {
  const fullSecret = secret(`${label}:full`);
  const bases = [0, 1, 2, 3].map((index) => secret(`${label}:n${index}`));
  const roots = bases.map((base) => hashSteps(base, 15));
  const reveals = nibbles(fillRatio).map((digit, index) => hashSteps(bases[index], 15 - digit));
  return {
    fullSecret,
    fullHash: hashNode(fullSecret),
    partialRoot: ethers.keccak256(ethers.solidityPacked(['bytes32', 'bytes32', 'bytes32', 'bytes32'], roots)),
    reveals,
  };
}

type LadderProof = ReturnType<typeof buildHashLadderProof>;

const ladderHashOf = (proof: { fullHash: string; partialRoot: string }): string =>
  ethers.keccak256(ethers.solidityPacked(['bytes32', 'bytes32'], [proof.fullHash, proof.partialRoot]));

const NO_REVEALS = [ethers.ZeroHash, ethers.ZeroHash, ethers.ZeroHash, ethers.ZeroHash];

/** Everything the registry needs. No Entity, no Hanko: the witness is the authority. A slot carries no deadline. */
const registrationOf = (proof: LadderProof, fillRatio: number) => ({
  fullHash: proof.fullHash,
  partialRoot: proof.partialRoot,
  witness: fillRatio === 0xffff
    ? { fillRatio, fullSecret: proof.fullSecret, reveals: NO_REVEALS }
    : { fillRatio, fullSecret: ethers.ZeroHash, reveals: proof.reveals },
});

async function disputeProofHashFor(
  depository: Depository,
  acctKey: string,
  nonce: bigint,
  bodyHash: string,
  proposerIsLeft = false,
): Promise<string> {
  const chainId = (await ethers.provider.getNetwork()).chainId;
  return ethers.keccak256(
    abi.encode(
      ['uint8', 'uint256', 'address', 'bytes', 'uint256', 'bool', 'bytes32', 'bytes32'],
      [DISPUTE_PROOF, chainId, await depository.getAddress(), acctKey, nonce, proposerIsLeft, bodyHash, TEST_WATCH_SEED],
    ),
  );
}

describe('HashLadderRegistry (cross-j pull settlement authority)', function () {
  let user0: HardhatEthersSigner;
  let user1: HardhatEthersSigner;
  let stranger: HardhatEthersSigner;

  async function deployFixture() {
    [user0, user1, , , , stranger] = await ethers.getSigners();
    const entityRegistry = await deployEntityRegistry(user0.address);
    const AccountFactory = await ethers.getContractFactory('Court');
    const accountLib = await AccountFactory.deploy();
    await accountLib.waitForDeployment();
    const DepositoryOpsFactory = await ethers.getContractFactory('DepositoryOps');
    const depositoryOpsLib = await DepositoryOpsFactory.deploy();
    await depositoryOpsLib.waitForDeployment();
    const RegistryFactory = await ethers.getContractFactory('HashLadderRegistry');
    const registryLib = await RegistryFactory.deploy();
    await registryLib.waitForDeployment();
    const TransformerFactory = await ethers.getContractFactory('ClauseEvaluator');
    const transformer = await TransformerFactory.deploy();
    await transformer.waitForDeployment();
    const DepositoryFactory = await ethers.getContractFactory('Depository', {
      libraries: {
        Court: await accountLib.getAddress(),
        DepositoryOps: await depositoryOpsLib.getAddress(),
        HashLadderRegistry: await registryLib.getAddress(),
      },
    });
    const depository = (await DepositoryFactory.deploy(
      await entityRegistry.getAddress(),
      await transformer.getAddress(),
    )) as Depository;
    await depository.waitForDeployment();
    return { depository, transformer };
  }

  type PullDispute = Awaited<ReturnType<typeof openPullDispute>>;

  // Opens a funded account and starts a dispute whose proofbody carries one
  // pull. pullAmount < 0 credits the RIGHT side (the pull beneficiary).
  async function openPullDispute(options: {
    label: string;
    fillRatio: number;
    /** Source Pulls count only raises within SOURCE_WINDOW of their dispute; Target Pulls count every raise. */
    isSource?: boolean;
    startAt?: number;
    deployment?: Awaited<ReturnType<typeof deployFixture>>;
    responseSeconds?: number;
    pullAmount?: bigint;
    /** Publish the reveal in the exact processBatch/block that opens the dispute. */
    registerWithStart?: boolean;
    /** Publish the reveal before the dispute exists. */
    registerBeforeStart?: boolean;
    starter?: 'left' | 'right';
    proposerIsLeft?: boolean;
  }) {
    const { depository, transformer } = options.deployment ?? await loadFixture(deployFixture);
    const [left, right] = orderedActors(lazyActor(user0, 0), lazyActor(user1, 1));
    const tokenId = 1n;
    const payer = (options.pullAmount ?? -1n) > 0n ? right : left;
    const payee = payer === left ? right : left;
    await mintListedReserve(depository, payer.entityId, tokenId, 100_000n);
    const fund = emptyBatch({
      reserveToCollateral: [
        { tokenId, receivingEntity: payer.entityId, pairs: [{ entity: payee.entityId, amount: 100_000n }] },
      ],
    });
    const signed = await signDepositoryBatch(depository, payer.entityId, payer.privateKey, fund);
    await depository.connect(payer.signer).processBatch(signed.entityId, signed.encodedBatch, signed.hankoData, signed.nonce);

    const pullProof = buildHashLadderProof(options.label, options.fillRatio);
    const pullAmount = options.pullAmount ?? -MAX_FILL_RATIO;
    const isSource = options.isSource ?? true;
    const encodedPullBatch = await transformer.encodeBatch({
      payment: [],
      swap: [],
      loans: [], pull: [
        {
          deltaIndex: 0,
          amount: encodeSignedAmount(pullAmount),
          isSource,
          fullHash: pullProof.fullHash,
          partialRoot: pullProof.partialRoot,
        },
      ],
    });
    // The signed allowance covers a complete fill, so a payout below shows
    // exactly which ratio the registry held.
    const maxApplied = pullAmount < 0n ? -pullAmount : pullAmount;
    const body = proofBody(
      [0n],
      [tokenId],
      [
        {
          transformerAddress: await transformer.getAddress(),
          encodedBatch: encodedPullBatch,
          allowances: [{ deltaIndex: 0n, rightAllowance: pullAmount < 0n ? maxApplied : 0n, leftAllowance: pullAmount > 0n ? maxApplied : 0n }],
        },
      ],
    );
    if (options.responseSeconds !== undefined) {
      body.leftResponseSeconds = options.responseSeconds;
      body.rightResponseSeconds = options.responseSeconds;
    }
    const bodyHash = proofBodyHash(body);
    const acctKey = canonicalAccountKey(left.entityId, right.entityId);
    const nonce = 1n;
    const starter = options.starter === 'left' ? left : right;
    const counterparty = starter === left ? right : left;
    const proposerIsLeft = options.proposerIsLeft ?? (starter === left);
    const startHash = await disputeProofHashFor(
      depository,
      acctKey,
      nonce,
      bodyHash,
      proposerIsLeft,
    );
    const counterpartySig = buildSingleSignerHanko(
      counterparty.entityId,
      startHash,
      counterparty.privateKey,
    );
    const registration = registrationOf(pullProof, options.fillRatio);
    if (options.registerBeforeStart) await publish(depository, registration);
    const startBatch = emptyBatch({
      disputeStarts: [
        {
          counterentity: counterparty.entityId,
          nonce,
          proposerIsLeft,
          proofbodyHash: bodyHash,
          initialProofbody: body,
          watchSeed: TEST_WATCH_SEED,
          sig: counterpartySig,
          starterInitialArguments: '0x',
          starterCounterArguments: '0x',
        starterCounterProofbodyHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
        },
      ],
      ...(options.registerWithStart ? { hashLadderRegistrations: [registration] } : {}),
    });
    const start = await signDepositoryBatch(
      depository,
      starter.entityId,
      starter.privateKey,
      startBatch,
    );
    if (options.startAt) await time.setNextBlockTimestamp(options.startAt);
    await depository.connect(starter.signer).processBatch(start.entityId, start.encodedBatch, start.hankoData, start.nonce);
    // Account sets T = start + leftResponseSeconds + rightResponseSeconds and
    // ClauseEvaluator.applyPull re-asserts it, so the start is read back exactly.
    const account = await depository._accounts(acctKey);
    const windowEnd = Number(account.disputeTimeout - account.leftResponseSeconds - account.rightResponseSeconds)
      + (isSource ? SOURCE_WINDOW : TARGET_WINDOW);
    return {
      depository,
      transformer,
      left,
      right,
      acctKey,
      proofbody: body,
      proofbodyHash: bodyHash,
      disputeNonce: nonce,
      label: options.label,
      pullProof,
      fillRatio: options.fillRatio,
      pullAmount,
      isSource,
      windowEnd,
      startedByLeft: starter === left,
      initialProposerIsLeft: proposerIsLeft,
    };
  }

  /** Permissionless path. The caller owns no Entity in these tests. */
  const publish = async (depository: Depository, registration: ReturnType<typeof registrationOf>) =>
    depository.connect(stranger).registerHashLadderReveal(registration);

  /** Batch path: how a Source hub discloses its fill next to other operations. */
  const publishInBatch = async (
    dispute: PullDispute,
    by: TestActor,
    registration: ReturnType<typeof registrationOf>,
    others: Record<string, unknown> = {},
  ) => {
    const signed = await signDepositoryBatch(dispute.depository, by.entityId, by.privateKey,
      emptyBatch({ ...others, hashLadderRegistrations: [registration] }));
    return dispute.depository.connect(by.signer).processBatch(signed.entityId, signed.encodedBatch, signed.hankoData, signed.nonce);
  };

  const revealOf = (dispute: PullDispute, fillRatio = dispute.fillRatio) =>
    registrationOf(buildHashLadderProof(dispute.label, fillRatio), fillRatio);

  /** What a Pull on this ladder reads: a Source Pull stops at its window end, a Target Pull never does. */
  const slotOf = (dispute: PullDispute, latest: number | bigint = dispute.isSource ? dispute.windowEnd : ethers.MaxUint256) =>
    dispute.depository.hashLadderReveals(ladderHashOf(dispute.pullProof), latest);

  const paidTo = (dispute: PullDispute, actor: TestActor) =>
    dispute.depository._reserves(actor.entityId, 1n);

  async function finalizeDispute(dispute: PullDispute, by: TestActor) {
    const finalization = {
      counterentity: by.entityId === dispute.right.entityId ? dispute.left.entityId : dispute.right.entityId,
      initialNonce: dispute.disputeNonce,
      finalNonce: dispute.disputeNonce,
      proposerIsLeft: dispute.initialProposerIsLeft,
      initialProofbodyHash: dispute.proofbodyHash,
      finalProofbody: dispute.proofbody,
      starterArguments: '0x',
      otherArguments: '0x',
      sig: '0x',
      startedByLeft: dispute.startedByLeft,
      cooperative: false,
    };
    const finalBatch = emptyBatch({ disputeFinalizations: [finalization] });
    const signed = await signDepositoryBatch(dispute.depository, by.entityId, by.privateKey, finalBatch);
    return dispute.depository.connect(by.signer).processBatch(signed.entityId, signed.encodedBatch, signed.hankoData, signed.nonce);
  }

  async function minePastTimeout(depository: Depository, acctKey: string) {
    const account = await depository._accounts(acctKey);
    await time.increaseTo(Number(account.disputeTimeout) + 1);
  }

  /** Beyond max(T, windowEnd) and the non-starter grace window: the starter may finalize. */
  async function minePastStarterPullTimeout(depository: Depository, acctKey: string, windowEnd: number) {
    const account = await depository._accounts(acctKey);
    const grace = Number(
      account.disputeStartedByLeft ? account.rightResponseSeconds : account.leftResponseSeconds,
    );
    const base = Math.max(Number(account.disputeTimeout), windowEnd);
    await time.increaseTo(base + grace + 2);
  }

  it('an offline beneficiary is paid in full after anyone carries the Source reveal', async function () {
    // Two Depositories stand for two networks. LEFT is the user: Source payer,
    // Target beneficiary. RIGHT is the hub. The user signed the Pulls and left.
    const sourceStack = await deployFixture();
    const targetStack = await deployFixture();
    // An honest hub starts both disputes (sibling fanout) and claims Source at
    // the last admissible second.
    const source = await openPullDispute({ label: 'offline-user', fillRatio: 65535,
      pullAmount: -1000n, deployment: sourceStack, isSource: true });
    const target = await openPullDispute({ label: 'offline-user', fillRatio: 65535,
      pullAmount: 1000n, deployment: targetStack, isSource: false });
    await time.setNextBlockTimestamp(source.windowEnd);
    const raised = await publishInBatch(source, source.right, revealOf(source));
    await networkHelpers.mine(5);

    // The carrier needs only public data: the Source slot and the one block it names.
    const ladderHash = ladderHashOf(source.pullProof);
    const raisedIn = Number(await source.depository.hashLadderRevealBlock(ladderHash));
    expect(raisedIn).to.equal((await raised.wait())?.blockNumber);
    const logs = await source.depository.queryFilter(
      source.depository.filters.HashLadderRevealRegistered(ladderHash), raisedIn, raisedIn,
    );
    expect(logs).to.have.length(1);
    const { fillRatio, fullSecret, reveals } = logs[0]!.args;
    // A Target Pull counts a raise at any time: the user copies it on the third day.
    await time.setNextBlockTimestamp(source.windowEnd + 3_600);
    await publish(target.depository, {
      fullHash: target.pullProof.fullHash,
      partialRoot: target.pullProof.partialRoot,
      witness: { fillRatio: Number(fillRatio), fullSecret, reveals: [...reveals] },
    });

    await minePastStarterPullTimeout(target.depository, target.acctKey, target.windowEnd);
    await finalizeDispute(source, source.right);
    await finalizeDispute(target, target.right);
    expect(await paidTo(source, source.right)).to.equal(1000n);
    expect(await paidTo(target, target.left)).to.equal(1000n);
    // The user's Entity never acted on either network.
    expect(await target.depository.entityNonces(target.left.entityId)).to.equal(0n);
  });

  it('dispute-relative windows: asymmetric starts cannot refund Target before Source witness arrives', async function () {
    const sourceStack = await deployFixture();
    const targetStack = await deployFixture();
    const base = (await time.latest()) + 100;
    // Hub is Source beneficiary and Target payer. Target starts at 100 with
    // W=10, Source starts at 110 with W=20 and the hub reveals on Source at 120.
    // Each window runs from its own dispute: Target's three days have barely
    // begun when the hub tries to refund it at 121.
    const target = await openPullDispute({ label: 'relative-attack', fillRatio: 65535,
      pullAmount: 1000n, deployment: targetStack, isSource: false,
      responseSeconds: 10, startAt: base + 100 });
    const source = await openPullDispute({ label: 'relative-attack', fillRatio: 65535,
      pullAmount: -1000n, deployment: sourceStack, isSource: true,
      responseSeconds: 20, startAt: base + 110 });
    await time.setNextBlockTimestamp(base + 120);
    await publishInBatch(source, source.right, revealOf(source));
    await time.setNextBlockTimestamp(base + 121);
    await expect(finalizeDispute(target, target.right)).to.revert(ethers);
    await publish(target.depository, revealOf(target));
    await minePastStarterPullTimeout(target.depository, target.acctKey, target.windowEnd);
    await finalizeDispute(source, source.right);
    await finalizeDispute(target, target.right);
    expect(await paidTo(source, source.right)).to.equal(1000n);
    expect(await paidTo(target, target.left)).to.equal(1000n);
  });

  it('finalization waits strictly beyond the Source day when T expired', async function () {
    const dispute = await openPullDispute({ label: 'window-finalize', fillRatio: 291 });
    await time.setNextBlockTimestamp(dispute.windowEnd);
    await expect(finalizeDispute(dispute, dispute.left)).to.be.revertedWithCustomError(dispute.transformer, 'RevealWindowActive');
    await time.setNextBlockTimestamp(dispute.windowEnd + 1);
    await finalizeDispute(dispute, dispute.left);
    expect(await paidTo(dispute, dispute.right)).to.equal(0n);
  });

  // A Source Pull reads raisedAt <= start + 1 day: the last second of the day
  // still counts, on both publication paths.
  for (const [moment, offset] of [['one second before the end of the Source day', -1], ['at the last second of the Source day', 0]] as const)
  for (const path of ['standalone', 'batch'] as const) it(`counts evidence published ${moment}, ${path}`, async function () {
    const dispute = await openPullDispute({ label: `boundary-${offset}-${path}`, fillRatio: 291 });
    await time.setNextBlockTimestamp(dispute.windowEnd + offset);
    await (path === 'batch'
      ? publishInBatch(dispute, dispute.right, revealOf(dispute))
      : publish(dispute.depository, revealOf(dispute)));
    expect(await slotOf(dispute)).to.equal(291n);
    await minePastStarterPullTimeout(dispute.depository, dispute.acctKey, dispute.windowEnd);
    await finalizeDispute(dispute, dispute.right);
    expect(await paidTo(dispute, dispute.right)).to.equal(291n);
  });

  it('a raise one second past the Source day settles nothing for it and does not block a batch', async function () {
    const dispute = await openPullDispute({ label: 'registry-late', fillRatio: 291 });
    await mintListedReserve(dispute.depository, dispute.right.entityId, 1n, 7n);
    await time.setNextBlockTimestamp(dispute.windowEnd + 1);
    // A slot has no deadline: the raise is stored (a Target Pull on the same
    // ladder would count it), but the Source Pull reads only what stood at the
    // end of its day.
    await expect(publish(dispute.depository, revealOf(dispute)))
      .to.emit(dispute.depository, 'HashLadderRevealRegistered');
    expect(await slotOf(dispute, dispute.windowEnd + 1)).to.equal(291n);
    expect(await slotOf(dispute)).to.equal(0n);
    // The hub's batch waited in the mempool past its window. Its transfer must
    // still execute; the spent reveal neither reverts nor re-emits.
    await expect(publishInBatch(dispute, dispute.right, revealOf(dispute), {
      reserveToReserve: [{ receivingEntity: dispute.left.entityId, tokenId: 1n, amount: 7n }],
    })).to.not.emit(dispute.depository, 'HashLadderRevealRegistered');
    expect(await paidTo(dispute, dispute.left)).to.equal(7n);
    await minePastStarterPullTimeout(dispute.depository, dispute.acctKey, dispute.windowEnd);
    await finalizeDispute(dispute, dispute.right);
    expect(await paidTo(dispute, dispute.right)).to.equal(0n);
    expect(await paidTo(dispute, dispute.left)).to.equal(100_000n + 7n);
  });

  it('a Target Pull has no cutoff: a raise after its window still settles', async function () {
    const dispute = await openPullDispute({ label: 'target-no-cutoff', fillRatio: 0x0234, isSource: false });
    await minePastStarterPullTimeout(dispute.depository, dispute.acctKey, dispute.windowEnd);
    await publish(dispute.depository, revealOf(dispute));
    expect(await slotOf(dispute)).to.equal(0x0234n);
    await finalizeDispute(dispute, dispute.right);
    expect(await paidTo(dispute, dispute.right)).to.equal(0x0234n);
  });

  it('a stranger cannot reduce a fill: a lower ratio changes nothing', async function () {
    const dispute = await openPullDispute({ label: 'griefer-later', fillRatio: 0x0234 });
    await publishInBatch(dispute, dispute.right, revealOf(dispute));
    // 0x0123 is derivable by everyone from the public 0x0234 witness.
    await expect(publish(dispute.depository, revealOf(dispute, 0x0123)))
      .to.not.emit(dispute.depository, 'HashLadderRevealRegistered');
    expect(await slotOf(dispute)).to.equal(0x0234n);
    await minePastStarterPullTimeout(dispute.depository, dispute.acctKey, dispute.windowEnd);
    await finalizeDispute(dispute, dispute.right);
    expect(await paidTo(dispute, dispute.right)).to.equal(0x0234n);
  });

  it('a higher raise past the Source day preserves the earlier timely partial reveal on Source', async function () {
    // Independent partial and full (0xFFFF) slots: a late 0xFFFF raise never
    // voids a timely partial reveal on Source, and Target still sees 0xFFFF.
    const dispute = await openPullDispute({ label: 'hub-raises-late', fillRatio: 0x0123 });
    await publishInBatch(dispute, dispute.right, revealOf(dispute));
    expect(await slotOf(dispute)).to.equal(0x0123n);
    await time.setNextBlockTimestamp(dispute.windowEnd + 1);
    await expect(publishInBatch(dispute, dispute.right, revealOf(dispute, 0xffff)))
      .to.emit(dispute.depository, 'HashLadderRevealRegistered');
    await expect(publish(dispute.depository, revealOf(dispute, 0xffff)))
      .to.not.emit(dispute.depository, 'HashLadderRevealRegistered');
    expect(await slotOf(dispute, dispute.windowEnd + 1)).to.equal(0xffffn);
    expect(await slotOf(dispute)).to.equal(0x0123n);
    await minePastStarterPullTimeout(dispute.depository, dispute.acctKey, dispute.windowEnd);
    await finalizeDispute(dispute, dispute.right);
    expect(await paidTo(dispute, dispute.right)).to.equal(0x0123n);
  });

  it('a stranger cannot block a fill: a lower first write is replaced by the higher one', async function () {
    const dispute = await openPullDispute({ label: 'griefer-first', fillRatio: 0x0234 });
    await publish(dispute.depository, revealOf(dispute, 0x0123));
    await expect(publishInBatch(dispute, dispute.right, revealOf(dispute)))
      .to.emit(dispute.depository, 'HashLadderRevealRegistered');
    expect(await slotOf(dispute)).to.equal(0x0234n);
    await minePastStarterPullTimeout(dispute.depository, dispute.acctKey, dispute.windowEnd);
    await finalizeDispute(dispute, dispute.right);
    expect(await paidTo(dispute, dispute.right)).to.equal(0x0234n);
  });

  it('counterexample A: hub pre-writing 0x0001 on Target cannot steal a 0xFFFE cross-j swap', async function () {
    const sourceStack = await deployFixture();
    const targetStack = await deployFixture();
    const source = await openPullDispute({ label: 'ce-a-hub-target', fillRatio: 0xfffe,
      pullAmount: -65_535n, deployment: sourceStack, isSource: true });
    const target = await openPullDispute({ label: 'ce-a-hub-target', fillRatio: 0xfffe,
      pullAmount: 65_535n, deployment: targetStack, isSource: false });
    // Hub pre-writes 0x0001 on Target, then reveals 0xFFFE on Source.
    await publish(target.depository, revealOf(target, 0x0001));
    await publishInBatch(source, source.right, revealOf(source, 0xfffe));
    // User carries 0xFFFE witness to Target; slot must rise from 0x0001 to 0xFFFE.
    await expect(publish(target.depository, revealOf(target, 0xfffe)))
      .to.emit(target.depository, 'HashLadderRevealRegistered');
    expect(await slotOf(target)).to.equal(0xfffen);
    await minePastStarterPullTimeout(target.depository, target.acctKey, target.windowEnd);
    await finalizeDispute(source, source.right);
    await finalizeDispute(target, target.right);
    expect(await paidTo(source, source.right)).to.equal(0xfffen);
    expect(await paidTo(target, target.left)).to.equal(0xfffen);
  });

  it('counterexample B: front-running Source with hashed-down 0x0001 cannot rob the hub of 0x0234', async function () {
    const sourceStack = await deployFixture();
    const targetStack = await deployFixture();
    const source = await openPullDispute({ label: 'ce-b-user-source', fillRatio: 0x0234,
      pullAmount: -65_535n, deployment: sourceStack, isSource: true });
    const target = await openPullDispute({ label: 'ce-b-user-source', fillRatio: 0x0234,
      pullAmount: 65_535n, deployment: targetStack, isSource: false });
    // Attacker/user derives 0x0001 from 0x0234 and front-runs Source; reveals 0x0234 on Target.
    await publish(source.depository, revealOf(source, 0x0001));
    await publish(target.depository, revealOf(target, 0x0234));
    // Hub raises Source to 0x0234 inside windowEnd.
    await expect(publishInBatch(source, source.right, revealOf(source, 0x0234)))
      .to.emit(source.depository, 'HashLadderRevealRegistered');
    expect(await slotOf(source)).to.equal(0x0234n);
    await minePastStarterPullTimeout(target.depository, target.acctKey, target.windowEnd);
    await finalizeDispute(source, source.right);
    await finalizeDispute(target, target.right);
    expect(await paidTo(source, source.right)).to.equal(0x0234n);
    expect(await paidTo(target, target.left)).to.equal(0x0234n);
  });

  it('evidence for another ladder settles nothing', async function () {
    const dispute = await openPullDispute({ label: 'registry-ladder-scope', fillRatio: 0x0123 });
    // Same ratio and shape, different secrets: a slot is keyed by the
    // (fullHash, partialRoot) the Pull signed and nothing else.
    const other = buildHashLadderProof('registry-ladder-scope-other', 0x0123);
    await publish(dispute.depository, registrationOf(other, 0x0123));
    expect(await dispute.depository.hashLadderReveals(ladderHashOf(other), ethers.MaxUint256)).to.equal(0x0123n);
    expect(await slotOf(dispute)).to.equal(0n);
    await minePastStarterPullTimeout(dispute.depository, dispute.acctKey, dispute.windowEnd);
    await finalizeDispute(dispute, dispute.right);
    expect(await paidTo(dispute, dispute.right)).to.equal(0n);
    expect(await paidTo(dispute, dispute.left)).to.equal(100_000n);
  });

  it('settles a partial fill and emits the portable material', async function () {
    const dispute = await openPullDispute({ label: 'registry-partial', fillRatio: 0x0123 });
    const raisedAt = (await time.latest()) + 10;
    await time.setNextBlockTimestamp(raisedAt);
    await expect(publish(dispute.depository, revealOf(dispute)))
      .to.emit(dispute.depository, 'HashLadderRevealRegistered')
      .withArgs(ladderHashOf(dispute.pullProof), raisedAt, 0x0123, ethers.ZeroHash, dispute.pullProof.reveals);

    await minePastStarterPullTimeout(dispute.depository, dispute.acctKey, dispute.windowEnd);
    await finalizeDispute(dispute, dispute.right);

    expect(await paidTo(dispute, dispute.right)).to.equal(0x0123n);
    expect(await paidTo(dispute, dispute.left)).to.equal(100_000n - 0x0123n);
  });

  it('settles a full fill from the one-hash full-secret fast path', async function () {
    const dispute = await openPullDispute({ label: 'registry-full', fillRatio: 0xffff });
    await publish(dispute.depository, revealOf(dispute));
    await minePastStarterPullTimeout(dispute.depository, dispute.acctKey, dispute.windowEnd);
    await finalizeDispute(dispute, dispute.right);
    expect(await paidTo(dispute, dispute.right)).to.equal(MAX_FILL_RATIO);
  });

  it('reverts registration on an unverifiable ratio, an off-by-one ratio, and a zero ratio', async function () {
    const dispute = await openPullDispute({ label: 'registry-invalid', fillRatio: 0x0123 });
    const valid = revealOf(dispute);
    const forged = [
      { witness: { ...valid.witness, fillRatio: 0x0124 }, error: 'E9' },
      { witness: { ...valid.witness, reveals: NO_REVEALS }, error: 'E9' },
      { witness: { ...valid.witness, fillRatio: 0xffff }, error: 'E9' },
      { witness: { fillRatio: 0, fullSecret: ethers.ZeroHash, reveals: NO_REVEALS }, error: 'E1' },
    ];
    for (const { witness, error } of forged) {
      await expect(publish(dispute.depository, { ...valid, witness }))
        .to.be.revertedWithCustomError(dispute.depository, error);
      await expect(publishInBatch(dispute, dispute.right, { ...valid, witness }))
        .to.be.revertedWithCustomError(dispute.depository, error);
    }
  });

  for (const moment of ['before the dispute', 'in the batch that starts it'] as const) {
    it(`accepts evidence published ${moment}`, async function () {
      const dispute = await openPullDispute({ label: 'pre-dispute', fillRatio: 291,
        registerBeforeStart: moment === 'before the dispute',
        registerWithStart: moment !== 'before the dispute' });
      expect(await slotOf(dispute)).to.equal(291n);
      await minePastStarterPullTimeout(dispute.depository, dispute.acctKey, dispute.windowEnd);
      await finalizeDispute(dispute, dispute.right);
      expect(await paidTo(dispute, dispute.right)).to.equal(291n);
    });
  }

  it('cross-j residual model: reveal leg settles, silent sibling leg settles 0', async function () {
    // Two independent Depository snapshots (= two Js). Legs are not atomic 2PC:
    // a timely registry reveal credits the beneficiary; silence releases collateral
    // at 0. Fanout only starts clocks — it does not couple settlement amounts.
    const source = await openPullDispute({ label: 'residual-source', fillRatio: 0x0123 });
    await publish(source.depository, revealOf(source));
    await minePastStarterPullTimeout(source.depository, source.acctKey, source.windowEnd);
    await finalizeDispute(source, source.right);
    expect(await paidTo(source, source.right)).to.equal(0x0123n);
    expect(await paidTo(source, source.left)).to.equal(100_000n - 0x0123n);

    const target = await openPullDispute({ label: 'residual-target', fillRatio: 0x0123 });
    await minePastStarterPullTimeout(target.depository, target.acctKey, target.windowEnd);
    await finalizeDispute(target, target.right);
    expect(await paidTo(target, target.right)).to.equal(0n);
    expect(await paidTo(target, target.left)).to.equal(100_000n);
  });

  it('blocks early finalization on both the timeout path and the counterparty-signed path', async function () {
    const dispute = await openPullDispute({ label: 'registry-barrier', fillRatio: 0x0123 });
    await publish(dispute.depository, revealOf(dispute));

    // Starter timeout path before T is rejected at Account (E2) before the
    // transformer runs; the pull barrier is what stops the counterparty path.
    await expect(finalizeDispute(dispute, dispute.right))
      .to.be.revertedWithCustomError(dispute.depository, 'E2');

    const newerNonce = 2n;
    const newerHash = await disputeProofHashFor(
      dispute.depository,
      dispute.acctKey,
      newerNonce,
      dispute.proofbodyHash,
      true,
    );
    const counterSig = buildSingleSignerHanko(dispute.right.entityId, newerHash, dispute.right.privateKey);
    const counterFinalization = {
      counterentity: dispute.right.entityId,
      initialNonce: dispute.disputeNonce,
      finalNonce: newerNonce,
      proposerIsLeft: true,
      initialProofbodyHash: dispute.proofbodyHash,
      finalProofbody: dispute.proofbody,
      starterArguments: '0x',
      otherArguments: '0x',
      sig: counterSig,
      startedByLeft: false,
      cooperative: false,
    };
    const counterLock = {
      counterentity: dispute.right.entityId,
      initialNonce: dispute.disputeNonce,
      initialProofbodyHash: dispute.proofbodyHash,
      counterNonce: newerNonce,
      proposerIsLeft: true,
      counterProofbody: dispute.proofbody,
      sig: counterSig,
    };
    const counterBatch = emptyBatch({ counterDisputes: [counterLock] });
    const counterSigned = await signDepositoryBatch(dispute.depository, dispute.left.entityId, dispute.left.privateKey, counterBatch);
    await expect(
      dispute.depository.connect(dispute.left.signer).processBatch(counterSigned.entityId, counterSigned.encodedBatch, counterSigned.hankoData, counterSigned.nonce),
    ).to.emit(dispute.depository, 'CounterDisputeRegistered');

    // The lock selects N+1 but cannot execute Pull settlement before T.
    const earlySelectedBatch = emptyBatch({ disputeFinalizations: [counterFinalization] });
    const earlySelected = await signDepositoryBatch(
      dispute.depository, dispute.left.entityId, dispute.left.privateKey, earlySelectedBatch,
    );
    await expect(
      dispute.depository.connect(dispute.left.signer).processBatch(
        earlySelected.entityId,
        earlySelected.encodedBatch, earlySelected.hankoData, earlySelected.nonce,
      ),
    ).to.be.revertedWithCustomError(dispute.depository, 'E2');

    // After full T the selected counter-proof settles; the starter can no
    // longer race the obsolete initial body.
    await minePastTimeout(dispute.depository, dispute.acctKey);
    await expect(finalizeDispute(dispute, dispute.right))
      .to.be.revertedWithCustomError(dispute.depository, 'E2');
    // Registration already authenticated the selected branch. Right at T the
    // non-starter keeps an exclusive grace window to submit live otherArguments;
    // the starter cannot race at T, but can finalize once that grace window and the pull window have ended.
    const starterSelectedFinalization = {
      ...counterFinalization,
      counterentity: dispute.left.entityId,
      sig: '0x',
    };
    const retryBatch = emptyBatch({ disputeFinalizations: [starterSelectedFinalization] });
    const starterRetrySigned = await signDepositoryBatch(
      dispute.depository,
      dispute.right.entityId,
      dispute.right.privateKey,
      retryBatch,
    );
    await expect(
      dispute.depository.connect(dispute.right.signer).processBatch(
        starterRetrySigned.entityId,
        starterRetrySigned.encodedBatch,
        starterRetrySigned.hankoData,
        starterRetrySigned.nonce,
      ),
    ).to.be.revertedWithCustomError(dispute.depository, 'E2');

    // The pull window, not T + grace alone, is the last barrier for the starter.
    await minePastStarterPullTimeout(dispute.depository, dispute.acctKey, dispute.windowEnd);
    await dispute.depository.connect(dispute.right.signer).processBatch(
      starterRetrySigned.entityId,
      starterRetrySigned.encodedBatch,
      starterRetrySigned.hankoData,
      starterRetrySigned.nonce,
    );
    expect(await dispute.depository._reserves(dispute.right.entityId, 1n)).to.equal(BigInt(dispute.fillRatio));
  });

  it('orders mutually signed same-nonce branches by LEFT proposer', async function () {
    const dispute = await openPullDispute({
      label: 'same-nonce-left-wins', fillRatio: 0x2222, starter: 'right', proposerIsLeft: false,
    });
    const leftBody = { ...dispute.proofbody, offdeltas: [encodeInt512(1n)] };
    const leftHash = proofBodyHash(leftBody);
    const leftDigest = await disputeProofHashFor(
      dispute.depository, dispute.acctKey, dispute.disputeNonce, leftHash, true,
    );
    const leftSig = buildSingleSignerHanko(
      dispute.right.entityId, leftDigest, dispute.right.privateKey,
    );
    const leftCounter = {
      counterentity: dispute.right.entityId,
      initialNonce: dispute.disputeNonce,
      initialProofbodyHash: dispute.proofbodyHash,
      counterNonce: dispute.disputeNonce,
      proposerIsLeft: true,
      counterProofbody: leftBody,
      sig: leftSig,
    };
    const submit = async (counterProof = leftCounter) => {
      const signed = await signDepositoryBatch(
        dispute.depository,
        dispute.left.entityId,
        dispute.left.privateKey,
        emptyBatch({ counterDisputes: [counterProof] }),
      );
      return dispute.depository.connect(dispute.left.signer)
        .processBatch(signed.entityId, signed.encodedBatch, signed.hankoData, signed.nonce);
    };
    await expect(submit())
      .to.emit(dispute.depository, 'CounterDisputeRegistered')
      .withArgs(
        dispute.left.entityId,
        dispute.right.entityId,
        dispute.disputeNonce,
        true,
        leftHash,
        abi.encode([PROOF_BODY_ABI], [leftBody]),
      );
    const selected = await dispute.depository._accounts(dispute.acctKey);
    expect(selected.disputeCounterNonce).to.equal(dispute.disputeNonce);
    expect(selected.disputeCounterProofbodyHash).to.equal(leftHash);
    expect(selected.disputeCounterProposerIsLeft).to.equal(true);

    await expect(submit()).to.not.emit(dispute.depository, 'CounterDisputeRegistered');
    const conflictingBody = { ...leftBody, offdeltas: [encodeInt512(2n)] };
    const conflictingHash = proofBodyHash(conflictingBody);
    const conflictingDigest = await disputeProofHashFor(
      dispute.depository, dispute.acctKey, dispute.disputeNonce, conflictingHash, true,
    );
    const conflictingSig = buildSingleSignerHanko(
      dispute.right.entityId, conflictingDigest, dispute.right.privateKey,
    );
    const accountErrorAbi = await ethers.getContractAt(
      'Court', await dispute.depository.getAddress(),
    );
    await expect(submit({
      ...leftCounter,
      counterProofbody: conflictingBody,
      sig: conflictingSig,
    })).to.be.revertedWithCustomError(accountErrorAbi, 'E9');
  });

  it('rejects a RIGHT same-nonce branch when the initial proposer was LEFT', async function () {
    const dispute = await openPullDispute({
      label: 'same-nonce-right-loses', fillRatio: 0x1111, starter: 'left', proposerIsLeft: true,
    });
    const rightBody = { ...dispute.proofbody, offdeltas: [encodeInt512(1n)] };
    const rightHash = proofBodyHash(rightBody);
    const rightDigest = await disputeProofHashFor(
      dispute.depository, dispute.acctKey, dispute.disputeNonce, rightHash, false,
    );
    const rightSig = buildSingleSignerHanko(
      dispute.left.entityId, rightDigest, dispute.left.privateKey,
    );
    const signed = await signDepositoryBatch(
      dispute.depository,
      dispute.right.entityId,
      dispute.right.privateKey,
      emptyBatch({ counterDisputes: [{
        counterentity: dispute.left.entityId,
        initialNonce: dispute.disputeNonce,
        initialProofbodyHash: dispute.proofbodyHash,
        counterNonce: dispute.disputeNonce,
        proposerIsLeft: false,
        counterProofbody: rightBody,
        sig: rightSig,
      }] }),
    );
    const accountErrorAbi = await ethers.getContractAt(
      'Court', await dispute.depository.getAddress(),
    );
    await expect(
      dispute.depository.connect(dispute.right.signer)
        .processBatch(signed.entityId, signed.encodedBatch, signed.hankoData, signed.nonce),
    ).to.be.revertedWithCustomError(accountErrorAbi, 'E2');
  });

  it('applies one dispute-T barrier to every pull in the proofbody', async function () {
    const { depository, transformer } = await loadFixture(deployFixture);
    const [left, right] = orderedActors(lazyActor(user0, 0), lazyActor(user1, 1));
    const tokenId = 1n;
    await mintListedReserve(depository, left.entityId, tokenId, 100_000n);
    const fund = emptyBatch({
      reserveToCollateral: [
        { tokenId, receivingEntity: left.entityId, pairs: [{ entity: right.entityId, amount: 100_000n }] },
      ],
    });
    const signed = await signDepositoryBatch(depository, left.entityId, left.privateKey, fund);
    await depository.connect(left.signer).processBatch(signed.entityId, signed.encodedBatch, signed.hankoData, signed.nonce);

    const proofA = buildHashLadderProof('registry-multi-a', 0x0100);
    const proofB = buildHashLadderProof('registry-multi-b', 0x0200);
    const encoded = await transformer.encodeBatch({
      payment: [],
      swap: [],
      loans: [], pull: [
        { deltaIndex: 0, amount: encodeSignedAmount(-MAX_FILL_RATIO), isSource: true, fullHash: proofA.fullHash, partialRoot: proofA.partialRoot },
        { deltaIndex: 0, amount: encodeSignedAmount(-MAX_FILL_RATIO), isSource: true, fullHash: proofB.fullHash, partialRoot: proofB.partialRoot },
      ],
    });
    const body = proofBody(
      [0n],
      [tokenId],
      [
        {
          transformerAddress: await transformer.getAddress(),
          encodedBatch: encoded,
          allowances: [{ deltaIndex: 0n, rightAllowance: 0x0100n + 0x0200n, leftAllowance: 0n }],
        },
      ],
    );
    const bodyHash = proofBodyHash(body);
    const acctKey = canonicalAccountKey(left.entityId, right.entityId);
    const nonce = 1n;
    const startHash = await disputeProofHashFor(depository, acctKey, nonce, bodyHash);
    const counterpartySig = buildSingleSignerHanko(left.entityId, startHash, left.privateKey);
    const startBatch = emptyBatch({
      disputeStarts: [
        {
          counterentity: left.entityId,
          nonce,
          proposerIsLeft: false,
          proofbodyHash: bodyHash,
          initialProofbody: body,
          watchSeed: TEST_WATCH_SEED,
          sig: counterpartySig,
          starterInitialArguments: '0x',
          starterCounterArguments: '0x',
        starterCounterProofbodyHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
        },
      ],
    });
    const start = await signDepositoryBatch(depository, right.entityId, right.privateKey, startBatch);
    await depository.connect(right.signer).processBatch(start.entityId, start.encodedBatch, start.hankoData, start.nonce);
    const account = await depository._accounts(acctKey);
    const windowEnd = Number(account.disputeTimeout - account.leftResponseSeconds - account.rightResponseSeconds) + SOURCE_WINDOW;

    for (const [proof, ratio] of [[proofA, 0x0100], [proofB, 0x0200]] as const) {
      await publish(depository, registrationOf(proof, ratio));
      expect(await depository.hashLadderReveals(ladderHashOf(proof), windowEnd)).to.equal(ratio);
    }

    const finalization = {
      counterentity: left.entityId,
      initialNonce: nonce,
      finalNonce: nonce,
      proposerIsLeft: false,
      initialProofbodyHash: bodyHash,
      finalProofbody: body,
      starterArguments: '0x',
      otherArguments: '0x',
      sig: '0x',
      startedByLeft: false,
      cooperative: false,
    };
    // Starter timeout path before T hits Account E2; pull barrier is covered
    // in the dedicated early-finalization test via the counterparty path.
    const attempt = emptyBatch({ disputeFinalizations: [finalization] });
    const attemptSigned = await signDepositoryBatch(depository, right.entityId, right.privateKey, attempt);
    await expect(
      depository.connect(right.signer).processBatch(attemptSigned.entityId, attemptSigned.encodedBatch, attemptSigned.hankoData, attemptSigned.nonce),
    ).to.be.revertedWithCustomError(depository, 'E2');

    await minePastStarterPullTimeout(depository, acctKey, windowEnd);
    const fin = emptyBatch({ disputeFinalizations: [finalization] });
    const finSigned = await signDepositoryBatch(depository, right.entityId, right.privateKey, fin);
    await depository.connect(right.signer).processBatch(finSigned.entityId, finSigned.encodedBatch, finSigned.hankoData, finSigned.nonce);
    expect(await depository._reserves(right.entityId, 1n)).to.equal(BigInt(0x0100 + 0x0200));
  });

  it('matches floor(amount * ratio / 65535) dust semantics exactly', async function () {
    const dispute = await openPullDispute({ label: 'registry-dust', fillRatio: 32767, pullAmount: -1_000n });
    await publish(dispute.depository, revealOf(dispute));
    await minePastStarterPullTimeout(dispute.depository, dispute.acctKey, dispute.windowEnd);
    await finalizeDispute(dispute, dispute.right);
    expect(await dispute.depository._reserves(dispute.right.entityId, 1n)).to.equal(499n);
    expect(await dispute.depository._reserves(dispute.left.entityId, 1n)).to.equal(100_000n - 499n);
  });

  it('cannot claim twice: a second finalization of the same dispute reverts', async function () {
    const dispute = await openPullDispute({ label: 'registry-double', fillRatio: 0x0123 });
    await publish(dispute.depository, revealOf(dispute));
    await minePastStarterPullTimeout(dispute.depository, dispute.acctKey, dispute.windowEnd);
    await finalizeDispute(dispute, dispute.right);
    // Account is a linked library, so its bubbled E5 selector is absent from
    // Depository's generated ABI. Decode the exact revert with Account's ABI
    // while still executing the real Depository call.
    const accountErrorAbi = await ethers.getContractAt(
      'Court',
      await dispute.depository.getAddress(),
    );
    await expect(finalizeDispute(dispute, dispute.right))
      .to.be.revertedWithCustomError(accountErrorAbi, 'E5');
  });
});
