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
  disputeProofHash,
  proofBodyHash,
  proofBody,
  encodeClauseEvaluatorArguments,
} from '../proofs.ts';
import { deployFixture } from '../fixture.ts';

describe('Depository', () => {
  it('accepts full Int512 proof deltas and rejects values outside the ABI domain', async function () {
    const { depository, user0, user1 } = await loadFixture(deployFixture);
    const [left, right] = orderedActors(lazyActor(user0, 0), lazyActor(user1, 1));
    const MAX_MONEY = 1n << 200n;
    const tokenId = 1n;
    const accountKey = await accountKeyFor(depository, left.entityId, right.entityId);
    const disputeNonce = 1n;

    const startBatch = async (offdelta: bigint) => {
      const proofbody = proofBody([offdelta], [tokenId]);
      const hash = proofBodyHash(proofbody);
      const startHash = await disputeProofHash(depository, accountKey, disputeNonce, hash);
      return signDepositoryBatch(
        depository,
        left.entityId,
        left.privateKey,
        emptyBatch({
          disputeStarts: [
            {
              counterentity: right.entityId,
              nonce: disputeNonce,
              proposerIsLeft: false,
              proofbodyHash: hash,
              initialProofbody: proofbody,
              watchSeed: TEST_WATCH_SEED,
              sig: signEntityHash(right.entityId, startHash, right.privateKey),
              starterInitialArguments: '0x',
              starterCounterArguments: '0x',
              starterCounterProofbodyHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
            },
          ],
        }),
      );
    };

    expect(() => proofBody([1n << 511n], [tokenId])).to.throw('ABI_MONEY_WIDTH:Int512');
    expect(() => proofBody([-(1n << 511n) - 1n], [tokenId])).to.throw('ABI_MONEY_WIDTH:Int512');
    for (const offdelta of [MAX_MONEY + 1n, -(MAX_MONEY + 1n), (1n << 511n) - 1n, -(1n << 511n)]) {
      await loadFixture(deployFixture);
      const start = await startBatch(offdelta);
      await expect(
        depository.connect(left.signer).processBatch(start.entityId, start.encodedBatch, start.hankoData, start.nonce),
      ).to.emit(depository, 'DisputeStarted');
      expect((await depository._accounts(accountKey)).disputeHash).to.not.equal(ethers.ZeroHash);
      expect(await depository.entityNonces(left.entityId)).to.equal(1n);
    }
  });

  it('executes the runtime maximum swap book inside the bounded transformer call', async function () {
    const { depository, buildTimedOutTransformerFinalization } = await loadFixture(deployFixture);
    const ClauseEvaluator = await ethers.getContractFactory('ClauseEvaluator');
    const transformer = await ClauseEvaluator.deploy();
    await transformer.waitForDeployment();
    const tokenA = 109n;
    const tokenB = 110n;
    // MAX_DISPUTE_STARTER_ARGUMENT_BYTES = 32 KiB (32,768 B); 500 swap fills = 32,224 B.
    const swapCount = 500;
    const encodedBatch = await transformer.encodeBatch({
      payment: [],
      swap: Array.from({ length: swapCount }, () => ({
        flags: 1,
        addDeltaIndex: 0,
        addAmount: 1n,
        subDeltaIndex: 1,
        subAmount: 1n,
      })),
      loans: [], pull: [],
    });
    const fullFillArguments = encodeClauseEvaluatorArguments(
      Array.from({ length: swapCount }, () => ({ give: 1n, want: 1n })),
    );
    const rightArguments = abi.encode(['bytes[]'], [[fullFillArguments]]);
    const dispute = await buildTimedOutTransformerFinalization(
      depository,
      [tokenA, tokenB],
      [-100n, -100n],
      [
        {
          transformerAddress: await transformer.getAddress(),
          encodedBatch,
          allowances: [
            { deltaIndex: 0n, rightAllowance: 0n, leftAllowance: BigInt(swapCount) },
            { deltaIndex: 1n, rightAllowance: BigInt(swapCount), leftAllowance: 0n },
          ],
        },
      ],
      { rightArguments },
    );

    // Dynamic right-side fill evidence belongs to the non-starter. Rebuild
    // only the outer batch orientation so Bob submits his own arguments;
    // Alice must never impersonate them even after timeout.
    const nonstarterFinal = await signDepositoryBatch(
      depository,
      dispute.right.entityId,
      dispute.right.privateKey,
      emptyBatch({
        disputeFinalizations: [{
          ...dispute.finalization,
          counterentity: dispute.left.entityId,
        }],
      }),
    );

    const tx = await depository
      .connect(dispute.right.signer)
      .processBatch(nonstarterFinal.entityId, nonstarterFinal.encodedBatch, nonstarterFinal.hankoData, nonstarterFinal.nonce, {
        gasLimit: 15_000_000n,
      });
    const receipt = await tx.wait();
    expect((await depository._accounts(dispute.accountKey)).disputeHash).to.equal(ethers.ZeroHash);
    expect(receipt?.gasUsed).to.be.lessThan(15_000_000n);
  });
});
