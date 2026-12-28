import { expect } from 'chai';
import { type Depository } from '../../../../typechain-types/index.js';
import { type CooperativeUpdateForgiveness } from '../../../../../core/hanko/onchain-domain.ts';
import { decodeUint768 } from '../../../../../core/protocol/crypto/abi-money.ts';
import { addressEntityId, emptyBatch, mintListedReserve } from '../../../helpers/hanko.ts';
import {
  ethers,
  loadFixture,
  TEST_WATCH_SEED,
  type TestActor,
  lazyActor,
  orderedActors,
  signDepositoryBatch,
  signEntityHash,
  accountKeyFor,
  advancePastDisputeTimeout,
  cooperativeUpdateHash,
  disputeProofHash,
  proofBodyHash,
  proofBody,
} from '../proofs.ts';
import { deployFixture } from '../fixture.ts';

describe('Depository', () => {
  // ── implicit flash: Batch has no Flashloan[]; the initiator may spend ahead of
  //    holding on a token where it owes nothing, the shortfall is a deficit that
  //    later same-batch inflows repay first, and processBatch reverts E3 unless
  //    every deficit is zero at the end. Batch order: deposits, R2R, C2R,
  //    settlements, ..., R2C, external withdrawals.

  async function fundCollateral(target: Depository, from: TestActor, to: TestActor, tokenId: bigint, amount: bigint) {
    await mintListedReserve(target, from.entityId, tokenId, amount);
    const fund = await signDepositoryBatch(target, from.entityId, from.privateKey, emptyBatch({
      reserveToCollateral: [{ tokenId, receivingEntity: from.entityId, pairs: [{ entity: to.entityId, amount }] }],
    }));
    await target.connect(from.signer).processBatch(fund.entityId, fund.encodedBatch, fund.hankoData, fund.nonce);
  }

  /** C2R leg pulling `amount` of `me`'s collateral with `cp` back to `me`'s reserve, signed by `cp`. */
  async function c2rLeg(target: Depository, me: TestActor, cp: TestActor, tokenId: bigint, amount: bigint) {
    const isLeft = BigInt(me.entityId) < BigInt(cp.entityId);
    const diffs = [{
      tokenId,
      leftDiff: isLeft ? amount : 0n,
      rightDiff: isLeft ? 0n : amount,
      collateralDiff: -amount,
      ondeltaDiff: isLeft ? -amount : 0n,
    }];
    const acctKey = await accountKeyFor(target, me.entityId, cp.entityId);
    const nonce = (await target._accounts(acctKey)).nonce + 1n;
    const sig = signEntityHash(cp.entityId, await cooperativeUpdateHash(target, acctKey, nonce, diffs), cp.privateKey);
    return { counterparty: cp.entityId, tokenId, amount, nonce, sig };
  }

  /** Settlement in which `payer` hands `amount` of reserve to `payee`, signed by `signer` (the non-initiator). */
  async function paySettlement(
    target: Depository, payer: TestActor, payee: TestActor, tokenId: bigint, amount: bigint, signer: TestActor,
  ) {
    const [left, right] = orderedActors(payer, payee);
    const payerIsLeft = left === payer;
    const diffs = [{
      tokenId,
      leftDiff: payerIsLeft ? -amount : amount,
      rightDiff: payerIsLeft ? amount : -amount,
      collateralDiff: 0n,
      ondeltaDiff: 0n,
    }];
    const acctKey = await accountKeyFor(target, left.entityId, right.entityId);
    const nonce = (await target._accounts(acctKey)).nonce + 1n;
    const sig = signEntityHash(signer.entityId, await cooperativeUpdateHash(target, acctKey, nonce, diffs), signer.privateKey);
    return { leftEntity: left.entityId, rightEntity: right.entityId, diffs, forgiveDebts: [] as CooperativeUpdateForgiveness[], sig, nonce };
  }

  it('implicit flash (a): repays an R2R overdraw from a same-batch collateral withdrawal, exactly', async function () {
    const { depository, user0, user1, decodedEvents } = await loadFixture(deployFixture);
    const initiator = lazyActor(user0, 0);
    const counterparty = lazyActor(user1, 1);
    const recipient = addressEntityId(user1.address);
    const tokenId = 1n;
    await mintListedReserve(depository, initiator.entityId, tokenId, 100n);
    await fundCollateral(depository, initiator, counterparty, tokenId, 1_000n);
    const acctKey = await accountKeyFor(depository, initiator.entityId, counterparty.entityId);

    const batch = emptyBatch({
      reserveToReserve: [{ receivingEntity: recipient, tokenId, amount: 700n }], // holds 100
      collateralToReserve: [await c2rLeg(depository, initiator, counterparty, tokenId, 700n)],
    });
    const signed = await signDepositoryBatch(depository, initiator.entityId, initiator.privateKey, batch);
    const receipt = await (await depository
      .connect(initiator.signer)
      .processBatch(signed.entityId, signed.encodedBatch, signed.hankoData, signed.nonce)).wait();

    // No inflated intermediate reserve is ever visible: the overdraw shows 0,
    // the repayment shows the exact final balance.
    const initiatorUpdates = decodedEvents(receipt, 'ReserveUpdated')
      .filter(event => event.entity === initiator.entityId)
      .map(event => event.newBalance);
    expect(initiatorUpdates).to.deep.equal([0n, 100n]);
    expect(await depository._reserves(initiator.entityId, tokenId)).to.equal(100n);
    expect(await depository._reserves(recipient, tokenId)).to.equal(700n);
    expect((await depository._collaterals(acctKey, tokenId)).collateral).to.equal(300n);
    expect(await depository.entityNonces(initiator.entityId)).to.equal(2n);
  });

  it('implicit flash (b): reverts E3 when the deficit is not repaid inside the batch', async function () {
    const { depository, user0, user1 } = await loadFixture(deployFixture);
    const initiator = lazyActor(user0, 0);
    const counterparty = lazyActor(user1, 1);
    const recipient = addressEntityId(user1.address);
    const tokenId = 1n;
    await mintListedReserve(depository, initiator.entityId, tokenId, 100n);
    await fundCollateral(depository, initiator, counterparty, tokenId, 1_000n);

    const unpaid = await signDepositoryBatch(depository, initiator.entityId, initiator.privateKey, emptyBatch({
      reserveToReserve: [{ receivingEntity: recipient, tokenId, amount: 500n }],
    }));
    await expect(
      depository.connect(initiator.signer).processBatch(unpaid.entityId, unpaid.encodedBatch, unpaid.hankoData, unpaid.nonce),
    ).to.be.revertedWithCustomError(depository, 'E3');

    // A partial repayment is not enough either: deficit 400, inflow 300.
    const partial = await signDepositoryBatch(depository, initiator.entityId, initiator.privateKey, emptyBatch({
      reserveToReserve: [{ receivingEntity: recipient, tokenId, amount: 500n }],
      collateralToReserve: [await c2rLeg(depository, initiator, counterparty, tokenId, 300n)],
    }));
    await expect(
      depository.connect(initiator.signer).processBatch(partial.entityId, partial.encodedBatch, partial.hankoData, partial.nonce),
    ).to.be.revertedWithCustomError(depository, 'E3');

    expect(await depository.entityNonces(initiator.entityId)).to.equal(1n);
    expect(await depository._reserves(initiator.entityId, tokenId)).to.equal(100n);
    expect(await depository._reserves(recipient, tokenId)).to.equal(0n);
  });

  it("implicit flash (a'): a settlement overdraw is repaid by a later settlement in the same batch", async function () {
    const { depository, user0, user1 } = await loadFixture(deployFixture);
    const [, , user2] = await ethers.getSigners();
    const initiator = lazyActor(user0, 0);
    const payee = lazyActor(user1, 1);
    const funder = lazyActor(user2!, 2);
    const tokenId = 1n;
    await mintListedReserve(depository, funder.entityId, tokenId, 1_000n);

    const batch = emptyBatch({
      settlements: [
        await paySettlement(depository, initiator, payee, tokenId, 400n, payee),   // initiator pays 400 from nothing
        await paySettlement(depository, funder, initiator, tokenId, 400n, funder), // funder pays initiator 400
      ],
    });
    const signed = await signDepositoryBatch(depository, initiator.entityId, initiator.privateKey, batch);
    await depository.connect(initiator.signer).processBatch(signed.entityId, signed.encodedBatch, signed.hankoData, signed.nonce);
    expect(await depository._reserves(initiator.entityId, tokenId)).to.equal(0n);
    expect(await depository._reserves(payee.entityId, tokenId)).to.equal(400n);
    expect(await depository._reserves(funder.entityId, tokenId)).to.equal(600n);
  });

  it('implicit flash (c): an initiator with outstanding debt on the token gets no credit', async function () {
    const { depository, user0, user1 } = await loadFixture(deployFixture);
    const [, , user2] = await ethers.getSigners();
    const [left, right] = orderedActors(lazyActor(user0, 0), lazyActor(user1, 1));
    const funder = lazyActor(user2!, 2);
    const recipient = addressEntityId(user2!.address);
    const tokenId = 1n;
    const acctKey = await accountKeyFor(depository, left.entityId, right.entityId);

    // Dispute with delta -500 and no collateral: LEFT owes RIGHT 500.
    const disputeNonce = 1n;
    const proofbody = proofBody([-500n], [tokenId]);
    const hash = proofBodyHash(proofbody);
    const startHash = await disputeProofHash(depository, acctKey, disputeNonce, hash);
    const start = await signDepositoryBatch(depository, left.entityId, left.privateKey, emptyBatch({
      disputeStarts: [{
        counterentity: right.entityId,
        nonce: disputeNonce,
        proposerIsLeft: false,
        proofbodyHash: hash,
        initialProofbody: proofbody,
        watchSeed: TEST_WATCH_SEED,
        sig: signEntityHash(right.entityId, startHash, right.privateKey),
        starterInitialArguments: '0x',
        starterCounterArguments: '0x',
        starterCounterProofbodyHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
      }],
    }));
    await depository.connect(left.signer).processBatch(start.entityId, start.encodedBatch, start.hankoData, start.nonce);
    await advancePastDisputeTimeout(depository, left.entityId, right.entityId);
    const finalize = await signDepositoryBatch(depository, left.entityId, left.privateKey, emptyBatch({
      disputeFinalizations: [{
        counterentity: right.entityId,
        initialNonce: disputeNonce,
        finalNonce: disputeNonce,
        proposerIsLeft: false,
        initialProofbodyHash: hash,
        finalProofbody: proofbody,
        starterArguments: '0x',
        otherArguments: '0x',
        sig: '0x',
        startedByLeft: true,
        cooperative: false,
      }],
    }));
    await depository.connect(left.signer).processBatch(finalize.entityId, finalize.encodedBatch, finalize.hankoData, finalize.nonce);
    expect(decodeUint768(await depository.debtOutstanding(left.entityId, tokenId))).to.equal(500n);
    expect(await depository.activeDebts(left.entityId)).to.equal(1n);

    // Exactly the shape that succeeds for a debt-free initiator in (a'): the
    // same-batch inflow would repay the overdraw, but a debtor may not open one.
    await mintListedReserve(depository, funder.entityId, tokenId, 1_000n);
    const batch = emptyBatch({
      reserveToReserve: [{ receivingEntity: recipient, tokenId, amount: 50n }],
      settlements: [await paySettlement(depository, funder, left, tokenId, 50n, funder)],
    });
    const signed = await signDepositoryBatch(depository, left.entityId, left.privateKey, batch);
    await expect(
      depository.connect(left.signer).processBatch(signed.entityId, signed.encodedBatch, signed.hankoData, signed.nonce),
    ).to.be.revertedWithCustomError(depository, 'E3');
    expect(await depository._reserves(recipient, tokenId)).to.equal(0n);
    expect(await depository._reserves(funder.entityId, tokenId)).to.equal(1_000n);
  });

  it('implicit flash (d): a non-initiator reserve never goes negative, however rich the initiator', async function () {
    const { depository, user0, user1 } = await loadFixture(deployFixture);
    const initiator = lazyActor(user0, 0);
    const counterparty = lazyActor(user1, 1);
    const tokenId = 1n;
    await mintListedReserve(depository, initiator.entityId, tokenId, 1_000n);
    await mintListedReserve(depository, counterparty.entityId, tokenId, 50n);

    // Counterparty signs a settlement paying 100 it does not have.
    const batch = emptyBatch({
      settlements: [await paySettlement(depository, counterparty, initiator, tokenId, 100n, counterparty)],
    });
    const signed = await signDepositoryBatch(depository, initiator.entityId, initiator.privateKey, batch);
    await expect(
      depository.connect(initiator.signer).processBatch(signed.entityId, signed.encodedBatch, signed.hankoData, signed.nonce),
    ).to.be.revertedWithCustomError(depository, 'E3');
    expect(await depository._reserves(counterparty.entityId, tokenId)).to.equal(50n);
    expect(await depository._reserves(initiator.entityId, tokenId)).to.equal(1_000n);
  });

  it('implicit flash (e): deposit, overdraw, repay from collateral and withdraw the external token in one batch', async function () {
    const { depository, user0, user1, listExternalToken } = await loadFixture(deployFixture);
    const initiator = lazyActor(user0, 0);
    const counterparty = lazyActor(user1, 1);
    const recipient = addressEntityId(user1.address);
    const ERC20Mock = await ethers.getContractFactory('ERC20Mock');
    const token = await ERC20Mock.deploy('Flash', 'FLS', 18, 1_000_000n);
    await token.waitForDeployment();
    await listExternalToken(depository, 0, await token.getAddress(), 0);
    const tokenId = (await depository.getTokensLength()) - 1n;
    const depositoryAddress = await depository.getAddress();
    await fundCollateral(depository, initiator, counterparty, tokenId, 1_000n);
    const acctKey = await accountKeyFor(depository, initiator.entityId, counterparty.entityId);
    await token.connect(user0).approve(depositoryAddress, 400n);

    const batch = emptyBatch({
      externalTokenToReserve: [{
        entity: initiator.entityId,
        contractAddress: await token.getAddress(),
        externalTokenId: 0,
        tokenType: 0,
        internalTokenId: tokenId,
        amount: 400n,
      }],
      reserveToReserve: [{ receivingEntity: recipient, tokenId, amount: 1_000n }], // holds 400 after the deposit
      collateralToReserve: [await c2rLeg(depository, initiator, counterparty, tokenId, 900n)], // repays 600, leaves 300
      reserveToExternalToken: [{ receivingEntity: addressEntityId(user0.address), tokenId, amount: 300n }],
    });
    const signed = await signDepositoryBatch(depository, initiator.entityId, initiator.privateKey, batch);
    await depository.connect(initiator.signer).processBatch(signed.entityId, signed.encodedBatch, signed.hankoData, signed.nonce);

    expect(await depository._reserves(initiator.entityId, tokenId)).to.equal(0n);
    expect(await depository._reserves(recipient, tokenId)).to.equal(1_000n);
    expect((await depository._collaterals(acctKey, tokenId)).collateral).to.equal(100n);
    expect(await token.balanceOf(depositoryAddress)).to.equal(100n); // deposit 400 - withdrawal 300
    expect(await token.balanceOf(user0.address)).to.equal(1_000_000n - 100n);

    // The withdrawal runs last, so a deficit it opens can never be repaid.
    const overdrawWithdrawal = await signDepositoryBatch(depository, initiator.entityId, initiator.privateKey, emptyBatch({
      reserveToExternalToken: [{ receivingEntity: addressEntityId(user0.address), tokenId, amount: 1n }],
    }));
    await expect(
      depository.connect(initiator.signer).processBatch(
        overdrawWithdrawal.entityId,
        overdrawWithdrawal.encodedBatch, overdrawWithdrawal.hankoData, overdrawWithdrawal.nonce,
      ),
    ).to.be.revertedWithCustomError(depository, 'E3');
  });
});
