import {
  hashCooperativeUpdateHankoPayload,
  hashWatchtowerStartDisputeHankoPayload,
  type CooperativeUpdateDiff,
} from '../../../core/hanko/onchain-domain.ts';
import { DepositoryOps__factory } from '../../typechain-types/factories/DepositoryOps__factory.js';
import { PROOF_BODY_ABI } from '../../../core/protocol/dispute/proof-body.ts';
import { expect } from 'chai';
import hre from 'hardhat';

import {
  boardHashOf,
  buildClaimsHanko,
  buildSingleSignerHanko,
  canonicalAccountKey,
  computeDepositoryBatchHash,
  deployDepositoryStack,
  deployEntityRegistry,
  deriveHardhatPrivateKey,
  emptyBatch,
  encodeBatch,
  encodeBoard,
  encodeSingleSignerBoard,
  singleSignerLazyEntityId,
  mintListedReserve,
} from '../helpers/hanko.ts';

const { ethers, networkHelpers } = await hre.network.getOrCreate('hardhat');
const { mine, time } = networkHelpers;

// Default articles are SECONDS after the redesign (1 day / 3 days / 10 days).
const DEFAULT_ARTICLES = {
  controlDelay: 24 * 60 * 60,
  dividendDelay: 3 * 24 * 60 * 60,
  foundationDelay: 10 * 24 * 60 * 60,
};

const BOARD_GRACE_SECONDS = 7 * 24 * 60 * 60;
const DISPUTE_PROOF = 1;
const WATCH_SEED = ethers.keccak256(ethers.toUtf8Bytes('board-rotation-watch-seed'));

const anchoredEntityMemberBoard = (anchor: string, memberEntityId: string): string =>
  encodeBoard(1, [anchor, memberEntityId], [1, 1]);
const anchoredEntityMemberBoardHash = (anchor: string, memberEntityId: string): string =>
  boardHashOf(anchoredEntityMemberBoard(anchor, memberEntityId));

const emptyProofBody = () => ({
  watchSeed: WATCH_SEED,
  leftResponseSeconds: 2,
  rightResponseSeconds: 3,
  offdeltas: [] as bigint[],
  tokenIds: [] as bigint[],
  transformers: [],
});

const proofBodyHash = (body: ReturnType<typeof emptyProofBody>): string =>
  ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode([PROOF_BODY_ABI], [body]));

const disputeProofHash = async (
  depository: { getAddress(): Promise<string> },
  accountKey: string,
  nonce: bigint,
  bodyHash: string,
  proposerIsLeft = false,
): Promise<string> => ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
  ['uint8', 'uint256', 'address', 'bytes', 'uint256', 'bool', 'bytes32', 'bytes32'],
  [
    DISPUTE_PROOF,
    (await ethers.provider.getNetwork()).chainId,
    await depository.getAddress(),
    accountKey,
    nonce,
    proposerIsLeft,
    bodyHash,
    WATCH_SEED,
  ],
));

const cooperativeUpdateHash = async (
  depository: { getAddress(): Promise<string> },
  accountKey: string,
  nonce: bigint,
  diffs: CooperativeUpdateDiff[],
): Promise<string> => hashCooperativeUpdateHankoPayload(
  { chainId: (await ethers.provider.getNetwork()).chainId, depositoryAddress: await depository.getAddress() },
  accountKey, nonce, diffs, [],
);

describe('EntityRegistry board rotation grace', function () {
  async function fixture() {
    const [foundation, oldSigner, newSigner, , outsider, fourthSigner] = await ethers.getSigners();
    const provider = await deployEntityRegistry(foundation.address);

    const oldBoardHash = singleSignerLazyEntityId(oldSigner.address);
    const newBoardHash = singleSignerLazyEntityId(newSigner.address);
    await provider.registerNumberedEntity(encodeSingleSignerBoard(oldSigner.address));
    // proposeBoard accepts only committed (validated) preimages.
    await provider.commitBoard(encodeSingleSignerBoard(newSigner.address));
    await provider.commitBoard(encodeSingleSignerBoard(outsider.address));
    await provider.commitBoard(encodeSingleSignerBoard(fourthSigner!.address));
    const entityNumber = 2n;
    const entityId = ethers.zeroPadValue(ethers.toBeHex(entityNumber), 32);
    const proposalSignature = async (newHash: string, privateKey: string): Promise<string> => {
      const nonce = await provider.boardActionNonces(entityId) + 1n;
      const digest = await provider.computeBoardProposalHash(entityId, newHash, 0, nonce);
      return buildSingleSignerHanko(entityId, digest, privateKey);
    };

    return {
      provider,
      foundation,
      oldSigner,
      newSigner,
      outsider,
      fourthSigner: fourthSigner!,
      entityId,
      oldBoardHash,
      newBoardHash,
      proposalSignature,
    };
  }

  it('accepts only current and immediate previous board, with an exact seven-day boundary', async function () {
    const {
      provider,
      foundation,
      oldSigner,
      newSigner,
      entityId,
      oldBoardHash,
      newBoardHash,
      proposalSignature,
    } = await fixture();
    const support = await proposalSignature(newBoardHash, deriveHardhatPrivateKey(1));
    await provider.connect(foundation).proposeBoard(entityId, newBoardHash, 0, [support]);
    await time.increase(DEFAULT_ARTICLES.controlDelay);

    const epochBefore = await provider.boardEpochs(entityId);
    const activation = await provider.activateBoard(entityId);
    const receipt = await activation.wait();
    const activationBlock = await ethers.provider.getBlock(receipt!.blockNumber);
    const validUntil = BigInt(activationBlock!.timestamp + BOARD_GRACE_SECONDS);

    await expect(activation).to.emit(provider, 'BoardActivated').withArgs(
      entityId,
      oldBoardHash,
      newBoardHash,
      validUntil,
      epochBefore + 1n,
    );
    const entity = await provider.entities(entityId);
    expect(entity.currentBoardHash).to.equal(newBoardHash);
    expect(entity.previousBoardHash).to.equal(oldBoardHash);
    expect(entity.previousBoardValidUntil).to.equal(validUntil);

    const digest = ethers.keccak256(ethers.toUtf8Bytes('board-grace-regression'));
    const oldHanko = buildSingleSignerHanko(entityId, digest, deriveHardhatPrivateKey(1));
    const newHanko = buildSingleSignerHanko(entityId, digest, deriveHardhatPrivateKey(2));
    const anchor = ethers.zeroPadValue(foundation.address, 32);
    const parentId = anchoredEntityMemberBoardHash(foundation.address, entityId);
    const oldNestedHanko = buildClaimsHanko(digest, [deriveHardhatPrivateKey(1)], [anchor], [
      [entityId, [1], [1], 1],
      [parentId, [0, 2], [1, 1], 1],
    ]);
    const newNestedHanko = buildClaimsHanko(digest, [deriveHardhatPrivateKey(2)], [anchor], [
      [entityId, [1], [1], 1],
      [parentId, [0, 2], [1, 1], 1],
    ]);

    expect(await provider.verifyHankoSignature(oldHanko, digest)).to.deep.equal([entityId, true]);
    expect(await provider.verifyHankoSignature(newHanko, digest)).to.deep.equal([entityId, true]);
    expect(await provider.verifyHankoSignature(oldNestedHanko, digest)).to.deep.equal([parentId, true]);
    expect(await provider.verifyHankoSignature(newNestedHanko, digest)).to.deep.equal([parentId, true]);
    expect(await provider.verifyCurrentHankoSignature(oldHanko, digest)).to.deep.equal([ethers.ZeroHash, false]);
    expect(await provider.verifyCurrentHankoSignature(newHanko, digest)).to.deep.equal([entityId, true]);
    expect(await provider.verifyCurrentHankoSignature(oldNestedHanko, digest)).to.deep.equal([
      ethers.ZeroHash,
      false,
    ]);
    expect(await provider.verifyCurrentHankoSignature(newNestedHanko, digest)).to.deep.equal([parentId, true]);

    await time.setNextBlockTimestamp(Number(validUntil) - 1);
    await mine(1);
    expect(await provider.verifyHankoSignature(oldHanko, digest)).to.deep.equal([entityId, true]);
    expect(await provider.verifyHankoSignature(oldNestedHanko, digest)).to.deep.equal([parentId, true]);

    await time.setNextBlockTimestamp(Number(validUntil));
    await mine(1);
    expect(await provider.verifyHankoSignature(oldHanko, digest)).to.deep.equal([ethers.ZeroHash, false]);
    expect(await provider.verifyHankoSignature(newHanko, digest)).to.deep.equal([entityId, true]);
    expect(await provider.verifyHankoSignature(oldNestedHanko, digest)).to.deep.equal([ethers.ZeroHash, false]);
    expect(await provider.verifyHankoSignature(newNestedHanko, digest)).to.deep.equal([parentId, true]);
  });

  it('cannot evict a retired board before its exact grace boundary (two historical slots)', async function () {
    // Redesign: two retired slots. The rotation right after old->new lands at
    // once (old moves to slot 2); only a THIRD rotation must wait until the
    // oldest retired board's seven-day evidence window has elapsed.
    const {
      provider,
      foundation,
      oldSigner,
      newSigner,
      outsider,
      fourthSigner,
      entityId,
      oldBoardHash,
      newBoardHash,
      proposalSignature,
    } = await fixture();
    const firstSupport = await proposalSignature(newBoardHash, deriveHardhatPrivateKey(1));
    await provider.connect(foundation).proposeBoard(entityId, newBoardHash, 0, [firstSupport]);
    await time.increase(DEFAULT_ARTICLES.controlDelay);
    const firstActivation = await (await provider.activateBoard(entityId)).wait();
    const firstActivationBlock = await ethers.provider.getBlock(firstActivation!.blockNumber);
    const firstValidUntil = BigInt(firstActivationBlock!.timestamp + BOARD_GRACE_SECONDS);

    const thirdBoardHash = singleSignerLazyEntityId(outsider.address);
    const secondSupport = await proposalSignature(thirdBoardHash, deriveHardhatPrivateKey(2));
    await provider.proposeBoard(entityId, thirdBoardHash, 0, [secondSupport]);
    await time.increase(DEFAULT_ARTICLES.controlDelay);
    const secondActivation = await (await provider.activateBoard(entityId)).wait();
    const secondActivationBlock = await ethers.provider.getBlock(secondActivation!.blockNumber);
    const secondValidUntil = BigInt(secondActivationBlock!.timestamp + BOARD_GRACE_SECONDS);
    const afterSecond = await provider.entities(entityId);
    expect(afterSecond.currentBoardHash).to.equal(thirdBoardHash);
    expect(afterSecond.previousBoardHash).to.equal(newBoardHash);
    expect(afterSecond.previousBoardValidUntil).to.equal(secondValidUntil);
    expect(afterSecond.previousBoardHash2).to.equal(oldBoardHash);
    expect(afterSecond.previousBoardValidUntil2).to.equal(firstValidUntil);
    expect(await provider.boardEpochs(entityId)).to.equal(2n);

    const fourthBoardHash = singleSignerLazyEntityId(fourthSigner.address);
    const thirdSupport = await proposalSignature(fourthBoardHash, deriveHardhatPrivateKey(4));
    await provider.proposeBoard(entityId, fourthBoardHash, 0, [thirdSupport]);
    await time.increase(DEFAULT_ARTICLES.controlDelay);

    const proofDigest = ethers.keccak256(ethers.toUtf8Bytes('board-grace-overlap-regression'));
    const oldHanko = buildSingleSignerHanko(entityId, proofDigest, deriveHardhatPrivateKey(1));
    const middleHanko = buildSingleSignerHanko(entityId, proofDigest, deriveHardhatPrivateKey(2));
    const currentHanko = buildSingleSignerHanko(entityId, proofDigest, deriveHardhatPrivateKey(4));
    await time.setNextBlockTimestamp(Number(firstValidUntil) - 1);
    await expect(provider.activateBoard(entityId)).to.be.revertedWithCustomError(
      provider,
      'BoardGracePeriodActive',
    );
    const unchanged = await provider.entities(entityId);
    expect(unchanged.currentBoardHash).to.equal(thirdBoardHash);
    expect(unchanged.previousBoardHash).to.equal(newBoardHash);
    expect(unchanged.previousBoardHash2).to.equal(oldBoardHash);
    expect(unchanged.proposedBoardHash).to.equal(fourthBoardHash);
    expect(await provider.boardEpochs(entityId)).to.equal(2n);
    expect(await provider.verifyHankoSignature(oldHanko, proofDigest)).to.deep.equal([entityId, true]);
    expect(await provider.verifyHankoSignature(middleHanko, proofDigest)).to.deep.equal([entityId, true]);
    expect(await provider.verifyCurrentHankoSignature(oldHanko, proofDigest)).to.deep.equal([ethers.ZeroHash, false]);

    await time.setNextBlockTimestamp(Number(firstValidUntil));
    await expect(provider.activateBoard(entityId)).to.emit(provider, 'BoardActivated');
    const rotated = await provider.entities(entityId);
    expect(rotated.currentBoardHash).to.equal(fourthBoardHash);
    expect(rotated.previousBoardHash).to.equal(thirdBoardHash);
    expect(rotated.previousBoardHash2).to.equal(newBoardHash);
    expect(rotated.previousBoardValidUntil2).to.equal(secondValidUntil);
    expect(await provider.boardEpochs(entityId)).to.equal(3n);
    expect(await provider.verifyHankoSignature(oldHanko, proofDigest)).to.deep.equal([ethers.ZeroHash, false]);
    expect(await provider.verifyHankoSignature(middleHanko, proofDigest)).to.deep.equal([entityId, true]);
    expect(await provider.verifyHankoSignature(currentHanko, proofDigest)).to.deep.equal([entityId, true]);
    expect(oldSigner.address).not.to.equal(newSigner.address);
  });

  it('applies current-only rotation authority to every registered claim in a recursive Hanko', async function () {
    const { provider, foundation, outsider, entityId, newBoardHash, proposalSignature } = await fixture();
    const support = await proposalSignature(newBoardHash, deriveHardhatPrivateKey(1));
    await provider.connect(foundation).proposeBoard(entityId, newBoardHash, 0, [support]);
    await time.increase(DEFAULT_ARTICLES.controlDelay);
    await provider.activateBoard(entityId);

    const thirdBoard = singleSignerLazyEntityId(outsider.address);
    const nonce = await provider.boardActionNonces(entityId) + 1n;
    const digest = await provider.computeBoardProposalHash(entityId, thirdBoard, 0, nonce);
    const oldBoardHanko = buildSingleSignerHanko(entityId, digest, deriveHardhatPrivateKey(1));
    await expect(provider.proposeBoard(
      entityId,
      thirdBoard,
      0,
      [oldBoardHanko],
    )).to.be.revertedWithCustomError(provider, 'InvalidAuthorityAuthorization');

    const anchor = ethers.zeroPadValue(foundation.address, 32);
    await provider.registerNumberedEntity(anchoredEntityMemberBoard(foundation.address, entityId));
    const parentId = ethers.zeroPadValue(ethers.toBeHex(3), 32);
    const parentNextBoard = singleSignerLazyEntityId(outsider.address);
    const parentNonce = await provider.boardActionNonces(parentId) + 1n;
    const parentDigest = await provider.computeBoardProposalHash(parentId, parentNextBoard, 0, parentNonce);
    const oldNestedHanko = buildClaimsHanko(parentDigest, [deriveHardhatPrivateKey(1)], [anchor], [
      [entityId, [1], [1], 1],
      [parentId, [0, 2], [1, 1], 1],
    ]);
    await expect(provider.proposeBoard(parentId, parentNextBoard, 0, [oldNestedHanko]))
      .to.be.revertedWithCustomError(provider, 'InvalidAuthorityAuthorization');

    const newNestedHanko = buildClaimsHanko(parentDigest, [deriveHardhatPrivateKey(2)], [anchor], [
      [entityId, [1], [1], 1],
      [parentId, [0, 2], [1, 1], 1],
    ]);
    await expect(provider.proposeBoard(parentId, parentNextBoard, 0, [newNestedHanko]))
      .to.emit(provider, 'BoardProposed');
  });

  it('rejects a previous-board processBatch during the historical-proof grace window', async function () {
    const {
      provider,
      foundation,
      entityId,
      newBoardHash,
      proposalSignature,
    } = await fixture();
    const support = await proposalSignature(newBoardHash, deriveHardhatPrivateKey(1));
    await provider.connect(foundation).proposeBoard(entityId, newBoardHash, 0, [support]);
    await time.increase(DEFAULT_ARTICLES.controlDelay);
    await provider.activateBoard(entityId);

    const { depository } = await deployDepositoryStack(await provider.getAddress());

    const encodedBatch = encodeBatch(emptyBatch());
    const nonce = 1n;
    const digest = await computeDepositoryBatchHash(depository, entityId, encodedBatch, nonce);
    const previousBoardHanko = buildSingleSignerHanko(
      entityId,
      digest,
      deriveHardhatPrivateKey(1),
    );
    const currentBoardHanko = buildSingleSignerHanko(
      entityId,
      digest,
      deriveHardhatPrivateKey(2),
    );

    await expect(depository.processBatch(entityId, encodedBatch, previousBoardHanko, nonce))
      .to.be.revertedWithCustomError(depository, 'E4');
    expect(await depository.entityNonces(entityId)).to.equal(0n);

    await expect(depository.processBatch(entityId, encodedBatch, currentBoardHanko, nonce))
      .to.emit(depository, 'HankoBatchProcessed')
      .withArgs(entityId, digest, nonce);
    expect(await depository.entityNonces(entityId)).to.equal(nonce);
  });

  it('rejects previous-board money actions but accepts its signed dispute proof', async function () {
    const {
      provider,
      foundation,
      outsider,
      entityId,
      newBoardHash,
      proposalSignature,
    } = await fixture();
    const support = await proposalSignature(newBoardHash, deriveHardhatPrivateKey(1));
    await provider.connect(foundation).proposeBoard(entityId, newBoardHash, 0, [support]);
    await time.increase(DEFAULT_ARTICLES.controlDelay);
    await provider.activateBoard(entityId);

    const { depository } = await deployDepositoryStack(await provider.getAddress());

    const initiator = singleSignerLazyEntityId(outsider.address);
    const initiatorKey = deriveHardhatPrivateKey(4);
    const oldBoardKey = deriveHardhatPrivateKey(1);
    const currentBoardKey = deriveHardhatPrivateKey(2);
    const tokenId = 1n;
    const accountKey = canonicalAccountKey(initiator, entityId);
    const signBatch = async (
      signerEntity: string,
      signerKey: string,
      batch: unknown,
      nonce: bigint,
    ) => {
      const encodedBatch = encodeBatch(batch);
      const digest = await computeDepositoryBatchHash(depository, signerEntity, encodedBatch, nonce);
      return {
        entityId: signerEntity,
        encodedBatch,
        hanko: buildSingleSignerHanko(signerEntity, digest, signerKey),
      };
    };
    const signOuterBatch = (batch: unknown, nonce: bigint) =>
      signBatch(initiator, initiatorKey, batch, nonce);

    await mintListedReserve(depository, initiator, tokenId, 2n);
    const funding = await signOuterBatch(emptyBatch({
      reserveToCollateral: [{
        tokenId,
        receivingEntity: initiator,
        pairs: [{ entity: entityId, amount: 2n }],
      }],
    }), 1n);
    await depository.processBatch(funding.entityId, funding.encodedBatch, funding.hanko, 1n);

    const initiatorIsLeft = BigInt(initiator) < BigInt(entityId);
    const c2rDiffs = [{
      tokenId,
      leftDiff: initiatorIsLeft ? 1n : 0n,
      rightDiff: initiatorIsLeft ? 0n : 1n,
      collateralDiff: -1n,
      ondeltaDiff: initiatorIsLeft ? -1n : 0n,
    }];
    const c2rDigest = await cooperativeUpdateHash(depository, accountKey, 1n, c2rDiffs);
    const c2r = (sig: string) => emptyBatch({
      collateralToReserve: [{ counterparty: entityId, tokenId, amount: 1n, nonce: 1n, sig }],
    });
    const oldC2r = await signOuterBatch(
      c2r(buildSingleSignerHanko(entityId, c2rDigest, oldBoardKey)),
      2n,
    );
    await expect(depository.processBatch(oldC2r.entityId, oldC2r.encodedBatch, oldC2r.hanko, 2n))
      .to.be.revertedWithCustomError(depository, 'E4');
    expect((await depository._accounts(accountKey)).nonce).to.equal(0n);

    const currentC2r = await signOuterBatch(
      c2r(buildSingleSignerHanko(entityId, c2rDigest, currentBoardKey)),
      2n,
    );
    await expect(depository.processBatch(currentC2r.entityId, currentC2r.encodedBatch, currentC2r.hanko, 2n))
      .to.emit(depository, 'AccountSettled');
    expect((await depository._accounts(accountKey)).nonce).to.equal(1n);

    const settlementDiffs = [{
      tokenId,
      leftDiff: initiatorIsLeft ? -1n : 1n,
      rightDiff: initiatorIsLeft ? 1n : -1n,
      collateralDiff: 0n,
      ondeltaDiff: 0n,
    }];
    const settlementDigest = await cooperativeUpdateHash(
      depository,
      accountKey,
      2n,
      settlementDiffs,
    );
    const settlement = (sig: string) => emptyBatch({
      settlements: [{
        leftEntity: initiatorIsLeft ? initiator : entityId,
        rightEntity: initiatorIsLeft ? entityId : initiator,
        diffs: settlementDiffs,
        forgiveDebts: [],
        sig,
        nonce: 2n,
      }],
    });
    const oldSettlement = await signOuterBatch(
      settlement(buildSingleSignerHanko(entityId, settlementDigest, oldBoardKey)),
      3n,
    );
    await expect(depository.processBatch(oldSettlement.entityId, oldSettlement.encodedBatch, oldSettlement.hanko, 3n))
      .to.be.revertedWithCustomError(depository, 'E4');
    expect((await depository._accounts(accountKey)).nonce).to.equal(1n);

    const currentSettlement = await signOuterBatch(
      settlement(buildSingleSignerHanko(entityId, settlementDigest, currentBoardKey)),
      3n,
    );
    await expect(depository.processBatch(currentSettlement.entityId, currentSettlement.encodedBatch, currentSettlement.hanko, 3n))
      .to.emit(depository, 'AccountSettled');
    expect((await depository._accounts(accountKey)).nonce).to.equal(2n);

    const initialProofbody = emptyProofBody();
    const initialProofbodyHash = proofBodyHash(initialProofbody);
    const disputeNonce = 3n;
    const startDigest = await disputeProofHash(
      depository,
      accountKey,
      disputeNonce,
      initialProofbodyHash,
    );
    const disputeStart = (sig: string) => emptyBatch({
      disputeStarts: [{
        counterentity: entityId,
        nonce: disputeNonce,
        proofbodyHash: initialProofbodyHash,
        initialProofbody,
        watchSeed: WATCH_SEED,
        sig,
        starterInitialArguments: '0x',
        starterCounterArguments: '0x',
        starterCounterProofCommitment: '0x0000000000000000000000000000000000000000000000000000000000000000',
      }],
    });
    const oldStart = await signOuterBatch(
      disputeStart(buildSingleSignerHanko(entityId, startDigest, oldBoardKey)),
      4n,
    );
    await expect(depository.processBatch(oldStart.entityId, oldStart.encodedBatch, oldStart.hanko, 4n))
      .to.emit(depository, 'DisputeStarted');
    const openedAccount = await depository._accounts(accountKey);
    expect(openedAccount.disputeHash).to.not.equal(ethers.ZeroHash);
    expect(openedAccount.nonce).to.equal(disputeNonce);
    expect(await depository.entityNonces(initiator)).to.equal(4n);

    // The same boundary applies when historical proof finalizes an active
    // dispute: evidence survives rotation; direct money authority does not.
    const peer = singleSignerLazyEntityId(foundation.address);
    const peerKey = deriveHardhatPrivateKey(0);
    const historicalAccountKey = canonicalAccountKey(entityId, peer);
    const historicalStartHash = await disputeProofHash(
      depository,
      historicalAccountKey,
      1n,
      initialProofbodyHash,
    );
    const historicalStart = await signBatch(
      entityId,
      currentBoardKey,
      emptyBatch({
        disputeStarts: [{
          counterentity: peer,
          nonce: 1n,
          proofbodyHash: initialProofbodyHash,
          initialProofbody,
          watchSeed: WATCH_SEED,
          sig: buildSingleSignerHanko(peer, historicalStartHash, peerKey),
          starterInitialArguments: '0x',
          starterCounterArguments: '0x',
        starterCounterProofCommitment: '0x0000000000000000000000000000000000000000000000000000000000000000',
        }],
      }),
      1n,
    );
    await expect(depository.processBatch(
      historicalStart.entityId,
      historicalStart.encodedBatch,
      historicalStart.hanko,
      1n,
    )).to.emit(depository, 'DisputeStarted');

    const historicalFinalHash = await disputeProofHash(
      depository,
      historicalAccountKey,
      2n,
      initialProofbodyHash,
    );
    const historicalFinal = await signBatch(
      peer,
      peerKey,
      emptyBatch({
        disputeFinalizations: [{
          counterentity: entityId,
          initialNonce: 1n,
          finalNonce: 2n,
          initialProofbodyHash,
          finalProofbody: initialProofbody,
          starterArguments: '0x',
          otherArguments: '0x',
          sig: buildSingleSignerHanko(entityId, historicalFinalHash, oldBoardKey),
          startedByLeft: BigInt(entityId) < BigInt(peer),
          cooperative: false,
        }],
      }),
      1n,
    );
    await expect(depository.processBatch(
      historicalFinal.entityId,
      historicalFinal.encodedBatch,
      historicalFinal.hanko,
      1n,
    )).to.emit(depository, 'DisputeFinalized');
    expect((await depository._accounts(historicalAccountKey)).nonce).to.equal(1n << 40n);
  });

  it('rejects previous-board watchtower authority while accepting the current board', async function () {
    const {
      provider,
      foundation,
      newSigner,
      outsider,
      entityId,
      newBoardHash,
      proposalSignature,
    } = await fixture();
    const support = await proposalSignature(newBoardHash, deriveHardhatPrivateKey(1));
    await provider.connect(foundation).proposeBoard(entityId, newBoardHash, 0, [support]);
    await time.increase(DEFAULT_ARTICLES.controlDelay);
    await provider.activateBoard(entityId);

    const { depository } = await deployDepositoryStack(await provider.getAddress());
    const disputeDelay = 5n;

    const counterentity = singleSignerLazyEntityId(outsider.address);
    const accountKey = canonicalAccountKey(entityId, counterentity);
    const initialNonce = 1n;
    const initialProofbody = emptyProofBody();
    const initialProofbodyHash = proofBodyHash(initialProofbody);
    const initialProposerIsLeft = BigInt(entityId) < BigInt(counterentity);
    const chainId = (await ethers.provider.getNetwork()).chainId;
    const startHash = await disputeProofHash(
      depository,
      accountKey,
      initialNonce,
      initialProofbodyHash,
      initialProposerIsLeft,
    );
    const startBatch = encodeBatch(emptyBatch({
      disputeStarts: [{
        counterentity: entityId,
        nonce: initialNonce,
        proposerIsLeft: initialProposerIsLeft,
        proofbodyHash: initialProofbodyHash,
        initialProofbody,
        watchSeed: WATCH_SEED,
        sig: buildSingleSignerHanko(
          entityId,
          startHash,
          deriveHardhatPrivateKey(2),
        ),
        starterInitialArguments: '0x',
        starterCounterArguments: '0x',
        starterCounterProofCommitment: '0x0000000000000000000000000000000000000000000000000000000000000000',
      }],
    }));
    const startBatchHash = await computeDepositoryBatchHash(depository, counterentity, startBatch, 1n);
    await depository.processBatch(
      counterentity,
      startBatch,
      buildSingleSignerHanko(counterentity, startBatchHash, deriveHardhatPrivateKey(4)),
      1n,
    );

    const finalNonce = 2n;
    const finalProofbody = emptyProofBody();
    const finalProofbodyHash = proofBodyHash(finalProofbody);
    const finalProposerIsLeft = BigInt(counterentity) < BigInt(entityId);
    const finalHash = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
      ['uint8', 'uint256', 'address', 'bytes', 'uint256', 'bool', 'bytes32', 'bytes32'],
      [
        DISPUTE_PROOF,
        chainId,
        await depository.getAddress(),
        accountKey,
        finalNonce,
        finalProposerIsLeft,
        finalProofbodyHash,
        WATCH_SEED,
      ],
    ));
    const finalization = {
      counterentity,
      initialNonce,
      finalNonce,
      proposerIsLeft: finalProposerIsLeft,
      initialProofbodyHash,
      finalProofbody,
      starterArguments: '0x',
      otherArguments: '0x',
      sig: buildSingleSignerHanko(
        counterentity,
        finalHash,
        deriveHardhatPrivateKey(4),
      ),
      startedByLeft: BigInt(counterentity) < BigInt(entityId),
      cooperative: false,
    };
    const towerHash = await depository.computeWatchtowerCounterDisputeHash(
      newSigner.address,
      entityId,
      counterentity,
      finalNonce,
      finalProofbodyHash,
      disputeDelay,
      1n,
    );

    // Only the final two seconds of this five-second dispute are shared.
    const timeout = (await depository._accounts(accountKey)).disputeTimeout;
    await time.increaseTo(Number(timeout - 2n));
    await expect(depository.connect(newSigner).watchtowerCounterDispute.staticCall(
      entityId,
      finalization,
      disputeDelay,
      1n,
      buildSingleSignerHanko(entityId, towerHash, deriveHardhatPrivateKey(1)),
    )).to.be.revertedWithCustomError(depository, 'E4');

    await expect(depository.connect(newSigner).watchtowerCounterDispute(
      entityId,
      finalization,
      disputeDelay,
      1n,
      buildSingleSignerHanko(entityId, towerHash, deriveHardhatPrivateKey(2)),
    )).to.emit(depository, 'CounterDisputeRegistered')
      .withArgs(entityId, counterentity, finalNonce, finalProposerIsLeft, finalProofbodyHash, '0x');

    await time.setNextBlockTimestamp(Number(timeout + 2n));
    await expect(depository.connect(newSigner).watchtowerCounterDispute(
      entityId,
      finalization,
      disputeDelay,
      1n,
      buildSingleSignerHanko(entityId, towerHash, deriveHardhatPrivateKey(2)),
    )).to.emit(depository, 'WatchtowerCounterDisputeExecuted')
      .withArgs(newSigner.address, entityId, counterentity, finalNonce, 1n);
  });

  it('1A: enforces committedBoardChangeDelay ratchet, exposes retiredBoardValidUntil, and isolates watchtowerPairMinSequence', async function () {
    const [foundation, oldSigner, newSigner, altSigner] = await ethers.getSigners();
    const provider = await deployEntityRegistry(foundation.address);
    const { depository } = await deployDepositoryStack(await provider.getAddress());

    // Entity #2 registers with a 30-day boardChangeDelay (2_592_000s) and controlDelay=1 day.
    const thirtyDays = 30 * 24 * 60 * 60;
    const longDelayBoard = encodeBoard(1, [ethers.zeroPadValue(oldSigner.address, 32)], [1], [thirtyDays, 0, 0]);
    const oldBoardHash = boardHashOf(longDelayBoard);
    await provider.registerNumberedEntity(longDelayBoard);
    const entityId = ethers.zeroPadValue(ethers.toBeHex(2), 32);

    const newBoard = encodeSingleSignerBoard(newSigner.address);
    const newBoardHash = boardHashOf(newBoard);
    await provider.commitBoard(newBoard);

    // Proposing via ProposerType.BOARD must honor committedBoardChangeDelay (30 days), not controlDelay (1 day).
    const signLongBoard = (digest: string) =>
      buildClaimsHanko(digest, [deriveHardhatPrivateKey(1)], [], [[entityId, [0], [1], 1, [thirtyDays, 0, 0]]]);
    const pNonce = (await provider.boardActionNonces(entityId)) + 1n;
    const pDigest = await provider.computeBoardProposalHash(entityId, newBoardHash, 0, pNonce);
    const propTx = await provider.proposeBoard(
      entityId,
      newBoardHash,
      0,
      [signLongBoard(pDigest)],
    );
    const propReceipt = await propTx.wait();
    const propBlock = await ethers.provider.getBlock(propReceipt!.blockNumber);
    const infoAfterPropose = await provider.entities(entityId);
    expect(infoAfterPropose.activateAt).to.equal(BigInt(propBlock!.timestamp + thirtyDays));

    // ProposerType.CONTROL still uses controlDelay (1 day) when backed by circulating CONTROL majority.
    const cNonce0 = (await provider.entityActionNonces(entityId)) + 1n;
    const relHash = await provider.computeReleaseControlSharesHankoHash(2n, await depository.getAddress(), 1_000n, 0n, 'ctrl', cNonce0);
    await provider.releaseControlShares(2n, await depository.getAddress(), 1_000n, 0n, 'ctrl', signLongBoard(relHash));
    const depAddr = await depository.getAddress();
    const ctrlTokenId = await provider.syncControlReserveToken.staticCall(entityId, depAddr);
    await (await provider.syncControlReserveToken(entityId, depAddr)).wait();
    // Transfer control shares in Depository to altSigner's lazy entity so altSigner holds 100% circulating control.
    const altEntityId = singleSignerLazyEntityId(altSigner.address);
    const r2rBatch = encodeBatch(emptyBatch({
      reserveToReserve: [{ receivingEntity: altEntityId, tokenId: ctrlTokenId, amount: 1_000n }],
    }));
    const r2rNonce = (await depository.entityNonces(entityId)) + 1n;
    const r2rHash = await computeDepositoryBatchHash(depository, entityId, r2rBatch, r2rNonce);
    await depository.processBatch(entityId, r2rBatch, signLongBoard(r2rHash), r2rNonce);
    await time.increase(2);

    const ctrlPropNonce = (await provider.controlActionNonces(entityId)) + 1n;
    const ctrlPropDigest = await provider.computeBoardProposalHash(entityId, newBoardHash, 1, ctrlPropNonce);
    const ctrlPropTx = await provider.proposeBoard(
      entityId,
      newBoardHash,
      1,
      [buildSingleSignerHanko(altEntityId, ctrlPropDigest, deriveHardhatPrivateKey(3))],
    );
    const ctrlReceipt = await ctrlPropTx.wait();
    const ctrlBlock = await ethers.provider.getBlock(ctrlReceipt!.blockNumber);
    expect((await provider.entities(entityId)).activateAt).to.equal(BigInt(ctrlBlock!.timestamp + DEFAULT_ARTICLES.controlDelay));

    // Activate new board -> retiredBoardValidUntil matches exact 7-day grace; wrong hash returns 0; expires to 0.
    await time.increase(DEFAULT_ARTICLES.controlDelay);
    const actTx = await provider.activateBoard(entityId);
    const actReceipt = await actTx.wait();
    const actBlock = await ethers.provider.getBlock(actReceipt!.blockNumber);
    const expectedValidUntil = BigInt(actBlock!.timestamp + BOARD_GRACE_SECONDS);
    expect(await provider.retiredBoardValidUntil(entityId, oldBoardHash)).to.equal(expectedValidUntil);
    expect(await provider.retiredBoardValidUntil(entityId, newBoardHash)).to.equal(0n);

    // Pair revocation fence isolates (entityId, counterpartyA) from (entityId, counterpartyB).
    const pairA = singleSignerLazyEntityId(oldSigner.address);
    const pairB = singleSignerLazyEntityId(altSigner.address);
    const seqNonce = (await provider.entityActionNonces(entityId)) + 1n;
    const pairHash = await provider.computeWatchtowerPairMinSequenceHankoHash(2n, pairA, 7n, seqNonce);
    await provider.setWatchtowerPairMinSequence(
      2n,
      pairA,
      7n,
      buildSingleSignerHanko(entityId, pairHash, deriveHardhatPrivateKey(2)),
    );
    expect(await provider.watchtowerPairMinSequence(entityId, pairA)).to.equal(7n);
    expect(await provider.watchtowerPairMinSequence(entityId, pairB)).to.equal(0n);

    await time.setNextBlockTimestamp(Number(expectedValidUntil));
    await mine(1);
    expect(await provider.retiredBoardValidUntil(entityId, oldBoardHash)).to.equal(0n);
  });

  it('2A: watchtowerStartDispute starts dispute before retired board expires, allows owner unilateral close after expiry, and blocks every abuse gate', async function () {
    const [foundation, ownerSigner, counterOldSigner, counterNewSigner, towerSigner, outsiderSigner] = await ethers.getSigners();
    const provider = await deployEntityRegistry(foundation.address);
    const { depository } = await deployDepositoryStack(await provider.getAddress());
    const depositoryAddress = await depository.getAddress();
    const chainId = (await ethers.provider.getNetwork()).chainId;

    // #2 = owner (actor index 1), #3 = counterparty old signer (index 2 -> rotates to index 3)
    await provider.registerNumberedEntity(encodeSingleSignerBoard(ownerSigner.address));
    const ownerId = ethers.zeroPadValue(ethers.toBeHex(2), 32);
    const counterOldBoard = encodeSingleSignerBoard(counterOldSigner.address);
    const counterOldBoardHash = boardHashOf(counterOldBoard);
    await provider.registerNumberedEntity(counterOldBoard);
    const counterId = ethers.zeroPadValue(ethers.toBeHex(3), 32);

    const counterNewBoard = encodeSingleSignerBoard(counterNewSigner.address);
    const counterNewBoardHash = boardHashOf(counterNewBoard);
    await provider.commitBoard(counterNewBoard);

    // Counterparty #3 rotates from counterOldSigner (pk[2]) -> counterNewSigner (pk[3]).
    const propNonce = (await provider.boardActionNonces(counterId)) + 1n;
    const propDigest = await provider.computeBoardProposalHash(counterId, counterNewBoardHash, 0, propNonce);
    await provider.proposeBoard(
      counterId,
      counterNewBoardHash,
      0,
      [buildSingleSignerHanko(counterId, propDigest, deriveHardhatPrivateKey(2))],
    );
    await time.increase(DEFAULT_ARTICLES.controlDelay);
    await provider.activateBoard(counterId);
    const validUntil = await provider.retiredBoardValidUntil(counterId, counterOldBoardHash);
    expect(validUntil).to.be.gt(0n);

    // Owner #2 holds a bilateral InitialDisputeProof signed by #3's retired board (pk[2]).
    const accountKey = canonicalAccountKey(ownerId, counterId);
    const initialBody = emptyProofBody();
    const bodyHash = proofBodyHash(initialBody);
    const initialNonce = 5n;
    const proposerIsLeft = BigInt(counterId) < BigInt(ownerId);
    const proofHash = await disputeProofHash(depository, accountKey, initialNonce, bodyHash, proposerIsLeft);
    const retiredSig = buildSingleSignerHanko(counterId, proofHash, deriveHardhatPrivateKey(2));
    const currentSig = buildSingleSignerHanko(counterId, proofHash, deriveHardhatPrivateKey(3));

    const assertBatchFn = DepositoryOps__factory.createInterface().getFunction('assertBatch')!;
    const disputeStartParam = assertBatchFn.inputs[0]!.components!.find((c) => c.name === 'disputeStarts')!.arrayChildren!;
    const encodeInitial = (overrides: Record<string, unknown> = {}) =>
      ethers.AbiCoder.defaultAbiCoder().encode([disputeStartParam], [{
        counterentity: counterId,
        nonce: initialNonce,
        proposerIsLeft,
        proofbodyHash: bodyHash,
        initialProofbody: initialBody,
        watchSeed: WATCH_SEED,
        sig: retiredSig,
        starterInitialArguments: '0x',
        starterCounterArguments: '0x',
        starterCounterProofCommitment: ethers.ZeroHash,
        ...overrides,
      }]);
    const validEncodedInitial = encodeInitial();

    const expiryWindowSeconds = 300n;
    const appointmentSequence = 3n;
    const authDigest = hashWatchtowerStartDisputeHankoPayload(
      { chainId, depositoryAddress },
      {
        towerAddress: towerSigner.address,
        entityId: ownerId,
        counterentity: counterId,
        nonce: initialNonce,
        proofbodyHash: bodyHash,
        starterInitialArgumentsHash: ethers.keccak256('0x'),
        expiryWindowSeconds,
        appointmentSequence,
      },
    );
    const ownerAuthHanko = buildSingleSignerHanko(ownerId, authDigest, deriveHardhatPrivateKey(1));

    // Negative 1: Too early (outside expiryWindowSeconds) -> E2
    await expect(
      depository.connect(towerSigner).watchtowerStartDispute(
        ownerId, validEncodedInitial, counterOldBoardHash, expiryWindowSeconds, appointmentSequence, ownerAuthHanko,
      ),
    ).to.be.revertedWithCustomError(depository, 'E2');

    // Negative 2: Zero or >7d expiryWindowSeconds -> E2
    await expect(
      depository.connect(towerSigner).watchtowerStartDispute(
        ownerId, validEncodedInitial, counterOldBoardHash, 0n, appointmentSequence, ownerAuthHanko,
      ),
    ).to.be.revertedWithCustomError(depository, 'E2');
    await expect(
      depository.connect(towerSigner).watchtowerStartDispute(
        ownerId, validEncodedInitial, counterOldBoardHash, BigInt(7 * 24 * 60 * 60 + 1), appointmentSequence, ownerAuthHanko,
      ),
    ).to.be.revertedWithCustomError(depository, 'E2');

    // Move inside [validUntil - expiryWindowSeconds, validUntil - 1]
    await time.setNextBlockTimestamp(Number(validUntil - 60n));
    await mine(1);

    // Negative 3: Non-empty starterCounterArguments or starterCounterProofCommitment -> E2
    await expect(
      depository.connect(towerSigner).watchtowerStartDispute(
        ownerId, encodeInitial({ starterCounterArguments: '0x01' }), counterOldBoardHash, expiryWindowSeconds, appointmentSequence, ownerAuthHanko,
      ),
    ).to.be.revertedWithCustomError(depository, 'E2');
    await expect(
      depository.connect(towerSigner).watchtowerStartDispute(
        ownerId, encodeInitial({ starterCounterProofCommitment: bodyHash }), counterOldBoardHash, expiryWindowSeconds, appointmentSequence, ownerAuthHanko,
      ),
    ).to.be.revertedWithCustomError(depository, 'E2');

    // Negative 4: Counterparty proof valid under CURRENT board -> E2
    await expect(
      depository.connect(towerSigner).watchtowerStartDispute(
        ownerId, encodeInitial({ sig: currentSig }), counterOldBoardHash, expiryWindowSeconds, appointmentSequence, ownerAuthHanko,
      ),
    ).to.be.revertedWithCustomError(depository, 'E2');

    // Negative 5: Wrong tower or wrong owner signature -> E4
    await expect(
      depository.connect(outsiderSigner).watchtowerStartDispute(
        ownerId, validEncodedInitial, counterOldBoardHash, expiryWindowSeconds, appointmentSequence, ownerAuthHanko,
      ),
    ).to.be.revertedWithCustomError(depository, 'E4');
    const nextNonceProofHash = await disputeProofHash(depository, accountKey, initialNonce + 1n, bodyHash, proposerIsLeft);
    const nextNonceRetiredSig = buildSingleSignerHanko(counterId, nextNonceProofHash, deriveHardhatPrivateKey(2));
    await expect(
      depository.connect(towerSigner).watchtowerStartDispute(
        ownerId,
        encodeInitial({ nonce: initialNonce + 1n, sig: nextNonceRetiredSig }),
        counterOldBoardHash,
        expiryWindowSeconds,
        appointmentSequence,
        ownerAuthHanko,
      ),
    ).to.be.revertedWithCustomError(depository, 'E4');

    // Negative 6: Pair sequence fence blocks revoked sequence, while higher sequence still works
    const setPairNonce = (await provider.entityActionNonces(ownerId)) + 1n;
    const setPairHash = await provider.computeWatchtowerPairMinSequenceHankoHash(2n, counterId, 4n, setPairNonce);
    await provider.setWatchtowerPairMinSequence(
      2n, counterId, 4n, buildSingleSignerHanko(ownerId, setPairHash, deriveHardhatPrivateKey(1)),
    );
    await expect(
      depository.connect(towerSigner).watchtowerStartDispute(
        ownerId, validEncodedInitial, counterOldBoardHash, expiryWindowSeconds, appointmentSequence, ownerAuthHanko,
      ),
    ).to.be.revertedWithCustomError(depository, 'E2');

    // Re-authorize at sequence 4 and execute right before retired board expiry (validUntil - 2).
    const seq4 = 4n;
    const authDigest4 = hashWatchtowerStartDisputeHankoPayload(
      { chainId, depositoryAddress },
      {
        towerAddress: towerSigner.address,
        entityId: ownerId,
        counterentity: counterId,
        nonce: initialNonce,
        proofbodyHash: bodyHash,
        starterInitialArgumentsHash: ethers.keccak256('0x'),
        expiryWindowSeconds,
        appointmentSequence: seq4,
      },
    );
    const ownerAuth4 = buildSingleSignerHanko(ownerId, authDigest4, deriveHardhatPrivateKey(1));
    await expect(
      depository.connect(towerSigner).watchtowerStartDispute(
        ownerId, validEncodedInitial, counterOldBoardHash, expiryWindowSeconds, seq4, ownerAuth4,
      ),
    ).to.emit(depository, 'DisputeStarted')
      .and.to.emit(depository, 'WatchtowerBoardExpiryDisputeStarted')
      .withArgs(towerSigner.address, ownerId, counterId, initialNonce, counterOldBoardHash, seq4);

    // Advance PAST retired board expiry AND disputeTimeout; retired board now returns 0,
    // yet owner #2 can finalize unilaterally via processBatch (sig = '0x')!
    const timeout = (await depository._accounts(accountKey)).disputeTimeout;
    const finalizeAt = timeout > validUntil ? Number(timeout) + 5 : Number(validUntil) + 5;
    await time.setNextBlockTimestamp(finalizeAt);
    await mine(1);
    expect(await provider.retiredBoardValidUntil(counterId, counterOldBoardHash)).to.equal(0n);

    const finalizeBatch = encodeBatch(emptyBatch({
      disputeFinalizations: [{
        counterentity: counterId,
        initialNonce,
        finalNonce: initialNonce,
        proposerIsLeft,
        initialProofbodyHash: bodyHash,
        finalProofbody: initialBody,
        starterArguments: '0x',
        otherArguments: '0x',
        sig: '0x',
        startedByLeft: BigInt(ownerId) < BigInt(counterId),
        cooperative: false,
      }],
    }));
    const finNonce = (await depository.entityNonces(ownerId)) + 1n;
    const finHash = await computeDepositoryBatchHash(depository, ownerId, finalizeBatch, finNonce);
    await expect(
      depository.processBatch(ownerId, finalizeBatch, buildSingleSignerHanko(ownerId, finHash, deriveHardhatPrivateKey(1)), finNonce),
    ).to.emit(depository, 'DisputeFinalized');

    // Negative 7: At/after validUntil on a fresh dispute, watchtowerStartDispute reverts E2.
    const freshAuth = hashWatchtowerStartDisputeHankoPayload(
      { chainId, depositoryAddress },
      {
        towerAddress: towerSigner.address,
        entityId: ownerId,
        counterentity: counterId,
        nonce: initialNonce,
        proofbodyHash: bodyHash,
        starterInitialArgumentsHash: ethers.keccak256('0x'),
        expiryWindowSeconds,
        appointmentSequence: 5n,
      },
    );
    await expect(
      depository.connect(towerSigner).watchtowerStartDispute(
        ownerId,
        validEncodedInitial,
        counterOldBoardHash,
        expiryWindowSeconds,
        5n,
        buildSingleSignerHanko(ownerId, freshAuth, deriveHardhatPrivateKey(1)),
      ),
    ).to.be.revertedWithCustomError(depository, 'E2');
  });

  it('2A-bis: binds watchtowerStartDispute expiry strictly to the signed board slot and supports nested entity rotation', async function () {
    const [foundation, ownerSigner, c0Signer, c1Signer, c2Signer, towerSigner, memberOldSigner, memberNewSigner, placeholderSigner] =
      await ethers.getSigners();
    const provider = await deployEntityRegistry(foundation.address);
    const { depository } = await deployDepositoryStack(await provider.getAddress());
    const depositoryAddress = await depository.getAddress();
    const chainId = (await ethers.provider.getNetwork()).chainId;

    await provider.registerNumberedEntity(encodeSingleSignerBoard(ownerSigner.address)); // #2
    const ownerId = ethers.zeroPadValue(ethers.toBeHex(2), 32);

    // #3 rotates B0 -> B1, then B1 -> B2 so both B0 (T0) and B1 (T1 > T0) occupy retired slots.
    const b0 = encodeSingleSignerBoard(c0Signer.address);
    const b0Hash = boardHashOf(b0);
    await provider.registerNumberedEntity(b0);
    const counterId = ethers.zeroPadValue(ethers.toBeHex(3), 32);
    const b1 = encodeSingleSignerBoard(c1Signer.address);
    const b1Hash = boardHashOf(b1);
    const b2 = encodeSingleSignerBoard(c2Signer.address);
    const b2Hash = boardHashOf(b2);
    await provider.commitBoard(b1);
    await provider.commitBoard(b2);

    const pNonce0 = (await provider.boardActionNonces(counterId)) + 1n;
    const pDigest0 = await provider.computeBoardProposalHash(counterId, b1Hash, 0, pNonce0);
    await provider.proposeBoard(counterId, b1Hash, 0, [buildSingleSignerHanko(counterId, pDigest0, deriveHardhatPrivateKey(2))]);
    await time.increase(DEFAULT_ARTICLES.controlDelay);
    await provider.activateBoard(counterId);
    const t0 = await provider.retiredBoardValidUntil(counterId, b0Hash);

    await time.increase(24 * 60 * 60);
    const pNonce1 = (await provider.boardActionNonces(counterId)) + 1n;
    const pDigest1 = await provider.computeBoardProposalHash(counterId, b2Hash, 0, pNonce1);
    await provider.proposeBoard(counterId, b2Hash, 0, [buildSingleSignerHanko(counterId, pDigest1, deriveHardhatPrivateKey(3))]);
    await time.increase(DEFAULT_ARTICLES.controlDelay);
    await provider.activateBoard(counterId);
    const t1 = await provider.retiredBoardValidUntil(counterId, b1Hash);
    expect(t0).to.be.gt(0n);
    expect(t1).to.be.gt(t0 + 20_000n);

    const acctKey = canonicalAccountKey(ownerId, counterId);
    const emptyBody = emptyProofBody();
    const emptyBodyHash = proofBodyHash(emptyBody);
    const proposerIsLeft = BigInt(counterId) < BigInt(ownerId);
    const b1ProofHash = await disputeProofHash(depository, acctKey, 1n, emptyBodyHash, proposerIsLeft);
    const b1Sig = buildSingleSignerHanko(counterId, b1ProofHash, deriveHardhatPrivateKey(3));
    const assertBatchFn = DepositoryOps__factory.createInterface().getFunction('assertBatch')!;
    const disputeStartParam = assertBatchFn.inputs[0]!.components!.find((c) => c.name === 'disputeStarts')!.arrayChildren!;
    const encodedB1Initial = ethers.AbiCoder.defaultAbiCoder().encode([disputeStartParam], [{
      counterentity: counterId,
      nonce: 1n,
      proposerIsLeft,
      proofbodyHash: emptyBodyHash,
      initialProofbody: emptyBody,
      watchSeed: WATCH_SEED,
      sig: b1Sig,
      starterInitialArguments: '0x',
      starterCounterArguments: '0x',
      starterCounterProofCommitment: ethers.ZeroHash,
    }]);

    const expiryWindowSeconds = 300n;
    const ownerAuth = buildSingleSignerHanko(
      ownerId,
      hashWatchtowerStartDisputeHankoPayload(
        { chainId, depositoryAddress },
        {
          towerAddress: towerSigner.address,
          entityId: ownerId,
          counterentity: counterId,
          nonce: 1n,
          proofbodyHash: emptyBodyHash,
          starterInitialArgumentsHash: ethers.keccak256('0x'),
          expiryWindowSeconds,
          appointmentSequence: 1n,
        },
      ),
      deriveHardhatPrivateKey(1),
    );

    // Move right before B0's expiry T0: B1 still has ~2 days left, so passing retiredBoardHash=B0
    // with a proof signed by B1 MUST revert E2 (cannot hijack another retired slot's window).
    await time.setNextBlockTimestamp(Number(t0 - 60n));
    await mine(1);
    await expect(
      depository.connect(towerSigner).watchtowerStartDispute(
        ownerId, encodedB1Initial, b0Hash, expiryWindowSeconds, 1n, ownerAuth,
      ),
    ).to.be.revertedWithCustomError(depository, 'E2');

    // Inside B1's own expiry window [T1 - 300, T1 - 1], retiredBoardHash=B1 succeeds!
    await time.setNextBlockTimestamp(Number(t1 - 60n));
    await mine(1);
    await expect(
      depository.connect(towerSigner).watchtowerStartDispute(
        ownerId, encodedB1Initial, b1Hash, expiryWindowSeconds, 1n, ownerAuth,
      ),
    ).to.emit(depository, 'WatchtowerBoardExpiryDisputeStarted');

    // Nested entity board rotation: #4 = M (mOld -> mNew), #5 = parent [placeholder(w=1), M(w=2)] th=2
    const mOldBoard = encodeSingleSignerBoard(memberOldSigner.address);
    const mOldHash = boardHashOf(mOldBoard);
    await provider.registerNumberedEntity(mOldBoard); // #4
    const memberId = ethers.zeroPadValue(ethers.toBeHex(4), 32);
    const parentBoard = encodeBoard(2, [ethers.zeroPadValue(placeholderSigner.address, 32), memberId], [1, 2]);
    await provider.registerNumberedEntity(parentBoard); // #5
    const parentId = ethers.zeroPadValue(ethers.toBeHex(5), 32);

    const mNewBoard = encodeSingleSignerBoard(memberNewSigner.address);
    const mNewHash = boardHashOf(mNewBoard);
    await provider.commitBoard(mNewBoard);
    const mPropNonce = (await provider.boardActionNonces(memberId)) + 1n;
    const mPropDigest = await provider.computeBoardProposalHash(memberId, mNewHash, 0, mPropNonce);
    await provider.proposeBoard(
      memberId,
      mNewHash,
      0,
      [buildSingleSignerHanko(memberId, mPropDigest, deriveHardhatPrivateKey(6))],
    );
    await time.increase(DEFAULT_ARTICLES.controlDelay);
    await provider.activateBoard(memberId);
    const mValidUntil = await provider.retiredBoardValidUntil(memberId, mOldHash);
    expect(mValidUntil).to.be.gt(0n);

    const nestedAcctKey = canonicalAccountKey(ownerId, parentId);
    const nestedProposerIsLeft = BigInt(parentId) < BigInt(ownerId);
    const nestedProofHash = await disputeProofHash(depository, nestedAcctKey, 1n, emptyBodyHash, nestedProposerIsLeft);
    // claim 0: memberId signed by memberOldSigner (index 1 after placeholder 0); claim 1: parentId [placeholderSigner (idx 0), memberId (idx 2)]
    const recursiveSig = buildClaimsHanko(
      nestedProofHash,
      [deriveHardhatPrivateKey(6)],
      [ethers.zeroPadValue(placeholderSigner.address, 32)],
      [
        [memberId, [1], [1], 1],
        [parentId, [0, 2], [1, 2], 2],
      ],
    );
    const encodedNestedInitial = ethers.AbiCoder.defaultAbiCoder().encode([disputeStartParam], [{
      counterentity: parentId,
      nonce: 1n,
      proposerIsLeft: nestedProposerIsLeft,
      proofbodyHash: emptyBodyHash,
      initialProofbody: emptyBody,
      watchSeed: WATCH_SEED,
      sig: recursiveSig,
      starterInitialArguments: '0x',
      starterCounterArguments: '0x',
      starterCounterProofCommitment: ethers.ZeroHash,
    }]);
    const nestedOwnerAuth = buildSingleSignerHanko(
      ownerId,
      hashWatchtowerStartDisputeHankoPayload(
        { chainId, depositoryAddress },
        {
          towerAddress: towerSigner.address,
          entityId: ownerId,
          counterentity: parentId,
          nonce: 1n,
          proofbodyHash: emptyBodyHash,
          starterInitialArgumentsHash: ethers.keccak256('0x'),
          expiryWindowSeconds,
          appointmentSequence: 1n,
        },
      ),
      deriveHardhatPrivateKey(1),
    );
    await time.setNextBlockTimestamp(Number(mValidUntil - 60n));
    await mine(1);
    await expect(
      depository.connect(towerSigner).watchtowerStartDispute(
        ownerId, encodedNestedInitial, mOldHash, expiryWindowSeconds, 1n, nestedOwnerAuth,
      ),
    ).to.emit(depository, 'WatchtowerBoardExpiryDisputeStarted');
  });
});
