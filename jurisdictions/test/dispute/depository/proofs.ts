import hre from 'hardhat';
import { type HardhatEthersSigner } from '@nomicfoundation/hardhat-ethers/signers.js';
import { type Depository } from '../../../typechain-types/index.js';
import {
  hashCooperativeUpdateHankoPayload,
  type CooperativeUpdateDiff,
  type CooperativeUpdateForgiveness,
} from '../../../../core/hanko/onchain-domain.ts';
import { encodeInt512 } from '../../../../core/protocol/crypto/abi-money.ts';
import { PROOF_BODY_ABI } from '../../../../core/protocol/dispute/proof-body.ts';
import {
  buildSingleSignerHanko,
  canonicalAccountKey,
  computeDepositoryBatchHash,
  deriveHardhatPrivateKey,
  encodeBatch,
  singleSignerLazyEntityId,
} from '../../helpers/hanko.ts';

const { ethers, networkHelpers } = await hre.network.getOrCreate('hardhat');
const { loadFixture, time } = networkHelpers;
const abi = ethers.AbiCoder.defaultAbiCoder();
const COOPERATIVE_DISPUTE_PROOF = 3;
const DISPUTE_PROOF = 1;
const MAX_FILL_RATIO = 65535n;

const TEST_WATCH_SEED = ethers.keccak256(ethers.toUtf8Bytes('xln:test-watch-seed'));
const TRANSFORMER_MODE = {
  add: 0, absolute: 1, revertCall: 2, exhaustGas: 3,
  shortReturn: 4, wrongLength: 5, malformedReturn: 6, returnBomb: 7,
} as const;
type TestActor = {
  signer: HardhatEthersSigner;
  entityId: string;
  privateKey: string;
};
// Finalization moves the Account nonce to the next dispute epoch base (ACCOUNT_NONCE_EPOCH_BITS).
const nextNonceEpoch = (nonce: bigint): bigint => ((nonce >> 40n) + 1n) << 40n;


function lazyActor(signer: HardhatEthersSigner, signerIndex: number): TestActor {
  return {
    signer,
    entityId: singleSignerLazyEntityId(signer.address),
    privateKey: deriveHardhatPrivateKey(signerIndex),
  };
}

function orderedActors(a: TestActor, b: TestActor): [TestActor, TestActor] {
  return BigInt(a.entityId) < BigInt(b.entityId) ? [a, b] : [b, a];
}

async function signDepositoryBatch(
  depository: Depository,
  entityId: string,
  privateKey: string,
  batch: Record<string, unknown>,
  nonce?: bigint,
): Promise<{ entityId: string; encodedBatch: string; hankoData: string; nonce: bigint; batchHash: string }> {
  const encodedBatch = encodeBatch(batch);
  const nextNonce = nonce ?? (await depository.entityNonces(entityId)) + 1n;
  const batchHash = await computeDepositoryBatchHash(depository, entityId, encodedBatch, nextNonce);
  return {
    entityId,
    encodedBatch,
    hankoData: buildSingleSignerHanko(entityId, batchHash, privateKey),
    nonce: nextNonce,
    batchHash,
  };
}

function signEntityHash(entityId: string, hash: string, privateKey: string): string {
  return buildSingleSignerHanko(entityId, hash, privateKey);
}

async function accountKeyFor(depository: Depository, left: string, right: string): Promise<string> {
  void depository;
  return canonicalAccountKey(left, right);
}

async function advancePastDisputeTimeout(
  target: Depository,
  left: string,
  right: string,
): Promise<void> {
  const key = canonicalAccountKey(left, right);
  const timeout = (await target._accounts(key)).disputeTimeout;
  // disputeTimeout is an absolute unix second. Mining a number of blocks would
  // silently reintroduce chain-specific block-time policy into the test.
  await time.increaseTo(Number(timeout + 1n));
}

async function cooperativeUpdateHash(
  depository: Depository,
  accountKey: string,
  nonce: bigint,
  diffs: CooperativeUpdateDiff[],
  forgiveDebts: CooperativeUpdateForgiveness[] = [],
): Promise<string> {
  const chainId = (await ethers.provider.getNetwork()).chainId;
  return hashCooperativeUpdateHankoPayload(
    { chainId, depositoryAddress: await depository.getAddress() },
    accountKey, nonce, diffs, forgiveDebts,
  );
}

async function disputeProofHash(
  depository: Depository,
  accountKey: string,
  nonce: bigint,
  proofbodyHash: string,
  watchSeed: string = TEST_WATCH_SEED,
  proposerIsLeft = false,
): Promise<string> {
  const chainId = (await ethers.provider.getNetwork()).chainId;
  return ethers.keccak256(
    abi.encode(
      ['uint8', 'uint256', 'address', 'bytes', 'uint256', 'bool', 'bytes32', 'bytes32'],
      [DISPUTE_PROOF, chainId, await depository.getAddress(), accountKey, nonce, proposerIsLeft, proofbodyHash, watchSeed],
    ),
  );
}

async function cooperativeDisputeProofHash(
  depository: Depository,
  accountKey: string,
  nonce: bigint,
  proofbody: Record<string, unknown>,
  starterInitialArguments: string,
): Promise<string> {
  const chainId = (await ethers.provider.getNetwork()).chainId;
  return ethers.keccak256(
    abi.encode(
      ['uint8', 'uint256', 'address', 'bytes', 'uint256', 'bytes32', 'bytes32'],
      [
        COOPERATIVE_DISPUTE_PROOF,
        chainId,
        await depository.getAddress(),
        accountKey,
        nonce,
        proofBodyHash(proofbody),
        ethers.keccak256(starterInitialArguments),
      ],
    ),
  );
}


async function watchtowerCounterDisputeHash(
  depository: Depository,
  tower: string,
  entityId: string,
  counterentity: string,
  finalNonce: bigint,
  finalProofbodyHash: string,
  lastResortWindowSeconds: bigint,
  appointmentSequence: bigint,
): Promise<string> {
  return depository.computeWatchtowerCounterDisputeHash(
    tower,
    entityId,
    counterentity,
    finalNonce,
    finalProofbodyHash,
    lastResortWindowSeconds,
    appointmentSequence,
  );
}

function proofBodyHash(proofbody: Record<string, unknown>): string {
  return ethers.keccak256(abi.encode([PROOF_BODY_ABI], [proofbody]));
}

function proofBody(offdeltas: bigint[], tokenIds: bigint[], transformers: unknown[] = []): Record<string, unknown> {
  return {
    watchSeed: TEST_WATCH_SEED,
    // Short signed bilateral windows keep timeout tests fast. They are proof
    // policy, not a deployment-wide contract setting.
    leftResponseSeconds: 50,
    rightResponseSeconds: 50,
    offdeltas: offdeltas.map(encodeInt512),
    tokenIds,
    transformers,
  };
}

function secret(label: string): string {
  return ethers.keccak256(ethers.toUtf8Bytes(label));
}

function hashNode(node: string): string {
  return ethers.keccak256(abi.encode(['bytes32'], [node]));
}

function hashSteps(node: string, steps: number): string {
  let current = node;
  for (let i = 0; i < steps; i++) current = hashNode(current);
  return current;
}

function nibbles(fillRatio: number): number[] {
  return [(fillRatio >> 12) & 0x0f, (fillRatio >> 8) & 0x0f, (fillRatio >> 4) & 0x0f, fillRatio & 0x0f];
}

function partialRoot(roots: string[]): string {
  return ethers.keccak256(ethers.solidityPacked(['bytes32', 'bytes32', 'bytes32', 'bytes32'], roots));
}

function buildHashLadderProof(
  label: string,
  fillRatio: number,
): {
  fullSecret: string;
  fullHash: string;
  partialRoot: string;
  reveals: string[];
} {
  const fullSecret = secret(`${label}:full`);
  const bases = [0, 1, 2, 3].map(index => secret(`${label}:n${index}`));
  const roots = bases.map(base => hashSteps(base, 15));
  const reveals = nibbles(fillRatio).map((digit, index) => hashSteps(bases[index], 15 - digit));
  return {
    fullSecret,
    fullHash: hashNode(fullSecret),
    partialRoot: partialRoot(roots),
    reveals,
  };
}

function encodeClauseEvaluatorArguments(swapFills: readonly { give: bigint; want: bigint }[]): string {
  return abi.encode(['tuple(tuple(uint256 give, uint256 want)[] swapFills)'], [{ swapFills }]);
}

export {
  ethers,
  loadFixture,
  time,
  abi,
  TEST_WATCH_SEED,
  MAX_FILL_RATIO,
  TRANSFORMER_MODE,
  type TestActor,
  nextNonceEpoch,
  lazyActor,
  orderedActors,
  signDepositoryBatch,
  signEntityHash,
  accountKeyFor,
  advancePastDisputeTimeout,
  cooperativeUpdateHash,
  disputeProofHash,
  cooperativeDisputeProofHash,
  watchtowerCounterDisputeHash,
  proofBodyHash,
  proofBody,
  secret,
  hashNode,
  partialRoot,
  buildHashLadderProof,
  encodeClauseEvaluatorArguments,
};
