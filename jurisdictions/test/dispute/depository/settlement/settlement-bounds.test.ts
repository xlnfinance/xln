import { expect } from 'chai';
import { type CooperativeUpdateForgiveness } from '../../../../../core/hanko/onchain-domain.ts';
import { emptyBatch, mintListedReserve } from '../../../helpers/hanko.ts';
import {
  loadFixture,
  lazyActor,
  orderedActors,
  signDepositoryBatch,
  signEntityHash,
  accountKeyFor,
  cooperativeUpdateHash,
} from '../proofs.ts';
import { deployFixture } from '../fixture.ts';

describe('Depository', () => {
  it('reverts settlement when a reserve would exceed uint256 and leaves no partial diff', async function () {
    const { depository, user0, user1 } = await loadFixture(deployFixture);
    const UINT256_MAX = (1n << 256n) - 1n;
    const [left, right] = orderedActors(lazyActor(user0, 0), lazyActor(user1, 1));
    const tokenId = 1n;
    await mintListedReserve(depository, left.entityId, tokenId, UINT256_MAX);
    await mintListedReserve(depository, right.entityId, tokenId, 1n);
    const acctKey = await accountKeyFor(depository, left.entityId, right.entityId);
    const settlementNonce = 1n;
    const diffs = [
      {
        tokenId,
        leftDiff: 1n,
        rightDiff: -1n,
        collateralDiff: 0n,
        ondeltaDiff: 0n,
      },
    ];
    const settlementHash = await cooperativeUpdateHash(depository, acctKey, settlementNonce, diffs);
    const settlement = {
      leftEntity: left.entityId,
      rightEntity: right.entityId,
      diffs,
      forgiveDebts: [] as CooperativeUpdateForgiveness[],
      sig: signEntityHash(right.entityId, settlementHash, right.privateKey),
      nonce: settlementNonce,
    };
    const signed = await signDepositoryBatch(
      depository,
      left.entityId,
      left.privateKey,
      emptyBatch({ settlements: [settlement] }),
    );
    await expect(
      depository.connect(left.signer).processBatch(signed.entityId, signed.encodedBatch, signed.hankoData, signed.nonce),
    ).to.be.revertedWithPanic(0x11);
    expect(await depository._reserves(left.entityId, tokenId)).to.equal(UINT256_MAX);
    expect(await depository._reserves(right.entityId, tokenId)).to.equal(1n);
    expect((await depository._accounts(acctKey)).nonce).to.equal(0n);
    expect(await depository.entityNonces(left.entityId)).to.equal(0n);
  });
  it('reverts settlement and R2C when collateral would exceed uint256', async function () {
    const { depository, user0, user1 } = await loadFixture(deployFixture);
    const UINT256_MAX = (1n << 256n) - 1n;
    const [left, right] = orderedActors(lazyActor(user0, 0), lazyActor(user1, 1));
    const tokenId = 1n;
    await mintListedReserve(depository, left.entityId, tokenId, UINT256_MAX);
    await mintListedReserve(depository, right.entityId, tokenId, 2n);
    // Fund collateral to UINT256_MAX via R2C from left.
    const fundMax = await signDepositoryBatch(
      depository,
      left.entityId,
      left.privateKey,
      emptyBatch({
        reserveToCollateral: [
          {
            tokenId,
            receivingEntity: left.entityId,
            pairs: [{ entity: right.entityId, amount: UINT256_MAX }],
          },
        ],
      }),
    );
    await depository
      .connect(left.signer)
      .processBatch(fundMax.entityId, fundMax.encodedBatch, fundMax.hankoData, fundMax.nonce);
    const acctKey = await accountKeyFor(depository, left.entityId, right.entityId);
    expect((await depository._collaterals(acctKey, tokenId)).collateral).to.equal(UINT256_MAX);
    // Further R2C into the same collateral bucket must hit E8 (accumulation).
    const overflowR2c = await signDepositoryBatch(
      depository,
      right.entityId,
      right.privateKey,
      emptyBatch({
        reserveToCollateral: [
          {
            tokenId,
            receivingEntity: left.entityId,
            pairs: [{ entity: right.entityId, amount: 1n }],
          },
        ],
      }),
    );
    await expect(
      depository
        .connect(right.signer)
        .processBatch(overflowR2c.entityId, overflowR2c.encodedBatch, overflowR2c.hankoData, overflowR2c.nonce),
    ).to.be.revertedWithPanic(0x11);
    expect((await depository._collaterals(acctKey, tokenId)).collateral).to.equal(UINT256_MAX);
    expect(await depository._reserves(right.entityId, tokenId)).to.equal(2n);
    // Settlement path: move 1 from right reserve into already-max collateral.
    const settlementNonce = 1n;
    const diffs = [
      {
        tokenId,
        leftDiff: 0n,
        rightDiff: -1n,
        collateralDiff: 1n,
        ondeltaDiff: 0n,
      },
    ];
    const settlementHash = await cooperativeUpdateHash(depository, acctKey, settlementNonce, diffs);
    const settlement = {
      leftEntity: left.entityId,
      rightEntity: right.entityId,
      diffs,
      forgiveDebts: [] as CooperativeUpdateForgiveness[],
      sig: signEntityHash(right.entityId, settlementHash, right.privateKey),
      nonce: settlementNonce,
    };
    const signed = await signDepositoryBatch(
      depository,
      left.entityId,
      left.privateKey,
      emptyBatch({ settlements: [settlement] }),
    );
    await expect(
      depository.connect(left.signer).processBatch(signed.entityId, signed.encodedBatch, signed.hankoData, signed.nonce),
    ).to.be.revertedWithPanic(0x11);
    expect((await depository._collaterals(acctKey, tokenId)).collateral).to.equal(UINT256_MAX);
    expect(await depository._reserves(right.entityId, tokenId)).to.equal(2n);
    expect((await depository._accounts(acctKey)).nonce).to.equal(0n);
  });
  it('requires counterparty hanko for empty settlements too', async function () {
    const { depository, user0, user1 } = await loadFixture(deployFixture);
    const [left, right] = orderedActors(lazyActor(user0, 0), lazyActor(user1, 1));
    const acctKey = await accountKeyFor(depository, left.entityId, right.entityId);
    const settlementNonce = 1n;
    const unsignedSettlement = {
      leftEntity: left.entityId,
      rightEntity: right.entityId,
      diffs: [],
      forgiveDebts: [],
      sig: '0x',
      nonce: settlementNonce,
    };
    const unsignedBatch = emptyBatch({ settlements: [unsignedSettlement] });
    const unsigned = await signDepositoryBatch(depository, left.entityId, left.privateKey, unsignedBatch);
    await expect(
      depository.connect(left.signer).processBatch(unsigned.entityId, unsigned.encodedBatch, unsigned.hankoData, unsigned.nonce),
    ).to.be.revertedWithCustomError(depository, 'E4');
    expect((await depository._accounts(acctKey)).nonce).to.equal(0n);
    expect(await depository.entityNonces(left.entityId)).to.equal(0n);
    const settlementHash = await cooperativeUpdateHash(depository, acctKey, settlementNonce, []);
    const signedSettlement = {
      ...unsignedSettlement,
      sig: signEntityHash(right.entityId, settlementHash, right.privateKey),
    };
    const signedBatch = emptyBatch({ settlements: [signedSettlement] });
    const signed = await signDepositoryBatch(depository, left.entityId, left.privateKey, signedBatch);
    await expect(
      depository.connect(left.signer).processBatch(signed.entityId, signed.encodedBatch, signed.hankoData, signed.nonce),
    ).to.be.revertedWithCustomError(depository, 'E2');
    expect((await depository._accounts(acctKey)).nonce).to.equal(0n);
    expect(await depository.entityNonces(left.entityId)).to.equal(0n);
  });
});
