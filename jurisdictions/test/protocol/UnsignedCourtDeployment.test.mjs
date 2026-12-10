import { expect } from 'chai';
import { rejects } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import hre from 'hardhat';
import deployment from '../../scripts/deployment/prepare-court-deployment.cjs';

const { ethers } = await hre.network.getOrCreate('hardhat');
const sender = '0x1000000000000000000000000000000000000001';
const artifactPath = new URL('../../artifacts/solidity/Court.sol/Court.json', import.meta.url);
const createAddress = (nonceBytes) =>
  ethers.getAddress(ethers.dataSlice(ethers.keccak256(ethers.encodeRlp([sender, nonceBytes])), 12));

describe('unsigned first CREATE of the canonical EVM stack', function () {
  it('matches the canonical Court init code and executes its zero-argument constructor in a read-only EVM call', async () => {
    const artifact = readFileSync(artifactPath);
    const factory = await ethers.getContractFactory('Court');
    const draft = await deployment.prepareCourtDeployment({ chainId: '31337', from: sender, nonce: '0' });
    const expectedInitCode = (await factory.getDeployTransaction()).data;
    expect(factory.interface.deploy.inputs).to.have.length(0);
    expect(draft.contract).to.equal('solidity/Court.sol:Court');
    expect(draft.transaction).to.deep.equal({
      type: '0x2', chainId: '0x7a69', nonce: '0x0', from: sender, to: null, value: '0x0', data: expectedInitCode,
    });
    expect(draft.artifactSha256).to.equal(createHash('sha256').update(artifact).digest('hex'));
    expect(draft.initCodeKeccak256).to.equal(ethers.keccak256(expectedInitCode));
    expect(draft.gasQuote).to.equal(null);
    expect(draft.predictedAddress).to.equal(createAddress('0x'));
    const createdCode = await ethers.provider.call({ from: sender, data: draft.transaction.data });
    // Solidity's library deployment embeds its own address in the runtime code.
    expect(createdCode.toLowerCase()).to.include(draft.predictedAddress.slice(2).toLowerCase());
    expect(ethers.dataLength(createdCode)).to.equal(ethers.dataLength(JSON.parse(artifact).deployedBytecode));
    expect(await ethers.provider.getCode(draft.predictedAddress)).to.equal('0x');
    expect(await ethers.provider.getTransactionCount(sender)).to.equal(0);
  });

  it('binds the specified EOA nonce and chain and rejects unusable inputs', async () => {
    const inputs = { chainId: '11155111', from: sender, nonce: '7' };
    const draft = await deployment.prepareCourtDeployment(inputs);
    expect(draft.predictedAddress).to.equal(createAddress('0x07'));
    expect(draft.transaction.chainId).to.equal(ethers.toQuantity(11155111));
    expect(Object.isFrozen(draft.transaction)).to.equal(true);
    for (const change of [{ chainId: '0' }, { nonce: '-1' }, { from: ethers.ZeroAddress }]) {
      await rejects(deployment.prepareCourtDeployment({ ...inputs, ...change }));
    }
  });
});
