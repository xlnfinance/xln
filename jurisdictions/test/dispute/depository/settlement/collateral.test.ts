import { expect } from 'chai';
import { decodeInt512 } from '../../../../../core/protocol/crypto/abi-money.ts';
import { emptyBatch, mintListedReserve } from '../../../helpers/hanko.ts';
import {
  ethers,
  loadFixture,
  TEST_WATCH_SEED,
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
  it('blocks cooperative settlement and C2R while a dispute is active', async function () {
    const { depository, user0, user1 } = await loadFixture(deployFixture);
    const [left, right] = orderedActors(lazyActor(user0, 0), lazyActor(user1, 1));
    const tokenId = 1n;
    await mintListedReserve(depository, left.entityId, tokenId, 300n);
    const fundCollateralBatch = emptyBatch({
      reserveToCollateral: [
        {
          tokenId,
          receivingEntity: left.entityId,
          pairs: [{ entity: right.entityId, amount: 100n }],
        },
      ],
    });
    const fundCollateral = await signDepositoryBatch(depository, left.entityId, left.privateKey, fundCollateralBatch);
    await depository
      .connect(left.signer)
      .processBatch(fundCollateral.entityId, fundCollateral.encodedBatch, fundCollateral.hankoData, fundCollateral.nonce);
    const acctKey = await accountKeyFor(depository, left.entityId, right.entityId);
    const collateralState = await depository._collaterals(acctKey, tokenId);
    expect(collateralState.collateral).to.equal(100n);
    expect(decodeInt512(collateralState.ondelta)).to.equal(100n);
    const initialProofbody = proofBody([0n], [tokenId]);
    const initialProofbodyHash = proofBodyHash(initialProofbody);
    const disputeNonce = 1n;
    const startHash = await disputeProofHash(depository, acctKey, disputeNonce, initialProofbodyHash);
    const startSig = signEntityHash(right.entityId, startHash, right.privateKey);
    const startBatch = emptyBatch({
      disputeStarts: [
        {
          counterentity: right.entityId,
          nonce: disputeNonce,
          proofbodyHash: initialProofbodyHash,
          initialProofbody,
          watchSeed: TEST_WATCH_SEED,
          sig: startSig,
          starterInitialArguments: '0x',
          starterCounterArguments: '0x',
        starterCounterProofbodyHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
        },
      ],
    });
    const start = await signDepositoryBatch(depository, left.entityId, left.privateKey, startBatch);
    await depository.connect(left.signer).processBatch(start.entityId, start.encodedBatch, start.hankoData, start.nonce);
    expect((await depository._accounts(acctKey)).disputeHash).to.not.equal(ethers.ZeroHash);
    const settlementNonce = 2n;
    const settlementDiffs = [
      {
        tokenId,
        leftDiff: -1n,
        rightDiff: 1n,
        collateralDiff: 0n,
        ondeltaDiff: 0n,
      },
    ];
    const settlementSig = signEntityHash(
      right.entityId,
      await cooperativeUpdateHash(depository, acctKey, settlementNonce, settlementDiffs),
      right.privateKey,
    );
    const settlementBatch = emptyBatch({
      settlements: [
        {
          leftEntity: left.entityId,
          rightEntity: right.entityId,
          diffs: settlementDiffs,
          forgiveDebts: [],
          sig: settlementSig,
          nonce: settlementNonce,
        },
      ],
    });
    const settlement = await signDepositoryBatch(depository, left.entityId, left.privateKey, settlementBatch);
    await expect(
      depository.connect(left.signer).processBatch(settlement.entityId, settlement.encodedBatch, settlement.hankoData, settlement.nonce),
    ).to.be.revertedWithCustomError(depository, 'E6');
    const c2rDiffs = [
      {
        tokenId,
        leftDiff: 1n,
        rightDiff: 0n,
        collateralDiff: -1n,
        ondeltaDiff: -1n,
      },
    ];
    const c2rSig = signEntityHash(
      right.entityId,
      await cooperativeUpdateHash(depository, acctKey, settlementNonce, c2rDiffs),
      right.privateKey,
    );
    const c2rBatch = emptyBatch({
      collateralToReserve: [
        {
          counterparty: right.entityId,
          tokenId,
          amount: 1n,
          nonce: settlementNonce,
          sig: c2rSig,
        },
      ],
    });
    const c2r = await signDepositoryBatch(depository, left.entityId, left.privateKey, c2rBatch);
    await expect(
      depository.connect(left.signer).processBatch(c2r.entityId, c2r.encodedBatch, c2r.hankoData, c2r.nonce),
    ).to.be.revertedWithCustomError(depository, 'E6');
    expect((await depository._accounts(acctKey)).nonce).to.equal(disputeNonce);
    expect(await depository._reserves(left.entityId, tokenId)).to.equal(200n);
    expect(await depository._reserves(right.entityId, tokenId)).to.equal(0n);
  });
  it('rejects authenticated underfunded C2R above the retired 2^200 cap without mutation', async function () {
    const { depository, user0, user1 } = await loadFixture(deployFixture);
    const [left, right] = orderedActors(lazyActor(user0, 0), lazyActor(user1, 1));
    const tokenId = 1n;
    const amount = (1n << 200n) + 1n;
    const batch = emptyBatch({
      collateralToReserve: [
        {
          counterparty: right.entityId,
          tokenId,
          amount,
          nonce: 1n,
          sig: signEntityHash(right.entityId, await cooperativeUpdateHash(
            depository, await accountKeyFor(depository, left.entityId, right.entityId), 1n,
            [{ tokenId, leftDiff: amount, rightDiff: 0n, collateralDiff: -amount, ondeltaDiff: -amount }],
          ), right.privateKey),
        },
      ],
    });
    const signed = await signDepositoryBatch(depository, left.entityId, left.privateKey, batch);
    const accountKey = await accountKeyFor(depository, left.entityId, right.entityId);

    await expect(
      depository.connect(left.signer).processBatch(signed.entityId, signed.encodedBatch, signed.hankoData, signed.nonce),
    ).to.be.revertedWithCustomError(depository, 'E3');
    expect(await depository._reserves(left.entityId, tokenId)).to.equal(0n);
    expect((await depository._accounts(accountKey)).nonce).to.equal(0n);
  });

  it('rejects duplicate tokenIds inside one settlement diff', async function () {
    const { depository, user0, user1 } = await loadFixture(deployFixture);

    const [left, right] = orderedActors(lazyActor(user0, 0), lazyActor(user1, 1));
    const tokenId = 1n;
    await mintListedReserve(depository, left.entityId, tokenId, 1_000n);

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
      {
        tokenId,
        leftDiff: -25n,
        rightDiff: 25n,
        collateralDiff: 0n,
        ondeltaDiff: 0n,
      },
    ];
    const settlementSig = signEntityHash(
      right.entityId,
      await cooperativeUpdateHash(depository, acctKey, settlementNonce, diffs),
      right.privateKey,
    );
    const batch = emptyBatch({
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
    const signed = await signDepositoryBatch(depository, left.entityId, left.privateKey, batch);

    await expect(
      depository.connect(left.signer).processBatch(signed.entityId, signed.encodedBatch, signed.hankoData, signed.nonce),
    ).to.be.revertedWithCustomError(depository, 'E2');

    expect(await depository.entityNonces(left.entityId)).to.equal(0n);
    expect(await depository._reserves(left.entityId, tokenId)).to.equal(1_000n);
    expect(await depository._reserves(right.entityId, tokenId)).to.equal(0n);
  });
});
