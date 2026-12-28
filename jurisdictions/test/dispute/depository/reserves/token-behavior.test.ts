import { expect } from 'chai';
import { addressEntityId, emptyBatch } from '../../../helpers/hanko.ts';
import { ethers, loadFixture, lazyActor, signDepositoryBatch } from '../proofs.ts';
import { deployFixture } from '../fixture.ts';

describe('Depository', () => {
  it('processBatch deposits and withdraws external ERC20 reserves through the production path', async function () {
    const { depository, erc20, user0, user1, listExternalToken } = await loadFixture(deployFixture);
    const actor = lazyActor(user0, 0);
    const recipientEntity = addressEntityId(user1.address);
    await listExternalToken(depository, 0, await erc20.getAddress(), 0);
    await erc20.approve(await depository.getAddress(), 10_000n);
    const depositBatch = emptyBatch({
      externalTokenToReserve: [
        {
          entity: ethers.ZeroHash,
          contractAddress: await erc20.getAddress(),
          externalTokenId: 0,
          tokenType: 0,
          internalTokenId: 0,
          amount: 10_000n,
        },
      ],
    });
    const deposit = await signDepositoryBatch(depository, actor.entityId, actor.privateKey, depositBatch);
    await expect(depository.connect(user0).processBatch(deposit.entityId, deposit.encodedBatch, deposit.hankoData, deposit.nonce))
      .to.emit(depository, 'HankoBatchProcessed')
      .withArgs(actor.entityId, deposit.batchHash, deposit.nonce);
    const erc20id = (await depository.getTokensLength()) - 1n;
    expect(await depository._reserves(actor.entityId, erc20id)).to.equal(10_000n);
    expect(await erc20.balanceOf(user0.address)).to.equal(990_000n);
    const withdrawBatch = emptyBatch({
      reserveToExternalToken: [{ receivingEntity: recipientEntity, tokenId: erc20id, amount: 2_500n }],
    });
    const withdraw = await signDepositoryBatch(depository, actor.entityId, actor.privateKey, withdrawBatch);
    await expect(depository.connect(user0).processBatch(withdraw.entityId, withdraw.encodedBatch, withdraw.hankoData, withdraw.nonce))
      .to.emit(depository, 'ReserveUpdated')
      .withArgs(actor.entityId, erc20id, 7_500n);
    expect(await depository._reserves(actor.entityId, erc20id)).to.equal(7_500n);
    expect(await erc20.balanceOf(user1.address)).to.equal(2_500n);
  });
  it('processBatch supports no-return ERC20 tokens on deposit and withdrawal', async function () {
    const { depository, user0, user1, listExternalToken } = await loadFixture(deployFixture);
    const NoReturnERC20Mock = await ethers.getContractFactory('NoReturnERC20Mock');
    const noReturnToken = await NoReturnERC20Mock.deploy('NoReturn', 'NORET', 1_000_000n);
    await noReturnToken.waitForDeployment();
    const actor = lazyActor(user0, 0);
    const recipientEntity = addressEntityId(user1.address);
    await listExternalToken(depository, 0, await noReturnToken.getAddress(), 0);
    await noReturnToken.approve(await depository.getAddress(), 10_000n);
    const depositBatch = emptyBatch({
      externalTokenToReserve: [
        {
          entity: ethers.ZeroHash,
          contractAddress: await noReturnToken.getAddress(),
          externalTokenId: 0,
          tokenType: 0,
          internalTokenId: 0,
          amount: 10_000n,
        },
      ],
    });
    const deposit = await signDepositoryBatch(depository, actor.entityId, actor.privateKey, depositBatch);
    await expect(depository.connect(user0).processBatch(deposit.entityId, deposit.encodedBatch, deposit.hankoData, deposit.nonce))
      .to.emit(depository, 'HankoBatchProcessed')
      .withArgs(actor.entityId, deposit.batchHash, deposit.nonce);
    const tokenId = (await depository.getTokensLength()) - 1n;
    expect(await depository._reserves(actor.entityId, tokenId)).to.equal(10_000n);
    expect(await noReturnToken.balanceOf(await depository.getAddress())).to.equal(10_000n);
    const withdrawBatch = emptyBatch({
      reserveToExternalToken: [{ receivingEntity: recipientEntity, tokenId, amount: 2_500n }],
    });
    const withdraw = await signDepositoryBatch(depository, actor.entityId, actor.privateKey, withdrawBatch);
    await expect(depository.connect(user0).processBatch(withdraw.entityId, withdraw.encodedBatch, withdraw.hankoData, withdraw.nonce))
      .to.emit(depository, 'ReserveUpdated')
      .withArgs(actor.entityId, tokenId, 7_500n);
    expect(await depository._reserves(actor.entityId, tokenId)).to.equal(7_500n);
    expect(await noReturnToken.balanceOf(user1.address)).to.equal(2_500n);
  });
  it('uses exact balance deltas for false-return ERC20 deposits and withdrawals', async function () {
    const { depository, user0, user1, listExternalToken } = await loadFixture(deployFixture);
    const FalseReturnERC20 = await ethers.getContractFactory('FalseReturnERC20Mock');
    const token = await FalseReturnERC20.deploy(1_000_000n);
    await token.waitForDeployment();
    const actor = lazyActor(user0, 0);
    const recipientEntity = addressEntityId(user1.address);
    await listExternalToken(depository, 0, await token.getAddress(), 0);
    await token.approve(await depository.getAddress(), 10_000n);
    const deposit = await signDepositoryBatch(
      depository,
      actor.entityId,
      actor.privateKey,
      emptyBatch({
        externalTokenToReserve: [
          {
            entity: ethers.ZeroHash,
            contractAddress: await token.getAddress(),
            externalTokenId: 0,
            tokenType: 0,
            internalTokenId: 0,
            amount: 10_000n,
          },
        ],
      }),
    );
    await depository.connect(user0).processBatch(deposit.entityId, deposit.encodedBatch, deposit.hankoData, deposit.nonce);
    const tokenId = (await depository.getTokensLength()) - 1n;
    const withdrawal = await signDepositoryBatch(
      depository,
      actor.entityId,
      actor.privateKey,
      emptyBatch({
        reserveToExternalToken: [{ receivingEntity: recipientEntity, tokenId, amount: 2_500n }],
      }),
    );
    await depository.connect(user0).processBatch(withdrawal.entityId, withdrawal.encodedBatch, withdrawal.hankoData, withdrawal.nonce);
    expect(await depository._reserves(actor.entityId, tokenId)).to.equal(7_500n);
    expect(await token.balanceOf(await depository.getAddress())).to.equal(7_500n);
    expect(await token.balanceOf(user1.address)).to.equal(2_500n);
  });
  it('rejects fee-on-transfer ERC20 deposits at ingress instead of trapping reserves', async function () {
    const { depository, user0, listExternalToken } = await loadFixture(deployFixture);
    const FeeToken = await ethers.getContractFactory('FeeOnTransferERC20');
    const token = await FeeToken.deploy(1_000_000n);
    await token.waitForDeployment();
    const actor = lazyActor(user0, 0);
    await listExternalToken(depository, 0, await token.getAddress(), 0);
    await token.approve(await depository.getAddress(), 10_000n);
    const depositBatch = emptyBatch({
      externalTokenToReserve: [
        {
          entity: ethers.ZeroHash,
          contractAddress: await token.getAddress(),
          externalTokenId: 0,
          tokenType: 0,
          internalTokenId: 0,
          amount: 10_000n,
        },
      ],
    });
    const deposit = await signDepositoryBatch(depository, actor.entityId, actor.privateKey, depositBatch);
    await expect(
      depository.connect(user0).processBatch(deposit.entityId, deposit.encodedBatch, deposit.hankoData, deposit.nonce),
    ).to.be.revertedWithCustomError(depository, 'E3');
    const tokenId = (await depository.getTokensLength()) - 1n;
    expect(await depository._reserves(actor.entityId, tokenId)).to.equal(0n);
    expect(await token.balanceOf(await depository.getAddress())).to.equal(0n);
    expect(await token.balanceOf(user0.address)).to.equal(1_000_000n);
  });
  it('rejects zero-amount ERC721 withdrawals instead of transferring the NFT for free', async function () {
    const { depository, erc721, user0, user1, listExternalToken } = await loadFixture(deployFixture);
    const actor = lazyActor(user0, 0);
    const recipientEntity = addressEntityId(user1.address);
    await listExternalToken(depository, 1, await erc721.getAddress(), 1);
    await erc721.approve(await depository.getAddress(), 1);
    const depositBatch = emptyBatch({
      externalTokenToReserve: [
        {
          entity: ethers.ZeroHash,
          contractAddress: await erc721.getAddress(),
          externalTokenId: 1,
          tokenType: 1,
          internalTokenId: 0,
          amount: 1n,
        },
      ],
    });
    const deposit = await signDepositoryBatch(depository, actor.entityId, actor.privateKey, depositBatch);
    await depository.connect(user0).processBatch(deposit.entityId, deposit.encodedBatch, deposit.hankoData, deposit.nonce);
    const erc721id = (await depository.getTokensLength()) - 1n;
    const withdrawBatch = emptyBatch({
      reserveToExternalToken: [{ receivingEntity: recipientEntity, tokenId: erc721id, amount: 0n }],
    });
    const withdraw = await signDepositoryBatch(depository, actor.entityId, actor.privateKey, withdrawBatch);
    await expect(
      depository.connect(user0).processBatch(withdraw.entityId, withdraw.encodedBatch, withdraw.hankoData, withdraw.nonce),
    ).to.be.revertedWithCustomError(depository, 'E1');
    expect(await erc721.ownerOf(1)).to.equal(await depository.getAddress());
    expect(await depository._reserves(actor.entityId, erc721id)).to.equal(1n);
  });
  it('rejects a successful no-op ERC721 withdrawal without reducing reserve', async function () {
    const { depository, user0, user1, listExternalToken } = await loadFixture(deployFixture);
    const actor = lazyActor(user0, 0);
    const recipientEntity = addressEntityId(user1.address);
    const ToggleNoopERC721 = await ethers.getContractFactory('ToggleNoopERC721Mock');
    const token = await ToggleNoopERC721.deploy(user0.address);
    await token.waitForDeployment();
    await listExternalToken(depository, 1, await token.getAddress(), 1);
    const deposit = await signDepositoryBatch(depository, actor.entityId, actor.privateKey, emptyBatch({
      externalTokenToReserve: [{
        entity: ethers.ZeroHash,
        contractAddress: await token.getAddress(),
        externalTokenId: 1,
        tokenType: 1,
        internalTokenId: 0,
        amount: 1n,
      }],
    }));
    await depository.connect(user0).processBatch(deposit.entityId, deposit.encodedBatch, deposit.hankoData, deposit.nonce);
    const tokenId = (await depository.getTokensLength()) - 1n;
    await token.setNoop(true);
    const withdrawal = await signDepositoryBatch(depository, actor.entityId, actor.privateKey, emptyBatch({
      reserveToExternalToken: [{ receivingEntity: recipientEntity, tokenId, amount: 1n }],
    }));
    await expect(
      depository.connect(user0).processBatch(withdrawal.entityId, withdrawal.encodedBatch, withdrawal.hankoData, withdrawal.nonce),
    ).to.be.revertedWithCustomError(depository, 'E11');
    expect(await token.ownerOf(1)).to.equal(await depository.getAddress());
    expect(await depository._reserves(actor.entityId, tokenId)).to.equal(1n);
  });
  it('rejects a successful no-op ERC1155 withdrawal without reducing reserve', async function () {
    const { depository, user0, user1, listExternalToken } = await loadFixture(deployFixture);
    const actor = lazyActor(user0, 0);
    const recipientEntity = addressEntityId(user1.address);
    const ToggleNoopERC1155 = await ethers.getContractFactory('ToggleNoopERC1155Mock');
    const token = await ToggleNoopERC1155.deploy(user0.address);
    await token.waitForDeployment();
    await listExternalToken(depository, 2, await token.getAddress(), 1);
    const deposit = await signDepositoryBatch(depository, actor.entityId, actor.privateKey, emptyBatch({
      externalTokenToReserve: [{
        entity: ethers.ZeroHash,
        contractAddress: await token.getAddress(),
        externalTokenId: 1,
        tokenType: 2,
        internalTokenId: 0,
        amount: 10n,
      }],
    }));
    await depository.connect(user0).processBatch(deposit.entityId, deposit.encodedBatch, deposit.hankoData, deposit.nonce);
    const tokenId = (await depository.getTokensLength()) - 1n;
    await token.setNoop(true);
    const withdrawal = await signDepositoryBatch(depository, actor.entityId, actor.privateKey, emptyBatch({
      reserveToExternalToken: [{ receivingEntity: recipientEntity, tokenId, amount: 4n }],
    }));
    await expect(
      depository.connect(user0).processBatch(withdrawal.entityId, withdrawal.encodedBatch, withdrawal.hankoData, withdrawal.nonce),
    ).to.be.revertedWithCustomError(depository, 'E11');
    expect(await token.balanceOf(await depository.getAddress(), 1)).to.equal(10n);
    expect(await depository._reserves(actor.entityId, tokenId)).to.equal(10n);
  });
});
