import { expect } from 'chai';
import { emptyBatch, mintListedReserve } from '../../../helpers/hanko.ts';
import {
  ethers,
  loadFixture,
  time,
  TEST_WATCH_SEED,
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
  proofBodyHash,
  proofBody,
} from '../proofs.ts';
import { deployFixture } from '../fixture.ts';

describe('Depository', () => {
  it('requires timeout for unilateral dispute finalization and bumps account nonce once', async function () {
    const { depository, user0, user1 } = await loadFixture(deployFixture);

    const [left, right] = orderedActors(lazyActor(user0, 0), lazyActor(user1, 1));
    const acctKey = await accountKeyFor(depository, left.entityId, right.entityId);
    const finalProofbody = proofBody([], []);
    const finalProofbodyHash = proofBodyHash(finalProofbody);
    const starterInitialArguments = '0x';
    const disputeNonce = 1n;

    const startHash = await disputeProofHash(depository, acctKey, disputeNonce, finalProofbodyHash);
    const startSig = signEntityHash(right.entityId, startHash, right.privateKey);
    const startBatch = emptyBatch({
      disputeStarts: [
        {
          counterentity: right.entityId,
          nonce: disputeNonce,
          proofbodyHash: finalProofbodyHash,
          initialProofbody: finalProofbody,
          watchSeed: TEST_WATCH_SEED,
          sig: startSig,
          starterInitialArguments,
          starterCounterArguments: '0x',
        starterCounterProofbodyHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
        },
      ],
    });
    const start = await signDepositoryBatch(depository, left.entityId, left.privateKey, startBatch);
    await depository.connect(left.signer).processBatch(start.entityId, start.encodedBatch, start.hankoData, start.nonce);

    const finalization = {
      counterentity: right.entityId,
      initialNonce: disputeNonce,
      finalNonce: disputeNonce,
      initialProofbodyHash: finalProofbodyHash,
      finalProofbody,
      starterArguments: starterInitialArguments,
      otherArguments: '0x',
      sig: '0x',
      startedByLeft: true,
      cooperative: false,
    };

    const tooEarlyBatch = emptyBatch({ disputeFinalizations: [finalization] });
    const tooEarly = await signDepositoryBatch(depository, left.entityId, left.privateKey, tooEarlyBatch);
    await expect(
      depository.connect(left.signer).processBatch(tooEarly.entityId, tooEarly.encodedBatch, tooEarly.hankoData, tooEarly.nonce),
    ).to.be.revertedWithCustomError(depository, 'E2');

    await advancePastDisputeTimeout(depository, left.entityId, right.entityId);

    const afterTimeout = await signDepositoryBatch(depository, left.entityId, left.privateKey, tooEarlyBatch);
    await depository
      .connect(left.signer)
      .processBatch(afterTimeout.entityId, afterTimeout.encodedBatch, afterTimeout.hankoData, afterTimeout.nonce);

    const account = await depository._accounts(acctKey);
    expect(account.nonce).to.equal(nextNonceEpoch(disputeNonce));
    expect(account.disputeHash).to.equal(ethers.ZeroHash);
    expect(account.disputeTimeout).to.equal(0n);
  });

  // Finalization empties collateral and ondelta. Before the dispute epoch a proof signed
  // earlier with a higher nonce still opened a new dispute and settled its whole offdelta
  // against the emptied account (audit 2026-11-14: the victim paid 250 instead of 150).
  it('a pre-dispute proof with a higher nonce cannot be settled a second time after finalization', async function () {
    const { depository, user0, user1 } = await loadFixture(deployFixture);
    const [left, right] = orderedActors(lazyActor(user0, 0), lazyActor(user1, 1));
    const tokenId = 1n;
    await mintListedReserve(depository, left.entityId, tokenId, 300n);
    await mintListedReserve(depository, right.entityId, tokenId, 1_000n);
    const fundBatch = emptyBatch({
      reserveToCollateral: [{ tokenId, receivingEntity: left.entityId, pairs: [{ entity: right.entityId, amount: 300n }] }],
    });
    const fund = await signDepositoryBatch(depository, left.entityId, left.privateKey, fundBatch);
    await depository.connect(left.signer).processBatch(fund.entityId, fund.encodedBatch, fund.hankoData, fund.nonce);
    const acctKey = await accountKeyFor(depository, left.entityId, right.entityId);

    // While the account was live Right signed two states: it owes Left 100 at nonce 1 and 150 at nonce 3.
    const runDispute = async (nonce: bigint, offdelta: bigint): Promise<void> => {
      const body = proofBody([offdelta], [tokenId]);
      const bodyHash = proofBodyHash(body);
      const sig = signEntityHash(right.entityId, await disputeProofHash(depository, acctKey, nonce, bodyHash), right.privateKey);
      const startBatch = emptyBatch({
        disputeStarts: [{
          counterentity: right.entityId, nonce, proofbodyHash: bodyHash, initialProofbody: body, watchSeed: TEST_WATCH_SEED, sig,
          starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofbodyHash: ethers.ZeroHash,
        }],
      });
      const start = await signDepositoryBatch(depository, left.entityId, left.privateKey, startBatch);
      await depository.connect(left.signer).processBatch(start.entityId, start.encodedBatch, start.hankoData, start.nonce);
      await advancePastDisputeTimeout(depository, left.entityId, right.entityId);
      const finalizeBatch = emptyBatch({
        disputeFinalizations: [{
          counterentity: right.entityId, initialNonce: nonce, finalNonce: nonce, initialProofbodyHash: bodyHash, finalProofbody: body,
          starterArguments: '0x', otherArguments: '0x', sig: '0x', startedByLeft: true, cooperative: false,
        }],
      });
      const finalize = await signDepositoryBatch(depository, left.entityId, left.privateKey, finalizeBatch);
      await depository.connect(left.signer).processBatch(finalize.entityId, finalize.encodedBatch, finalize.hankoData, finalize.nonce);
    };

    await runDispute(1n, 100n);
    expect(await depository._reserves(left.entityId, tokenId)).to.equal(400n);
    expect(await depository._reserves(right.entityId, tokenId)).to.equal(900n);

    // The newest state Right ever signed says it owes 150 in total. Replaying it must not take more.
    await expect(runDispute(3n, 150n)).to.be.revertedWithCustomError(depository, 'E2');
    expect(await depository._reserves(right.entityId, tokenId)).to.equal(900n);
    expect((await depository._accounts(acctKey)).nonce).to.equal(nextNonceEpoch(1n));
  });

  it('rejects historical cooperative signatures as a dispute bypass', async function () {
    const { depository, user0, user1 } = await loadFixture(deployFixture);

    const [left, right] = orderedActors(lazyActor(user0, 0), lazyActor(user1, 1));
    const tokenId = 1n;
    await mintListedReserve(depository, left.entityId, tokenId, 500n);

    const acctKey = await accountKeyFor(depository, left.entityId, right.entityId);
    const settlementNonce = 1n;
    const diffs = [
      {
        tokenId,
        leftDiff: -100n,
        rightDiff: 100n,
        collateralDiff: 0n,
        ondeltaDiff: 0n,
      },
    ];
    const settlementSig = signEntityHash(
      right.entityId,
      await cooperativeUpdateHash(depository, acctKey, settlementNonce, diffs),
      right.privateKey,
    );
    const settlementBatch = emptyBatch({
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
    });
    const settlement = await signDepositoryBatch(depository, left.entityId, left.privateKey, settlementBatch);
    await depository.connect(left.signer).processBatch(settlement.entityId, settlement.encodedBatch, settlement.hankoData, settlement.nonce);

    const finalNonce = 2n;
    const finalProofbody = proofBody([], []);
    const cooperativeHash = await cooperativeDisputeProofHash(depository, acctKey, finalNonce, finalProofbody, '0x');
    const cooperativeSig = signEntityHash(right.entityId, cooperativeHash, right.privateKey);
    const closeBatch = emptyBatch({
      disputeFinalizations: [
        {
          counterentity: right.entityId,
          initialNonce: settlementNonce,
          finalNonce,
          initialProofbodyHash: ethers.ZeroHash,
          finalProofbody,
          starterArguments: '0x',
          otherArguments: '0x',
          sig: cooperativeSig,
          startedByLeft: false,
          cooperative: true,
        },
      ],
    });
    const close = await signDepositoryBatch(depository, left.entityId, left.privateKey, closeBatch);

    await expect(
      depository.connect(left.signer).processBatch(close.entityId, close.encodedBatch, close.hankoData, close.nonce),
    ).to.be.revertedWithCustomError(depository, 'E2');
    expect((await depository._accounts(acctKey)).nonce).to.equal(settlementNonce);
  });
});
