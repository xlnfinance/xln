import { expect } from 'chai';
import { type CooperativeUpdateForgiveness } from '../../../../../core/hanko/onchain-domain.ts';
import { decodeInt512 } from '../../../../../core/protocol/crypto/abi-money.ts';
import { addressEntityId, emptyBatch, encodeBatch, mintListedReserve } from '../../../helpers/hanko.ts';
import {
  ethers,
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
  it('requires strictly sequential entity batch nonces and binds signatures to nonce and calldata', async function () {
    const { depository, user0, user1 } = await loadFixture(deployFixture);
    const actor = lazyActor(user0, 0);
    const recipient = addressEntityId(user1.address);
    const tokenId = 1;
    await mintListedReserve(depository, actor.entityId, tokenId, 1_000n);
    const firstBatch = emptyBatch({
      reserveToReserve: [{ receivingEntity: recipient, tokenId, amount: 100n }],
    });
    const first = await signDepositoryBatch(depository, actor.entityId, actor.privateKey, firstBatch);
    await depository.connect(user0).processBatch(first.entityId, first.encodedBatch, first.hankoData, first.nonce);
    expect(await depository.entityNonces(actor.entityId)).to.equal(1n);
    await expect(
      depository.connect(user0).processBatch(first.entityId, first.encodedBatch, first.hankoData, first.nonce),
    ).to.be.revertedWithCustomError(depository, 'E2');
    await expect(depository.connect(user0).processBatch(first.entityId, first.encodedBatch, first.hankoData, 2n)).to.revert(ethers);
    const secondBatch = emptyBatch({
      reserveToReserve: [{ receivingEntity: recipient, tokenId, amount: 25n }],
    });
    const second = await signDepositoryBatch(depository, actor.entityId, actor.privateKey, secondBatch, 2n);
    const tamperedBatch = emptyBatch({
      reserveToReserve: [{ receivingEntity: recipient, tokenId, amount: 26n }],
    });
    await expect(depository.connect(user0).processBatch(second.entityId, encodeBatch(tamperedBatch), second.hankoData, second.nonce)).to
      .revert(ethers);
    expect(await depository.entityNonces(actor.entityId)).to.equal(1n);
    await depository.connect(user0).processBatch(second.entityId, second.encodedBatch, second.hankoData, second.nonce);
    expect(await depository.entityNonces(actor.entityId)).to.equal(2n);
    expect(await depository._reserves(actor.entityId, tokenId)).to.equal(875n);
    expect(await depository._reserves(recipient, tokenId)).to.equal(125n);
  });
  it('settles bilateral diffs with counterparty hanko and rejects settlement replay', async function () {
    const { depository, user0, user1 } = await loadFixture(deployFixture);
    const [left, right] = orderedActors(lazyActor(user0, 0), lazyActor(user1, 1));
    const tokenId = 1n;
    await mintListedReserve(depository, left.entityId, tokenId, 1_000n);
    const acctKey = await accountKeyFor(depository, left.entityId, right.entityId);
    const settlementNonce = 1n;
    const diffs = [
      {
        tokenId,
        leftDiff: -125n,
        rightDiff: 125n,
        collateralDiff: 0n,
        ondeltaDiff: 0n,
      },
    ];
    const forgiveDebts: CooperativeUpdateForgiveness[] = [];
    const settlementHash = await cooperativeUpdateHash(
      depository,
      acctKey,
      settlementNonce,
      diffs,
      forgiveDebts,
    );
    const settlementSig = signEntityHash(right.entityId, settlementHash, right.privateKey);
    const settlement = {
      leftEntity: left.entityId,
      rightEntity: right.entityId,
      diffs,
      forgiveDebts,
      sig: settlementSig,
      nonce: settlementNonce,
    };
    const batch = emptyBatch({ settlements: [settlement] });
    const signed = await signDepositoryBatch(depository, left.entityId, left.privateKey, batch);
    const settleResponse = await depository
      .connect(left.signer)
      .processBatch(signed.entityId, signed.encodedBatch, signed.hankoData, signed.nonce);
    await expect(settleResponse).to.emit(depository, 'AccountSettled');
    // Exactly one ReserveUpdated per mutated reserve side (left decrease + right increase).
    await expect(settleResponse)
      .to.emit(depository, 'ReserveUpdated')
      .withArgs(left.entityId, tokenId, 875n);
    await expect(settleResponse)
      .to.emit(depository, 'ReserveUpdated')
      .withArgs(right.entityId, tokenId, 125n);
    const receipt = await settleResponse.wait();
    const settledEvents = receipt!.logs
      .map((log) => {
        try {
          return depository.interface.parseLog(log);
        } catch {
          return null;
        }
      })
      .filter((parsed) => parsed?.name === 'AccountSettled');
    expect(settledEvents).to.have.length(1);
    const settledAccounts = settledEvents[0]!.args[0] as Array<{
      left: string;
      right: string;
      nonce: bigint;
      tokens: Array<{
        tokenId: bigint;
        leftReserve: bigint;
        rightReserve: bigint;
        collateral: bigint;
        ondelta: bigint;
      }>;
    }>;
    expect(settledAccounts).to.have.length(1);
    expect(settledAccounts[0]!.left).to.equal(left.entityId);
    expect(settledAccounts[0]!.right).to.equal(right.entityId);
    expect(settledAccounts[0]!.nonce).to.equal(settlementNonce);
    const tokens = settledAccounts[0]!.tokens;
    expect(tokens.map((t) => t.tokenId)).to.deep.equal([tokenId]);
    expect(tokens[0]!.tokenId).to.equal(tokenId);
    expect(tokens[0]!.leftReserve).to.equal(875n);
    expect(tokens[0]!.rightReserve).to.equal(125n);
    expect(tokens[0]!.collateral).to.equal(0n);
    expect(decodeInt512(tokens[0]!.ondelta)).to.equal(0n);
    const account = await depository._accounts(acctKey);
    expect(account.nonce).to.equal(settlementNonce);
    expect(await depository._reserves(left.entityId, tokenId)).to.equal(875n);
    expect(await depository._reserves(right.entityId, tokenId)).to.equal(125n);
    const replay = await signDepositoryBatch(depository, left.entityId, left.privateKey, batch);
    await expect(
      depository.connect(left.signer).processBatch(replay.entityId, replay.encodedBatch, replay.hankoData, replay.nonce),
    ).to.be.revertedWithCustomError(depository, 'E2');
    expect((await depository._accounts(acctKey)).nonce).to.equal(settlementNonce);
    expect(await depository.entityNonces(left.entityId)).to.equal(1n);
  });
  it('rejects duplicate forgiveness slot references before one settlement can retire the debt twice', async function () {
    const { depository, user0, user1 } = await loadFixture(deployFixture);
    const [left, right] = orderedActors(lazyActor(user0, 0), lazyActor(user1, 1));
    const tokenId = 1n;
    const acctKey = await accountKeyFor(depository, left.entityId, right.entityId);
    const forgiveDebts = [
      { leftIsDebtor: true, tokenId, debtIndex: 0n, createdSeq: 1n },
      { leftIsDebtor: true, tokenId, debtIndex: 0n, createdSeq: 1n },
    ];
    const settlementHash = await cooperativeUpdateHash(
      depository,
      acctKey,
      1n,
      [],
      forgiveDebts,
    );
    const batch = emptyBatch({
      settlements: [{
        leftEntity: left.entityId,
        rightEntity: right.entityId,
        diffs: [],
        forgiveDebts,
        sig: signEntityHash(right.entityId, settlementHash, right.privateKey),
        nonce: 1n,
      }],
    });
    const signed = await signDepositoryBatch(depository, left.entityId, left.privateKey, batch);
    await expect(
      depository.connect(left.signer).processBatch(signed.entityId, signed.encodedBatch, signed.hankoData, signed.nonce),
    ).to.be.revertedWithCustomError(depository, 'E2');
    expect(await depository.entityNonces(left.entityId)).to.equal(0n);
    expect((await depository._accounts(acctKey)).nonce).to.equal(0n);
  });
});
