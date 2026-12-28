import { expect } from 'chai';
import {
  addressEntityId,
  buildSingleSignerHanko,
  canonicalAccountKey,
  computeDepositoryBatchHash,
  deriveHardhatPrivateKey,
  emptyBatch,
  encodeBatch,
  singleSignerLazyEntityId,
  mintListedReserve,
} from '../../../helpers/hanko.ts';
import {
  ethers,
  loadFixture,
  lazyActor,
  orderedActors,
  signDepositoryBatch,
  signEntityHash,
  cooperativeUpdateHash,
} from '../proofs.ts';
import { deployFixture } from '../fixture.ts';

describe('Depository', () => {
  it('reserveToReserve transfers between entities', async function () {
    const { depository, user0, user1 } = await loadFixture(deployFixture);
    const fromEntity = singleSignerLazyEntityId(user0.address);
    const toEntity = addressEntityId(user1.address);
    const tokenId = 1;
    await mintListedReserve(depository, fromEntity, tokenId, 1_000n);
    const batch = emptyBatch({
      reserveToReserve: [{ receivingEntity: toEntity, tokenId, amount: 250n }],
    });
    const encodedBatch = encodeBatch(batch);
    const nonce = (await depository.entityNonces(fromEntity)) + 1n;
    const batchHash = await computeDepositoryBatchHash(depository, fromEntity, encodedBatch, nonce);
    const hankoData = buildSingleSignerHanko(fromEntity, batchHash, deriveHardhatPrivateKey(0));
    await expect(depository.connect(user0).processBatch(fromEntity, encodedBatch, hankoData, nonce)).to.not.revert(ethers);
    const reserveFrom = await depository._reserves(fromEntity, tokenId);
    const reserveTo = await depository._reserves(toEntity, tokenId);
    expect(reserveFrom).to.equal(750n);
    expect(reserveTo).to.equal(250n);
  });
  it('reverts an underfunded R2C batch without consuming its nonce', async function () {
    const { depository, user0, user1 } = await loadFixture(deployFixture);
    const [, , user2] = await ethers.getSigners();
    const actor = lazyActor(user0, 0);
    const tokenId = 1n;
    const firstCounterparty = addressEntityId(user1.address);
    const secondCounterparty = addressEntityId(user2.address);
    await mintListedReserve(depository, actor.entityId, tokenId, 10n);
    const batch = emptyBatch({
      reserveToCollateral: [
        {
          tokenId,
          receivingEntity: actor.entityId,
          pairs: [
            { entity: firstCounterparty, amount: 6n },
            { entity: secondCounterparty, amount: 5n },
          ],
        },
      ],
    });
    const signed = await signDepositoryBatch(depository, actor.entityId, actor.privateKey, batch);
    await expect(depository.connect(actor.signer).processBatch(signed.entityId, signed.encodedBatch, signed.hankoData, signed.nonce))
      .to.be.revertedWithCustomError(depository, 'E3');
    expect(await depository.entityNonces(actor.entityId)).to.equal(0n);
    expect(await depository._reserves(actor.entityId, tokenId)).to.equal(10n);
    expect(
      (await depository._collaterals(canonicalAccountKey(actor.entityId, firstCounterparty), tokenId))
        .collateral,
    ).to.equal(0n);
    expect(
      (await depository._collaterals(canonicalAccountKey(actor.entityId, secondCounterparty), tokenId))
        .collateral,
    ).to.equal(0n);
  });
  it('reverts underfunded C2R/R2E batches and keeps signature failures fatal', async function () {
    const { depository, user0, user1, registerFixedSupplyErc20 } = await loadFixture(deployFixture);
    const [left, right] = orderedActors(lazyActor(user0, 0), lazyActor(user1, 1));
    const tokenId = await registerFixedSupplyErc20(depository, 1_000_000n);
    const accountKey = canonicalAccountKey(left.entityId, right.entityId);
    const c2rNonce = 1n;
    const c2rDiffs = [
      {
        tokenId,
        leftDiff: 1n,
        rightDiff: 0n,
        collateralDiff: -1n,
        ondeltaDiff: -1n,
      },
    ];
    const c2rSig = signEntityHash(
      right.entityId,
      await cooperativeUpdateHash(depository, accountKey, c2rNonce, c2rDiffs),
      right.privateKey,
    );
    const batch = emptyBatch({
      collateralToReserve: [
        {
          counterparty: right.entityId,
          tokenId,
          amount: 1n,
          nonce: c2rNonce,
          sig: c2rSig,
        },
      ],
      reserveToExternalToken: [
        {
          receivingEntity: addressEntityId(user1.address),
          tokenId,
          amount: 1n,
        },
      ],
    });
    const signed = await signDepositoryBatch(depository, left.entityId, left.privateKey, batch);
    await expect(depository.connect(left.signer).processBatch(signed.entityId, signed.encodedBatch, signed.hankoData, signed.nonce))
      .to.be.revertedWithCustomError(depository, 'E3');
    expect((await depository._accounts(accountKey)).nonce).to.equal(0n);
    expect(await depository._reserves(left.entityId, tokenId)).to.equal(0n);
    const invalidBatch = emptyBatch({
      collateralToReserve: [
        {
          counterparty: right.entityId,
          tokenId,
          amount: 1n,
          nonce: c2rNonce,
          sig: buildSingleSignerHanko(right.entityId, ethers.ZeroHash, right.privateKey),
        },
      ],
    });
    const invalid = await signDepositoryBatch(depository, left.entityId, left.privateKey, invalidBatch);
    await expect(
      depository.connect(left.signer).processBatch(invalid.entityId, invalid.encodedBatch, invalid.hankoData, invalid.nonce),
    ).to.be.revertedWithCustomError(depository, 'E4');
    expect(await depository.entityNonces(left.entityId)).to.equal(0n);
  });
  it('rejects permissionless token-id allocation from the production batch path', async function () {
    const { depository, erc20, user0 } = await loadFixture(deployFixture);
    const actor = lazyActor(user0, 0);
    const registryLengthBefore = await depository.getTokensLength();
    await erc20.approve(await depository.getAddress(), 1n);
    const depositBatch = emptyBatch({
      externalTokenToReserve: [
        {
          entity: ethers.ZeroHash,
          contractAddress: await erc20.getAddress(),
          externalTokenId: 0,
          tokenType: 0,
          internalTokenId: 0,
          amount: 1n,
        },
      ],
    });
    const deposit = await signDepositoryBatch(depository, actor.entityId, actor.privateKey, depositBatch);
    await expect(
      depository.connect(user0).processBatch(deposit.entityId, deposit.encodedBatch, deposit.hankoData, deposit.nonce),
    ).to.be.revertedWithCustomError(depository, 'E11');
    expect(await depository.getTokensLength()).to.equal(registryLengthBefore);
  });
  it('rejects unsolicited raw ERC1155 custody transfers outside processBatch', async function () {
    const { depository, erc1155, user0 } = await loadFixture(deployFixture);
    const registryLengthBefore = await depository.getTokensLength();
    await erc1155.setApprovalForAll(await depository.getAddress(), true);
    await expect(
      erc1155.safeTransferFrom(user0.address, await depository.getAddress(), 0, 1, '0x'),
    ).to.be.revertedWithCustomError(depository, 'E11');
    expect(await depository.getTokensLength()).to.equal(registryLengthBefore);
    expect(await erc1155.balanceOf(await depository.getAddress(), 0)).to.equal(0n);
    expect(await erc1155.balanceOf(user0.address, 0)).to.equal(100n);
  });
  it('moves all three token standards in one signed batch and keeps each remaining reserve exact', async function () {
    const { depository, erc20, erc721, erc1155, user0, user1, listExternalToken } = await loadFixture(deployFixture);
    const actor = lazyActor(user0, 0);
    const vault = await depository.getAddress();
    const receivingEntity = addressEntityId(user1.address);
    await erc20.approve(vault, 70n);
    await erc721.approve(vault, 1n);
    await erc1155.setApprovalForAll(vault, true);
    const externalTokenToReserve = [];
    const reserveToExternalToken = [];
    for (const [tokenType, token, externalTokenId, amount, payout] of [
      [0, erc20, 0, 70n, 25n], [1, erc721, 1, 1n, 1n], [2, erc1155, 0, 30n, 18n],
    ] as const) {
      const contractAddress = await token.getAddress();
      await listExternalToken(depository, tokenType, contractAddress, externalTokenId);
      const tokenId = (await depository.getTokensLength()) - 1n;
      externalTokenToReserve.push({
        entity: ethers.ZeroHash, tokenType, contractAddress, externalTokenId, internalTokenId: 0, amount,
      });
      reserveToExternalToken.push({ receivingEntity, tokenId, amount: payout });
    }
    const batch = emptyBatch({ externalTokenToReserve, reserveToExternalToken });
    const signed = await signDepositoryBatch(depository, actor.entityId, actor.privateKey, batch);
    await depository.connect(user0).processBatch(signed.entityId, signed.encodedBatch, signed.hankoData, signed.nonce);
    expect(await erc20.balanceOf(user1.address)).to.equal(25n);
    expect(await erc721.ownerOf(1)).to.equal(user1.address);
    expect(await erc1155.balanceOf(user1.address, 0)).to.equal(18n);
    expect(await erc20.balanceOf(vault)).to.equal(45n);
    expect(await erc1155.balanceOf(vault, 0)).to.equal(12n);
    for (const [i, payout] of reserveToExternalToken.entries()) {
      expect(await depository._reserves(actor.entityId, payout.tokenId)).to.equal([45n, 0n, 12n][i]);
    }
  });
});
