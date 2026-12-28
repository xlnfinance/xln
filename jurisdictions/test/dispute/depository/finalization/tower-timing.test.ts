import { expect } from 'chai';
import { encodeSignedAmount } from '../../../../../core/protocol/crypto/abi-money.ts';
import { canonicalAccountKey, emptyBatch, mintListedReserve } from '../../../helpers/hanko.ts';
import {
  ethers,
  loadFixture,
  time,
  TEST_WATCH_SEED,
  lazyActor,
  orderedActors,
  signDepositoryBatch,
  signEntityHash,
  accountKeyFor,
  disputeProofHash,
  watchtowerCounterDisputeHash,
  proofBodyHash,
  proofBody,
  secret,
} from '../proofs.ts';
import { deployFixture } from '../fixture.ts';

describe('Depository', () => {
  // S..T lasts 17 seconds, with different response lengths on the two sides.
  // A full-duration appointment must still leave each first half to the owner.
  async function delegatedTiming(startedByLeft: boolean, withPayment = false) {
    const { depository, clauseEvaluator, user0, user1 } = await loadFixture(deployFixture);
    const [, , tower] = await ethers.getSigners();
    const [left, right] = orderedActors(lazyActor(user0, 0), lazyActor(user1, 1));
    const [starter, owner] = startedByLeft ? [left, right] : [right, left];
    const key = canonicalAccountKey(left.entityId, right.entityId);
    const timing = { leftResponseSeconds: 6, rightResponseSeconds: 11 };
    const initialProofbody = { ...proofBody([0n], [1n]), ...timing };
    const initialProofbodyHash = proofBodyHash(initialProofbody);
    const initialHash = await disputeProofHash(depository, key, 1n, initialProofbodyHash, TEST_WATCH_SEED, !startedByLeft);
    const start = await signDepositoryBatch(depository, starter.entityId, starter.privateKey, emptyBatch({
      disputeStarts: [{
        counterentity: owner.entityId, nonce: 1n, proposerIsLeft: !startedByLeft,
        proofbodyHash: initialProofbodyHash, initialProofbody, watchSeed: TEST_WATCH_SEED,
        sig: signEntityHash(owner.entityId, initialHash, owner.privateKey),
        starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofbodyHash: ethers.ZeroHash,
      }],
    }));
    await depository.connect(starter.signer).processBatch(start.entityId, start.encodedBatch, start.hankoData, start.nonce);
    const { disputeStartTimestamp: started, disputeTimeout: timeout } = await depository._accounts(key);
    expect(timeout - started).to.equal(17n);
    const deadline = timeout + 7n;
    const clauses = withPayment ? [{
      transformerAddress: await clauseEvaluator.getAddress(),
      encodedBatch: await clauseEvaluator.encodeBatch({
        payment: [{
          deltaIndex: 0n, amount: encodeSignedAmount(1n),
          revealedUntilTimestamp: deadline, hash: secret('owner-priority'),
        }],
        swap: [], pull: [], loans: [],
      }),
      allowances: [{ deltaIndex: 0n, leftAllowance: 1n, rightAllowance: 0n }],
    }] : [];
    const finalProofbody = { ...proofBody([0n], [1n], clauses), ...timing };
    const bodyHash = proofBodyHash(finalProofbody);
    const finalHash = await disputeProofHash(depository, key, 2n, bodyHash, TEST_WATCH_SEED, startedByLeft);
    const finalization = {
      counterentity: starter.entityId, initialNonce: 1n, finalNonce: 2n, proposerIsLeft: startedByLeft,
      initialProofbodyHash, finalProofbody, starterArguments: '0x', otherArguments: '0x',
      sig: signEntityHash(starter.entityId, finalHash, starter.privateKey), startedByLeft, cooperative: false,
    };
    const authorization = await watchtowerCounterDisputeHash(
      depository, tower.address, owner.entityId, starter.entityId, 2n, bodyHash, 17n, 1n,
    );
    const args = [owner.entityId, finalization, 17n, 1n,
      signEntityHash(owner.entityId, authorization, owner.privateKey)] as const;
    const delegated = depository.connect(tower).watchtowerCounterDispute;
    const probe = () => delegated.staticCall(...args);
    const submit = () => delegated(...args);
    const closeAsOwner = async () => {
      const batch = await signDepositoryBatch(depository, owner.entityId, owner.privateKey, emptyBatch({
        disputeFinalizations: [{ ...finalization, sig: '0x' }],
      }));
      return depository.connect(owner.signer).processBatch(batch.entityId, batch.encodedBatch, batch.hankoData, batch.nonce);
    };
    return { depository, clauseEvaluator, started, timeout, deadline, probe, submit, closeAsOwner };
  }

  for (const startedByLeft of [true, false]) {
    it(`reserves the first half for the owner, starter=${startedByLeft ? 'LEFT' : 'RIGHT'}`, async function () {
      const { depository, clauseEvaluator, started, timeout, deadline, probe, submit } =
        await delegatedTiming(startedByLeft, !startedByLeft);
      await time.increaseTo(Number(started + 8n));
      await expect(probe()).to.be.revertedWithCustomError(depository, 'E2');
      await time.increaseTo(Number(started + 9n));
      expect(await probe()).to.equal(true);
      await time.setNextBlockTimestamp(Number(started + 10n));
      await expect(submit()).to.emit(depository, 'CounterDisputeRegistered');

      // Owner ruling: post-T has no extra owner-priority lockout once T (and any
      // payment reveal cutoff) has passed; any open dispute may be rescued immediately.
      await time.increaseTo(Number(timeout));
      if (startedByLeft) {
        expect(await probe()).to.equal(true);
        await time.setNextBlockTimestamp(Number(timeout + 1n));
      } else {
        await expect(probe()).to.be.revertedWithCustomError(clauseEvaluator, 'RevealWindowActive').withArgs(deadline);
        await time.increaseTo(Number(deadline));
        await expect(probe()).to.be.revertedWithCustomError(clauseEvaluator, 'RevealWindowActive').withArgs(deadline);
        await time.increaseTo(Number(deadline + 1n));
        expect(await probe()).to.equal(true);
        await time.setNextBlockTimestamp(Number(deadline + 2n));
      }
      await expect(submit()).to.emit(depository, 'WatchtowerCounterDisputeExecuted');
    });
  }

  it('lets the owner finalize a selected counter at T while the tower can also rescue post-T', async function () {
    const { depository, started, timeout, submit, closeAsOwner } = await delegatedTiming(true);
    await time.setNextBlockTimestamp(Number(started + 9n));
    await expect(submit()).to.emit(depository, 'CounterDisputeRegistered');
    await time.setNextBlockTimestamp(Number(timeout));
    await expect(closeAsOwner()).to.emit(depository, 'DisputeFinalized');
  });

  it('allows immediate post-T rescue without prior pre-T registration while keeping pre-T owner priority', async function () {
    const { depository, started, timeout, probe, submit } = await delegatedTiming(true);
    await time.increaseTo(Number(started + 8n));
    await expect(probe()).to.be.revertedWithCustomError(depository, 'E2');
    await time.setNextBlockTimestamp(Number(timeout));
    await expect(submit()).to.emit(depository, 'WatchtowerCounterDisputeExecuted');
  });

  it('rejects watchtower counter-dispute from the wrong tower or without a newer signed proof', async function () {
    const { depository, user0, user1 } = await loadFixture(deployFixture);
    const [, , tower, wrongTower] = await ethers.getSigners();

    const [left, right] = orderedActors(lazyActor(user0, 0), lazyActor(user1, 1));
    const tokenId = 1n;
    const appointmentSequence = 3n;
    const lastResortWindowSeconds = 12n;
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
          proposerIsLeft: false,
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

    const currentTimestamp = BigInt(await time.latest());
    const timeoutTimestamp = (await depository._accounts(acctKey)).disputeTimeout;
    const lastResortStartTimestamp = timeoutTimestamp - lastResortWindowSeconds;
    if (lastResortStartTimestamp > currentTimestamp) {
      await time.increaseTo(Number(lastResortStartTimestamp));
    }

    await expect(
      depository
        .connect(wrongTower)
        .watchtowerCounterDispute(
          right.entityId,
          finalization,
          lastResortWindowSeconds,
          appointmentSequence,
          ownerAuthorization,
        ),
    ).to.be.revertedWithCustomError(depository, 'E4');

    const sameProof = {
      ...finalization,
      finalNonce: disputeNonce,
      sig: '0x',
    };
    await expect(
      depository
        .connect(tower)
        .watchtowerCounterDispute(
          right.entityId,
          sameProof,
          lastResortWindowSeconds,
          appointmentSequence,
          ownerAuthorization,
        ),
    ).to.be.revertedWithCustomError(depository, 'E2');
  });
});
