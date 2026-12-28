import { expect } from 'chai';
import { type Contract, type ContractTransactionReceipt } from 'ethers';
import { type Depository } from '../../../typechain-types/index.js';
import {
  addressEntityId,
  foundationListExternalToken,
  deployDepositoryStack,
  deployEntityRegistry,
  emptyBatch,
  mintListedReserve,
} from '../../helpers/hanko.ts';
import {
  ethers,
  abi,
  TEST_WATCH_SEED,
  lazyActor,
  orderedActors,
  signDepositoryBatch,
  signEntityHash,
  accountKeyFor,
  advancePastDisputeTimeout,
  disputeProofHash,
  proofBodyHash,
  proofBody,
} from './proofs.ts';

export async function deployFixture() {
  const [user0, user1] = await ethers.getSigners();
  const entityRegistry = await deployEntityRegistry(user0.address);
  const stack = await deployDepositoryStack(await entityRegistry.getAddress());
  const depository = stack.depository;
  const ERC20Mock = await ethers.getContractFactory('ERC20Mock');
  const erc20 = await ERC20Mock.deploy('ERC20Mock', 'ERC20', 18, 1_000_000);
  await erc20.waitForDeployment();
  const ERC721Mock = await ethers.getContractFactory('ERC721Mock');
  const erc721 = await ERC721Mock.deploy('ERC721Mock', 'ERC721');
  await erc721.waitForDeployment();
  await erc721.mint(user0.address, 1);
  const ERC1155Mock = await ethers.getContractFactory('ERC1155Mock');
  const erc1155 = await ERC1155Mock.deploy();
  await erc1155.waitForDeployment();
  await erc1155.mint(user0.address, 0, 100, '0x');

  // Listing is a Foundation action routed through the EntityRegistry; the
  // deployer key has no listing power on the Depository.

  async function listExternalToken(
    target: Depository,
    tokenType: number,
    contractAddress: string,
    externalTokenId: bigint | number = 0,
  ): Promise<void> {
    await foundationListExternalToken(entityRegistry, await target.getAddress(), tokenType, contractAddress, externalTokenId);
  }

  async function registerFixedSupplyErc20(target: Depository, supply: bigint): Promise<bigint> {
    const ERC20Mock = await ethers.getContractFactory('ERC20Mock');
    const token = await ERC20Mock.deploy('Fixed Supply', 'FIX', 18, supply);
    await token.waitForDeployment();
    await listExternalToken(target, 0, await token.getAddress(), 0);
    return (await target.getTokensLength()) - 1n;
  }

  type TransformerClauseInput = {
    transformerAddress: string;
    encodedBatch: string;
    allowances: Array<{
      deltaIndex: bigint;
      rightAllowance: bigint;
      leftAllowance: bigint;
    }>;
  };

  async function buildTimedOutTransformerFinalization(
    target: Depository,
    tokenIds: bigint[],
    offdeltas: bigint[],
    transformers: TransformerClauseInput[],
    argumentOverrides: {
      leftArguments?: string;
      rightArguments?: string;
      skipFunding?: boolean;
      disputeNonce?: bigint;
    } = {},
  ) {
    const [left, right] = orderedActors(lazyActor(user0, 0), lazyActor(user1, 1));
    const collateralPerToken = 100n;
    if (!argumentOverrides.skipFunding) {
      for (const tokenId of tokenIds) {
        await mintListedReserve(target, left.entityId, tokenId, collateralPerToken);
      }
      const funding = await signDepositoryBatch(
        target,
        left.entityId,
        left.privateKey,
        emptyBatch({
          reserveToCollateral: tokenIds.map(tokenId => ({
            tokenId,
            receivingEntity: left.entityId,
            pairs: [{ entity: right.entityId, amount: collateralPerToken }],
          })),
        }),
      );
      await target.connect(left.signer).processBatch(funding.entityId, funding.encodedBatch, funding.hankoData, funding.nonce);
    }
    const finalProofbody = proofBody(offdeltas, tokenIds, transformers);
    const finalProofbodyHash = proofBodyHash(finalProofbody);
    const accountKey = await accountKeyFor(target, left.entityId, right.entityId);
    const disputeNonce = argumentOverrides.disputeNonce ?? 1n;
    const argumentList = abi.encode(['bytes[]'], [transformers.map(() => '0x')]);
    const leftArguments = argumentOverrides.leftArguments ?? argumentList;
    const rightArguments = argumentOverrides.rightArguments ?? '0x';
    const startHash = await disputeProofHash(target, accountKey, disputeNonce, finalProofbodyHash);
    const start = await signDepositoryBatch(
      target,
      left.entityId,
      left.privateKey,
      emptyBatch({
        disputeStarts: [
          {
            counterentity: right.entityId,
            nonce: disputeNonce,
            proposerIsLeft: false,
            proofbodyHash: finalProofbodyHash,
            initialProofbody: finalProofbody,
            watchSeed: TEST_WATCH_SEED,
            sig: signEntityHash(right.entityId, startHash, right.privateKey),
            starterInitialArguments: leftArguments,
            starterCounterArguments: '0x',
        starterCounterProofbodyHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
          },
        ],
      }),
    );
    await target.connect(left.signer).processBatch(start.entityId, start.encodedBatch, start.hankoData, start.nonce);
    await advancePastDisputeTimeout(target, left.entityId, right.entityId);
    const finalization = {
      counterentity: right.entityId,
      initialNonce: disputeNonce,
      finalNonce: disputeNonce,
      proposerIsLeft: false,
      initialProofbodyHash: finalProofbodyHash,
      finalProofbody,
      starterArguments: leftArguments,
      otherArguments: rightArguments,
      sig: '0x',
      startedByLeft: true,
      cooperative: false,
    };
    const final = await signDepositoryBatch(
      target,
      left.entityId,
      left.privateKey,
      emptyBatch({ disputeFinalizations: [finalization] }),
    );
    return { accountKey, final, finalization, left, right };
  }

  function decodedEvents(receipt: ContractTransactionReceipt | null, name: string) {
    if (!receipt) throw new Error(`MISSING_RECEIPT:${name}`);
    const fragment = depository.interface.getEvent(name);
    if (!fragment) throw new Error(`MISSING_EVENT_ABI:${name}`);
    return receipt.logs
      .filter(log => log.topics[0] === fragment.topicHash)
      .map(log => depository.interface.decodeEventLog(fragment, log.data, log.topics));
  }

  async function expectAdminDeposit(target: Depository, token: Contract, tokenType: number, externalTokenId: number, amount: number) {
    await target.connect(user0).adminRegisterExternalToken({
      entity: ethers.ZeroHash, contractAddress: await token.getAddress(), externalTokenId, tokenType, internalTokenId: 0, amount,
    });
    const tokenId = (await target.getTokensLength()) - 1n;
    expect(await target._reserves(addressEntityId(user0.address), tokenId)).to.equal(amount);
  }

  return {
    depository,
    clauseEvaluator: stack.clauseEvaluator,
    user0,
    user1,
    entityRegistry,
    erc20,
    erc721,
    erc1155,
    listExternalToken,
    registerFixedSupplyErc20,
    buildTimedOutTransformerFinalization,
    decodedEvents,
    expectAdminDeposit,
  };
}
