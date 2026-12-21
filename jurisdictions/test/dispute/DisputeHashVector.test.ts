import { expect } from 'chai';
import hre from 'hardhat';
import { disputeArgumentCommitment, encodeDisputeHash } from '../../../core/protocol/dispute/dispute-hash.ts';
import { PROOF_BODY_ABI } from '../../../core/protocol/dispute/proof-body.ts';
import { encodeInt512 } from '../../../core/protocol/crypto/abi-money.ts';
import { hashDisputeProofHankoPayload } from '../../../core/hanko/onchain-domain.ts';
import { buildSingleSignerHanko, emptyBatch } from '../helpers/hanko.ts';
import { WATCH_SEED, deployStand, pairFor, submit, type Actor, type Stand } from '../helpers/entitlement-chain.ts';

const { ethers } = await hre.network.getOrCreate('hardhat');
const abi = ethers.AbiCoder.defaultAbiCoder();

/**
 * Cross-vector: the dispute hash Court stores on a real dispute start must equal
 * the TS encoder the watchtower compares it with. A drift in either packing
 * would make last-resort disputeHash checks compare the wrong digest.
 */
describe('dispute hash Solidity↔TS vector', function () {
  const startAndCompare = async (
    stand: Stand,
    starter: Actor,
    counterparty: Actor,
    accountKey: string,
    nonce: bigint,
    proposerIsLeft: boolean,
    starterInitialArguments: string,
    responseSeconds: readonly [number, number],
  ) => {
    const proofbody = {
      watchSeed: WATCH_SEED,
      leftResponseSeconds: responseSeconds[0],
      rightResponseSeconds: responseSeconds[1],
      offdeltas: [encodeInt512(-7n)],
      tokenIds: [1n],
      transformers: [],
    };
    const proofbodyHash = ethers.keccak256(abi.encode([ethers.ParamType.from(PROOF_BODY_ABI)], [proofbody]));
    const startHash = hashDisputeProofHankoPayload(stand.domain, accountKey, nonce, proposerIsLeft, proofbodyHash, WATCH_SEED);
    const receipt = await submit(stand, starter, emptyBatch({ disputeStarts: [{
      counterentity: counterparty.entityId, nonce, proposerIsLeft, proofbodyHash,
      initialProofbody: proofbody, watchSeed: WATCH_SEED,
      sig: buildSingleSignerHanko(counterparty.entityId, startHash, counterparty.privateKey),
      starterInitialArguments, starterCounterArguments: '0x', starterCounterProofCommitment: ethers.ZeroHash,
    }] }));
    const block = await ethers.provider.getBlock(receipt.blockNumber);
    if (!block) throw new Error(`Missing dispute start block ${receipt.blockNumber}`);
    const startTimestamp = BigInt(block.timestamp);
    const startedByLeft = BigInt(starter.entityId) < BigInt(counterparty.entityId);
    const stored = await stand.target._accounts(accountKey);
    const offchain = encodeDisputeHash(
      Number(nonce),
      startedByLeft,
      proposerIsLeft,
      startTimestamp + BigInt(responseSeconds[0] + responseSeconds[1]),
      BigInt(responseSeconds[0]),
      BigInt(responseSeconds[1]),
      proofbodyHash,
      startTimestamp,
      disputeArgumentCommitment(starterInitialArguments, startedByLeft, startTimestamp),
      disputeArgumentCommitment('0x', startedByLeft, startTimestamp),
      ethers.ZeroHash,
      0n,
      ethers.ZeroHash,
      false,
    );
    expect(stored.disputeHash, `vector nonce=${nonce}`).to.equal(offchain);
  };

  it('matches the stored disputeHash for a left and a right starter', async function () {
    this.timeout(60_000);
    const stand = await deployStand(0xd15c0n, false);
    const leftStart = pairFor(stand, 0);
    await startAndCompare(stand, leftStart.left, leftStart.right, leftStart.accountKey, 1n, false, '0x', [1_800, 1_800]);
    const rightStart = pairFor(stand, 1);
    await startAndCompare(stand, rightStart.right, rightStart.left, rightStart.accountKey, 42n, true, '0x1234', [3_600, 82_800]);
  });
});
