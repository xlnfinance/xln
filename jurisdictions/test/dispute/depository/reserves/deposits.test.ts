import { expect } from 'chai';
import { addressEntityId } from '../../../helpers/hanko.ts';
import { ethers, loadFixture } from '../proofs.ts';
import { deployFixture } from '../fixture.ts';

describe('Depository', () => {
  it('ERC20 deposit to reserve', async function () {
    const { depository, erc20, user0, expectAdminDeposit } = await loadFixture(deployFixture);
    await erc20.approve(await depository.getAddress(), 10_000);
    expect(await erc20.balanceOf(user0.address)).to.equal(1_000_000);
    await expectAdminDeposit(depository, erc20, 0, 0, 10_000);
    expect(await erc20.balanceOf(user0.address)).to.equal(990_000);
  });
  it('ERC721 deposit to reserve', async function () {
    const { depository, erc721, user0, expectAdminDeposit } = await loadFixture(deployFixture);
    await erc721.approve(await depository.getAddress(), 1);
    expect(await erc721.ownerOf(1)).to.equal(user0.address);
    await expectAdminDeposit(depository, erc721, 1, 1, 1);
    expect(await erc721.ownerOf(1)).to.equal(await depository.getAddress());
  });
  it('rejects an ERC721 deposit of any amount but 1 and keeps the NFT with its owner', async function () {
    const { depository, erc721, user0 } = await loadFixture(deployFixture);
    await erc721.approve(await depository.getAddress(), 1);
    await expect(depository.connect(user0).adminRegisterExternalToken({
      entity: ethers.ZeroHash, contractAddress: await erc721.getAddress(), externalTokenId: 1, tokenType: 1, internalTokenId: 0, amount: 2,
    })).to.be.revertedWithCustomError(depository, 'E1');
    expect(await erc721.ownerOf(1)).to.equal(user0.address);
  });
  it('ERC1155 deposit to reserve', async function () {
    const { depository, erc1155, user0, expectAdminDeposit } = await loadFixture(deployFixture);
    await erc1155.setApprovalForAll(await depository.getAddress(), true);
    expect(await erc1155.balanceOf(user0.address, 0)).to.equal(100);
    await expectAdminDeposit(depository, erc1155, 2, 0, 50);
    expect(await erc1155.balanceOf(user0.address, 0)).to.equal(50);
  });
  it('rejects ERC721 deposits when the registered token reports a successful no-op transfer', async function () {
    const { depository, user0 } = await loadFixture(deployFixture);
    const NoopERC721 = await ethers.getContractFactory('NoopERC721Mock');
    const token = await NoopERC721.deploy(user0.address);
    await token.waitForDeployment();
    await expect(depository.connect(user0).adminRegisterExternalToken({
      entity: ethers.ZeroHash,
      contractAddress: await token.getAddress(),
      externalTokenId: 1,
      tokenType: 1,
      internalTokenId: 0,
      amount: 1,
    })).to.be.revertedWithCustomError(depository, 'E11');
    expect(await depository._reserves(addressEntityId(user0.address), 1)).to.equal(0);
  });
  it('rejects ERC1155 deposits when the registered token reports a successful no-op transfer', async function () {
    const { depository, user0 } = await loadFixture(deployFixture);
    const NoopERC1155 = await ethers.getContractFactory('NoopERC1155Mock');
    const token = await NoopERC1155.deploy(user0.address);
    await token.waitForDeployment();
    await expect(depository.connect(user0).adminRegisterExternalToken({
      entity: ethers.ZeroHash,
      contractAddress: await token.getAddress(),
      externalTokenId: 1,
      tokenType: 2,
      internalTokenId: 0,
      amount: 10,
    })).to.be.revertedWithCustomError(depository, 'E11');
    expect(await depository._reserves(addressEntityId(user0.address), 1)).to.equal(0);
  });
});
