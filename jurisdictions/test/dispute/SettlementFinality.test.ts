import { expect } from 'chai';
import hre from 'hardhat';
import type { HardhatEthersSigner } from '@nomicfoundation/hardhat-ethers/signers.js';
import type { DepositoryDebtHarness } from '../../typechain-types/index.js';
import {
  buildSingleSignerHanko,
  canonicalAccountKey,
  computeDepositoryBatchHash,
  deriveHardhatPrivateKey,
  deployEntityRegistry,
  emptyBatch,
  encodeBatch,
  singleSignerLazyEntityId,
} from '../helpers/hanko.ts';

const { ethers, networkHelpers } = await hre.network.getOrCreate('hardhat');
const { loadFixture } = networkHelpers;
const abi = ethers.AbiCoder.defaultAbiCoder();
const COOPERATIVE_UPDATE = 0;
const SETTLEMENT_DIFFS_ABI =
  'tuple(uint256 tokenId,int256 leftDiff,int256 rightDiff,int256 collateralDiff,int256 ondeltaDiff)[]';

type Actor = Readonly<{
  signer: HardhatEthersSigner;
  entityId: string;
  privateKey: string;
}>;

const actor = (signer: HardhatEthersSigner, index: number): Actor => ({
  signer,
  entityId: singleSignerLazyEntityId(signer.address),
  privateKey: deriveHardhatPrivateKey(index),
});

const orderedActors = (first: Actor, second: Actor): [Actor, Actor] =>
  BigInt(first.entityId) < BigInt(second.entityId) ? [first, second] : [second, first];

const deployFixture = async () => {
  const [signer0, signer1] = await ethers.getSigners();
  const entityRegistry = await deployEntityRegistry(signer0.address);
  const [account, bounds, registry, nftCustody, transformer] = await Promise.all([
    ethers.deployContract('Court'),
    ethers.deployContract('DepositoryBounds'),
    ethers.deployContract('HashLadderRegistry'),
    ethers.deployContract('NftCustody'),
    ethers.deployContract('ClauseEvaluator'),
  ]);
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
  const depository = await Harness.deploy(
    await entityRegistry.getAddress(),
    await transformer.getAddress(),
  );
  await depository.waitForDeployment();
  return { depository, signer0, signer1 };
};

const FORGIVE_STRUCT_ABI = 'tuple(bool leftIsDebtor,uint256 tokenId,uint256 debtIndex,uint192 createdSeq)[]';

const cooperativeUpdateHash = async (
  depository: DepositoryDebtHarness,
  accountKey: string,
  nonce: bigint,
  forgiveDebts: Array<{ leftIsDebtor: boolean; tokenId: bigint; debtIndex: bigint; createdSeq: bigint }>,
): Promise<string> => {
  const chainId = (await ethers.provider.getNetwork()).chainId;
  return ethers.keccak256(abi.encode(
    ['uint8', 'uint256', 'address', 'bytes', 'uint256', SETTLEMENT_DIFFS_ABI, FORGIVE_STRUCT_ABI],
    [COOPERATIVE_UPDATE, chainId, await depository.getAddress(), accountKey, nonce, [], forgiveDebts],
  ));
};

describe('settlement finality events', function () {
  it('emits AccountSettled for a successful pure-forgiveness settlement', async function () {
    const { depository, signer0, signer1 } = await loadFixture(deployFixture);
    const [left, right] = orderedActors(actor(signer0, 0), actor(signer1, 1));
    await depository.harnessAddDebt(left.entityId, 1n, right.entityId, 10n);
    const settlementNonce = 1n;
    const forgiveDebts = [{ leftIsDebtor: true, tokenId: 1n, debtIndex: 0n, createdSeq: 1n }];
    const accountKey = canonicalAccountKey(left.entityId, right.entityId);
    const settlementHash = await cooperativeUpdateHash(
      depository,
      accountKey,
      settlementNonce,
      forgiveDebts,
    );
    const settlementHanko = buildSingleSignerHanko(right.entityId, settlementHash, right.privateKey);
    const batch = emptyBatch({
      settlements: [{
        leftEntity: left.entityId,
        rightEntity: right.entityId,
        diffs: [],
        forgiveDebts,
        sig: settlementHanko,
        nonce: settlementNonce,
      }],
    });
    const encodedBatch = encodeBatch(batch);
    const batchNonce = 1n;
    const batchHash = await computeDepositoryBatchHash(depository, left.entityId, encodedBatch, batchNonce);
    const batchHanko = buildSingleSignerHanko(left.entityId, batchHash, left.privateKey);

    await expect(
      depository.connect(left.signer).processBatch(left.entityId, encodedBatch, batchHanko, batchNonce),
    ).to.emit(depository, 'AccountSettled');

    expect((await depository._accounts(accountKey)).nonce).to.equal(settlementNonce);
  });
});
