import { decodeUint512, decodeUint768 } from '../../../core/protocol/crypto/abi-money.ts';
import { expect } from 'chai';
import hre from 'hardhat';

import {
  buildSingleSignerHanko,
  canonicalAccountKey,
  computeDepositoryBatchHash,
  deployEntityRegistry,
  deriveHardhatPrivateKey,
  emptyBatch,
  encodeBatch,
  singleSignerLazyEntityId,
} from '../helpers/hanko.ts';

const { ethers } = await hre.network.getOrCreate('hardhat');

describe('Depository indexed debt forgiveness', () => {
  it('clears targeted FIFO slots in O(1) and resets queue length at zero outstanding', async () => {
    const [owner, peer, thirdParty] = await ethers.getSigners();
    const entityRegistry = await deployEntityRegistry(owner!.address);
    const Account = await ethers.getContractFactory('Court');
    const account = await Account.deploy();
    const Bounds = await ethers.getContractFactory('DepositoryBounds');
    const bounds = await Bounds.deploy();
    const Registry = await ethers.getContractFactory('HashLadderRegistry');
    const registry = await Registry.deploy();
    const NftCustody = await ethers.getContractFactory('NftCustody');
    const nftCustody = await NftCustody.deploy();
    const Transformer = await ethers.getContractFactory('ClauseEvaluator');
    const transformer = await Transformer.deploy();
    await Promise.all([
      account.waitForDeployment(),
      bounds.waitForDeployment(),
      registry.waitForDeployment(),
      nftCustody.waitForDeployment(),
      transformer.waitForDeployment(),
    ]);
    const Harness = await ethers.getContractFactory('DepositoryDebtHarness', {
      libraries: {
        Court: await account.getAddress(),
        DepositoryBounds: await bounds.getAddress(),
        HashLadderRegistry: await registry.getAddress(),
        NftCustody: await nftCustody.getAddress(),
      },
    });
    const harness = await Harness.deploy(
      await entityRegistry.getAddress(),
      await transformer.getAddress(),
    );
    await harness.waitForDeployment();

    const actors = [owner!, peer!, thirdParty!].map((signer, index) => ({
      entityId: singleSignerLazyEntityId(signer.address),
      privateKey: deriveHardhatPrivateKey(index),
    })).sort((a, b) => BigInt(a.entityId) < BigInt(b.entityId) ? -1 : 1);
    const debtor = actors[0]!;
    const credA = actors[1]!;
    const credB = actors[2]!;
    const tokenId = 1n;
    await harness.harnessAddDebt(debtor.entityId, tokenId, credA.entityId, 5n); // idx 0, seq 1
    await harness.harnessAddDebt(debtor.entityId, tokenId, credB.entityId, 7n); // idx 1, seq 2

    const chainId = (await ethers.provider.getNetwork()).chainId;
    const forgiveAt = async (creditor: typeof credA, debtIndex: bigint, createdSeq: bigint, batchNonce: bigint) => {
      const accountKey = canonicalAccountKey(debtor.entityId, creditor.entityId);
      const acctNonce = (await harness._accounts(accountKey)).nonce + 1n;
      const forgiveDebts = [{ leftIsDebtor: true, tokenId, debtIndex, createdSeq }];
      const settlementHash = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
        [
          'uint8', 'uint256', 'address', 'bytes', 'uint256',
          'tuple(uint256 tokenId,int256 leftDiff,int256 rightDiff,int256 collateralDiff,int256 ondeltaDiff)[]',
          'tuple(bool leftIsDebtor,uint256 tokenId,uint256 debtIndex,uint192 createdSeq)[]',
        ],
        [0, chainId, await harness.getAddress(), accountKey, acctNonce, [], forgiveDebts],
      ));
      const batch = emptyBatch({
        settlements: [{
          leftEntity: debtor.entityId,
          rightEntity: creditor.entityId,
          diffs: [],
          forgiveDebts,
          sig: buildSingleSignerHanko(creditor.entityId, settlementHash, creditor.privateKey),
          nonce: acctNonce,
        }],
      });
      const encodedBatch = encodeBatch(batch);
      const batchHash = await computeDepositoryBatchHash(harness, debtor.entityId, encodedBatch, batchNonce);
      const hanko = buildSingleSignerHanko(debtor.entityId, batchHash, debtor.privateKey);
      return harness.processBatch(debtor.entityId, encodedBatch, hanko, batchNonce);
    };

    // Forgive middle slot 1 (credB) first: head remains 0 (credA untouched), credB zeroed.
    await expect(forgiveAt(credB, 1n, 2n, 1n))
      .to.emit(harness, 'DebtForgiven')
      .withArgs(debtor.entityId, credB.entityId, tokenId, [0n, 7n], 1n);
    expect(await harness._debtIndex(debtor.entityId, tokenId)).to.equal(0n);
    expect(decodeUint512((await harness._debts(debtor.entityId, tokenId, 0n)).amount)).to.equal(5n);
    expect(decodeUint512((await harness._debts(debtor.entityId, tokenId, 1n)).amount)).to.equal(0n);
    expect(decodeUint768(await harness.debtOutstanding(debtor.entityId, tokenId))).to.equal(5n);

    // Forgive remaining head slot 0 (credA): outstanding drops to 0 and queue resets O(1).
    await expect(forgiveAt(credA, 0n, 1n, 2n))
      .to.emit(harness, 'DebtForgiven')
      .withArgs(debtor.entityId, credA.entityId, tokenId, [0n, 5n], 0n);
    expect(await harness._debtIndex(debtor.entityId, tokenId)).to.equal(0n);
    expect(decodeUint768(await harness.debtOutstanding(debtor.entityId, tokenId))).to.equal(0n);
    await expect(harness._debts(debtor.entityId, tokenId, 0n)).to.revert(ethers);
  });

  it('reverts the whole settlement when wrong creditor or stale index targets a debt slot', async () => {
    const [owner, peer, thirdParty] = await ethers.getSigners();
    const entityRegistry = await deployEntityRegistry(owner!.address);
    const Account = await ethers.getContractFactory('Court');
    const account = await Account.deploy();
    const Bounds = await ethers.getContractFactory('DepositoryBounds');
    const bounds = await Bounds.deploy();
    const Registry = await ethers.getContractFactory('HashLadderRegistry');
    const registry = await Registry.deploy();
    const NftCustody = await ethers.getContractFactory('NftCustody');
    const nftCustody = await NftCustody.deploy();
    const Transformer = await ethers.getContractFactory('ClauseEvaluator');
    const transformer = await Transformer.deploy();
    await Promise.all([
      account.waitForDeployment(),
      bounds.waitForDeployment(),
      registry.waitForDeployment(),
      nftCustody.waitForDeployment(),
      transformer.waitForDeployment(),
    ]);
    const Harness = await ethers.getContractFactory('DepositoryDebtHarness', {
      libraries: {
        Court: await account.getAddress(),
        DepositoryBounds: await bounds.getAddress(),
        HashLadderRegistry: await registry.getAddress(),
        NftCustody: await nftCustody.getAddress(),
      },
    });
    const harness = await Harness.deploy(
      await entityRegistry.getAddress(),
      await transformer.getAddress(),
    );
    await harness.waitForDeployment();

    const actors = [owner!, peer!].map((signer, index) => ({
      entityId: singleSignerLazyEntityId(signer.address),
      privateKey: deriveHardhatPrivateKey(index),
    })).sort((a, b) => BigInt(a.entityId) < BigInt(b.entityId) ? -1 : 1);
    const left = actors[0]!;
    const right = actors[1]!;
    const blocker = singleSignerLazyEntityId(thirdParty!.address);
    const tokenId = 1n;
    const blockedAmount = 9n;
    await harness.harnessAddDebt(left.entityId, tokenId, blocker, blockedAmount);

    const forgiveDebts = [{ leftIsDebtor: true, tokenId, debtIndex: 0n, createdSeq: 1n }];
    const accountKey = canonicalAccountKey(left.entityId, right.entityId);
    const chainId = (await ethers.provider.getNetwork()).chainId;
    const settlementHash = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
      [
        'uint8', 'uint256', 'address', 'bytes', 'uint256',
        'tuple(uint256 tokenId,int256 leftDiff,int256 rightDiff,int256 collateralDiff,int256 ondeltaDiff)[]',
        'tuple(bool leftIsDebtor,uint256 tokenId,uint256 debtIndex,uint192 createdSeq)[]',
      ],
      [0, chainId, await harness.getAddress(), accountKey, 1n, [], forgiveDebts],
    ));
    const batch = emptyBatch({
      settlements: [{
        leftEntity: left.entityId,
        rightEntity: right.entityId,
        diffs: [],
        forgiveDebts,
        sig: buildSingleSignerHanko(right.entityId, settlementHash, right.privateKey),
        nonce: 1n,
      }],
    });
    const encodedBatch = encodeBatch(batch);
    const batchHash = await computeDepositoryBatchHash(harness, left.entityId, encodedBatch, 1n);
    const hanko = buildSingleSignerHanko(left.entityId, batchHash, left.privateKey);

    await expect(harness.processBatch(left.entityId, encodedBatch, hanko, 1n))
      .to.be.revertedWithCustomError(harness, 'E2');
    expect(await harness.entityNonces(left.entityId)).to.equal(0n);
    expect((await harness._accounts(accountKey)).nonce).to.equal(0n);
    expect(await harness._debtIndex(left.entityId, tokenId)).to.equal(0n);
    expect(decodeUint512((await harness._debts(left.entityId, tokenId, 0n)).amount)).to.equal(blockedAmount);
  });
});
