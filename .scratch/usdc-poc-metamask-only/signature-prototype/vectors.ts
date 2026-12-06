// Local compatibility vectors. Names and fields here do not define the XLN wire protocol.
import { strict as assert } from 'node:assert';
import { getBytes, isError, keccak256, Signature, TypedDataEncoder, Wallet } from 'ethers';
import { generateLazyEntityId } from '../../../core/entity/factory';
import { encodeHankoEnvelope, packHankoSignatures } from '../../../core/hanko/codec';
import { resolveHankoBoardDelays } from '../../../core/hanko/claims';
import { verifyHankoForHash } from '../../../core/hanko/signing';
import type { JAdapter } from '../../../core/jurisdiction/adapter';
import { computeBatchHankoHash, createEmptyBatch, encodeJBatch } from '../../../core/jurisdiction/machine/batch';

export const entityOf = (address: string, weight = 1n) =>
  generateLazyEntityId([{ name: address.toLowerCase(), weight }], weight).toLowerCase() as `0x${string}`;

export const wrapHanko = (entityId: `0x${string}`, signature: string, weight = 1n) => encodeHankoEnvelope({
  placeholders: [], memberSignatures: [], packedSignatures: packHankoSignatures([getBytes(Signature.from(signature).serialized)]),
  claims: [{ entityId, entityIndexes: [0n], weights: [weight], threshold: weight, ...resolveHankoBoardDelays() }],
});

export const domainFor = (chainId: number, verifyingContract: string) => ({
  name: 'XLN local signature prototype', version: '1', chainId, verifyingContract,
});

export const makeVector = (
  id: string, label: string, primaryType: string, domain: ReturnType<typeof domainFor>,
  fields: Array<{ name: string; type: string }>, message: Record<string, string | number>,
) => {
  const types = { [primaryType]: fields };
  return { id, label, domain, types, message, payload: TypedDataEncoder.getPayload(domain, types, message),
    digest: TypedDataEncoder.hash(domain, types, message) };
};

export async function checkTypedBindings(
  vector: ReturnType<typeof makeVector>, entity: `0x${string}`, hanko: string,
  payloadEdits: Record<string, string | number>, entityField = 'entity',
) {
  assert.equal((await verifyHankoForHash(hanko, vector.digest, entity)).valid, true);
  const otherEntity = entityOf(Wallet.createRandom().address);
  const { domain, types, message } = vector;
  assert.equal(message[entityField], entity);
  const hashWith = (edit: Record<string, string | number>) => TypedDataEncoder.hash(domain, types, { ...message, ...edit });
  const otherContract = Wallet.createRandom().address;
  const mutated = {
    chain: TypedDataEncoder.hash({ ...domain, chainId: domain.chainId + 1 }, types, message),
    contract: TypedDataEncoder.hash({ ...domain, verifyingContract: otherContract }, types, message),
    [entityField]: hashWith({ [entityField]: otherEntity }),
    ...Object.fromEntries(Object.entries(payloadEdits).map(([field, value]) => [field, hashWith({ [field]: value })])),
  };
  for (const [field, digest] of Object.entries(mutated)) {
    assert.equal((await verifyHankoForHash(hanko, digest, entity)).valid, false, `Accepted altered ${field}`);
  }
  assert.equal((await verifyHankoForHash(hanko, vector.digest, otherEntity)).valid, false);
  return [...Object.keys(mutated), 'expected signer board'];
}

export function batchCase(adapter: JAdapter, chainId: number, signer: string) {
  const entity = entityOf(signer);
  const control = Wallet.createRandom();
  const controlEntity = entityOf(control.address);
  const receiver = entityOf(Wallet.createRandom().address);
  const batch = createEmptyBatch();
  batch.reserveToReserve.push({ receivingEntity: receiver, tokenId: 1, amount: 300n });
  const encoded = encodeJBatch(entity, batch);
  const controlEncoded = encodeJBatch(controlEntity, batch);
  const nonce = 1n;
  const domain = domainFor(chainId, adapter.addresses.depository);
  const canonicalDigest = computeBatchHankoHash(BigInt(chainId), domain.verifyingContract, encoded, nonce);
  const vector = makeVector('batch', 'Sign batch Hanko', 'BatchHanko', domain, [
    { name: 'entity', type: 'bytes32' }, { name: 'batchHash', type: 'bytes32' }, { name: 'nonce', type: 'uint256' },
  ], { entity, batchHash: keccak256(encoded), nonce: nonce.toString() });
  assert.notEqual(vector.digest, canonicalDigest);
  return { vector, encoded, controlEncoded, entity, control, controlEntity, receiver, nonce, canonicalDigest };
}

export async function checkBatch(adapter: JAdapter, scenario: ReturnType<typeof batchCase>, signature: string) {
  const { vector, encoded, controlEncoded, entity, control, controlEntity, receiver, nonce, canonicalDigest } = scenario;
  const hanko = wrapHanko(entity, signature);
  const controlDigest = computeBatchHankoHash(BigInt(vector.domain.chainId), vector.domain.verifyingContract, controlEncoded, nonce);
  const controlHanko = wrapHanko(controlEntity, control.signingKey.sign(controlDigest).serialized);
  const rejectedTypedMutations = await checkTypedBindings(vector, entity, hanko, {
    batchHash: `0x${'ff'.repeat(32)}`, nonce: '2',
  });
  assert.equal((await verifyHankoForHash(hanko, canonicalDigest, entity)).valid, false);
  await adapter.debugFundReserves(entity, 1, 1000n);
  await adapter.debugFundReserves(controlEntity, 1, 1000n);
  await adapter.depository.processBatch.staticCall(controlEncoded, controlHanko, nonce);
  await assert.rejects(adapter.depository.processBatch.staticCall(encoded, hanko, nonce),
    error => isError(error, 'CALL_EXCEPTION') && error.revert?.name === 'E4');
  assert.equal(await adapter.depository.entityNonces(entity), 0n);
  const controlReceipt = await adapter.processBatch(controlEncoded, controlHanko, nonce);
  assert.equal(await adapter.depository.entityNonces(controlEntity), nonce);
  assert.equal(await adapter.getReserves(receiver, 1), 300n);
  assert.equal(await adapter.getReserves(entity, 1), 1000n);
  return { walletTypedDigest: vector.digest, canonicalDigest, typedHankoVerifiedInTs: true,
    canonicalTsAcceptedWalletHanko: false, contractRejection: 'E4', walletEntityNonce: '0',
    nativeControlCommittedNonce: nonce.toString(), nativeControlReceipt: controlReceipt.txHash,
    nativeControlReceiverReserve: '300', rejectedTypedMutations };
}
