/**
 * Comprehensive tests for Entity Control-Shares functionality
 * Tests the complete flow: Entity registration -> Share release -> Depository integration -> Reserve transfers
 */

import { expect } from "chai";
import hre from "hardhat";
const { ethers } = await hre.network.getOrCreate("hardhat");

// Redesign: shares are minted to the namespaced treasury, never to address(uint160(N)).
const ENTITY_TREASURY_DOMAIN = ethers.keccak256(ethers.toUtf8Bytes("XLN_ENTITY_TREASURY_V1"));
const entityTreasury = (entityNumber) => ethers.getAddress(ethers.dataSlice(ethers.keccak256(
  ethers.AbiCoder.defaultAbiCoder().encode(["bytes32", "uint256"], [ENTITY_TREASURY_DOMAIN, entityNumber]),
), 12));

async function entityRegistryFactory() {
  const HankoVerifier = await ethers.getContractFactory("HankoVerifier");
  const verifier = await HankoVerifier.deploy();
  await verifier.waitForDeployment();
  const EntityRegistryOps = await ethers.getContractFactory("EntityRegistryOps");
  const registryOps = await EntityRegistryOps.deploy();
  await registryOps.waitForDeployment();
  return ethers.getContractFactory("EntityRegistry", {
    libraries: {
      HankoVerifier: await verifier.getAddress(),
      EntityRegistryOps: await registryOps.getAddress(),
    },
  });
}

describe("Entity Control-Shares System", function () {
  let entityRegistry;
  let depository;
  let owner, entity1, entity2, investor1, investor2;
  let encodedBoard1, encodedBoard2;
  let boardHash1, boardHash2;

  // Mock board and signature data for testing
  const mockBoard = {
    votingThreshold: 51,
    entityIds: [],
    votingPowers: [],
    boardChangeDelay: 1000,
    controlChangeDelay: 2000,
    dividendChangeDelay: 3000
  };

  const mockHanko = ethers.AbiCoder.defaultAbiCoder().encode(
    ['tuple(bytes32[],bytes,tuple(bytes32,uint256[],uint256[],uint256,uint32,uint32,uint32)[],bytes[])'],
    [[[], `0x${'00'.repeat(65)}`, [[ethers.ZeroHash, [0], [1], 1, 0, 0, 0]], []]],
  );

  beforeEach(async function () {
    [owner, entity1, entity2, investor1, investor2] = await ethers.getSigners();

    // Deploy EntityRegistry
    const EntityRegistryFactory = await entityRegistryFactory();
    const initialBoard = ethers.AbiCoder.defaultAbiCoder().encode(
      ["tuple(uint16,bytes32[],uint16[],uint32,uint32,uint32)"],
      [[1, [ethers.zeroPadValue(owner.address, 32)], [1], 0, 0, 0]],
    );
    entityRegistry = await EntityRegistryFactory.deploy(owner.address, initialBoard);
    await entityRegistry.waitForDeployment();

    // Deploy the exact production library graph. A reduced test-only graph can
    // hide missing link references or a non-canonical Pull authorization root.
    const AccountFactory = await ethers.getContractFactory("Court");
    const account = await AccountFactory.deploy();
    await account.waitForDeployment();

    const DepositoryOpsFactory = await ethers.getContractFactory("DepositoryOps");
    const depositoryOps = await DepositoryOpsFactory.deploy();
    await depositoryOps.waitForDeployment();

    const RegistryFactory = await ethers.getContractFactory("HashLadderRegistry");
    const registry = await RegistryFactory.deploy();
    await registry.waitForDeployment();

    const TransformerFactory = await ethers.getContractFactory("ClauseEvaluator");
    const transformer = await TransformerFactory.deploy();
    await transformer.waitForDeployment();

    // Link the production Depository libraries
    const DepositoryFactory = await ethers.getContractFactory("Depository", {
      libraries: {
        Court: await account.getAddress(),
        DepositoryOps: await depositoryOps.getAddress(),
        HashLadderRegistry: await registry.getAddress()
      }
    });
    depository = await DepositoryFactory.deploy(
      await entityRegistry.getAddress(),
      await transformer.getAddress(),
    );
    await depository.waitForDeployment();
    await entityRegistry.bindShareDepository(await depository.getAddress());

    // Create mock board hashes
    const abiCoder = ethers.AbiCoder.defaultAbiCoder();
    // registerNumberedEntity takes the abi-encoded Board preimage (validated on chain).
    encodedBoard1 = abiCoder.encode(
      ["tuple(uint16,bytes32[],uint16[],uint32,uint32,uint32)"],
      [[
        mockBoard.votingThreshold,
        [ethers.zeroPadValue(entity1.address, 32)],
        [100],
        mockBoard.boardChangeDelay,
        mockBoard.controlChangeDelay,
        mockBoard.dividendChangeDelay
      ]]
    );
    boardHash1 = ethers.keccak256(encodedBoard1);

    encodedBoard2 = abiCoder.encode(
      ["tuple(uint16,bytes32[],uint16[],uint32,uint32,uint32)"],
      [[
        mockBoard.votingThreshold,
        [ethers.zeroPadValue(entity2.address, 32)],
        [100],
        mockBoard.boardChangeDelay,
        mockBoard.controlChangeDelay,
        mockBoard.dividendChangeDelay
      ]]
    );
    boardHash2 = ethers.keccak256(encodedBoard2);
  });

  describe("Entity Registration with Automatic Governance", function () {
    it("Should register entity with control and dividend tokens", async function () {
      // Register entity
      const tx = await entityRegistry.registerNumberedEntity(encodedBoard1);
      const receipt = await tx.wait();

      // Check EntityRegistered event
      const entityRegisteredEvent = receipt.logs.find(log => {
        try {
          const parsed = entityRegistry.interface.parseLog(log);
          return parsed.name === 'EntityRegistered';
        } catch {
          return false;
        }
      });

      expect(entityRegisteredEvent).to.not.be.undefined;
      const parsedEvent = entityRegistry.interface.parseLog(entityRegisteredEvent);
      const entityNumber = parsedEvent.args.entityNumber;
      expect(entityNumber).to.equal(2); // Foundation is #1, first user entity is #2

      // Verify token IDs
      const [controlTokenId, dividendTokenId] = await entityRegistry.getTokenIds(entityNumber);
      expect(controlTokenId).to.equal(entityNumber);

      // Verify the entity treasury owns all tokens initially
      const entityAddress = entityTreasury(entityNumber);
      expect(await entityRegistry.balanceOf(ethers.getAddress(ethers.zeroPadValue(ethers.toBeHex(entityNumber), 20)), controlTokenId)).to.equal(0n);
      const controlBalance = await entityRegistry.balanceOf(entityAddress, controlTokenId);
      const dividendBalance = await entityRegistry.balanceOf(entityAddress, dividendTokenId);

      expect(controlBalance).to.equal(100_000_000_000n);
      expect(dividendBalance).to.equal(100_000_000_000n);
    });

    it("Should track governance info correctly", async function () {
      // Register entity
      await entityRegistry.registerNumberedEntity(encodedBoard1);
      const entityNumber = 2n;
      const [controlTokenId, dividendTokenId] = await entityRegistry.getTokenIds(entityNumber);
      const entityAddress = entityTreasury(entityNumber);
      const entity = await entityRegistry.entities(ethers.zeroPadValue(ethers.toBeHex(entityNumber), 32));

      expect(controlTokenId).to.equal(entityNumber);
      expect(await entityRegistry.balanceOf(entityAddress, controlTokenId)).to.equal(100_000_000_000n);
      expect(await entityRegistry.balanceOf(entityAddress, dividendTokenId)).to.equal(100_000_000_000n);
      expect(entity.proposedBoardHash).to.equal(ethers.ZeroHash);
    });
  });

  describe("Control Shares Release", function () {
    let entityNumber;

    beforeEach(async function () {
      // Register an entity first
      const tx = await entityRegistry.registerNumberedEntity(encodedBoard1);
      const receipt = await tx.wait();
      const entityRegisteredEvent = receipt.logs.find(log => {
        try {
          const parsed = entityRegistry.interface.parseLog(log);
          return parsed.name === 'EntityRegistered';
        } catch {
          return false;
        }
      });
      const parsedEvent = entityRegistry.interface.parseLog(entityRegisteredEvent);
      entityNumber = parsedEvent.args.entityNumber;

    });

    it("Should reject release without valid signature", async function () {
      await expect(
        entityRegistry.releaseControlShares(
          entityNumber,
          await depository.getAddress(),
          BigInt("1000000000000000"), // 1M control tokens
          0, // No dividend tokens
          "Series A Funding",
          mockHanko,
        )
      ).to.be.revertedWith("Invalid entity signature");
    });

    it("Should reject release with zero amounts", async function () {
      await expect(
        entityRegistry.releaseControlShares(
          entityNumber,
          await depository.getAddress(),
          0, // No control tokens
          0, // No dividend tokens
          "Invalid Release",
          "0x"
        )
      ).to.be.revertedWith("Must release some tokens");
    });

    it("Should reject release to zero address", async function () {
      await expect(
        entityRegistry.releaseControlShares(
          entityNumber,
          ethers.ZeroAddress,
          BigInt("1000000000000000"),
          0,
          "Invalid Release",
          "0x"
        )
      ).to.be.revertedWithCustomError(entityRegistry, "ShareDepositoryRequired");
    });

    it("Should reject release for non-existent entity", async function () {
      await expect(
        entityRegistry.releaseControlShares(
          999, // Non-existent entity
          await depository.getAddress(),
          BigInt("1000000000000000"),
          0,
          "Invalid Release",
          "0x"
        )
      ).to.be.revertedWithCustomError(entityRegistry, 'EntityDoesNotExist');
    });
  });

});
