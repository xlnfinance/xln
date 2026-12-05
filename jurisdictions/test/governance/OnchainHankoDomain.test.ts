import { expect } from 'chai';
import type { ContractTransactionReceipt, LogDescription } from 'ethers';
import hre from 'hardhat';

import {
  ONCHAIN_HANKO_GOLDEN_ACTION_CANCEL_RECEIPT,
  ONCHAIN_HANKO_GOLDEN_ACTION_RECEIPT,
  ONCHAIN_HANKO_GOLDEN_HASHES,
  ONCHAIN_HANKO_GOLDEN_PAYLOADS,
  ONCHAIN_HANKO_VECTOR,
} from '../../../tests/fixtures/onchain-hanko-golden.ts';

import {
  encodeCooperativeDisputeProofHankoPayload,
  encodeBoardProposalCancelHankoPayload,
  encodeBoardProposalHankoPayload,
  encodeCancelEntityRegistryActionHankoPayload,
  encodeCooperativeUpdateHankoPayload,
  encodeCooperativeUpdateDiff,
  encodeCooperativeUpdateForgiveness,
  encodeDepositoryBatchHankoPayload,
  encodeDisputeProofHankoPayload,
  encodeEntityTransferHankoPayload,
  encodeFinalDisputeProofHankoPayload,
  encodeReleaseControlSharesHankoPayload,
  encodeWatchtowerCounterDisputeHankoPayload,
  hashCooperativeDisputeProofHankoPayload,
  hashBoardProposalCancelHankoPayload,
  hashBoardProposalHankoPayload,
  hashCancelEntityRegistryActionHankoPayload,
  hashCooperativeUpdateHankoPayload,
  hashDepositoryBatchHankoPayload,
  hashDisputeProofHankoPayload,
  hashEntityTransferHankoPayload,
  hashFinalDisputeProofHankoPayload,
  hashReleaseControlSharesHankoPayload,
  hashWatchtowerCounterDisputeHankoPayload,
} from '../../../core/hanko/onchain-domain.ts';
import type { EntityRegistry } from '../../typechain-types/EntityRegistry.ts';
import {
  buildSingleSignerHanko,
  deriveHardhatPrivateKey,
  deployDepositoryStack,
  deployEntityRegistry,
  emptyBatch,
  encodeBatch,
  entityTreasuryAddress,
  singleSignerLazyEntityId,
} from '../helpers/hanko.ts';

const { ethers, networkHelpers } = await hre.network.getOrCreate('hardhat');
const { loadFixture } = networkHelpers;
const DEPOSITORY_BATCH_HANKO_DOMAIN = ethers.keccak256(ethers.toUtf8Bytes('XLN_DEPOSITORY_HANKO_V1'));
const WATCHTOWER_COUNTER_DISPUTE_HANKO_DOMAIN = ethers.keccak256(
  ethers.toUtf8Bytes('XLN_WATCHTOWER_COUNTER_DISPUTE_V1'),
);
const BOARD_PROPOSAL_HANKO_DOMAIN = ethers.keccak256(
  ethers.toUtf8Bytes('XLN_ENTITY_PROVIDER_BOARD_PROPOSAL_V1'),
);
const BOARD_PROPOSAL_CANCEL_HANKO_DOMAIN = ethers.keccak256(
  ethers.toUtf8Bytes('XLN_ENTITY_PROVIDER_BOARD_PROPOSAL_CANCEL_V1'),
);
const BOARD_ABI = [
  'tuple(uint16 votingThreshold, bytes32[] entityIds, uint16[] votingPowers, uint32 boardChangeDelay, uint32 controlChangeDelay, uint32 dividendChangeDelay)',
];

const encodeSingleSignerBoard = (signerAddress: string): string =>
  ethers.AbiCoder.defaultAbiCoder().encode(BOARD_ABI, [[
    1,
    [ethers.zeroPadValue(signerAddress, 32)],
    [1],
    0,
    0,
    0,
  ]]);

// Shares are minted to the namespaced treasury, never to address(uint160(N)).
const entityAddress = (entityNumber: bigint): string => entityTreasuryAddress(entityNumber);

const entityId = (entityNumber: bigint): string =>
  ethers.zeroPadValue(ethers.toBeHex(entityNumber), 32);

const exactActionReceipt = (
  entityRegistry: EntityRegistry,
  receipt: ContractTransactionReceipt | null,
): LogDescription => {
  const providerAddress = String(entityRegistry.target).toLowerCase();
  const actionEvents = (receipt?.logs ?? [])
    .filter((log) => log.address.toLowerCase() === providerAddress)
    .map((log) => {
      const parsed = entityRegistry.interface.parseLog(log);
      if (!parsed) throw new Error(`ENTITY_REGISTRY_ACTION_LOG_UNDECODABLE:${log.topics[0] ?? 'missing-topic'}`);
      return parsed;
    })
    .filter((event) => event.name === 'EntityRegistryActionExecuted');
  expect(actionEvents).to.have.length(1);
  return actionEvents[0]!;
};

describe('canonical on-chain Hanko domains', function () {
  async function deployFixture() {
    const [admin, entitySigner, recipient] = await ethers.getSigners();
    const entityPrivateKey = deriveHardhatPrivateKey(1);

    const entityRegistry = await deployEntityRegistry(admin.address);
    const otherEntityRegistry = await deployEntityRegistry(admin.address);

    const hankoCodecFactory = await ethers.getContractFactory('HankoCodec');
    const hankoCodec = await hankoCodecFactory.deploy();
    await hankoCodec.waitForDeployment();

    const { account, depository } = await deployDepositoryStack(await entityRegistry.getAddress());

    const encodedBoard = encodeSingleSignerBoard(entitySigner.address);
    const boardHash = ethers.keccak256(encodedBoard);
    await (await entityRegistry.registerNumberedEntity(encodedBoard)).wait();
    await (await otherEntityRegistry.registerNumberedEntity(encodedBoard)).wait();

    return {
      account,
      depository,
      encodedBoard,
      entityNumber: 2n,
      entityPrivateKey,
      entityRegistry,
      entitySigner,
      hankoCodec,
      otherEntityRegistry,
      recipient,
    };
  }

  it('matches independent fixed bytes and hashes for every Hanko codec', async function () {
    const { hankoCodec } = await loadFixture(deployFixture);
    const vector = ONCHAIN_HANKO_VECTOR;
    const accountKey = `${vector.leftEntity}${vector.rightEntity.slice(2)}`;
    const diffs = vector.diffs.map(encodeCooperativeUpdateDiff);
    const forgiveDebts = vector.forgiveDebts.map(encodeCooperativeUpdateForgiveness);
    const fixedVectors = [
      {
        bytes: await hankoCodec.encodeCooperativeUpdateHankoPayloadForDomain(
          vector.chainId, vector.depositoryAddress, accountKey, vector.accountNonce, diffs, forgiveDebts,
        ),
        hash: await hankoCodec.computeCooperativeUpdateHankoHashForDomain(
          vector.chainId, vector.depositoryAddress, accountKey, vector.accountNonce, diffs, forgiveDebts,
        ),
        expectedBytes: ONCHAIN_HANKO_GOLDEN_PAYLOADS.settlement,
        expectedHash: ONCHAIN_HANKO_GOLDEN_HASHES.settlement,
      },
      {
        bytes: await hankoCodec.encodeDisputeProofHankoPayloadForDomain(
          vector.chainId, vector.depositoryAddress, accountKey, vector.accountNonce,
          true, vector.proofBodyHash, vector.watchSeed,
        ),
        hash: await hankoCodec.computeDisputeProofHankoHashForDomain(
          vector.chainId, vector.depositoryAddress, accountKey, vector.accountNonce,
          true, vector.proofBodyHash, vector.watchSeed,
        ),
        expectedBytes: ONCHAIN_HANKO_GOLDEN_PAYLOADS.dispute,
        expectedHash: ONCHAIN_HANKO_GOLDEN_HASHES.dispute,
      },
      {
        bytes: await hankoCodec.encodeFinalDisputeProofHankoPayloadForDomain(
          vector.chainId, vector.depositoryAddress, accountKey, vector.accountNonce,
        ),
        hash: await hankoCodec.computeFinalDisputeProofHankoHashForDomain(
          vector.chainId, vector.depositoryAddress, accountKey, vector.accountNonce,
        ),
        expectedBytes: ONCHAIN_HANKO_GOLDEN_PAYLOADS.final,
        expectedHash: ONCHAIN_HANKO_GOLDEN_HASHES.final,
      },
      {
        bytes: await hankoCodec.encodeCooperativeDisputeProofHankoPayloadForDomain(
          vector.chainId, vector.depositoryAddress, accountKey, vector.accountNonce,
          vector.proofBodyHash, vector.starterArgumentsHash,
        ),
        hash: await hankoCodec.computeCooperativeDisputeProofHankoHashForDomain(
          vector.chainId, vector.depositoryAddress, accountKey, vector.accountNonce,
          vector.proofBodyHash, vector.starterArgumentsHash,
        ),
        expectedBytes: ONCHAIN_HANKO_GOLDEN_PAYLOADS.cooperative,
        expectedHash: ONCHAIN_HANKO_GOLDEN_HASHES.cooperative,
      },
      {
        bytes: await hankoCodec.encodeBatchHankoPayloadForDomain(
          DEPOSITORY_BATCH_HANKO_DOMAIN, vector.chainId, vector.depositoryAddress,
          vector.leftEntity, vector.encodedBatch, vector.batchNonce,
        ),
        hash: await hankoCodec.computeBatchHankoHashForDomain(
          DEPOSITORY_BATCH_HANKO_DOMAIN, vector.chainId, vector.depositoryAddress,
          vector.leftEntity, vector.encodedBatch, vector.batchNonce,
        ),
        expectedBytes: ONCHAIN_HANKO_GOLDEN_PAYLOADS.batch,
        expectedHash: ONCHAIN_HANKO_GOLDEN_HASHES.batch,
      },
      {
        bytes: await hankoCodec.encodeWatchtowerCounterDisputeHankoPayloadForDomain(
          WATCHTOWER_COUNTER_DISPUTE_HANKO_DOMAIN,
          vector.chainId,
          vector.depositoryAddress,
          vector.towerAddress,
          vector.leftEntity,
          vector.rightEntity,
          vector.watchtower.finalNonce,
          vector.proofBodyHash,
          vector.watchtower.lastResortWindowSeconds,
          vector.watchtower.appointmentSequence,
        ),
        hash: await hankoCodec.computeWatchtowerCounterDisputeHankoHashForDomain(
          WATCHTOWER_COUNTER_DISPUTE_HANKO_DOMAIN,
          vector.chainId,
          vector.depositoryAddress,
          vector.towerAddress,
          vector.leftEntity,
          vector.rightEntity,
          vector.watchtower.finalNonce,
          vector.proofBodyHash,
          vector.watchtower.lastResortWindowSeconds,
          vector.watchtower.appointmentSequence,
        ),
        expectedBytes: ONCHAIN_HANKO_GOLDEN_PAYLOADS.watchtower,
        expectedHash: ONCHAIN_HANKO_GOLDEN_HASHES.watchtower,
      },
      {
        bytes: await hankoCodec.encodeEntityTransferHankoPayloadForDomain(
          vector.chainId,
          vector.entityRegistryAddress,
          vector.entityTransfer.entityNumber,
          vector.boardEpoch,
          vector.towerAddress,
          vector.entityTransfer.tokenId,
          vector.entityTransfer.amount,
          vector.entityTransfer.actionNonce,
        ),
        hash: await hankoCodec.computeEntityTransferHankoHashForDomain(
          vector.chainId,
          vector.entityRegistryAddress,
          vector.entityTransfer.entityNumber,
          vector.boardEpoch,
          vector.towerAddress,
          vector.entityTransfer.tokenId,
          vector.entityTransfer.amount,
          vector.entityTransfer.actionNonce,
        ),
        expectedBytes: ONCHAIN_HANKO_GOLDEN_PAYLOADS.entityTransfer,
        expectedHash: ONCHAIN_HANKO_GOLDEN_HASHES.entityTransfer,
      },
      {
        bytes: await hankoCodec.encodeReleaseControlSharesHankoPayloadForDomain(
          vector.chainId,
          vector.entityRegistryAddress,
          vector.releaseControlShares.entityNumber,
          vector.boardEpoch,
          vector.depositoryAddress,
          vector.releaseControlShares.controlAmount,
          vector.releaseControlShares.dividendAmount,
          vector.releaseControlShares.purpose,
          vector.releaseControlShares.actionNonce,
        ),
        hash: await hankoCodec.computeReleaseControlSharesHankoHashForDomain(
          vector.chainId,
          vector.entityRegistryAddress,
          vector.releaseControlShares.entityNumber,
          vector.boardEpoch,
          vector.depositoryAddress,
          vector.releaseControlShares.controlAmount,
          vector.releaseControlShares.dividendAmount,
          vector.releaseControlShares.purpose,
          vector.releaseControlShares.actionNonce,
        ),
        expectedBytes: ONCHAIN_HANKO_GOLDEN_PAYLOADS.releaseControlShares,
        expectedHash: ONCHAIN_HANKO_GOLDEN_HASHES.releaseControlShares,
      },
      {
        bytes: await hankoCodec.encodeCancelEntityRegistryActionHankoPayloadForDomain(
          vector.chainId,
          vector.entityRegistryAddress,
          vector.cancelEntityRegistryAction.entityNumber,
          vector.boardEpoch,
          vector.cancelEntityRegistryAction.actionNonce,
          vector.cancelEntityRegistryAction.cancelledActionHash,
          vector.cancelEntityRegistryAction.cancelledActionKind,
        ),
        hash: await hankoCodec.computeCancelEntityRegistryActionHankoHashForDomain(
          vector.chainId,
          vector.entityRegistryAddress,
          vector.cancelEntityRegistryAction.entityNumber,
          vector.boardEpoch,
          vector.cancelEntityRegistryAction.actionNonce,
          vector.cancelEntityRegistryAction.cancelledActionHash,
          vector.cancelEntityRegistryAction.cancelledActionKind,
        ),
        expectedBytes: ONCHAIN_HANKO_GOLDEN_PAYLOADS.cancelEntityRegistryAction,
        expectedHash: ONCHAIN_HANKO_GOLDEN_HASHES.cancelEntityRegistryAction,
      },
      {
        bytes: await hankoCodec.encodeBoardProposalHankoPayloadForDomain(
          BOARD_PROPOSAL_HANKO_DOMAIN,
          vector.chainId,
          vector.entityRegistryAddress,
          vector.boardProposal.entityId,
          vector.boardEpoch,
          vector.boardProposal.newBoardHash,
          vector.boardProposal.authority,
          vector.boardProposal.actionNonce,
        ),
        hash: await hankoCodec.computeBoardProposalHankoHashForDomain(
          BOARD_PROPOSAL_HANKO_DOMAIN,
          vector.chainId,
          vector.entityRegistryAddress,
          vector.boardProposal.entityId,
          vector.boardEpoch,
          vector.boardProposal.newBoardHash,
          vector.boardProposal.authority,
          vector.boardProposal.actionNonce,
        ),
        expectedBytes: ONCHAIN_HANKO_GOLDEN_PAYLOADS.boardProposal,
        expectedHash: ONCHAIN_HANKO_GOLDEN_HASHES.boardProposal,
      },
      {
        bytes: await hankoCodec.encodeBoardProposalCancelHankoPayloadForDomain(
          BOARD_PROPOSAL_CANCEL_HANKO_DOMAIN,
          vector.chainId,
          vector.entityRegistryAddress,
          vector.boardProposalCancel.entityId,
          vector.boardEpoch,
          vector.boardProposalCancel.proposedBoardHash,
          vector.boardProposalCancel.proposedBy,
          vector.boardProposalCancel.cancelledBy,
          vector.boardProposalCancel.actionNonce,
        ),
        hash: await hankoCodec.computeBoardProposalCancelHankoHashForDomain(
          BOARD_PROPOSAL_CANCEL_HANKO_DOMAIN,
          vector.chainId,
          vector.entityRegistryAddress,
          vector.boardProposalCancel.entityId,
          vector.boardEpoch,
          vector.boardProposalCancel.proposedBoardHash,
          vector.boardProposalCancel.proposedBy,
          vector.boardProposalCancel.cancelledBy,
          vector.boardProposalCancel.actionNonce,
        ),
        expectedBytes: ONCHAIN_HANKO_GOLDEN_PAYLOADS.boardProposalCancel,
        expectedHash: ONCHAIN_HANKO_GOLDEN_HASHES.boardProposalCancel,
      },
    ];
    for (const item of fixedVectors) {
      expect(item.bytes).to.equal(item.expectedBytes);
      expect(item.hash).to.equal(item.expectedHash);
      expect(ethers.keccak256(item.bytes)).to.equal(item.expectedHash);
    }
  });

  it('matches canonical TS bytes and hashes for every contract Hanko payload', async function () {
    const { depository, entityRegistry, hankoCodec, recipient } = await loadFixture(deployFixture);
    const chainId = (await ethers.provider.getNetwork()).chainId;
    const depositoryAddress = await depository.getAddress();
    const entityRegistryAddress = await entityRegistry.getAddress();
    const left = `0x${'11'.repeat(32)}`;
    const right = `0x${'22'.repeat(32)}`;
    const accountKey = `${left}${right.slice(2)}`;
    const proofbodyHash = `0x${'44'.repeat(32)}`;
    const watchSeed = `0x${'33'.repeat(32)}`;
    const starterArgumentsHash = `0x${'55'.repeat(32)}`;
    const diffs = [{ tokenId: 9, leftDiff: -7n, rightDiff: 2n, collateralDiff: 5n, ondeltaDiff: -3n }];

    const forgiveInput = [{ leftIsDebtor: true, tokenId: 12, debtIndex: 0, createdSeq: 1n }];
    const forgiveDebts = forgiveInput.map(encodeCooperativeUpdateForgiveness);

    const depositoryDomain = { chainId, depositoryAddress };
    const accountVectors = [
      {
        solidityBytes: await hankoCodec.encodeCooperativeUpdateHankoPayloadForDomain(
          chainId, depositoryAddress, accountKey, 7, diffs.map(encodeCooperativeUpdateDiff), forgiveDebts,
        ),
        solidityHash: await hankoCodec.computeCooperativeUpdateHankoHashForDomain(
          chainId, depositoryAddress, accountKey, 7, diffs.map(encodeCooperativeUpdateDiff), forgiveDebts,
        ),
        tsBytes: encodeCooperativeUpdateHankoPayload(depositoryDomain, accountKey, 7, diffs, forgiveInput),
        tsHash: hashCooperativeUpdateHankoPayload(depositoryDomain, accountKey, 7, diffs, forgiveInput),
      },
      {
        solidityBytes: await hankoCodec.encodeDisputeProofHankoPayloadForDomain(
          chainId, depositoryAddress, accountKey, 7, true, proofbodyHash, watchSeed,
        ),
        solidityHash: await hankoCodec.computeDisputeProofHankoHashForDomain(
          chainId, depositoryAddress, accountKey, 7, true, proofbodyHash, watchSeed,
        ),
        tsBytes: encodeDisputeProofHankoPayload(depositoryDomain, accountKey, 7, true, proofbodyHash, watchSeed),
        tsHash: hashDisputeProofHankoPayload(depositoryDomain, accountKey, 7, true, proofbodyHash, watchSeed),
      },
      {
        // FinalDisputeProof is deliberately pinned but has no Depository caller today.
        solidityBytes: await hankoCodec.encodeFinalDisputeProofHankoPayloadForDomain(
          chainId, depositoryAddress, accountKey, 7,
        ),
        solidityHash: await hankoCodec.computeFinalDisputeProofHankoHashForDomain(
          chainId, depositoryAddress, accountKey, 7,
        ),
        tsBytes: encodeFinalDisputeProofHankoPayload(depositoryDomain, accountKey, 7),
        tsHash: hashFinalDisputeProofHankoPayload(depositoryDomain, accountKey, 7),
      },
      {
        solidityBytes: await hankoCodec.encodeCooperativeDisputeProofHankoPayloadForDomain(
          chainId, depositoryAddress, accountKey, 7, proofbodyHash, starterArgumentsHash,
        ),
        solidityHash: await hankoCodec.computeCooperativeDisputeProofHankoHashForDomain(
          chainId, depositoryAddress, accountKey, 7, proofbodyHash, starterArgumentsHash,
        ),
        tsBytes: encodeCooperativeDisputeProofHankoPayload(
          depositoryDomain, accountKey, 7, proofbodyHash, starterArgumentsHash,
        ),
        tsHash: hashCooperativeDisputeProofHankoPayload(
          depositoryDomain, accountKey, 7, proofbodyHash, starterArgumentsHash,
        ),
      },
      {
        solidityBytes: await hankoCodec.encodeBatchHankoPayloadForDomain(
          DEPOSITORY_BATCH_HANKO_DOMAIN, chainId, depositoryAddress, left, '0x1234abcd', 8,
        ),
        solidityHash: await hankoCodec.computeBatchHankoHashForDomain(
          DEPOSITORY_BATCH_HANKO_DOMAIN, chainId, depositoryAddress, left, '0x1234abcd', 8,
        ),
        tsBytes: encodeDepositoryBatchHankoPayload(depositoryDomain, left, '0x1234abcd', 8),
        tsHash: hashDepositoryBatchHankoPayload(depositoryDomain, left, '0x1234abcd', 8),
      },
    ];
    for (const vector of accountVectors) {
      expect(vector.solidityBytes).to.equal(vector.tsBytes);
      expect(vector.solidityHash).to.equal(vector.tsHash);
      expect(ethers.keccak256(vector.solidityBytes)).to.equal(vector.solidityHash);
    }

    const watchtowerAuthorization = {
      towerAddress: recipient.address,
      entityId: left,
      counterentity: right,
      finalNonce: 9,
      finalProofbodyHash: proofbodyHash,
      lastResortWindowSeconds: 16,
      appointmentSequence: 3,
    };
    const watchtowerBytes = encodeWatchtowerCounterDisputeHankoPayload(
      depositoryDomain,
      watchtowerAuthorization,
    );
    const watchtowerHash = hashWatchtowerCounterDisputeHankoPayload(
      depositoryDomain,
      watchtowerAuthorization,
    );
    expect(await hankoCodec.encodeWatchtowerCounterDisputeHankoPayloadForDomain(
      WATCHTOWER_COUNTER_DISPUTE_HANKO_DOMAIN,
      chainId,
      depositoryAddress,
      watchtowerAuthorization.towerAddress,
      watchtowerAuthorization.entityId,
      watchtowerAuthorization.counterentity,
      watchtowerAuthorization.finalNonce,
      watchtowerAuthorization.finalProofbodyHash,
      watchtowerAuthorization.lastResortWindowSeconds,
      watchtowerAuthorization.appointmentSequence,
    )).to.equal(watchtowerBytes);
    expect(await hankoCodec.computeWatchtowerCounterDisputeHankoHashForDomain(
      WATCHTOWER_COUNTER_DISPUTE_HANKO_DOMAIN,
      chainId,
      depositoryAddress,
      watchtowerAuthorization.towerAddress,
      watchtowerAuthorization.entityId,
      watchtowerAuthorization.counterentity,
      watchtowerAuthorization.finalNonce,
      watchtowerAuthorization.finalProofbodyHash,
      watchtowerAuthorization.lastResortWindowSeconds,
      watchtowerAuthorization.appointmentSequence,
    )).to.equal(watchtowerHash);
    expect(await depository.computeWatchtowerCounterDisputeHash(
      watchtowerAuthorization.towerAddress,
      watchtowerAuthorization.entityId,
      watchtowerAuthorization.counterentity,
      watchtowerAuthorization.finalNonce,
      watchtowerAuthorization.finalProofbodyHash,
      watchtowerAuthorization.lastResortWindowSeconds,
      watchtowerAuthorization.appointmentSequence,
    )).to.equal(watchtowerHash);

    const transferAuthorization = {
      entityNumber: 2,
      to: recipient.address,
      tokenId: 2,
      amount: 100,
      actionNonce: 1,
    };
    const releaseAuthorization = {
      entityNumber: 2,
      recipientAddress: depositoryAddress,
      controlAmount: 100,
      dividendAmount: 200,
      purpose: 'Series A',
      actionNonce: 1,
    };
    const entityRegistryDomain = { chainId, entityRegistryAddress, boardEpoch: 0n };
    const cancelAuthorization = {
      entityNumber: 2,
      actionNonce: 1,
      cancelledActionHash: hashEntityTransferHankoPayload(entityRegistryDomain, transferAuthorization),
      cancelledActionKind: 0,
    };
    const boardProposalAuthorization = {
      entityId: left,
      newBoardHash: `0x${'88'.repeat(32)}`,
      authority: 1,
      actionNonce: 7,
    };
    const boardProposalCancelAuthorization = {
      entityId: left,
      proposedBoardHash: boardProposalAuthorization.newBoardHash,
      proposedBy: 3,
      cancelledBy: 2,
      actionNonce: 7,
    };
    expect(await hankoCodec.encodeEntityTransferHankoPayloadForDomain(
      chainId, entityRegistryAddress, 2, 0, recipient.address, 2, 100, 1,
    )).to.equal(encodeEntityTransferHankoPayload(entityRegistryDomain, transferAuthorization));
    expect(await hankoCodec.computeEntityTransferHankoHashForDomain(
      chainId, entityRegistryAddress, 2, 0, recipient.address, 2, 100, 1,
    )).to.equal(hashEntityTransferHankoPayload(entityRegistryDomain, transferAuthorization));
    expect(await hankoCodec.encodeReleaseControlSharesHankoPayloadForDomain(
      chainId, entityRegistryAddress, 2, 0, depositoryAddress, 100, 200, 'Series A', 1,
    )).to.equal(encodeReleaseControlSharesHankoPayload(entityRegistryDomain, releaseAuthorization));
    expect(await hankoCodec.computeReleaseControlSharesHankoHashForDomain(
      chainId, entityRegistryAddress, 2, 0, depositoryAddress, 100, 200, 'Series A', 1,
    )).to.equal(hashReleaseControlSharesHankoPayload(entityRegistryDomain, releaseAuthorization));
    expect(await entityRegistry.encodeEntityTransferHankoPayload(2, recipient.address, 2, 100, 1))
      .to.equal(encodeEntityTransferHankoPayload(entityRegistryDomain, transferAuthorization));
    expect(await entityRegistry.computeEntityTransferHankoHash(2, recipient.address, 2, 100, 1))
      .to.equal(hashEntityTransferHankoPayload(entityRegistryDomain, transferAuthorization));
    expect(await entityRegistry.encodeReleaseControlSharesHankoPayload(2, depositoryAddress, 100, 200, 'Series A', 1))
      .to.equal(encodeReleaseControlSharesHankoPayload(entityRegistryDomain, releaseAuthorization));
    expect(await entityRegistry.computeReleaseControlSharesHankoHash(2, depositoryAddress, 100, 200, 'Series A', 1))
      .to.equal(hashReleaseControlSharesHankoPayload(entityRegistryDomain, releaseAuthorization));
    expect(await hankoCodec.encodeCancelEntityRegistryActionHankoPayloadForDomain(
      chainId,
      entityRegistryAddress,
      cancelAuthorization.entityNumber,
      entityRegistryDomain.boardEpoch,
      cancelAuthorization.actionNonce,
      cancelAuthorization.cancelledActionHash,
      cancelAuthorization.cancelledActionKind,
    )).to.equal(encodeCancelEntityRegistryActionHankoPayload(entityRegistryDomain, cancelAuthorization));
    expect(await hankoCodec.computeCancelEntityRegistryActionHankoHashForDomain(
      chainId,
      entityRegistryAddress,
      cancelAuthorization.entityNumber,
      entityRegistryDomain.boardEpoch,
      cancelAuthorization.actionNonce,
      cancelAuthorization.cancelledActionHash,
      cancelAuthorization.cancelledActionKind,
    )).to.equal(hashCancelEntityRegistryActionHankoPayload(entityRegistryDomain, cancelAuthorization));
    expect(await entityRegistry.encodeCancelEntityRegistryActionHankoPayload(
      cancelAuthorization.entityNumber,
      cancelAuthorization.actionNonce,
      cancelAuthorization.cancelledActionHash,
      cancelAuthorization.cancelledActionKind,
    )).to.equal(encodeCancelEntityRegistryActionHankoPayload(entityRegistryDomain, cancelAuthorization));
    expect(await entityRegistry.computeCancelEntityRegistryActionHankoHash(
      cancelAuthorization.entityNumber,
      cancelAuthorization.actionNonce,
      cancelAuthorization.cancelledActionHash,
      cancelAuthorization.cancelledActionKind,
    )).to.equal(hashCancelEntityRegistryActionHankoPayload(entityRegistryDomain, cancelAuthorization));
    expect(await hankoCodec.encodeBoardProposalHankoPayloadForDomain(
      BOARD_PROPOSAL_HANKO_DOMAIN,
      chainId,
      entityRegistryAddress,
      boardProposalAuthorization.entityId,
      entityRegistryDomain.boardEpoch,
      boardProposalAuthorization.newBoardHash,
      boardProposalAuthorization.authority,
      boardProposalAuthorization.actionNonce,
    )).to.equal(encodeBoardProposalHankoPayload(entityRegistryDomain, boardProposalAuthorization));
    expect(await hankoCodec.computeBoardProposalHankoHashForDomain(
      BOARD_PROPOSAL_HANKO_DOMAIN,
      chainId,
      entityRegistryAddress,
      boardProposalAuthorization.entityId,
      entityRegistryDomain.boardEpoch,
      boardProposalAuthorization.newBoardHash,
      boardProposalAuthorization.authority,
      boardProposalAuthorization.actionNonce,
    )).to.equal(hashBoardProposalHankoPayload(entityRegistryDomain, boardProposalAuthorization));
    expect(await entityRegistry.encodeBoardProposalHankoPayload(
      boardProposalAuthorization.entityId,
      boardProposalAuthorization.newBoardHash,
      boardProposalAuthorization.authority,
      boardProposalAuthorization.actionNonce,
    )).to.equal(encodeBoardProposalHankoPayload(entityRegistryDomain, boardProposalAuthorization));
    expect(await entityRegistry.computeBoardProposalHash(
      boardProposalAuthorization.entityId,
      boardProposalAuthorization.newBoardHash,
      boardProposalAuthorization.authority,
      boardProposalAuthorization.actionNonce,
    )).to.equal(hashBoardProposalHankoPayload(entityRegistryDomain, boardProposalAuthorization));
    expect(await hankoCodec.encodeBoardProposalCancelHankoPayloadForDomain(
      BOARD_PROPOSAL_CANCEL_HANKO_DOMAIN,
      chainId,
      entityRegistryAddress,
      boardProposalCancelAuthorization.entityId,
      entityRegistryDomain.boardEpoch,
      boardProposalCancelAuthorization.proposedBoardHash,
      boardProposalCancelAuthorization.proposedBy,
      boardProposalCancelAuthorization.cancelledBy,
      boardProposalCancelAuthorization.actionNonce,
    )).to.equal(encodeBoardProposalCancelHankoPayload(entityRegistryDomain, boardProposalCancelAuthorization));
    expect(await hankoCodec.computeBoardProposalCancelHankoHashForDomain(
      BOARD_PROPOSAL_CANCEL_HANKO_DOMAIN,
      chainId,
      entityRegistryAddress,
      boardProposalCancelAuthorization.entityId,
      entityRegistryDomain.boardEpoch,
      boardProposalCancelAuthorization.proposedBoardHash,
      boardProposalCancelAuthorization.proposedBy,
      boardProposalCancelAuthorization.cancelledBy,
      boardProposalCancelAuthorization.actionNonce,
    )).to.equal(hashBoardProposalCancelHankoPayload(entityRegistryDomain, boardProposalCancelAuthorization));
    expect(await entityRegistry.encodeBoardProposalCancelHankoPayload(
      boardProposalCancelAuthorization.entityId,
      boardProposalCancelAuthorization.proposedBoardHash,
      boardProposalCancelAuthorization.proposedBy,
      boardProposalCancelAuthorization.cancelledBy,
      boardProposalCancelAuthorization.actionNonce,
    )).to.equal(encodeBoardProposalCancelHankoPayload(entityRegistryDomain, boardProposalCancelAuthorization));
    expect(await entityRegistry.computeBoardProposalCancelHash(
      boardProposalCancelAuthorization.entityId,
      boardProposalCancelAuthorization.proposedBoardHash,
      boardProposalCancelAuthorization.proposedBy,
      boardProposalCancelAuthorization.cancelledBy,
      boardProposalCancelAuthorization.actionNonce,
    )).to.equal(hashBoardProposalCancelHankoPayload(entityRegistryDomain, boardProposalCancelAuthorization));

    const batch = emptyBatch();
    const encodedBatch = encodeBatch(batch);
    const lazyEntityId = singleSignerLazyEntityId(recipient.address);
    const batchHash = hashDepositoryBatchHankoPayload(depositoryDomain, lazyEntityId, encodedBatch, 1);
    const batchHanko = buildSingleSignerHanko(lazyEntityId, batchHash, deriveHardhatPrivateKey(2));
    await expect(depository.processBatch(lazyEntityId, encodedBatch, batchHanko, 1)).to.not.revert(ethers);
    expect(await depository.entityNonces(lazyEntityId)).to.equal(1);
  });

  it('executes entityTransferTokens and rejects replay, wrong-chain, and wrong-provider signatures', async function () {
    const fixture = await loadFixture(deployFixture);
    const { entityNumber, entityPrivateKey, entityRegistry, otherEntityRegistry, recipient } = fixture;
    const chainId = (await ethers.provider.getNetwork()).chainId;
    const tokenId = entityNumber;
    const amount = 100n;
    const source = entityAddress(entityNumber);
    const domain = { chainId, entityRegistryAddress: await entityRegistry.getAddress(), boardEpoch: 0n };
    const authorization = { entityNumber, to: recipient.address, tokenId, amount, actionNonce: 1 };
    const transferHash = hashEntityTransferHankoPayload(domain, authorization);
    const hanko = buildSingleSignerHanko(entityId(entityNumber), transferHash, entityPrivateKey);

    const sourceBefore = await entityRegistry.balanceOf(source, tokenId);
    const transferTx = await entityRegistry.entityTransferTokens(
      entityNumber, recipient.address, tokenId, amount, hanko,
    );
    const transferEvent = exactActionReceipt(entityRegistry, await transferTx.wait());
    expect(transferEvent.args.entityId).to.equal(entityId(entityNumber));
    expect(transferEvent.args.actionNonce).to.equal(1n);
    expect(transferEvent.args.actionHash).to.equal(transferHash);
    expect(transferEvent.args.actionKind).to.equal(BigInt(ONCHAIN_HANKO_GOLDEN_ACTION_RECEIPT.kinds.entityTransfer));
    expect(await entityRegistry.balanceOf(source, tokenId)).to.equal(sourceBefore - amount);
    expect(await entityRegistry.balanceOf(recipient.address, tokenId)).to.equal(amount);
    expect(await entityRegistry.entityActionNonces(ethers.zeroPadValue(ethers.toBeHex(entityNumber), 32))).to.equal(1);

    const assertPrimaryUnchanged = async (attempt: () => Promise<unknown>): Promise<void> => {
      const nonceBefore = await entityRegistry.entityActionNonces(ethers.zeroPadValue(ethers.toBeHex(entityNumber), 32));
      const sourceBalance = await entityRegistry.balanceOf(source, tokenId);
      const recipientBalance = await entityRegistry.balanceOf(recipient.address, tokenId);
      await expect(attempt()).to.be.revertedWith('Invalid entity signature');
      expect(await entityRegistry.entityActionNonces(ethers.zeroPadValue(ethers.toBeHex(entityNumber), 32))).to.equal(nonceBefore);
      expect(await entityRegistry.balanceOf(source, tokenId)).to.equal(sourceBalance);
      expect(await entityRegistry.balanceOf(recipient.address, tokenId)).to.equal(recipientBalance);
    };
    await assertPrimaryUnchanged(() => entityRegistry.entityTransferTokens(
      entityNumber, recipient.address, tokenId, amount, hanko,
    ));

    const wrongChainAuthorization = { ...authorization, actionNonce: 2 };
    const wrongChainHanko = buildSingleSignerHanko(entityId(entityNumber), hashEntityTransferHankoPayload(
      { ...domain, chainId: chainId + 1n }, wrongChainAuthorization,
    ), entityPrivateKey);
    await assertPrimaryUnchanged(() => entityRegistry.entityTransferTokens(
      entityNumber, recipient.address, tokenId, amount, wrongChainHanko,
    ));

    const otherSourceBefore = await otherEntityRegistry.balanceOf(source, tokenId);
    const otherNonceBefore = await otherEntityRegistry.entityActionNonces(ethers.zeroPadValue(ethers.toBeHex(entityNumber), 32));
    await expect(otherEntityRegistry.entityTransferTokens(
      entityNumber, recipient.address, tokenId, amount, hanko,
    )).to.be.revertedWith('Invalid entity signature');
    expect(await otherEntityRegistry.entityActionNonces(ethers.zeroPadValue(ethers.toBeHex(entityNumber), 32))).to.equal(otherNonceBefore);
    expect(await otherEntityRegistry.balanceOf(source, tokenId)).to.equal(otherSourceBefore);
    expect(await otherEntityRegistry.balanceOf(recipient.address, tokenId)).to.equal(0);
  });

  it('publishes one exact action receipt identity for deterministic reconciliation', async function () {
    const { entityRegistry } = await loadFixture(deployFixture);
    const event = entityRegistry.interface.getEvent('EntityRegistryActionExecuted');
    expect(event.topicHash).to.equal(ONCHAIN_HANKO_GOLDEN_ACTION_RECEIPT.topic);
    expect(event.inputs.map((input) => [input.name, input.type, input.indexed])).to.deep.equal([
      ['entityId', 'bytes32', true],
      ['actionNonce', 'uint256', true],
      ['actionHash', 'bytes32', true],
      ['actionKind', 'uint8', false],
    ]);
    const cancelled = entityRegistry.interface.getEvent('EntityRegistryActionCancelled');
    expect(cancelled.topicHash).to.equal(ONCHAIN_HANKO_GOLDEN_ACTION_CANCEL_RECEIPT.topic);
    expect(cancelled.inputs.map((input) => [input.name, input.type, input.indexed])).to.deep.equal([
      ['entityId', 'bytes32', true],
      ['actionNonce', 'uint256', true],
      ['cancelledActionHash', 'bytes32', true],
      ['cancelledActionKind', 'uint8', false],
      ['cancelHash', 'bytes32', false],
    ]);
  });

  it('keeps transfer and release in one replay-protected action nonce lane', async function () {
    const { depository, entityNumber, entityPrivateKey, entityRegistry, recipient } = await loadFixture(deployFixture);
    const chainId = (await ethers.provider.getNetwork()).chainId;
    const providerDomain = { chainId, entityRegistryAddress: await entityRegistry.getAddress(), boardEpoch: 0n };
    const numberedEntityId = entityId(entityNumber);
    const depositoryAddress = await depository.getAddress();
    const [, dividendTokenId] = await entityRegistry.getTokenIds(entityNumber);
    const transferAuthorization = {
      entityNumber,
      to: recipient.address,
      tokenId: dividendTokenId,
      amount: 1n,
      actionNonce: 1n,
    };
    const releaseAuthorization = {
      entityNumber,
      recipientAddress: depositoryAddress,
      controlAmount: 1n,
      dividendAmount: 0n,
      purpose: 'nonce-lane',
      actionNonce: 1n,
    };
    const transferHanko = buildSingleSignerHanko(
      numberedEntityId,
      hashEntityTransferHankoPayload(providerDomain, transferAuthorization),
      entityPrivateKey,
    );
    const staleReleaseHanko = buildSingleSignerHanko(
      numberedEntityId,
      hashReleaseControlSharesHankoPayload(providerDomain, releaseAuthorization),
      entityPrivateKey,
    );

    await expect(entityRegistry.releaseControlShares(
      entityNumber,
      depositoryAddress,
      releaseAuthorization.controlAmount,
      releaseAuthorization.dividendAmount,
      releaseAuthorization.purpose,
      transferHanko,
    )).to.be.revertedWith('Invalid entity signature');
    expect(await entityRegistry.entityActionNonces(numberedEntityId)).to.equal(0n);

    await expect(entityRegistry.entityTransferTokens(
      entityNumber,
      transferAuthorization.to,
      transferAuthorization.tokenId,
      transferAuthorization.amount,
      transferHanko,
    )).to.not.revert(ethers);
    expect(await entityRegistry.entityActionNonces(numberedEntityId)).to.equal(1n);

    await expect(entityRegistry.releaseControlShares(
      entityNumber,
      depositoryAddress,
      releaseAuthorization.controlAmount,
      releaseAuthorization.dividendAmount,
      releaseAuthorization.purpose,
      staleReleaseHanko,
    )).to.be.revertedWith('Invalid entity signature');
    expect(await entityRegistry.entityActionNonces(numberedEntityId)).to.equal(1n);

    const nextReleaseAuthorization = { ...releaseAuthorization, actionNonce: 2n };
    const nextReleaseHash = hashReleaseControlSharesHankoPayload(providerDomain, nextReleaseAuthorization);
    const nextReleaseHanko = buildSingleSignerHanko(numberedEntityId, nextReleaseHash, entityPrivateKey);
    const [controlTokenId] = await entityRegistry.getTokenIds(entityNumber);
    // Redesign: only the EntityRegistry may list; the release below self-registers the share id.
    await expect(depository.connect(recipient).registerExternalToken(
      2, await entityRegistry.getAddress(), controlTokenId,
    )).to.be.revertedWithCustomError(depository, 'E2');
    const releaseTx = await entityRegistry.releaseControlShares(
      entityNumber,
      depositoryAddress,
      nextReleaseAuthorization.controlAmount,
      nextReleaseAuthorization.dividendAmount,
      nextReleaseAuthorization.purpose,
      nextReleaseHanko,
    );
    const releaseEvent = exactActionReceipt(entityRegistry, await releaseTx.wait());
    expect(releaseEvent.args.actionNonce).to.equal(2n);
    expect(releaseEvent.args.actionHash).to.equal(nextReleaseHash);
    expect(releaseEvent.args.actionKind).to.equal(BigInt(ONCHAIN_HANKO_GOLDEN_ACTION_RECEIPT.kinds.releaseControlShares));
  });

  it('lets quorum cancel one exact pending action nonce and makes execute/cancel mutually exclusive', async function () {
    const {
      entityNumber,
      entityPrivateKey,
      entityRegistry,
      otherEntityRegistry,
      recipient,
    } = await loadFixture(deployFixture);
    const chainId = (await ethers.provider.getNetwork()).chainId;
    const numberedEntityId = entityId(entityNumber);
    const actionKind = 0;
    const actionNonce = 1n;
    const transferAuthorization = {
      entityNumber,
      to: recipient.address,
      tokenId: entityNumber,
      amount: 1n,
      actionNonce,
    };
    const primaryDomain = {
      chainId,
      entityRegistryAddress: await entityRegistry.getAddress(),
      boardEpoch: 0n,
    };
    const transferHash = hashEntityTransferHankoPayload(primaryDomain, transferAuthorization);
    const transferHanko = buildSingleSignerHanko(numberedEntityId, transferHash, entityPrivateKey);
    // Independent test oracle: do not derive the expected cancel preimage from
    // the production TS/Solidity helper under test.
    const cancelHash = ethers.keccak256(ethers.solidityPacked(
      ['string', 'uint256', 'address', 'uint256', 'uint256', 'uint256', 'bytes32', 'uint8'],
      [
        'CANCEL_ENTITY_PROVIDER_ACTION',
        chainId,
        primaryDomain.entityRegistryAddress,
        entityNumber,
        primaryDomain.boardEpoch,
        actionNonce,
        transferHash,
        actionKind,
      ],
    ));
    const cancelHanko = buildSingleSignerHanko(numberedEntityId, cancelHash, entityPrivateKey);
    const wrongChainCancelHash = ethers.keccak256(ethers.solidityPacked(
      ['string', 'uint256', 'address', 'uint256', 'uint256', 'uint256', 'bytes32', 'uint8'],
      [
        'CANCEL_ENTITY_PROVIDER_ACTION',
        chainId + 1n,
        primaryDomain.entityRegistryAddress,
        entityNumber,
        primaryDomain.boardEpoch,
        actionNonce,
        transferHash,
        actionKind,
      ],
    ));
    const wrongChainCancelHanko = buildSingleSignerHanko(
      numberedEntityId,
      wrongChainCancelHash,
      entityPrivateKey,
    );
    await expect((entityRegistry as unknown as {
      cancelEntityRegistryAction: (
        entityNumber: bigint,
        actionHash: string,
        actionKind: number,
        hanko: string,
      ) => Promise<unknown>;
    }).cancelEntityRegistryAction(
      entityNumber,
      transferHash,
      actionKind,
      wrongChainCancelHanko,
    )).to.be.revertedWith('Invalid entity signature');
    await expect((otherEntityRegistry as unknown as {
      cancelEntityRegistryAction: (
        entityNumber: bigint,
        actionHash: string,
        actionKind: number,
        hanko: string,
      ) => Promise<unknown>;
    }).cancelEntityRegistryAction(
      entityNumber,
      transferHash,
      actionKind,
      cancelHanko,
    )).to.be.revertedWith('Invalid entity signature');
    expect(await entityRegistry.entityActionNonces(numberedEntityId)).to.equal(0n);
    expect(await otherEntityRegistry.entityActionNonces(numberedEntityId)).to.equal(0n);
    const cancelTx = await (entityRegistry as unknown as {
      cancelEntityRegistryAction: (
        entityNumber: bigint,
        actionHash: string,
        actionKind: number,
        hanko: string,
      ) => Promise<{ wait: () => Promise<ContractTransactionReceipt | null> }>;
    }).cancelEntityRegistryAction(entityNumber, transferHash, actionKind, cancelHanko);
    const cancelReceipt = await cancelTx.wait();
    const cancelEvents = (cancelReceipt?.logs ?? [])
      .filter((log) => log.address.toLowerCase() === String(entityRegistry.target).toLowerCase())
      .map((log) => entityRegistry.interface.parseLog(log))
      .filter((event): event is LogDescription => event?.name === 'EntityRegistryActionCancelled');
    expect(cancelEvents).to.have.length(1);
    expect(cancelEvents[0]!.args.entityId).to.equal(numberedEntityId);
    expect(cancelEvents[0]!.args.actionNonce).to.equal(actionNonce);
    expect(cancelEvents[0]!.args.cancelledActionHash).to.equal(transferHash);
    expect(cancelEvents[0]!.args.cancelledActionKind).to.equal(BigInt(actionKind));
    expect(cancelEvents[0]!.args.cancelHash).to.equal(cancelHash);
    expect(await entityRegistry.entityActionNonces(numberedEntityId)).to.equal(actionNonce);

    await expect(entityRegistry.entityTransferTokens(
      entityNumber,
      recipient.address,
      entityNumber,
      1n,
      transferHanko,
    )).to.be.revertedWith('Invalid entity signature');
    expect(await entityRegistry.entityActionNonces(numberedEntityId)).to.equal(actionNonce);

    const otherDomain = {
      chainId,
      entityRegistryAddress: await otherEntityRegistry.getAddress(),
      boardEpoch: 0n,
    };
    const otherTransferHash = hashEntityTransferHankoPayload(otherDomain, transferAuthorization);
    const otherTransferHanko = buildSingleSignerHanko(numberedEntityId, otherTransferHash, entityPrivateKey);
    await expect(otherEntityRegistry.entityTransferTokens(
      entityNumber,
      recipient.address,
      entityNumber,
      1n,
      otherTransferHanko,
    )).to.not.revert(ethers);
    const staleOtherCancelHash = ethers.keccak256(ethers.solidityPacked(
      ['string', 'uint256', 'address', 'uint256', 'uint256', 'uint256', 'bytes32', 'uint8'],
      [
        'CANCEL_ENTITY_PROVIDER_ACTION',
        chainId,
        otherDomain.entityRegistryAddress,
        entityNumber,
        otherDomain.boardEpoch,
        actionNonce,
        otherTransferHash,
        actionKind,
      ],
    ));
    const staleOtherCancelHanko = buildSingleSignerHanko(
      numberedEntityId,
      staleOtherCancelHash,
      entityPrivateKey,
    );
    await expect((otherEntityRegistry as unknown as {
      cancelEntityRegistryAction: (
        entityNumber: bigint,
        actionHash: string,
        actionKind: number,
        hanko: string,
      ) => Promise<unknown>;
    }).cancelEntityRegistryAction(
      entityNumber,
      otherTransferHash,
      actionKind,
      staleOtherCancelHanko,
    )).to.be.revertedWith('Invalid entity signature');
    expect(await otherEntityRegistry.entityActionNonces(numberedEntityId)).to.equal(actionNonce);
  });

  it('executes releaseControlShares and rejects replay, wrong-chain, and wrong-provider signatures', async function () {
    const fixture = await loadFixture(deployFixture);
    const { depository, entityNumber, entityPrivateKey, entityRegistry, otherEntityRegistry } = fixture;
    const chainId = (await ethers.provider.getNetwork()).chainId;
    const depositoryAddress = await depository.getAddress();
    const [controlTokenId, dividendTokenId] = await entityRegistry.getTokenIds(entityNumber);
    const source = entityAddress(entityNumber);
    const controlAmount = 100n;
    const dividendAmount = 200n;
    const purpose = 'Series A';
    const domain = { chainId, entityRegistryAddress: await entityRegistry.getAddress(), boardEpoch: 0n };
    const authorization = {
      entityNumber,
      recipientAddress: depositoryAddress,
      controlAmount,
      dividendAmount,
      purpose,
      actionNonce: 1,
    };
    const releaseHash = hashReleaseControlSharesHankoPayload(domain, authorization);
    const hanko = buildSingleSignerHanko(entityId(entityNumber), releaseHash, entityPrivateKey);
    const controlBefore = await entityRegistry.balanceOf(source, controlTokenId);
    const dividendBefore = await entityRegistry.balanceOf(source, dividendTokenId);

    expect(await depository.getTokensLength()).to.equal(1n);
    const releaseTx = await entityRegistry.releaseControlShares(
      entityNumber, depositoryAddress, controlAmount, dividendAmount,
      purpose, hanko,
    );
    const releaseEvent = exactActionReceipt(entityRegistry, await releaseTx.wait());
    expect(releaseEvent.args.entityId).to.equal(entityId(entityNumber));
    expect(releaseEvent.args.actionNonce).to.equal(1n);
    expect(releaseEvent.args.actionHash).to.equal(releaseHash);
    expect(releaseEvent.args.actionKind).to.equal(BigInt(ONCHAIN_HANKO_GOLDEN_ACTION_RECEIPT.kinds.releaseControlShares));
    expect(await entityRegistry.balanceOf(source, controlTokenId)).to.equal(controlBefore - controlAmount);
    expect(await entityRegistry.balanceOf(source, dividendTokenId)).to.equal(dividendBefore - dividendAmount);
    expect(await entityRegistry.balanceOf(depositoryAddress, controlTokenId)).to.equal(controlAmount);
    expect(await entityRegistry.balanceOf(depositoryAddress, dividendTokenId)).to.equal(dividendAmount);
    expect(await depository.getTokensLength()).to.equal(3n);
    const controlMetadata = await depository._tokens(1n);
    const dividendMetadata = await depository._tokens(2n);
    expect(controlMetadata.contractAddress).to.equal(await entityRegistry.getAddress());
    expect(controlMetadata.externalTokenId).to.equal(controlTokenId);
    expect(controlMetadata.tokenType).to.equal(2n);
    expect(dividendMetadata.contractAddress).to.equal(await entityRegistry.getAddress());
    expect(dividendMetadata.externalTokenId).to.equal(dividendTokenId);
    expect(dividendMetadata.tokenType).to.equal(2n);
    expect(await depository._reserves(entityId(entityNumber), 1n)).to.equal(controlAmount);
    expect(await depository._reserves(entityId(entityNumber), 2n)).to.equal(dividendAmount);
    expect(await entityRegistry.entityActionNonces(ethers.zeroPadValue(ethers.toBeHex(entityNumber), 32))).to.equal(1);

    const assertPrimaryUnchanged = async (attempt: () => Promise<unknown>): Promise<void> => {
      const nonceBefore = await entityRegistry.entityActionNonces(ethers.zeroPadValue(ethers.toBeHex(entityNumber), 32));
      const sourceControl = await entityRegistry.balanceOf(source, controlTokenId);
      const sourceDividend = await entityRegistry.balanceOf(source, dividendTokenId);
      const targetControl = await entityRegistry.balanceOf(depositoryAddress, controlTokenId);
      const targetDividend = await entityRegistry.balanceOf(depositoryAddress, dividendTokenId);
      await expect(attempt()).to.be.revertedWith('Invalid entity signature');
      expect(await entityRegistry.entityActionNonces(ethers.zeroPadValue(ethers.toBeHex(entityNumber), 32))).to.equal(nonceBefore);
      expect(await entityRegistry.balanceOf(source, controlTokenId)).to.equal(sourceControl);
      expect(await entityRegistry.balanceOf(source, dividendTokenId)).to.equal(sourceDividend);
      expect(await entityRegistry.balanceOf(depositoryAddress, controlTokenId)).to.equal(targetControl);
      expect(await entityRegistry.balanceOf(depositoryAddress, dividendTokenId)).to.equal(targetDividend);
    };
    await assertPrimaryUnchanged(() => entityRegistry.releaseControlShares(
      entityNumber, depositoryAddress, controlAmount, dividendAmount,
      purpose, hanko,
    ));

    const wrongChainAuthorization = { ...authorization, actionNonce: 2 };
    const wrongChainHanko = buildSingleSignerHanko(entityId(entityNumber), hashReleaseControlSharesHankoPayload(
      { ...domain, chainId: chainId + 1n }, wrongChainAuthorization,
    ), entityPrivateKey);
    await assertPrimaryUnchanged(() => entityRegistry.releaseControlShares(
      entityNumber, depositoryAddress, controlAmount, dividendAmount,
      purpose, wrongChainHanko,
    ));

    const otherControlBefore = await otherEntityRegistry.balanceOf(source, controlTokenId);
    const otherDividendBefore = await otherEntityRegistry.balanceOf(source, dividendTokenId);
    const otherNonceBefore = await otherEntityRegistry.entityActionNonces(ethers.zeroPadValue(ethers.toBeHex(entityNumber), 32));
    await expect(otherEntityRegistry.releaseControlShares(
      entityNumber, depositoryAddress, controlAmount, dividendAmount,
      purpose, hanko,
    )).to.be.revertedWithCustomError(otherEntityRegistry, 'ShareDepositoryRequired');
    expect(await otherEntityRegistry.entityActionNonces(ethers.zeroPadValue(ethers.toBeHex(entityNumber), 32))).to.equal(otherNonceBefore);
    expect(await otherEntityRegistry.balanceOf(source, controlTokenId)).to.equal(otherControlBefore);
    expect(await otherEntityRegistry.balanceOf(source, dividendTokenId)).to.equal(otherDividendBefore);
    expect(await otherEntityRegistry.balanceOf(depositoryAddress, controlTokenId)).to.equal(0);
    expect(await otherEntityRegistry.balanceOf(depositoryAddress, dividendTokenId)).to.equal(0);
  });
});
