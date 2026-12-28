import { expect } from 'chai';
import { decodeInt512 } from '../../../../../core/protocol/crypto/abi-money.ts';
import { PROOF_BODY_ABI } from '../../../../../core/protocol/dispute/proof-body.ts';
import { emptyBatch, mintListedReserve } from '../../../helpers/hanko.ts';
import {
  ethers,
  loadFixture,
  time,
  abi,
  TEST_WATCH_SEED,
  nextNonceEpoch,
  lazyActor,
  orderedActors,
  signDepositoryBatch,
  signEntityHash,
  accountKeyFor,
  disputeProofHash,
  watchtowerCounterDisputeHash,
  proofBodyHash,
  proofBody,
} from '../proofs.ts';
import { deployFixture } from '../fixture.ts';

describe('Depository', () => {
  it('allows a designated tower to submit a delayed last-resort counter-dispute', async function () {
    const { depository, user0, user1 } = await loadFixture(deployFixture);
    const [, , tower] = await ethers.getSigners();

    const [left, right] = orderedActors(lazyActor(user0, 0), lazyActor(user1, 1));
    const tokenId = 1n;
    const appointmentSequence = 7n;
    const lastResortWindowSeconds = 16n;
    await mintListedReserve(depository, left.entityId, tokenId, 1_000n);

    const fundCollateralBatch = emptyBatch({
      reserveToCollateral: [
        {
          tokenId,
          receivingEntity: left.entityId,
          pairs: [{ entity: right.entityId, amount: 300n }],
        },
      ],
    });
    const fundCollateral = await signDepositoryBatch(depository, left.entityId, left.privateKey, fundCollateralBatch);
    await depository
      .connect(left.signer)
      .processBatch(fundCollateral.entityId, fundCollateral.encodedBatch, fundCollateral.hankoData, fundCollateral.nonce);

    const acctKey = await accountKeyFor(depository, left.entityId, right.entityId);
    const initialProofbody = proofBody([0n], [tokenId]);
    const initialProofbodyHash = proofBodyHash(initialProofbody);
    const starterInitialArguments = '0x';
    const disputeNonce = 1n;
    const startHash = await disputeProofHash(depository, acctKey, disputeNonce, initialProofbodyHash);
    const startSig = signEntityHash(right.entityId, startHash, right.privateKey);
    const startBatch = emptyBatch({
      disputeStarts: [
        {
          counterentity: right.entityId,
          nonce: disputeNonce,
          proofbodyHash: initialProofbodyHash,
          initialProofbody,
          watchSeed: TEST_WATCH_SEED,
          sig: startSig,
          starterInitialArguments,
          starterCounterArguments: '0x',
        starterCounterProofbodyHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
        },
      ],
    });
    const start = await signDepositoryBatch(depository, left.entityId, left.privateKey, startBatch);
    await depository.connect(left.signer).processBatch(start.entityId, start.encodedBatch, start.hankoData, start.nonce);

    const finalNonce = 2n;
    const finalProofbody = proofBody([-200n], [tokenId]);
    const finalProofbodyHash = proofBodyHash(finalProofbody);
    const finalHash = await disputeProofHash(
      depository,
      acctKey,
      finalNonce,
      finalProofbodyHash,
      TEST_WATCH_SEED,
      true,
    );
    const finalSig = signEntityHash(left.entityId, finalHash, left.privateKey);
    const ownerAuthHash = await watchtowerCounterDisputeHash(
      depository,
      tower.address,
      right.entityId,
      left.entityId,
      finalNonce,
      finalProofbodyHash,
      lastResortWindowSeconds,
      appointmentSequence,
    );
    const ownerAuthorization = signEntityHash(right.entityId, ownerAuthHash, right.privateKey);
    const finalization = {
      counterentity: left.entityId,
      initialNonce: disputeNonce,
      finalNonce,
      proposerIsLeft: true,
      initialProofbodyHash,
      finalProofbody,
      starterArguments: '0x',
      otherArguments: '0x',
      sig: finalSig,
      startedByLeft: true,
      cooperative: false,
    };

    await expect(
      depository
        .connect(tower)
        .watchtowerCounterDispute(
          right.entityId,
          finalization,
          lastResortWindowSeconds,
          appointmentSequence,
          ownerAuthorization,
        ),
    ).to.be.revertedWithCustomError(depository, 'E2');

    const timeoutTimestamp = (await depository._accounts(acctKey)).disputeTimeout;
    const lastResortStartTimestamp = timeoutTimestamp - lastResortWindowSeconds;
    await time.increaseTo(Number(lastResortStartTimestamp - 1n));
    await expect(depository.connect(tower).watchtowerCounterDispute.staticCall(
      right.entityId, finalization, lastResortWindowSeconds, appointmentSequence, ownerAuthorization,
    )).to.be.revertedWithCustomError(depository, 'E2');
    await time.increaseTo(Number(lastResortStartTimestamp));
    expect(await depository.connect(tower).watchtowerCounterDispute.staticCall(
      right.entityId, finalization, lastResortWindowSeconds, appointmentSequence, ownerAuthorization,
    )).to.equal(true);

    const unsafeFinalNonce = 9_007_199_254_740_991n;
    const unsafeFinalHash = await disputeProofHash(
      depository,
      acctKey,
      unsafeFinalNonce,
      finalProofbodyHash,
      TEST_WATCH_SEED,
      true,
    );
    const unsafeOwnerAuthHash = await watchtowerCounterDisputeHash(
      depository,
      tower.address,
      right.entityId,
      left.entityId,
      unsafeFinalNonce,
      finalProofbodyHash,
      lastResortWindowSeconds,
      appointmentSequence,
    );
    const unsafeFinalization = {
      ...finalization,
      finalNonce: unsafeFinalNonce,
      sig: signEntityHash(left.entityId, unsafeFinalHash, left.privateKey),
    };
    const unsafeOwnerAuthorization = signEntityHash(
      right.entityId,
      unsafeOwnerAuthHash,
      right.privateKey,
    );
    await expect(depository.connect(tower).watchtowerCounterDispute(
      right.entityId, unsafeFinalization, lastResortWindowSeconds, appointmentSequence, unsafeOwnerAuthorization,
    )).to.be.revertedWithCustomError(depository, 'E10');

    await expect(
      depository
        .connect(tower)
        .watchtowerCounterDispute(
          right.entityId,
          finalization,
          lastResortWindowSeconds,
          appointmentSequence,
          ownerAuthorization,
        ),
    )
      .to.emit(depository, 'CounterDisputeRegistered')
      .withArgs(right.entityId, left.entityId, finalNonce, true, finalProofbodyHash,
        abi.encode([PROOF_BODY_ABI], [finalProofbody]));

    // Owner ruling: once T is reached and the dispute is still open, an authorized
    // watchtower may rescue/finalize immediately with zero post-T lockout.
    await time.setNextBlockTimestamp(Number(timeoutTimestamp));
    await expect(depository.connect(tower).watchtowerCounterDispute(
      right.entityId, unsafeFinalization, lastResortWindowSeconds, appointmentSequence, unsafeOwnerAuthorization,
    )).to.be.revertedWithCustomError(depository, 'E10');
    await expect(
      depository
        .connect(tower)
        .watchtowerCounterDispute(
          right.entityId,
          finalization,
          lastResortWindowSeconds,
          appointmentSequence,
          ownerAuthorization,
        ),
    )
      .to.emit(depository, 'WatchtowerCounterDisputeExecuted')
      .withArgs(tower.address, right.entityId, left.entityId, finalNonce, appointmentSequence);

    const finalizedAccount = await depository._accounts(acctKey);
    const collateralAfter = await depository._collaterals(acctKey, tokenId);
    expect(finalizedAccount.nonce).to.equal(nextNonceEpoch(finalNonce));
    expect(finalizedAccount.disputeHash).to.equal(ethers.ZeroHash);
    expect(collateralAfter.collateral).to.equal(0n);
    expect(decodeInt512(collateralAfter.ondelta)).to.equal(0n);
    expect(await depository._reserves(left.entityId, tokenId)).to.equal(800n);
    expect(await depository._reserves(right.entityId, tokenId)).to.equal(200n);
  });
});
