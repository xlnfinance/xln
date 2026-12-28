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
  proofBodyHash,
  proofBody,
} from '../proofs.ts';
import { deployFixture } from '../fixture.ts';

describe('Depository', () => {
  it('lets only the non-starter finalize a newer jointly signed counter-proof', async function () {
    const { depository, user0, user1 } = await loadFixture(deployFixture);

    const [left, right] = orderedActors(lazyActor(user0, 0), lazyActor(user1, 1));
    const tokenId = 1n;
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
    const collateralBefore = await depository._collaterals(acctKey, tokenId);
    expect(collateralBefore.collateral).to.equal(300n);
    expect(decodeInt512(collateralBefore.ondelta)).to.equal(300n);

    const initialProofbody = proofBody([0n], [tokenId]);
    const initialProofbodyHash = proofBodyHash(initialProofbody);
    const starterInitialArguments = '0x';
    const disputeNonce = 1n;
    const startHash = await disputeProofHash(depository, acctKey, disputeNonce, initialProofbodyHash);
    const startSig = signEntityHash(right.entityId, startHash, right.privateKey);
    const disputeStart = {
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
    };
    const startBatch = emptyBatch({ disputeStarts: [disputeStart] });
    const start = await signDepositoryBatch(depository, left.entityId, left.privateKey, startBatch);
    const startResponse = await depository
      .connect(left.signer)
      .processBatch(start.entityId, start.encodedBatch, start.hankoData, start.nonce);
    await expect(startResponse).to.emit(depository, 'DisputeStarted');

    const startReceipt = await startResponse.wait();
    const disputeStarted = startReceipt!.logs
      .map((log) => {
        try {
          return depository.interface.parseLog(log);
        } catch {
          return null;
        }
      })
      .find((parsed) => parsed?.name === 'DisputeStarted');
    expect(disputeStarted).to.not.equal(undefined);
    expect(disputeStarted!.args[0]).to.equal(left.entityId);
    expect(disputeStarted!.args[1]).to.equal(right.entityId);
    expect(disputeStarted!.args[2]).to.equal(disputeNonce);
    expect(disputeStarted!.args[3]).to.equal(false);
    expect(disputeStarted!.args[4]).to.equal(initialProofbodyHash);
    expect(disputeStarted!.args[5]).to.equal(TEST_WATCH_SEED);
    expect(disputeStarted!.args[6]).to.equal(starterInitialArguments);
    expect(disputeStarted!.args[7]).to.equal('0x');
    expect(disputeStarted!.args[8]).to.equal(ethers.ZeroHash);
    const disputeTimeout = disputeStarted!.args[9] as bigint;
    const disputeStartTimestamp = disputeStarted!.args[10] as bigint;
    expect(disputeTimeout).to.equal(disputeStartTimestamp + 100n);

    const startedAccount = await depository._accounts(acctKey);
    expect(startedAccount.nonce).to.equal(disputeNonce);
    expect(startedAccount.disputeHash).to.not.equal(ethers.ZeroHash);
    expect(startedAccount.disputeTimeout).to.equal(disputeTimeout);
    expect(startedAccount.disputeStartTimestamp).to.equal(disputeStartTimestamp);

    const finalNonce = 2n;
    const finalProofbody = proofBody([-200n], [tokenId]);
    const finalProofbodyHash = proofBodyHash(finalProofbody);
    const finalHash = await disputeProofHash(depository, acctKey, finalNonce, finalProofbodyHash);
    const staleVictimSignature = signEntityHash(right.entityId, finalHash, right.privateKey);
    const starterFinalization = {
      counterentity: right.entityId,
      initialNonce: disputeNonce,
      finalNonce,
      proposerIsLeft: false,
      initialProofbodyHash,
      finalProofbody,
      starterArguments: '0x',
      otherArguments: '0x',
      sig: staleVictimSignature,
      startedByLeft: true,
      cooperative: false,
    };
    const starterFinal = await signDepositoryBatch(
      depository,
      left.entityId,
      left.privateKey,
      emptyBatch({ disputeFinalizations: [starterFinalization] }),
    );
    await expect(
      depository
        .connect(left.signer)
        .processBatch(starterFinal.entityId, starterFinal.encodedBatch, starterFinal.hankoData, starterFinal.nonce),
    ).to.be.revertedWithCustomError(depository, 'E2');

    const counterpartyFinalization = {
      ...starterFinalization,
      counterentity: left.entityId,
      proposerIsLeft: true,
      sig: signEntityHash(
        left.entityId,
        await disputeProofHash(depository, acctKey, finalNonce, finalProofbodyHash, TEST_WATCH_SEED, true),
        left.privateKey,
      ),
    };
    const final = await signDepositoryBatch(
      depository,
      right.entityId,
      right.privateKey,
      emptyBatch({ disputeFinalizations: [counterpartyFinalization] }),
    );

    // This newer signed state has no Pull. Prove the success below is truly
    // before timeout: waiting would add no evidence and would only let the
    // starter delay adoption of a state it already signed.
    expect(BigInt(await time.latest())).to.be.lessThan(disputeTimeout);

    await expect(depository.connect(right.signer).processBatch(final.entityId, final.encodedBatch, final.hankoData, final.nonce))
      .to.emit(depository, 'DisputeFinalized')
      .withArgs(
        right.entityId,
        left.entityId,
        disputeNonce,
        finalProofbodyHash,
        ethers.keccak256(abi.encode(
          ['bytes32', 'uint256', 'bool', 'bool', 'bytes32', 'bytes32', 'bytes32'],
          [initialProofbodyHash, finalNonce, true, true, ethers.keccak256('0x'), ethers.keccak256('0x'),
            ethers.keccak256(counterpartyFinalization.sig)],
        )),
        abi.encode([PROOF_BODY_ABI], [finalProofbody]),
        [
          counterpartyFinalization.initialProofbodyHash,
          counterpartyFinalization.finalNonce,
          counterpartyFinalization.proposerIsLeft,
          counterpartyFinalization.startedByLeft,
          ethers.keccak256(counterpartyFinalization.starterArguments),
          counterpartyFinalization.otherArguments,
          counterpartyFinalization.sig,
        ],
      );

    const finalizedAccount = await depository._accounts(acctKey);
    const collateralAfter = await depository._collaterals(acctKey, tokenId);
    expect(finalizedAccount.nonce).to.equal(nextNonceEpoch(finalNonce));
    expect(finalizedAccount.disputeHash).to.equal(ethers.ZeroHash);
    expect(finalizedAccount.disputeTimeout).to.equal(0n);
    expect(collateralAfter.collateral).to.equal(0n);
    expect(decodeInt512(collateralAfter.ondelta)).to.equal(0n);
    expect(await depository._reserves(left.entityId, tokenId)).to.equal(800n);
    expect(await depository._reserves(right.entityId, tokenId)).to.equal(200n);
  });
});
