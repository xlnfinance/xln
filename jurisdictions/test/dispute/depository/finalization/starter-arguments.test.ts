import { expect } from 'chai';
import { type Depository } from '../../../../typechain-types/index.js';
import { emptyBatch } from '../../../helpers/hanko.ts';
import {
  ethers,
  loadFixture,
  abi,
  TEST_WATCH_SEED,
  type TestActor,
  nextNonceEpoch,
  lazyActor,
  orderedActors,
  signDepositoryBatch,
  signEntityHash,
  accountKeyFor,
  advancePastDisputeTimeout,
  disputeProofHash,
  proofBodyHash,
  proofBody,
  encodeClauseEvaluatorArguments,
} from '../proofs.ts';
import { deployFixture } from '../fixture.ts';

describe('Depository', () => {
  it('binds starter initial and counter dispute arguments independently', async function () {
    const starterInitialArguments = abi.encode(['bytes[]'], [[encodeClauseEvaluatorArguments([{ give: 1n, want: 1n }])]]);
    const starterCounterArguments = abi.encode(['bytes[]'], [[encodeClauseEvaluatorArguments([{ give: 2n, want: 2n }])]]);
    const wrongInitialArguments = abi.encode(['bytes[]'], [[encodeClauseEvaluatorArguments([{ give: 3n, want: 3n }])]]);
    const wrongCounterArguments = abi.encode(['bytes[]'], [[encodeClauseEvaluatorArguments([{ give: 4n, want: 4n }])]]);

    // The body the dispute started with always takes the initial arguments, so
    // only another body can show the counter commitment at work.
    const counterProofbody = proofBody([0n], [1n]);

    async function setupStartedDispute() {
      const { depository, user0, user1 } = await loadFixture(deployFixture);
      const [left, right] = orderedActors(lazyActor(user0, 0), lazyActor(user1, 1));
      const initialNonce = 1n;
      const initialProofbody = proofBody([], []);
      const initialProofbodyHash = proofBodyHash(initialProofbody);
      const starterCounterProofbodyHash = proofBodyHash(counterProofbody);
      const acctKey = await accountKeyFor(depository, left.entityId, right.entityId);
      const startHash = await disputeProofHash(depository, acctKey, initialNonce, initialProofbodyHash);
      const startSig = signEntityHash(right.entityId, startHash, right.privateKey);
      const startBatch = emptyBatch({
        disputeStarts: [
          {
            counterentity: right.entityId,
            nonce: initialNonce,
            proofbodyHash: initialProofbodyHash,
            initialProofbody,
            watchSeed: TEST_WATCH_SEED,
            sig: startSig,
            starterInitialArguments,
            starterCounterArguments,
            starterCounterProofbodyHash,
          },
        ],
      });
      const start = await signDepositoryBatch(depository, left.entityId, left.privateKey, startBatch);
      await depository.connect(left.signer).processBatch(start.entityId, start.encodedBatch, start.hankoData, start.nonce);
      return { depository, left, right, acctKey, initialNonce, initialProofbody, initialProofbodyHash };
    }

    async function signFinalBatch(depository: Depository, entity: TestActor, finalization: Record<string, unknown>) {
      return signDepositoryBatch(
        depository,
        entity.entityId,
        entity.privateKey,
        emptyBatch({ disputeFinalizations: [finalization] }),
      );
    }

    {
      const { depository, left, right, initialNonce, initialProofbody, initialProofbodyHash } =
        await setupStartedDispute();
      await advancePastDisputeTimeout(depository, left.entityId, right.entityId);
      const finalization = {
        counterentity: right.entityId,
        initialNonce,
        finalNonce: initialNonce,
        initialProofbodyHash,
        finalProofbody: initialProofbody,
        starterArguments: starterInitialArguments,
        otherArguments: '0x',
        sig: '0x',
        startedByLeft: true,
        cooperative: false,
      };
      const final = await signFinalBatch(depository, left, finalization);
      await depository.connect(left.signer).processBatch(final.entityId, final.encodedBatch, final.hankoData, final.nonce);
      expect(
        (await depository._accounts(await accountKeyFor(depository, left.entityId, right.entityId))).disputeHash,
      ).to.equal(ethers.ZeroHash);
    }

    {
      const { depository, left, right, initialNonce, initialProofbody, initialProofbodyHash } =
        await setupStartedDispute();
      await advancePastDisputeTimeout(depository, left.entityId, right.entityId);
      const finalization = {
        counterentity: right.entityId,
        initialNonce,
        finalNonce: initialNonce,
        initialProofbodyHash,
        finalProofbody: initialProofbody,
        starterArguments: starterCounterArguments,
        otherArguments: '0x',
        sig: '0x',
        startedByLeft: true,
        cooperative: false,
      };
      const final = await signFinalBatch(depository, left, finalization);
      await expect(
        depository.connect(left.signer).processBatch(final.entityId, final.encodedBatch, final.hankoData, final.nonce),
      ).to.be.revertedWithCustomError(depository, 'E9');
    }

    {
      const { depository, left, right, initialNonce, initialProofbody, initialProofbodyHash } =
        await setupStartedDispute();
      await advancePastDisputeTimeout(depository, left.entityId, right.entityId);
      const finalization = {
        counterentity: right.entityId,
        initialNonce,
        finalNonce: initialNonce,
        initialProofbodyHash,
        finalProofbody: initialProofbody,
        starterArguments: wrongInitialArguments,
        otherArguments: '0x',
        sig: '0x',
        startedByLeft: true,
        cooperative: false,
      };
      const final = await signFinalBatch(depository, left, finalization);
      await expect(
        depository.connect(left.signer).processBatch(final.entityId, final.encodedBatch, final.hankoData, final.nonce),
      ).to.be.revertedWithCustomError(depository, 'E9');
    }

    {
      const { depository, left, right, initialNonce, initialProofbody, initialProofbodyHash } =
        await setupStartedDispute();
      await advancePastDisputeTimeout(depository, left.entityId, right.entityId);
      const finalization = {
        counterentity: right.entityId,
        initialNonce,
        finalNonce: initialNonce,
        initialProofbodyHash,
        finalProofbody: initialProofbody,
        starterArguments: starterInitialArguments,
        otherArguments: '0x',
        sig: '0x',
        startedByLeft: false,
        cooperative: false,
      };
      const final = await signFinalBatch(depository, left, finalization);
      await expect(
        depository.connect(left.signer).processBatch(final.entityId, final.encodedBatch, final.hankoData, final.nonce),
      ).to.be.revertedWithCustomError(depository, 'E9');
    }

    {
      const { depository, left, right, initialNonce, initialProofbodyHash } = await setupStartedDispute();
      const finalNonce = 2n;
      const finalProofbody = counterProofbody;
      const finalProofbodyHash = proofBodyHash(finalProofbody);
      const finalHash = await disputeProofHash(
        depository,
        await accountKeyFor(depository, left.entityId, right.entityId),
        finalNonce,
        finalProofbodyHash,
      );
      const finalization = {
        counterentity: left.entityId,
        initialNonce,
        finalNonce,
        initialProofbodyHash,
        finalProofbody,
        starterArguments: starterCounterArguments,
        otherArguments: '0x',
        sig: signEntityHash(left.entityId, finalHash, left.privateKey),
        startedByLeft: true,
        cooperative: false,
      };
      const final = await signFinalBatch(depository, right, finalization);
      await depository.connect(right.signer).processBatch(final.entityId, final.encodedBatch, final.hankoData, final.nonce);
      expect(
        (await depository._accounts(await accountKeyFor(depository, left.entityId, right.entityId))).nonce,
      ).to.equal(nextNonceEpoch(finalNonce));
    }

    {
      const { depository, left, right, initialNonce, initialProofbodyHash } = await setupStartedDispute();
      const finalNonce = 2n;
      const finalProofbody = counterProofbody;
      const finalProofbodyHash = proofBodyHash(finalProofbody);
      const finalHash = await disputeProofHash(
        depository,
        await accountKeyFor(depository, left.entityId, right.entityId),
        finalNonce,
        finalProofbodyHash,
      );
      const finalization = {
        counterentity: left.entityId,
        initialNonce,
        finalNonce,
        initialProofbodyHash,
        finalProofbody,
        starterArguments: wrongCounterArguments,
        otherArguments: '0x',
        sig: signEntityHash(left.entityId, finalHash, left.privateKey),
        startedByLeft: true,
        cooperative: false,
      };
      const final = await signFinalBatch(depository, right, finalization);
      await expect(
        depository.connect(right.signer).processBatch(final.entityId, final.encodedBatch, final.hankoData, final.nonce),
      ).to.be.revertedWithCustomError(depository, 'E9');
    }
  });
});
