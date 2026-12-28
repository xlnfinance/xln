import { expect } from 'chai';
import { decodeUint768 } from '../../../../../core/protocol/crypto/abi-money.ts';
import { addressEntityId, emptyBatch, mintListedReserve } from '../../../helpers/hanko.ts';
import {
  loadFixture,
  TEST_WATCH_SEED,
  nextNonceEpoch,
  lazyActor,
  orderedActors,
  signDepositoryBatch,
  signEntityHash,
  accountKeyFor,
  cooperativeUpdateHash,
  disputeProofHash,
  proofBodyHash,
  proofBody,
} from '../proofs.ts';
import { deployFixture } from '../fixture.ts';

describe('Depository', () => {
  it('locks outstanding debt before reserve outflows and pays FIFO debt in bounded chunks', async function () {
    const { depository, user0, user1, registerFixedSupplyErc20 } = await loadFixture(deployFixture);

    const [left, right] = orderedActors(lazyActor(user0, 0), lazyActor(user1, 1));
    const recipient = addressEntityId(user1.address);
    const tokenId = await registerFixedSupplyErc20(depository, 1_000_000n);
    await mintListedReserve(depository, left.entityId, tokenId, 100n);

    const fundCollateralBatch = emptyBatch({
      reserveToCollateral: [
        {
          tokenId,
          receivingEntity: left.entityId,
          pairs: [{ entity: right.entityId, amount: 100n }],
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
    const finalProofbody = proofBody([-300n], [tokenId]);
    const finalHash = await disputeProofHash(depository, acctKey, finalNonce, proofBodyHash(finalProofbody));
    const finalSig = signEntityHash(left.entityId, finalHash, left.privateKey);
    const finalBatch = emptyBatch({
      disputeFinalizations: [
        {
          counterentity: left.entityId,
          initialNonce: disputeNonce,
          finalNonce,
          initialProofbodyHash,
          finalProofbody,
          starterArguments: '0x',
          otherArguments: '0x',
          sig: finalSig,
          startedByLeft: true,
          cooperative: false,
        },
      ],
    });
    const finalization = await signDepositoryBatch(depository, right.entityId, right.privateKey, finalBatch);
    await depository
      .connect(right.signer)
      .processBatch(finalization.entityId, finalization.encodedBatch, finalization.hankoData, finalization.nonce);

    expect(await depository._reserves(left.entityId, tokenId)).to.equal(0n);
    expect(await depository._reserves(right.entityId, tokenId)).to.equal(100n);
    expect(decodeUint768(await depository.debtOutstanding(left.entityId, tokenId))).to.equal(200n);
    expect(await depository.activeDebts(left.entityId)).to.equal(1n);

    await mintListedReserve(depository, left.entityId, tokenId, 100n);

    const independentTokenId = await registerFixedSupplyErc20(depository, 1_000_000n);
    await mintListedReserve(depository, left.entityId, independentTokenId, 7n);
    const blockedBatch = emptyBatch({
      reserveToReserve: [
        { receivingEntity: recipient, tokenId, amount: 1n },
        { receivingEntity: recipient, tokenId: independentTokenId, amount: 7n },
      ],
    });
    const blocked = await signDepositoryBatch(depository, left.entityId, left.privateKey, blockedBatch);
    await expect(depository.connect(left.signer).processBatch(blocked.entityId, blocked.encodedBatch, blocked.hankoData, blocked.nonce))
      .to.be.revertedWithCustomError(depository, 'E3');

    expect(await depository._reserves(left.entityId, tokenId)).to.equal(100n);
    expect(await depository._reserves(right.entityId, tokenId)).to.equal(100n);
    expect(await depository._reserves(recipient, tokenId)).to.equal(0n);
    expect(decodeUint768(await depository.debtOutstanding(left.entityId, tokenId))).to.equal(200n);
    expect(await depository._reserves(left.entityId, independentTokenId)).to.equal(7n);
    expect(await depository._reserves(recipient, independentTokenId)).to.equal(0n);

    const incomingSettlementNonce = nextNonceEpoch(finalNonce) + 1n;
    const incomingSettlementDiffs = [
      {
        tokenId,
        leftDiff: 100n,
        rightDiff: -100n,
        collateralDiff: 0n,
        ondeltaDiff: 0n,
      },
    ];
    const incomingSettlementSig = signEntityHash(
      right.entityId,
      await cooperativeUpdateHash(depository, acctKey, incomingSettlementNonce, incomingSettlementDiffs),
      right.privateKey,
    );
    const blockedSettlementNonce = incomingSettlementNonce + 1n;
    const blockedSettlementDiffs = [
      {
        tokenId,
        leftDiff: -100n,
        rightDiff: 100n,
        collateralDiff: 0n,
        ondeltaDiff: 0n,
      },
    ];
    const blockedSettlementSig = signEntityHash(
      right.entityId,
      await cooperativeUpdateHash(depository, acctKey, blockedSettlementNonce, blockedSettlementDiffs),
      right.privateKey,
    );
    const blockedSettlementBatch = emptyBatch({
      settlements: [
        {
          leftEntity: left.entityId,
          rightEntity: right.entityId,
          diffs: incomingSettlementDiffs,
          forgiveDebts: [],
          sig: incomingSettlementSig,
          nonce: incomingSettlementNonce,
        },
        {
          leftEntity: left.entityId,
          rightEntity: right.entityId,
          diffs: blockedSettlementDiffs,
          forgiveDebts: [],
          sig: blockedSettlementSig,
          nonce: blockedSettlementNonce,
        },
      ],
    });
    const blockedSettlement = await signDepositoryBatch(
      depository,
      left.entityId,
      left.privateKey,
      blockedSettlementBatch,
    );
    await expect(
      depository
        .connect(left.signer)
        .processBatch(blockedSettlement.entityId, blockedSettlement.encodedBatch, blockedSettlement.hankoData, blockedSettlement.nonce),
    )
      .to.be.revertedWithCustomError(depository, 'E3');

    expect((await depository._accounts(acctKey)).nonce).to.equal(nextNonceEpoch(finalNonce));
    expect(await depository._reserves(left.entityId, tokenId)).to.equal(100n);
    expect(await depository._reserves(right.entityId, tokenId)).to.equal(100n);
    expect(decodeUint768(await depository.debtOutstanding(left.entityId, tokenId))).to.equal(200n);

    await depository.enforceDebts(left.entityId, tokenId, 32);
    expect(await depository._reserves(left.entityId, tokenId)).to.equal(0n);
    expect(await depository._reserves(right.entityId, tokenId)).to.equal(200n);
    expect(decodeUint768(await depository.debtOutstanding(left.entityId, tokenId))).to.equal(100n);

    await mintListedReserve(depository, left.entityId, tokenId, 150n);
    const spendableTransferBatch = emptyBatch({
      reserveToReserve: [{ receivingEntity: recipient, tokenId, amount: 50n }],
    });
    const spendableTransfer = await signDepositoryBatch(
      depository,
      left.entityId,
      left.privateKey,
      spendableTransferBatch,
    );
    await depository
      .connect(left.signer)
      .processBatch(spendableTransfer.entityId, spendableTransfer.encodedBatch, spendableTransfer.hankoData, spendableTransfer.nonce);

    expect(await depository._reserves(left.entityId, tokenId)).to.equal(0n);
    expect(await depository._reserves(right.entityId, tokenId)).to.equal(300n);
    expect(await depository._reserves(recipient, tokenId)).to.equal(50n);
    expect(decodeUint768(await depository.debtOutstanding(left.entityId, tokenId))).to.equal(0n);
    expect(await depository.activeDebts(left.entityId)).to.equal(0n);
  });
});
