import { expect } from 'chai';
import hre from 'hardhat';

const EIP_170_MAX_DEPLOYED_BYTES = 24_576;
const MIN_DEPLOYMENT_MARGIN = 500;
const productionContracts = ['Court', 'Depository', 'DepositoryOps', 'EntityRegistry', 'HankoVerifier', 'HashLadderRegistry', 'ClauseEvaluator'] as const;

describe('EIP-170 production contract sizes', function () {
  for (const contractName of productionContracts) {
    it(`${contractName} leaves at least 500 bytes below EIP-170`, async function () {
      const artifact = await hre.artifacts.readArtifact(contractName);
      const deployedBytes = (artifact.deployedBytecode.length - 2) / 2;
      expect(
        deployedBytes,
        `${contractName} deployed bytecode ${deployedBytes} leaves too little room below EIP-170`,
      ).to.be.at.most(EIP_170_MAX_DEPLOYED_BYTES - MIN_DEPLOYMENT_MARGIN);
    });
  }
});
