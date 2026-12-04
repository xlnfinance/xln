import { expect } from 'chai';
import hre from 'hardhat';
import {
  buildSingleSignerHanko,
  computeDepositoryBatchHash,
  deployDepositoryStack,
  deployEntityProvider,
  deriveHardhatPrivateKey,
  emptyBatch,
  encodeBatch,
  singleSignerLazyEntityId,
} from '../helpers/hanko.ts';

const { ethers, networkHelpers } = await hre.network.getOrCreate('hardhat');
const { time } = networkHelpers;

describe('Depository secret reveal liveness', function () {
  it('treats an exact repeated reveal as idempotent and preserves first-seen timestamp', async function () {
    const [admin, signer] = await ethers.getSigners();
    const entityProvider = await deployEntityProvider(admin.address);
    const { depository, deltaTransformer } = await deployDepositoryStack(await entityProvider.getAddress());
    const entityId = singleSignerLazyEntityId(signer.address);
    const transformer = await deltaTransformer.getAddress();

    const secret = ethers.encodeBytes32String('idempotent-secret');
    const hash = ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(['bytes32'], [secret]),
    );
    const submit = async () => {
      const encodedBatch = encodeBatch(emptyBatch({ revealSecrets: [{ transformer, secret }] }));
      const nonce = (await depository.entityNonces(entityId)) + 1n;
      const digest = await computeDepositoryBatchHash(depository, entityId, encodedBatch, nonce);
      const hanko = buildSingleSignerHanko(entityId, digest, deriveHardhatPrivateKey(1));
      return depository.connect(signer).processBatch(entityId, encodedBatch, hanko, nonce);
    };

    await expect(submit())
      .to.emit(depository, 'SecretRevealed')
      .withArgs(hash, entityId, secret);
    const firstTimestamp = await depository.secretReveals(hash);
    expect(firstTimestamp).to.be.gt(0n);

    await time.increase(30);
    await expect(submit()).to.not.revert(ethers);
    expect(await depository.secretReveals(hash)).to.equal(firstTimestamp);
  });
});
