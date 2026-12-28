import { expect } from 'chai';
import { emptyBatch } from '../../../helpers/hanko.ts';
import {
  ethers,
  loadFixture,
  abi,
  TEST_WATCH_SEED,
  lazyActor,
  orderedActors,
  signDepositoryBatch,
  signEntityHash,
  accountKeyFor,
  cooperativeUpdateHash,
  proofBodyHash,
  proofBody,
} from '../proofs.ts';
import { deployFixture } from '../fixture.ts';

describe('Depository', () => {
  it('rejects unsafe Account and outer batch nonces at the Solidity write boundary', async function () {
    const { depository, user0, user1 } = await loadFixture(deployFixture);
    const [left, right] = orderedActors(lazyActor(user0, 0), lazyActor(user1, 1));
    const maxSafeNonce = 9_007_199_254_740_991n;
    const acctKey = await accountKeyFor(depository, left.entityId, right.entityId);
    const diffs = [{
      tokenId: 1n,
      leftDiff: 0n,
      rightDiff: 0n,
      collateralDiff: 0n,
      ondeltaDiff: 0n,
    }];
    const settlementHash = await cooperativeUpdateHash(depository, acctKey, maxSafeNonce, diffs);
    const batch = emptyBatch({
      settlements: [{
        leftEntity: left.entityId,
        rightEntity: right.entityId,
        diffs,
        forgiveDebts: [],
        sig: signEntityHash(right.entityId, settlementHash, right.privateKey),
        nonce: maxSafeNonce,
      }],
    });
    const signed = await signDepositoryBatch(depository, left.entityId, left.privateKey, batch);
    const expectUnsafeBatch = async (unsafeBatch: Record<string, unknown>): Promise<void> => {
      const candidate = await signDepositoryBatch(depository, left.entityId, left.privateKey, unsafeBatch);
      await expect(
        depository.connect(left.signer).processBatch(
          candidate.entityId,
          candidate.encodedBatch,
          candidate.hankoData,
          candidate.nonce,
        ),
      ).to.be.revertedWithCustomError(depository, 'E10');
      expect(await depository.entityNonces(left.entityId)).to.equal(0n);
    };
    await expectUnsafeBatch(batch);
    await expectUnsafeBatch(emptyBatch({
      collateralToReserve: [{
        counterparty: right.entityId,
        tokenId: 1n,
        amount: 1n,
        nonce: maxSafeNonce,
        sig: '0x',
      }],
    }));
    const emptyProof = proofBody([], []);
    const emptyProofHash = proofBodyHash(emptyProof);
    await expectUnsafeBatch(emptyBatch({
      disputeStarts: [{
        counterentity: right.entityId,
        nonce: maxSafeNonce,
        proposerIsLeft: false,
        proofbodyHash: emptyProofHash,
        initialProofbody: emptyProof,
        watchSeed: TEST_WATCH_SEED,
        sig: '0x',
        starterInitialArguments: '0x',
        starterCounterArguments: '0x',
        starterCounterProofbodyHash: ethers.ZeroHash,
      }],
    }));
    await expectUnsafeBatch(emptyBatch({
      counterDisputes: [{
        counterentity: right.entityId,
        initialNonce: maxSafeNonce,
        initialProofbodyHash: emptyProofHash,
        counterNonce: maxSafeNonce,
        proposerIsLeft: false,
        counterProofbody: emptyProof,
        sig: '0x',
      }],
    }));
    await expectUnsafeBatch(emptyBatch({
      disputeFinalizations: [{
        counterentity: right.entityId,
        initialNonce: maxSafeNonce,
        finalNonce: maxSafeNonce,
        proposerIsLeft: false,
        initialProofbodyHash: emptyProofHash,
        finalProofbody: emptyProof,
        starterArguments: '0x',
        otherArguments: '0x',
        sig: '0x',
        startedByLeft: true,
        cooperative: false,
      }],
    }));
    await expect(
      depository.connect(left.signer).processBatch(left.entityId, '0x', '0x', maxSafeNonce + 1n),
    ).to.be.revertedWithCustomError(depository, 'E10');
    expect(await depository.entityNonces(left.entityId)).to.equal(0n);
    expect((await depository._accounts(acctKey)).nonce).to.equal(0n);
  });
  it('reserves the maximum safe nonce for one unilateral finalization successor', async function () {
    const { depository, buildTimedOutTransformerFinalization } = await loadFixture(deployFixture);
    const maxSafeNonce = 9_007_199_254_740_991n;
    const dispute = await buildTimedOutTransformerFinalization(
      depository,
      [],
      [],
      [],
      { skipFunding: true, disputeNonce: maxSafeNonce - 1n },
    );
    await expect(
      depository
        .connect(dispute.left.signer)
        .processBatch(dispute.final.entityId, dispute.final.encodedBatch, dispute.final.hankoData, dispute.final.nonce),
    )
      .to.emit(depository, 'DisputeFinalized')
      .withArgs(
        dispute.left.entityId,
        dispute.right.entityId,
        maxSafeNonce - 1n,
        proofBodyHash(proofBody([], [])),
        ethers.keccak256(abi.encode(
          ['bytes32', 'uint256', 'bool', 'bool', 'bytes32', 'bytes32', 'bytes32'],
          [
            proofBodyHash(proofBody([], [])),
            maxSafeNonce - 1n,
            false,
            true,
            ethers.keccak256(dispute.finalization.starterArguments as string),
            ethers.keccak256(dispute.finalization.otherArguments as string),
            ethers.keccak256('0x'),
          ],
        )),
        '0x',
        [
          dispute.finalization.initialProofbodyHash,
          dispute.finalization.finalNonce,
          dispute.finalization.proposerIsLeft,
          dispute.finalization.startedByLeft,
          ethers.keccak256(dispute.finalization.starterArguments as string),
          dispute.finalization.otherArguments,
          dispute.finalization.sig,
        ],
      );
    expect((await depository._accounts(dispute.accountKey)).nonce).to.equal(maxSafeNonce);
  });
});
