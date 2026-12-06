/**
 * deriveDelta == Depository payout, end to end through production TS encoders.
 *
 * Neutral input: DELTA_VECTORS (collateral, ondelta, offdelta, credit limits).
 * TS side: the Account state is built from the chain-read collateral/ondelta
 * plus the vector offdelta; `buildAccountProofBody` produces the signed proof
 * body, `createDisputeProofHashWithNonce` the proposer digest, and
 * `deriveDelta(delta, isLeftEntity(...))` each party's entitlement:
 *   reserve credited to X == deriveDelta(X).outCollateral
 *   debt booked against X == deriveDelta(X).inOwnCredit
 * Chain side: processBatch(disputeStart) then processBatch(disputeFinalization)
 * mined exactly at disputeTimeout, reading _reserves / debtOutstanding /
 * _collaterals. Every vector runs once LEFT-started and once RIGHT-started on
 * a fresh account with zero prior reserve, so reserve and debt are the payout.
 *
 * Unlike DisputeEntitlementParity.test.ts (TS mirror deriveDisputeTokenFinalization
 * against hand-built proofs), this suite judges the account-layer deriveDelta and
 * the runtime proof builder.
 */
import hre from 'hardhat';
import { expect } from 'chai';
import { deriveDelta, isLeftEntity } from '../../../../core/account/utils.ts';
import { buildAccountProofBody, createDisputeProofHashWithNonce } from '../../../../core/protocol/dispute/proof-builder.ts';
import { computeAccountKey } from '../../../../core/jurisdiction/adapter/events/contract-codec.ts';
import { decodeInt512, decodeUint768 } from '../../../../core/protocol/crypto/abi-money.ts';
import { DELTA_VECTORS, type DeltaVector } from '../../../../core/__tests__/security/dispute/parity/parity-vectors.ts';
import {
  batchWith,
  deployParityStand,
  fundAccount,
  orderPair,
  parityAccount,
  signFullSingleSigner,
  singleSignerActor,
  submitBatch,
  zeroDelta,
  type Actor,
  type Stand,
} from './parity-stand.ts';

const { ethers, networkHelpers } = await hre.network.getOrCreate('hardhat');
const abi = ethers.AbiCoder.defaultAbiCoder();
const TOKEN_ID = 1;
const RESPONSE = { left: 40, right: 60 } as const;
const NO_ARGUMENTS = abi.encode(['bytes[]'], [[]]);

type Payout = Readonly<{ leftReserve: bigint; rightReserve: bigint; leftDebt: bigint; rightDebt: bigint; collateral: bigint }>;
type Run = Readonly<{ tsPayout: Payout; chainPayout: Payout; start: string; finalize: string }>;

const disputeOnce = async (stand: Stand, vector: DeltaVector, starterIsLeft: boolean): Promise<Run> => {
  const tag = `${vector.label}:${starterIsLeft ? 'L' : 'R'}`;
  const [left, right] = orderPair(singleSignerActor(`payout:${tag}:a`), singleSignerActor(`payout:${tag}:b`));
  const accountKey = computeAccountKey(left.entityId, right.entityId);
  await fundAccount(stand, left, right, [{ tokenId: TOKEN_ID, collateral: vector.collateral, ondelta: vector.ondelta }]);

  const onchain = await stand.depository._collaterals(accountKey, TOKEN_ID);
  const delta = zeroDelta(TOKEN_ID, {
    collateral: onchain.collateral,
    ondelta: decodeInt512(onchain.ondelta),
    offdelta: vector.offdelta,
    leftCreditLimit: vector.leftCreditLimit,
    rightCreditLimit: vector.rightCreditLimit,
  });
  const watchSeed = ethers.keccak256(ethers.toUtf8Bytes(`xln:t4-parity:seed:${tag}`));
  const account = parityAccount(left, right, stand.domain, watchSeed, [delta], RESPONSE);
  const proof = buildAccountProofBody(account, stand.clauseEvaluator);

  const [starter, proposer]: readonly [Actor, Actor] = starterIsLeft ? [left, right] : [right, left];
  const proposerIsLeft = !starterIsLeft;
  const digest = createDisputeProofHashWithNonce(account.state, proof.proofBodyHash, stand.domain, 1, proposerIsLeft);
  const start = await submitBatch(stand, starter, batchWith({ disputeStarts: [{
    counterentity: proposer.entityId,
    nonce: 1,
    proposerIsLeft,
    proofbodyHash: proof.proofBodyHash,
    initialProofbody: proof.proofBodyStruct,
    watchSeed,
    sig: signFullSingleSigner(proposer, digest),
    starterInitialArguments: NO_ARGUMENTS,
    starterCounterArguments: '0x',
    starterCounterProofCommitment: ethers.ZeroHash,
  }] }));

  let finalize = 'skipped';
  if (start.accepted) {
    const timeout = (await stand.depository._accounts(accountKey)).disputeTimeout;
    await networkHelpers.time.setNextBlockTimestamp(timeout);
    const verdict = await submitBatch(stand, starter, batchWith({ disputeFinalizations: [{
      counterentity: proposer.entityId,
      initialNonce: 1,
      finalNonce: 1,
      proposerIsLeft,
      initialProofbodyHash: proof.proofBodyHash,
      finalProofbody: proof.proofBodyStruct,
      starterArguments: NO_ARGUMENTS,
      otherArguments: '0x',
      sig: '0x',
      startedByLeft: starterIsLeft,
      cooperative: false,
    }] }));
    finalize = verdict.accepted ? 'accepted' : verdict.error;
  }

  const [leftReserve, rightReserve, leftDebt, rightDebt, after] = await Promise.all([
    stand.depository._reserves(left.entityId, TOKEN_ID),
    stand.depository._reserves(right.entityId, TOKEN_ID),
    stand.depository.debtOutstanding(left.entityId, TOKEN_ID),
    stand.depository.debtOutstanding(right.entityId, TOKEN_ID),
    stand.depository._collaterals(accountKey, TOKEN_ID),
  ]);
  const leftView = deriveDelta(delta, isLeftEntity(left.entityId, right.entityId));
  const rightView = deriveDelta(delta, isLeftEntity(right.entityId, left.entityId));
  return {
    tsPayout: {
      leftReserve: leftView.outCollateral,
      rightReserve: rightView.outCollateral,
      leftDebt: leftView.inOwnCredit,
      rightDebt: rightView.inOwnCredit,
      collateral: 0n,
    },
    chainPayout: {
      leftReserve,
      rightReserve,
      leftDebt: decodeUint768(leftDebt),
      rightDebt: decodeUint768(rightDebt),
      collateral: after.collateral,
    },
    start: start.accepted ? 'accepted' : start.error,
    finalize,
  };
};

describe('T4 differential: deriveDelta == Depository dispute payout', function () {
  this.timeout(600_000);
  let stand: Stand;

  before(async () => {
    stand = await deployParityStand();
  });

  for (const vector of DELTA_VECTORS) {
    for (const starterIsLeft of [true, false]) {
      it(`${vector.label} (${starterIsLeft ? 'LEFT' : 'RIGHT'} starts)`, async () => {
        const run = await disputeOnce(stand, vector, starterIsLeft);
        expect({ start: run.start, finalize: run.finalize }).to.deep.equal({ start: 'accepted', finalize: 'accepted' });
        expect(run.chainPayout).to.deep.equal(run.tsPayout);
      });
    }
  }

  it('credit limits never change the TS payout fields the chain settles', () => {
    for (const vector of DELTA_VECTORS) {
      for (const isLeft of [true, false]) {
        const base = { collateral: vector.collateral, ondelta: vector.ondelta, offdelta: vector.offdelta };
        const limited = deriveDelta(zeroDelta(TOKEN_ID, { ...base, leftCreditLimit: 7n, rightCreditLimit: 1n << 200n }), isLeft);
        const unlimited = deriveDelta(zeroDelta(TOKEN_ID, base), isLeft);
        expect([limited.outCollateral, limited.inOwnCredit, limited.inCollateral, limited.outPeerCredit])
          .to.deep.equal([unlimited.outCollateral, unlimited.inOwnCredit, unlimited.inCollateral, unlimited.outPeerCredit]);
      }
    }
  });
});
