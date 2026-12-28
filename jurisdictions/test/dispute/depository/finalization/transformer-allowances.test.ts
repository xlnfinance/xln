import { expect } from 'chai';
import { type Depository } from '../../../../typechain-types/index.js';
import { decodeInt768, encodeInt768, decodeUint768 } from '../../../../../core/protocol/crypto/abi-money.ts';
import { PROOF_BODY_ABI } from '../../../../../core/protocol/dispute/proof-body.ts';
import { ethers, loadFixture, abi, TRANSFORMER_MODE, proofBody, encodeClauseEvaluatorArguments } from '../proofs.ts';
import { deployFixture } from '../fixture.ts';

describe('Depository', () => {
  it('reverts the whole signed transformer program when one clause mutates an unallowed token', async function () {
    const { depository, buildTimedOutTransformerFinalization } = await loadFixture(deployFixture);
    const Harness = await ethers.getContractFactory('TransformerLivenessHarness');
    const harness = await Harness.deploy();
    await harness.waitForDeployment();
    const transformerAddress = await harness.getAddress();
    const tokenA = 103n;
    const tokenB = 104n;
    const transformers = [
      {
        transformerAddress,
        encodedBatch: await harness.encode(TRANSFORMER_MODE.add, 0n, 20n, tokenA),
        allowances: [{ deltaIndex: 0n, rightAllowance: 0n, leftAllowance: 20n }],
      },
      {
        transformerAddress,
        encodedBatch: await harness.encode(TRANSFORMER_MODE.add, 1n, 50n, tokenB),
        allowances: [{ deltaIndex: 0n, rightAllowance: 0n, leftAllowance: 100n }],
      },
      {
        transformerAddress,
        encodedBatch: await harness.encode(TRANSFORMER_MODE.add, 0n, 10n, tokenA),
        allowances: [{ deltaIndex: 0n, rightAllowance: 0n, leftAllowance: 10n }],
      },
    ];
    const dispute = await buildTimedOutTransformerFinalization(
      depository,
      [tokenA, tokenB],
      [-100n, -100n],
      transformers,
    );

    await expect(
      depository
        .connect(dispute.left.signer)
        .processBatch(dispute.final.entityId, dispute.final.encodedBatch, dispute.final.hankoData, dispute.final.nonce, {
          gasLimit: 15_000_000n,
        }),
    ).to.be.revertedWithCustomError(depository, 'TransformerExecutionFailed');
    expect((await depository._accounts(dispute.accountKey)).disputeHash).to.not.equal(ethers.ZeroHash);
    expect(await depository._reserves(dispute.left.entityId, tokenA)).to.equal(0n);
    expect(await depository._reserves(dispute.right.entityId, tokenA)).to.equal(0n);
    expect(await depository._reserves(dispute.left.entityId, tokenB)).to.equal(0n);
    expect(await depository._reserves(dispute.right.entityId, tokenB)).to.equal(0n);
  });

  it('rejects out-of-range and duplicate transformer allowances', async function () {
    const invalidAllowances = [
      [{ deltaIndex: 1n, rightAllowance: 0n, leftAllowance: 50n }],
      [
        { deltaIndex: 0n, rightAllowance: 0n, leftAllowance: 25n },
        { deltaIndex: 0n, rightAllowance: 0n, leftAllowance: 25n },
      ],
    ];
    for (const allowances of invalidAllowances) {
      const { depository: target, buildTimedOutTransformerFinalization } = await loadFixture(deployFixture);
      const Harness = await ethers.getContractFactory('TransformerLivenessHarness');
      const harness = await Harness.deploy();
      await harness.waitForDeployment();
      const tokenId = 111n;
      await expect(
        buildTimedOutTransformerFinalization(
          target,
          [tokenId],
          [-100n],
          [{
            transformerAddress: await harness.getAddress(),
            encodedBatch: await harness.encode(TRANSFORMER_MODE.add, 0n, 50n, tokenId),
            allowances,
          }],
        ),
      ).to.be.revertedWithCustomError(target, 'E8');
    }
  });

  it('clamps oversized and int256-min transformer outputs to signed per-token holds', async function () {
    const { depository, registerFixedSupplyErc20, buildTimedOutTransformerFinalization, decodedEvents } = await loadFixture(deployFixture);
    const Harness = await ethers.getContractFactory('TransformerLivenessHarness');
    const harness = await Harness.deploy();
    await harness.waitForDeployment();
    const transformerAddress = await harness.getAddress();
    const tokenA = await registerFixedSupplyErc20(depository, 1_000n);
    const tokenB = await registerFixedSupplyErc20(depository, 1_000n);
    const int256Max = (1n << 255n) - 1n;
    const int256Min = -(1n << 255n);
    const transformers = [
      {
        transformerAddress,
        encodedBatch: await harness.encode(TRANSFORMER_MODE.absolute, 0n, int256Max, tokenA),
        allowances: [{ deltaIndex: 0n, rightAllowance: 0n, leftAllowance: 40n }],
      },
      {
        transformerAddress,
        encodedBatch: await harness.encode(TRANSFORMER_MODE.absolute, 1n, int256Min, tokenB),
        allowances: [{ deltaIndex: 1n, rightAllowance: 25n, leftAllowance: 0n }],
      },
    ];
    const dispute = await buildTimedOutTransformerFinalization(
      depository,
      [tokenA, tokenB],
      [-100n, -100n],
      transformers,
    );

    const tx = await depository
      .connect(dispute.left.signer)
      .processBatch(dispute.final.entityId, dispute.final.encodedBatch, dispute.final.hankoData, dispute.final.nonce, {
        gasLimit: 15_000_000n,
      });
    const receipt = await tx.wait();
    const clamps = decodedEvents(receipt, 'TransformerDeltaClamped');

    expect(clamps).to.have.length(2);
    expect(clamps.map(event => event.tokenId)).to.deep.equal([tokenA, tokenB]);
    expect(clamps.map(event => decodeInt768(event.appliedValue))).to.deep.equal([40n, -25n]);
    expect(await depository._reserves(dispute.left.entityId, tokenA)).to.equal(40n);
    expect(await depository._reserves(dispute.right.entityId, tokenA)).to.equal(60n);
    expect(await depository._reserves(dispute.right.entityId, tokenB)).to.equal(100n);
    expect(decodeUint768(await depository.debtOutstanding(dispute.left.entityId, tokenB))).to.equal(25n);
  });

  it('finalizes 500 swaps through Depository within the 32 KiB argument cap and 15M gas envelope', async function () {
    const { depository, clauseEvaluator, registerFixedSupplyErc20, buildTimedOutTransformerFinalization, decodedEvents } = await loadFixture(deployFixture);
    const tokenA = await registerFixedSupplyErc20(depository, 10_000n);
    const tokenB = await registerFixedSupplyErc20(depository, 10_000n);
    // MAX_DISPUTE_STARTER_ARGUMENT_BYTES = 32 KiB (32,768 B). ABI encoding of
    // bytes[] wrapping nested dynamic tuple of N (give, want) pairs is 224 + 64*N B;
    // 500 swaps = 32,224 B.
    const swapCount = 500;
    const encodedBatch = await clauseEvaluator.encodeBatch({ payment: [], loans: [], pull: [], swap:
      Array.from({ length: swapCount }, () => ({
        flags: 0, addDeltaIndex: 0, addAmount: 1n, subDeltaIndex: 1, subAmount: 1n,
      })),
    });
    const dispute = await buildTimedOutTransformerFinalization(depository, [tokenA, tokenB], [-100n, -100n], [{
      transformerAddress: await clauseEvaluator.getAddress(), encodedBatch,
      allowances: [
        { deltaIndex: 0n, leftAllowance: BigInt(swapCount), rightAllowance: 0n },
        { deltaIndex: 1n, leftAllowance: 0n, rightAllowance: BigInt(swapCount) },
      ],
    }], { leftArguments: abi.encode(['bytes[]'], [[encodeClauseEvaluatorArguments(Array.from({ length: swapCount }, () => ({ give: 1n, want: 1n })))]]) });
    const tx = await depository.connect(dispute.left.signer).processBatch(
      dispute.final.entityId,
      dispute.final.encodedBatch, dispute.final.hankoData, dispute.final.nonce, { gasLimit: 15_000_000n },
    );
    const receipt = await tx.wait();
    expect(receipt!.gasUsed).to.be.lessThanOrEqual(15_000_000n);
    expect((await depository._accounts(dispute.accountKey)).disputeHash).to.equal(ethers.ZeroHash);
    expect(decodedEvents(receipt, 'TransformerDeltaClamped')).to.have.length(0);
    expect(await depository._reserves(dispute.left.entityId, tokenA)).to.equal(100n);
    expect(await depository._reserves(dispute.right.entityId, tokenA)).to.equal(0n);
    expect(decodeUint768(await depository.debtOutstanding(dispute.right.entityId, tokenA))).to.equal(BigInt(swapCount - 100));
    expect(await depository._reserves(dispute.left.entityId, tokenB)).to.equal(0n);
    expect(await depository._reserves(dispute.right.entityId, tokenB)).to.equal(100n);
    expect(decodeUint768(await depository.debtOutstanding(dispute.left.entityId, tokenB))).to.equal(BigInt(swapCount));
    console.log(`${swapCount}-swap Depository finalization gasUsed=${receipt!.gasUsed}`);
  });

  it('clamps a wide transformer output to the full uint256 allowance band', async function () {
    const { depository, registerFixedSupplyErc20, buildTimedOutTransformerFinalization, decodedEvents } = await loadFixture(deployFixture);
    const Harness = await ethers.getContractFactory('TransformerLivenessHarness');
    const harness = await Harness.deploy();
    await harness.waitForDeployment();
    const MAX_MONEY = (1n << 256n) - 1n;
    const tokenId = await registerFixedSupplyErc20(depository, MAX_MONEY);
    const belowAllowance = encodeInt768(-MAX_MONEY - 1n);
    // Above uint256 is unrepresentable in the canonical contract ABI.
    const oversizedAllowance = proofBody([0n], [tokenId], [{
      transformerAddress: await harness.getAddress(), encodedBatch: '0x',
      allowances: [{ deltaIndex: 0n, rightAllowance: MAX_MONEY + 1n, leftAllowance: 0n }],
    }]);
    expect(() => abi.encode([PROOF_BODY_ABI], [oversizedAllowance])).to.throw('value out-of-bounds');

    // rightAllowance == MAX_MONEY: prev delta is 0 (ondelta +100 from funding,
    // offdelta -100), so a wide negative value clamps to exactly -uint256.max and finalizes:
    // RIGHT takes the 100 collateral and LEFT owes the full uint256.max as debt.
    const dispute = await buildTimedOutTransformerFinalization(
      depository,
      [tokenId],
      [-100n],
      [
        {
          transformerAddress: await harness.getAddress(),
          encodedBatch: await harness.encodeWide(TRANSFORMER_MODE.absolute, 0n, belowAllowance, tokenId),
          allowances: [{ deltaIndex: 0n, rightAllowance: MAX_MONEY, leftAllowance: 0n }],
        },
      ],
    );
    const tx = await depository
      .connect(dispute.left.signer)
      .processBatch(dispute.final.entityId, dispute.final.encodedBatch, dispute.final.hankoData, dispute.final.nonce, {
        gasLimit: 15_000_000n,
      });
    const receipt = await tx.wait();
    const clamps = decodedEvents(receipt, 'TransformerDeltaClamped');
    expect(clamps).to.have.length(1);
    expect(decodeInt768(clamps[0]!.appliedValue)).to.equal(-MAX_MONEY);
    expect((await depository._accounts(dispute.accountKey)).disputeHash).to.equal(ethers.ZeroHash);
    expect(await depository._reserves(dispute.right.entityId, tokenId)).to.equal(100n);
    expect(decodeUint768(await depository.debtOutstanding(dispute.left.entityId, tokenId))).to.equal(MAX_MONEY);

  });
});
