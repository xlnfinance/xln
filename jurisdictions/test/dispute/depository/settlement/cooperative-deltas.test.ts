import { expect } from 'chai';
import { decodeInt512 } from '../../../../../core/protocol/crypto/abi-money.ts';
import { emptyBatch, mintListedReserve } from '../../../helpers/hanko.ts';
import {
  loadFixture,
  TEST_WATCH_SEED,
  nextNonceEpoch,
  lazyActor,
  orderedActors,
  signDepositoryBatch,
  signEntityHash,
  accountKeyFor,
  cooperativeUpdateHash,
  disputeProofHash,
  proofBodyHash,
  proofBody,
} from '../proofs.ts';
import { deployFixture } from '../fixture.ts';

describe('Depository', () => {
  it('carries cooperative ondelta diffs into the next dispute exactly once', async function () {
    const { depository, user0, user1 } = await loadFixture(deployFixture);
    const [left, right] = orderedActors(lazyActor(user0, 0), lazyActor(user1, 1));
    const tokenId = 1n;
    await mintListedReserve(depository, left.entityId, tokenId, 1_000n);

    const fund = await signDepositoryBatch(
      depository,
      left.entityId,
      left.privateKey,
      emptyBatch({
        reserveToCollateral: [
          {
            tokenId,
            receivingEntity: left.entityId,
            pairs: [{ entity: right.entityId, amount: 300n }],
          },
        ],
      }),
    );
    await depository.connect(left.signer).processBatch(fund.entityId, fund.encodedBatch, fund.hankoData, fund.nonce);

    const acctKey = await accountKeyFor(depository, left.entityId, right.entityId);
    const settlementNonce = 1n;
    const diffs = [
      {
        tokenId,
        leftDiff: 100n,
        rightDiff: 0n,
        collateralDiff: -100n,
        ondeltaDiff: -100n,
      },
    ];
    const settlementSig = signEntityHash(
      right.entityId,
      await cooperativeUpdateHash(depository, acctKey, settlementNonce, diffs),
      right.privateKey,
    );
    const settlement = await signDepositoryBatch(
      depository,
      left.entityId,
      left.privateKey,
      emptyBatch({
        settlements: [
          {
            leftEntity: left.entityId,
            rightEntity: right.entityId,
            diffs,
            forgiveDebts: [],
            sig: settlementSig,
            nonce: settlementNonce,
          },
        ],
      }),
    );
    await depository.connect(left.signer).processBatch(settlement.entityId, settlement.encodedBatch, settlement.hankoData, settlement.nonce);

    const afterCooperative = await depository._collaterals(acctKey, tokenId);
    expect((await depository._accounts(acctKey)).nonce).to.equal(settlementNonce);
    expect(await depository._reserves(left.entityId, tokenId)).to.equal(800n);
    expect(afterCooperative.collateral).to.equal(200n);
    expect(decodeInt512(afterCooperative.ondelta)).to.equal(200n);

    const disputeNonce = 2n;
    const finalNonce = 3n;
    const proof = proofBody([-50n], [tokenId]);
    const proofHash = proofBodyHash(proof);
    const startSig = signEntityHash(
      right.entityId,
      await disputeProofHash(depository, acctKey, disputeNonce, proofHash),
      right.privateKey,
    );
    const disputeStart = {
      counterentity: right.entityId,
      nonce: disputeNonce,
      proofbodyHash: proofHash,
      initialProofbody: proof,
      watchSeed: TEST_WATCH_SEED,
      sig: startSig,
      starterInitialArguments: '0x',
      starterCounterArguments: '0x',
        starterCounterProofbodyHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
    };
    const start = await signDepositoryBatch(
      depository,
      left.entityId,
      left.privateKey,
      emptyBatch({ disputeStarts: [disputeStart] }),
    );
    await depository.connect(left.signer).processBatch(start.entityId, start.encodedBatch, start.hankoData, start.nonce);

    const finalSig = signEntityHash(
      left.entityId,
      await disputeProofHash(depository, acctKey, finalNonce, proofHash),
      left.privateKey,
    );
    const finalization = {
      counterentity: left.entityId,
      initialNonce: disputeNonce,
      finalNonce,
      initialProofbodyHash: proofHash,
      finalProofbody: proof,
      starterArguments: '0x',
      otherArguments: '0x',
      sig: finalSig,
      startedByLeft: true,
      cooperative: false,
    };
    const finalize = await signDepositoryBatch(
      depository,
      right.entityId,
      right.privateKey,
      emptyBatch({ disputeFinalizations: [finalization] }),
    );
    await depository.connect(right.signer).processBatch(finalize.entityId, finalize.encodedBatch, finalize.hankoData, finalize.nonce);

    const afterDispute = await depository._collaterals(acctKey, tokenId);
    expect((await depository._accounts(acctKey)).nonce).to.equal(nextNonceEpoch(finalNonce));
    expect(afterDispute.collateral).to.equal(0n);
    expect(decodeInt512(afterDispute.ondelta)).to.equal(0n);
    expect(await depository._reserves(left.entityId, tokenId)).to.equal(950n);
    expect(await depository._reserves(right.entityId, tokenId)).to.equal(50n);

    const replay = await signDepositoryBatch(
      depository,
      left.entityId,
      left.privateKey,
      emptyBatch({ disputeStarts: [disputeStart] }),
    );
    await expect(
      depository.connect(left.signer).processBatch(replay.entityId, replay.encodedBatch, replay.hankoData, replay.nonce),
    ).to.be.revertedWithCustomError(depository, 'E2');
  });
});
