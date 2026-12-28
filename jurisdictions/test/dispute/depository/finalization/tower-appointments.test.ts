import { expect } from 'chai';
import { type EntityRegistry } from '../../../../typechain-types/index.js';
import { encodeSignedAmount } from '../../../../../core/protocol/crypto/abi-money.ts';
import { PROOF_BODY_ABI } from '../../../../../core/protocol/dispute/proof-body.ts';
import {
  deriveHardhatPrivateKey,
  emptyBatch,
  encodeSingleSignerBoard,
  mintListedReserve,
} from '../../../helpers/hanko.ts';
import {
  ethers,
  loadFixture,
  time,
  abi,
  TEST_WATCH_SEED,
  MAX_FILL_RATIO,
  type TestActor,
  lazyActor,
  orderedActors,
  signDepositoryBatch,
  signEntityHash,
  accountKeyFor,
  advancePastDisputeTimeout,
  disputeProofHash,
  watchtowerCounterDisputeHash,
  proofBodyHash,
  proofBody,
  secret,
  hashNode,
  partialRoot,
  buildHashLadderProof,
} from '../proofs.ts';
import { deployFixture } from '../fixture.ts';

describe('Depository', () => {
  it('fences watchtower appointments below watchtowerMinSequence raised by the owner board', async function () {
    const { depository, user0, user1, entityRegistry } = await loadFixture(deployFixture);
    const [, , tower] = await ethers.getSigners();

    // The fence lives on the EntityRegistry per entity id, so the account owner
    // must be a NUMBERED entity (the starter stays lazy). bytes32(2) sorts first.
    await (await entityRegistry.registerNumberedEntity(encodeSingleSignerBoard(user1.address))).wait();
    const ownerNumber = 2n;
    const owner: TestActor = {
      signer: user1,
      entityId: ethers.zeroPadValue(ethers.toBeHex(ownerNumber), 32),
      privateKey: deriveHardhatPrivateKey(1),
    };
    const starter = lazyActor(user0, 0);
    const [left, right] = orderedActors(owner, starter);
    expect(left).to.equal(owner);
    const tokenId = 1n;
    const lastResortWindowSeconds = 16n;

    await mintListedReserve(depository, right.entityId, tokenId, 1_000n);
    const fundCollateral = await signDepositoryBatch(depository, right.entityId, right.privateKey, emptyBatch({
      reserveToCollateral: [{ tokenId, receivingEntity: right.entityId, pairs: [{ entity: left.entityId, amount: 300n }] }],
    }));
    await depository.connect(right.signer).processBatch(fundCollateral.entityId, fundCollateral.encodedBatch, fundCollateral.hankoData, fundCollateral.nonce);

    // RIGHT starts the dispute on a proof signed by LEFT (proposerIsLeft = true).
    const acctKey = await accountKeyFor(depository, left.entityId, right.entityId);
    const initialProofbody = proofBody([0n], [tokenId]);
    const initialProofbodyHash = proofBodyHash(initialProofbody);
    const disputeNonce = 1n;
    const startHash = await disputeProofHash(depository, acctKey, disputeNonce, initialProofbodyHash, TEST_WATCH_SEED, true);
    const start = await signDepositoryBatch(depository, right.entityId, right.privateKey, emptyBatch({
      disputeStarts: [{
        counterentity: left.entityId,
        nonce: disputeNonce,
        proposerIsLeft: true,
        proofbodyHash: initialProofbodyHash,
        initialProofbody,
        watchSeed: TEST_WATCH_SEED,
        sig: signEntityHash(left.entityId, startHash, left.privateKey),
        starterInitialArguments: '0x',
        starterCounterArguments: '0x',
        starterCounterProofbodyHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
      }],
    }));
    await depository.connect(right.signer).processBatch(start.entityId, start.encodedBatch, start.hankoData, start.nonce);

    // Newer state signed by the starter (RIGHT), submitted for the owner (LEFT) by its tower.
    const finalNonce = 2n;
    const finalProofbody = proofBody([100n], [tokenId]);
    const finalProofbodyHash = proofBodyHash(finalProofbody);
    const finalHash = await disputeProofHash(depository, acctKey, finalNonce, finalProofbodyHash, TEST_WATCH_SEED, false);
    const finalization = {
      counterentity: right.entityId,
      initialNonce: disputeNonce,
      finalNonce,
      proposerIsLeft: false,
      initialProofbodyHash,
      finalProofbody,
      starterArguments: '0x',
      otherArguments: '0x',
      sig: signEntityHash(right.entityId, finalHash, right.privateKey),
      startedByLeft: false,
      cooperative: false,
    };
    const appointment = async (sequence: bigint) => signEntityHash(
      left.entityId,
      await watchtowerCounterDisputeHash(
        depository, tower.address, left.entityId, right.entityId, finalNonce, finalProofbodyHash, lastResortWindowSeconds, sequence,
      ),
      left.privateKey,
    );

    // Owner raises the fence with one current-board action on the entity nonce lane.
    expect(await entityRegistry.watchtowerMinSequence(left.entityId)).to.equal(0n);
    const actionNonce = await entityRegistry.entityActionNonces(left.entityId) + 1n;
    const fenceHash = await entityRegistry.computeWatchtowerMinSequenceHankoHash(ownerNumber, 5n, actionNonce);
    await expect(entityRegistry.setWatchtowerMinSequence(ownerNumber, 5n, signEntityHash(left.entityId, fenceHash, left.privateKey)))
      .to.emit(entityRegistry, 'EntityRegistryActionExecuted')
      .withArgs(left.entityId, actionNonce, fenceHash, 2n);
    expect(await entityRegistry.watchtowerMinSequence(left.entityId)).to.equal(5n);
    expect(await entityRegistry.entityActionNonces(left.entityId)).to.equal(actionNonce);
    // Monotonic: equal or lower minimums are rejected before any signature check.
    await expect(entityRegistry.setWatchtowerMinSequence(ownerNumber, 5n, '0x'))
      .to.be.revertedWithCustomError(entityRegistry, 'InvalidAuthorityAuthorization');
    await expect(entityRegistry.setWatchtowerMinSequence(ownerNumber, 4n, '0x'))
      .to.be.revertedWithCustomError(entityRegistry, 'InvalidAuthorityAuthorization');
    // A stale-nonce Hanko (signed over nonce N) does not replay.
    await expect(entityRegistry.setWatchtowerMinSequence(ownerNumber, 6n, signEntityHash(left.entityId, fenceHash, left.privateKey)))
      .to.be.revertedWith('Invalid entity signature');

    const timeoutTimestamp = (await depository._accounts(acctKey)).disputeTimeout;
    const lastResortStart = timeoutTimestamp - lastResortWindowSeconds;
    if (lastResortStart > BigInt(await time.latest())) await time.increaseTo(Number(lastResortStart));

    // Appointment sequence 4 < 5: revoked, E2 even though the owner signed it.
    await expect(
      depository.connect(tower).watchtowerCounterDispute(
        left.entityId, finalization, lastResortWindowSeconds, 4n, await appointment(4n),
      ),
    ).to.be.revertedWithCustomError(depository, 'E2');
    // Higher than the minimum is fine (checked without committing) and equal is accepted.
    expect(await depository.connect(tower).watchtowerCounterDispute.staticCall(
      left.entityId, finalization, lastResortWindowSeconds, 6n, await appointment(6n),
    )).to.equal(true);
    await expect(
      depository.connect(tower).watchtowerCounterDispute(
        left.entityId, finalization, lastResortWindowSeconds, 5n, await appointment(5n),
      ),
    )
      .to.emit(depository, 'CounterDisputeRegistered')
      .withArgs(left.entityId, right.entityId, finalNonce, false, finalProofbodyHash,
        abi.encode([PROOF_BODY_ABI], [finalProofbody]));
  });

  it('waits the signed window for a newer Pull proof and settles only registry evidence', async function () {
    const { depository, clauseEvaluator: transformer, user0, user1 } = await loadFixture(deployFixture);

    const [left, right] = orderedActors(lazyActor(user0, 0), lazyActor(user1, 1));
    const tokenA = 1n;
    const tokenB = 2n;
    await mintListedReserve(depository, right.entityId, tokenA, 1_000n);
    await mintListedReserve(depository, left.entityId, tokenB, 1_000n);

    const fundRightCollateral = emptyBatch({
      reserveToCollateral: [
        {
          tokenId: tokenA,
          receivingEntity: right.entityId,
          pairs: [{ entity: left.entityId, amount: 1_000n }],
        },
      ],
    });
    const rightFund = await signDepositoryBatch(depository, right.entityId, right.privateKey, fundRightCollateral);
    await depository.connect(right.signer).processBatch(rightFund.entityId, rightFund.encodedBatch, rightFund.hankoData, rightFund.nonce);

    const fundLeftCollateral = emptyBatch({
      reserveToCollateral: [
        {
          tokenId: tokenB,
          receivingEntity: left.entityId,
          pairs: [{ entity: right.entityId, amount: 1_000n }],
        },
      ],
    });
    const leftFund = await signDepositoryBatch(depository, left.entityId, left.privateKey, fundLeftCollateral);
    await depository.connect(left.signer).processBatch(leftFund.entityId, leftFund.encodedBatch, leftFund.hankoData, leftFund.nonce);

    const fillRatio = 0x0123;
    const pullProof = buildHashLadderProof('depository-cross-pull', fillRatio);
    // Negative amount: the pull credits the RIGHT side.
    const encodedPullBatch = await transformer.encodeBatch({
      payment: [],
      swap: [],
      loans: [], pull: [
        {
          deltaIndex: 1,
          amount: encodeSignedAmount(-MAX_FILL_RATIO),
          isSource: false,
          fullHash: pullProof.fullHash,
          partialRoot: pullProof.partialRoot,
        },
      ],
    });
    const proofbody = proofBody(
      [0n, 0n],
      [tokenA, tokenB],
      [
        {
          transformerAddress: await transformer.getAddress(),
          encodedBatch: encodedPullBatch,
          allowances: [{ deltaIndex: 1n, rightAllowance: BigInt(fillRatio), leftAllowance: 0n }],
        },
      ],
    );
    const proofbodyHash = proofBodyHash(proofbody);
    const disputeNonce = 1n;
    const acctKey = await accountKeyFor(depository, left.entityId, right.entityId);
    const startHash = await disputeProofHash(depository, acctKey, disputeNonce, proofbodyHash);
    const startSig = signEntityHash(left.entityId, startHash, left.privateKey);
    const startBatch = emptyBatch({
      disputeStarts: [
        {
          counterentity: left.entityId,
          nonce: disputeNonce,
          proofbodyHash,
          initialProofbody: proofbody,
          watchSeed: TEST_WATCH_SEED,
          sig: startSig,
          starterInitialArguments: '0x',
          starterCounterArguments: '0x',
        starterCounterProofbodyHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
        },
      ],
    });
    const start = await signDepositoryBatch(depository, right.entityId, right.privateKey, startBatch);
    await depository.connect(right.signer).processBatch(start.entityId, start.encodedBatch, start.hankoData, start.nonce);

    // The beneficiary publishes independent Sprites-like evidence. The signed
    // Pull later assigns meaning.
    const revealBatch = emptyBatch({
      hashLadderRegistrations: [
        {
          fullHash: pullProof.fullHash,
          partialRoot: pullProof.partialRoot,
          witness: {
            fillRatio,
            fullSecret: ethers.ZeroHash,
            reveals: pullProof.reveals,
          },
        },
      ],
    });
    const reveal = await signDepositoryBatch(depository, right.entityId, right.privateKey, revealBatch);
    await depository.connect(right.signer).processBatch(reveal.entityId, reveal.encodedBatch, reveal.hankoData, reveal.nonce);

    // Finalization waits for the exact sum signed by both account parties. The
    // target role owns the second response window; neither role can shorten it.
    const finalization = {
      counterentity: right.entityId,
      initialNonce: disputeNonce,
      finalNonce: disputeNonce + 1n,
      initialProofbodyHash: proofbodyHash,
      finalProofbody: proofbody,
      starterArguments: '0x',
      otherArguments: '0x',
      // Left is the non-starter and holds Right's newer signed state. Unlike a
      // pull-free counter-proof, this cannot close until both reveal phases end.
      sig: signEntityHash(
        right.entityId,
        await disputeProofHash(depository, acctKey, disputeNonce + 1n, proofbodyHash),
        right.privateKey,
      ),
      startedByLeft: false,
      cooperative: false,
    };
    const earlyBatch = emptyBatch({ disputeFinalizations: [finalization] });
    const early = await signDepositoryBatch(depository, left.entityId, left.privateKey, earlyBatch);
    await expect(
      depository.connect(left.signer).processBatch(early.entityId, early.encodedBatch, early.hankoData, early.nonce),
    ).to.be.revertedWithCustomError(depository, 'E2');

    const counterBatch = emptyBatch({
      counterDisputes: [{
        counterentity: right.entityId,
        initialNonce: disputeNonce,
        initialProofbodyHash: proofbodyHash,
        counterNonce: disputeNonce + 1n,
        counterProofbody: proofbody,
        sig: finalization.sig,
      }],
    });
    const counter = await signDepositoryBatch(depository, left.entityId, left.privateKey, counterBatch);
    await depository.connect(left.signer).processBatch(counter.entityId, counter.encodedBatch, counter.hankoData, counter.nonce);

    await advancePastDisputeTimeout(depository, left.entityId, right.entityId);
    // A Target Pull keeps its window for three days, longer than this dispute timeout.
    await time.increase(3 * 86_400);

    const finalBatch = emptyBatch({ disputeFinalizations: [finalization] });
    const final = await signDepositoryBatch(depository, left.entityId, left.privateKey, finalBatch);
    await depository.connect(left.signer).processBatch(final.entityId, final.encodedBatch, final.hankoData, final.nonce);

    // No payment-secret storage was touched: the registry path is disjoint.
    expect(await depository.secretReveals(hashNode(pullProof.reveals[3]))).to.equal(0n);
    expect(await depository._reserves(left.entityId, tokenB)).to.equal(1_000n - BigInt(fillRatio));
    expect(await depository._reserves(right.entityId, tokenB)).to.equal(BigInt(fillRatio));
  });
});
