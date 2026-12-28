import { expect } from 'chai';
import { emptyBatch } from '../../../helpers/hanko.ts';
import { ethers, loadFixture, abi, TRANSFORMER_MODE, signDepositoryBatch } from '../proofs.ts';
import { deployFixture } from '../fixture.ts';

describe('Depository', () => {
  it('keeps the dispute active when any signed transformer cannot execute exactly', async function () {
    const failureModes = [
      'no-code',
      'revert',
      'out-of-gas',
      'malformed-batch',
      'short-return',
      'wrong-length',
      'malformed-return',
      'return-bomb',
    ] as const;

    for (const failureMode of failureModes) {
      const { depository: target, buildTimedOutTransformerFinalization } = await loadFixture(deployFixture);
      const Harness = await ethers.getContractFactory('TransformerLivenessHarness');
      const harness = await Harness.deploy();
      await harness.waitForDeployment();
      const [, , noCodeSigner] = await ethers.getSigners();
      const tokenId = 101n;
      const mode = {
        revert: TRANSFORMER_MODE.revertCall,
        'out-of-gas': TRANSFORMER_MODE.exhaustGas,
        'short-return': TRANSFORMER_MODE.shortReturn,
        'wrong-length': TRANSFORMER_MODE.wrongLength,
        'malformed-return': TRANSFORMER_MODE.malformedReturn,
        'return-bomb': TRANSFORMER_MODE.returnBomb,
      }[failureMode as Exclude<typeof failureMode, 'no-code' | 'malformed-batch'>];
      const transformerAddress = failureMode === 'no-code'
        ? noCodeSigner.address
        : await harness.getAddress();
      const encodedBatch = failureMode === 'no-code'
        ? '0x'
        : failureMode === 'malformed-batch'
          ? '0x1234'
          : await harness.encode(mode, 0n, 0n, tokenId);
      const dispute = await buildTimedOutTransformerFinalization(
        target,
        [tokenId],
        [-100n],
        [{
          transformerAddress,
          encodedBatch,
          allowances: [{ deltaIndex: 0n, rightAllowance: 100n, leftAllowance: 100n }],
        }],
      );

      await expect(
        target
          .connect(dispute.left.signer)
          .processBatch(dispute.final.entityId, dispute.final.encodedBatch, dispute.final.hankoData, dispute.final.nonce, {
            gasLimit: 15_000_000n,
          }),
        failureMode,
      ).to.be.revertedWithCustomError(target, 'TransformerExecutionFailed');
      expect((await target._accounts(dispute.accountKey)).disputeHash, failureMode)
        .to.not.equal(ethers.ZeroHash);
      expect(await target._reserves(dispute.left.entityId, tokenId), failureMode).to.equal(0n);
      expect(await target._reserves(dispute.right.entityId, tokenId), failureMode).to.equal(0n);
    }
  });

  it('reverts caller gas starvation without consuming the active dispute', async function () {
    const { depository, buildTimedOutTransformerFinalization } = await loadFixture(deployFixture);
    const Harness = await ethers.getContractFactory('TransformerLivenessHarness');
    const harness = await Harness.deploy();
    await harness.waitForDeployment();
    const tokenId = 115n;
    const transformerAddress = await harness.getAddress();
    const encodedBatch = await harness.encode(TRANSFORMER_MODE.add, 0n, 10n, tokenId);
    const transformers = [{
      transformerAddress,
      encodedBatch,
      allowances: [{ deltaIndex: 0n, rightAllowance: 0n, leftAllowance: 10n }],
    }];
    const dispute = await buildTimedOutTransformerFinalization(
      depository,
      [tokenId],
      [-100n],
      transformers,
    );

    // Measure the starvation limit instead of hardcoding it: bisect eth_call for the least gas at which
    // this exact finalization succeeds. One gas below, the caller cannot cover the transformer budget
    // (argument decode + settlement reserve) and must get exactly the budget error, never a starved run.
    const finalizeArgs = [dispute.final.entityId, dispute.final.encodedBatch, dispute.final.hankoData, dispute.final.nonce] as const;
    const finalizer = depository.connect(dispute.left.signer);
    const succeeds = (gasLimit: bigint) => finalizer.processBatch.staticCall(...finalizeArgs, { gasLimit })
      .then(() => true, () => false);
    let [starvedGas, finalizeGas] = [0n, 15_000_000n];
    expect(await succeeds(finalizeGas)).to.equal(true);
    while (finalizeGas - starvedGas > 1n) {
      const midpoint = (starvedGas + finalizeGas) / 2n;
      [starvedGas, finalizeGas] = (await succeeds(midpoint)) ? [starvedGas, midpoint] : [midpoint, finalizeGas];
    }
    await expect(finalizer.processBatch(...finalizeArgs, { gasLimit: starvedGas }))
      .to.be.revertedWithCustomError(depository, 'TransformerGasBudgetUnavailable');
    expect((await depository._accounts(dispute.accountKey)).disputeHash).to.not.equal(ethers.ZeroHash);

    await expect(
      depository
        .connect(dispute.left.signer)
        .processBatch(dispute.final.entityId, dispute.final.encodedBatch, dispute.final.hankoData, dispute.final.nonce, {
          gasLimit: 15_000_000n,
        }),
    ).to.emit(depository, 'DisputeFinalized');
    expect((await depository._accounts(dispute.accountKey)).disputeHash).to.equal(ethers.ZeroHash);
  });

  it('rejects over-budget transformer arguments without consuming the active dispute', async function () {
    const { depository, buildTimedOutTransformerFinalization } = await loadFixture(deployFixture);
    const Harness = await ethers.getContractFactory('TransformerLivenessHarness');
    const harness = await Harness.deploy();
    await harness.waitForDeployment();
    const tokenId = 113n;
    const oversizedArgument = `0x${'00'.repeat(512 * 1024)}`;
    const oversizedArgumentList = abi.encode(['bytes[]'], [[oversizedArgument]]);
    const dispute = await buildTimedOutTransformerFinalization(
      depository,
      [tokenId],
      [-100n],
      [
        {
          transformerAddress: await harness.getAddress(),
          encodedBatch: await harness.encode(TRANSFORMER_MODE.add, 0n, 10n, tokenId),
          allowances: [{ deltaIndex: 0n, rightAllowance: 0n, leftAllowance: 10n }],
        },
      ],
    );

    const oversizedFinal = await signDepositoryBatch(
      depository,
      dispute.left.entityId,
      dispute.left.privateKey,
      emptyBatch({
        disputeFinalizations: [
          {
            ...dispute.finalization,
            otherArguments: oversizedArgumentList,
          },
        ],
      }),
    );
    await expect(
      depository
        .connect(dispute.left.signer)
        .processBatch(oversizedFinal.entityId, oversizedFinal.encodedBatch, oversizedFinal.hankoData, oversizedFinal.nonce, {
          gasLimit: 15_000_000n,
        }),
    ).to.be.revertedWithCustomError(depository, 'E10');
    expect((await depository._accounts(dispute.accountKey)).disputeHash).to.not.equal(ethers.ZeroHash);

    const tx = await depository
      .connect(dispute.left.signer)
      .processBatch(dispute.final.entityId, dispute.final.encodedBatch, dispute.final.hankoData, dispute.final.nonce, {
        gasLimit: 15_000_000n,
      });
    const receipt = await tx.wait();
    expect((await depository._accounts(dispute.accountKey)).disputeHash).to.equal(ethers.ZeroHash);
    expect(receipt?.gasUsed).to.be.lessThan(15_000_000n);
  });

  it('executes a near-limit valid signed transformer batch within the 15M envelope', async function () {
    const { depository, buildTimedOutTransformerFinalization } = await loadFixture(deployFixture);
    const Harness = await ethers.getContractFactory('TransformerLivenessHarness');
    const harness = await Harness.deploy();
    await harness.waitForDeployment();
    const tokenId = 114n;
    const prefix = (await harness.encode(TRANSFORMER_MODE.add, 0n, 10n, tokenId)).slice(2);
    const nearLimitBatch = `0x${prefix}${'00'.repeat(168 * 1024 - prefix.length / 2)}`;
    const dispute = await buildTimedOutTransformerFinalization(
      depository,
      [tokenId],
      [-100n],
      [
        {
          transformerAddress: await harness.getAddress(),
          encodedBatch: nearLimitBatch,
          allowances: [{ deltaIndex: 0n, rightAllowance: 0n, leftAllowance: 10n }],
        },
      ],
    );

    const tx = await depository
      .connect(dispute.left.signer)
      .processBatch(dispute.final.entityId, dispute.final.encodedBatch, dispute.final.hankoData, dispute.final.nonce, {
        gasLimit: 15_000_000n,
      });
    const receipt = await tx.wait();
    expect((await depository._accounts(dispute.accountKey)).disputeHash).to.equal(ethers.ZeroHash);
    expect(receipt?.gasUsed).to.be.lessThan(15_000_000n);
  });
});
