import { expect } from 'chai';
import { emptyBatch } from '../../../helpers/hanko.ts';
import {
  ethers,
  loadFixture,
  TEST_WATCH_SEED,
  lazyActor,
  orderedActors,
  signDepositoryBatch,
  signEntityHash,
  accountKeyFor,
  advancePastDisputeTimeout,
  disputeProofHash,
  proofBodyHash,
  proofBody,
} from '../proofs.ts';
import { deployFixture } from '../fixture.ts';

describe('Depository', () => {
  it('treats malformed dispute argument wrappers as empty evidence', async function () {
    const { depository, user0, user1 } = await loadFixture(deployFixture);
    const ClauseEvaluator = await ethers.getContractFactory('ClauseEvaluator');
    const transformer = await ClauseEvaluator.deploy();
    await transformer.waitForDeployment();

    const [left, right] = orderedActors(lazyActor(user0, 0), lazyActor(user1, 1));
    const encodedSwapBatch = await transformer.encodeBatch({
      payment: [],
      swap: [
        {
          flags: 0,
          addDeltaIndex: 0,
          addAmount: 100n,
          subDeltaIndex: 1,
          subAmount: 100n,
        },
      ],
      loans: [], pull: [],
    });
    const proofbody = proofBody(
      [0n, 0n],
      [1n, 2n],
      [
        {
          transformerAddress: await transformer.getAddress(),
          encodedBatch: encodedSwapBatch,
          allowances: [
            { deltaIndex: 0n, rightAllowance: 0n, leftAllowance: 100n },
            { deltaIndex: 1n, rightAllowance: 100n, leftAllowance: 0n },
          ],
        },
      ],
    );
    const proofbodyHash = proofBodyHash(proofbody);
    const starterInitialArguments = '0x1234';
    const disputeNonce = 1n;
    const acctKey = await accountKeyFor(depository, left.entityId, right.entityId);
    const startHash = await disputeProofHash(depository, acctKey, disputeNonce, proofbodyHash);
    const startSig = signEntityHash(right.entityId, startHash, right.privateKey);
    const startBatch = emptyBatch({
      disputeStarts: [
        {
          counterentity: right.entityId,
          nonce: disputeNonce,
          proposerIsLeft: false,
          proofbodyHash,
          initialProofbody: proofbody,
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
    await advancePastDisputeTimeout(depository, left.entityId, right.entityId);

    const finalization = {
      counterentity: right.entityId,
      initialNonce: disputeNonce,
      finalNonce: disputeNonce,
      initialProofbodyHash: proofbodyHash,
      finalProofbody: proofbody,
      starterArguments: starterInitialArguments,
      otherArguments: '0x',
      sig: '0x',
      startedByLeft: true,
      cooperative: false,
    };
    const submit = async (args: typeof finalization) => {
      const batch = emptyBatch({ disputeFinalizations: [args] });
      const tx = await signDepositoryBatch(depository, left.entityId, left.privateKey, batch);
      return depository.connect(left.signer).processBatch(tx.entityId, tx.encodedBatch, tx.hankoData, tx.nonce);
    };
    const oversized = ethers.hexlify(new Uint8Array(32 * 1024 + 1));
    const active = await depository._accounts(acctKey);
    for (const side of ['starterArguments', 'otherArguments']) {
      await expect(submit({ ...finalization, [side]: oversized })).to.be.revertedWithCustomError(depository, 'E10');
      expect((await depository._accounts(acctKey)).disputeHash).to.equal(active.disputeHash);
      expect(await depository.entityNonces(left.entityId)).to.equal(start.nonce);
    }
    await expect(submit(finalization)).to.emit(depository, 'DisputeFinalized');
    expect((await depository._accounts(acctKey)).disputeHash).to.equal(ethers.ZeroHash);
    expect(await depository._reserves(left.entityId, 1n)).to.equal(0n);
    expect(await depository._reserves(right.entityId, 2n)).to.equal(0n);
  });

  it('never accepts starter argument blobs that cannot be repeated inside a 15M-gas finalization', async function () {
    const { depository, user0, user1 } = await loadFixture(deployFixture);
    const [left, right] = orderedActors(lazyActor(user0, 0), lazyActor(user1, 1));
    const finalProofbody = proofBody([], []);
    const finalProofbodyHash = proofBodyHash(finalProofbody);
    const acctKey = await accountKeyFor(depository, left.entityId, right.entityId);
    const disputeNonce = 1n;
    // Two 168 KiB blobs fit the start transaction today, but finalization must
    // repeat both and duplicate the selected starter side. The accepted start
    // must therefore either be rejected by the argument budget or remain
    // executable within the jurisdiction's 15M-gas liveness envelope.
    const starterInitialArguments = `0x${'ff'.repeat(168 * 1024)}`;
    const starterCounterArguments = `0x${'ee'.repeat(168 * 1024)}`;
    const startHash = await disputeProofHash(depository, acctKey, disputeNonce, finalProofbodyHash);
    const start = await signDepositoryBatch(
      depository,
      left.entityId,
      left.privateKey,
      emptyBatch({
        disputeStarts: [
          {
            counterentity: right.entityId,
            nonce: disputeNonce,
            proofbodyHash: finalProofbodyHash,
            initialProofbody: finalProofbody,
            watchSeed: TEST_WATCH_SEED,
            sig: signEntityHash(right.entityId, startHash, right.privateKey),
            starterInitialArguments,
            starterCounterArguments,
            starterCounterProofbodyHash: ethers.ZeroHash,
          },
        ],
      }),
    );

    try {
      const startTx = await depository
        .connect(left.signer)
        .processBatch(start.entityId, start.encodedBatch, start.hankoData, start.nonce, { gasLimit: 15_000_000n });
      await startTx.wait();
    } catch (error) {
      expect(String(error)).to.contain('E10');
      return;
    }

    await advancePastDisputeTimeout(depository, left.entityId, right.entityId);
    const final = await signDepositoryBatch(
      depository,
      left.entityId,
      left.privateKey,
      emptyBatch({
        disputeFinalizations: [
          {
            counterentity: right.entityId,
            initialNonce: disputeNonce,
            finalNonce: disputeNonce,
            initialProofbodyHash: finalProofbodyHash,
            finalProofbody,
            starterArguments: starterInitialArguments,
            otherArguments: '0x',
            sig: '0x',
            startedByLeft: true,
            cooperative: false,
          },
        ],
      }),
    );
    await expect(
      depository
        .connect(left.signer)
        .processBatch(final.entityId, final.encodedBatch, final.hankoData, final.nonce, { gasLimit: 15_000_000n }),
    ).to.emit(depository, 'DisputeFinalized');
    expect((await depository._accounts(acctKey)).disputeHash).to.equal(ethers.ZeroHash);
  });

  it('never accepts a signed proof body that cannot be revealed inside a 15M-gas finalization', async function () {
    const { depository, user0, user1 } = await loadFixture(deployFixture);
    const [left, right] = orderedActors(lazyActor(user0, 0), lazyActor(user1, 1));
    const oversizedProofbody = proofBody(
      [],
      [],
      [
        {
          transformerAddress: user0.address,
          // Just above the 176 KiB signed-body cap while still below the 15M
          // intrinsic calldata floor, so the contract itself must reject E10.
          encodedBatch: `0x${'dd'.repeat(180 * 1024)}`,
          allowances: [],
        },
      ],
    );
    const oversizedProofbodyHash = proofBodyHash(oversizedProofbody);
    const acctKey = await accountKeyFor(depository, left.entityId, right.entityId);
    const disputeNonce = 1n;
    const startHash = await disputeProofHash(depository, acctKey, disputeNonce, oversizedProofbodyHash);
    const start = await signDepositoryBatch(
      depository,
      left.entityId,
      left.privateKey,
      emptyBatch({
        disputeStarts: [
          {
            counterentity: right.entityId,
            nonce: disputeNonce,
            proofbodyHash: oversizedProofbodyHash,
            initialProofbody: oversizedProofbody,
            watchSeed: TEST_WATCH_SEED,
            sig: signEntityHash(right.entityId, startHash, right.privateKey),
            starterInitialArguments: '0x',
            starterCounterArguments: '0x',
        starterCounterProofbodyHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
          },
        ],
      }),
    );
    await expect(
      depository
        .connect(left.signer)
        .processBatch(start.entityId, start.encodedBatch, start.hankoData, start.nonce, { gasLimit: 15_000_000n }),
    ).to.be.revertedWithCustomError(depository, 'E10');
    expect((await depository._accounts(acctKey)).disputeHash).to.equal(ethers.ZeroHash);
  });
});
