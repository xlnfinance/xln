import { expect } from 'chai';
import { addressEntityId, emptyBatch, mintListedReserve } from '../../../helpers/hanko.ts';
import {
  ethers,
  loadFixture,
  lazyActor,
  orderedActors,
  signDepositoryBatch,
  accountKeyFor,
  proofBody,
} from '../proofs.ts';
import { deployFixture } from '../fixture.ts';

describe('Depository', () => {
  it('rejects oversized batches before mutating reserves or nonces', async function () {
    const { depository, user0, user1 } = await loadFixture(deployFixture);

    const actor = lazyActor(user0, 0);
    const recipient = addressEntityId(user1.address);
    const tokenId = 1n;
    await mintListedReserve(depository, actor.entityId, tokenId, 1_000n);

    const oversizedTransfers = Array.from({ length: 65 }, () => ({
      receivingEntity: recipient,
      tokenId,
      amount: 1n,
    }));
    const batch = emptyBatch({ reserveToReserve: oversizedTransfers });
    const signed = await signDepositoryBatch(depository, actor.entityId, actor.privateKey, batch);

    await expect(
      depository.connect(actor.signer).processBatch(signed.entityId, signed.encodedBatch, signed.hankoData, signed.nonce),
    ).to.be.revertedWithCustomError(depository, 'E10');

    expect(await depository.entityNonces(actor.entityId)).to.equal(0n);
    expect(await depository._reserves(actor.entityId, tokenId)).to.equal(1_000n);
    expect(await depository._reserves(recipient, tokenId)).to.equal(0n);
  });

  it('admits at most one defensive dispute finalization per transaction', async function () {
    const { depository, user0, user1 } = await loadFixture(deployFixture);
    const actor = lazyActor(user0, 0);
    const finalization = {
      counterentity: addressEntityId(user1.address),
      initialNonce: 1n,
      finalNonce: 1n,
      initialProofbodyHash: ethers.ZeroHash,
      finalProofbody: proofBody([], []),
      starterArguments: '0x',
      otherArguments: '0x',
      sig: '0x',
      startedByLeft: true,
      cooperative: false,
    };
    const signed = await signDepositoryBatch(
      depository,
      actor.entityId,
      actor.privateKey,
      emptyBatch({ disputeFinalizations: [finalization, finalization] }),
    );

    await expect(
      depository.connect(actor.signer).processBatch(signed.entityId, signed.encodedBatch, signed.hankoData, signed.nonce),
    ).to.be.revertedWithCustomError(depository, 'E10');
    expect(await depository.entityNonces(actor.entityId)).to.equal(0n);
  });

  it('rejects batches over the aggregate 50-op cap even when each array is under its own cap', async function () {
    const { depository, user0, user1 } = await loadFixture(deployFixture);

    const actor = lazyActor(user0, 0);
    const recipient = addressEntityId(user1.address);
    const tokenId = 1n;
    await mintListedReserve(depository, actor.entityId, tokenId, 1_000n);

    const transfers = Array.from({ length: 51 }, () => ({
      receivingEntity: recipient,
      tokenId,
      amount: 1n,
    }));
    const batch = emptyBatch({ reserveToReserve: transfers });
    const signed = await signDepositoryBatch(depository, actor.entityId, actor.privateKey, batch);

    await expect(
      depository.connect(actor.signer).processBatch(signed.entityId, signed.encodedBatch, signed.hankoData, signed.nonce),
    ).to.be.revertedWithCustomError(depository, 'E10');

    expect(await depository.entityNonces(actor.entityId)).to.equal(0n);
    expect(await depository._reserves(actor.entityId, tokenId)).to.equal(1_000n);
    expect(await depository._reserves(recipient, tokenId)).to.equal(0n);
  });

  it('rejects zero-value R2C before it can forge a victim AccountSettled event', async function () {
    const { depository, user0, user1 } = await loadFixture(deployFixture);
    const signers = await ethers.getSigners();
    const attacker = lazyActor(signers[2]!, 2);
    const [left, right] = orderedActors(lazyActor(user0, 0), lazyActor(user1, 1));

    await mintListedReserve(depository, left.entityId, 1n, 1n);
    const validFunding = await signDepositoryBatch(
      depository,
      left.entityId,
      left.privateKey,
      emptyBatch({
        reserveToCollateral: [{
          tokenId: 1n,
          receivingEntity: left.entityId,
          pairs: [{ entity: right.entityId, amount: 1n }],
        }],
      }),
    );
    await depository
      .connect(left.signer)
      .processBatch(validFunding.entityId, validFunding.encodedBatch, validFunding.hankoData, validFunding.nonce);

    const poison = await signDepositoryBatch(
      depository,
      attacker.entityId,
      attacker.privateKey,
      emptyBatch({
        reserveToCollateral: [{
          tokenId: 999n,
          receivingEntity: left.entityId,
          pairs: [{ entity: right.entityId, amount: 0n }],
        }],
      }),
    );
    await expect(
      depository
        .connect(attacker.signer)
        .processBatch(poison.entityId, poison.encodedBatch, poison.hankoData, poison.nonce),
    ).to.be.revertedWithCustomError(depository, 'E1');

    const acctKey = await accountKeyFor(depository, left.entityId, right.entityId);
    expect((await depository._collaterals(acctKey, 999n)).collateral).to.equal(0n);
    expect(await depository.entityNonces(attacker.entityId)).to.equal(0n);
  });
});
