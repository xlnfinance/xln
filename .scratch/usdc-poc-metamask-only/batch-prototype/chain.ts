import { strict as assert } from 'node:assert';
import { TypedDataEncoder, getBytes, isError, keccak256, parseEther } from 'ethers';
import { buildExternalTokenToReserveBatch } from '../../../core/jurisdiction/adapter/events/contract-codec';
import type { JAdapter, JTokenInfo } from '../../../core/jurisdiction/adapter';
import { computeBatchHankoHash, decodeJBatch, encodeJBatch } from '../../../core/jurisdiction/machine/batch';
import { verifyHankoForHash } from '../../../core/hanko/signing';
import { compactHankoForChain } from '../../../core/hanko/short';
import { Depository__factory, ERC20Mock__factory } from '../../../jurisdictions/typechain-types';
import { entityOf, makeVector, wrapHanko } from '../signature-prototype/vectors';

export const depositAmount = 1_000_000n;
export const chainId = 31337;
export const entityNonce = 1n;

async function reviewDepository(adapter: JAdapter) {
  const artifact = await Bun.file(new URL(
    '../../../jurisdictions/artifacts/contracts/Depository.sol/Depository.json', import.meta.url,
  )).json() as { bytecode: string; deployedBytecode: string; buildInfoId: string };
  assert.equal(artifact.bytecode, Depository__factory.bytecode, 'Depository TypeChain artifact drift');
  const code = await adapter.provider.getCode(adapter.addresses.depository);
  const deployedRuntimeBytes = getBytes(code).length;
  // Solidity writes fixed-width values into the artifact's link and immutable slots.
  assert.equal(deployedRuntimeBytes, (artifact.deployedBytecode.length - 2) / 2);
  assert(deployedRuntimeBytes > 0 && deployedRuntimeBytes <= 24_576);
  return { buildInfoId: artifact.buildInfoId, deployedRuntimeBytes, deployedRuntimeHash: keccak256(code) };
}

export async function provision(adapter: JAdapter, payer: string) {
  const { depository, signer } = adapter;
  const depositoryAddress = adapter.addresses.depository;
  assert.equal(await depository.entityProvider(), await adapter.entityProvider.getAddress());
  const review = await reviewDepository(adapter);
  const usdc = (await adapter.getTokenRegistry()).find(row => row.symbol === 'USDC' && row.decimals === 6);
  assert(usdc && usdc.tokenType === 0, 'The fixture requires registered six-decimal USDC');
  const token = ERC20Mock__factory.connect(usdc.address, signer);
  assert.equal((await (await token.transfer(payer, depositAmount)).wait())?.status, 1);
  assert.equal((await (await signer.sendTransaction({ to: payer, value: parseEther('0.1') })).wait())?.status, 1);
  assert.equal(await token.balanceOf(payer), depositAmount);
  const domain = { name: 'XLN', version: '1', chainId: adapter.chainId, verifyingContract: depositoryAddress };
  assert.equal(await depository.DOMAIN_SEPARATOR(), TypedDataEncoder.hashDomain(domain));
  return { depository, depositoryAddress, domain, review, token, usdc };
}

export function encodeDeposit(entityId: string, usdc: JTokenInfo, amount: bigint) {
  return encodeJBatch(entityId, buildExternalTokenToReserveBatch({
    entityId,
    tokenAddress: usdc.address,
    tokenType: usdc.tokenType,
    externalTokenId: usdc.externalTokenId,
    internalTokenId: usdc.tokenId,
    amount,
  }));
}

export function buildE2R(config: Awaited<ReturnType<typeof provision>>, payer: string, weight: 1n | 2n) {
  const entity = entityOf(payer, weight);
  const encoded = encodeDeposit(entity, config.usdc, depositAmount);
  const decoded = decodeJBatch(encoded);
  assert.equal(decoded.entityId, entity);
  const [deposit] = decoded.batch.externalTokenToReserve;
  assert(deposit && decoded.batch.externalTokenToReserve.length === 1);
  assert.equal(deposit.entity, entity);
  assert.equal(deposit.contractAddress, config.usdc.address);
  assert.equal(BigInt(deposit.internalTokenId), BigInt(config.usdc.tokenId));
  assert.equal(deposit.amount, depositAmount);
  const vector = makeVector(`e2r-${weight}`, `Sign deposit for ${weight}/${weight} Entity`, 'DepositoryBatch', config.domain,
    [{ name: 'entityId', type: 'bytes32' }, { name: 'nonce', type: 'uint256' }, { name: 'encodedBatchHash', type: 'bytes32' }],
    { entityId: entity, nonce: entityNonce.toString(), encodedBatchHash: keccak256(encoded) });
  const digest = computeBatchHankoHash(BigInt(config.domain.chainId), config.depositoryAddress, encoded, entityNonce);
  assert.equal(digest, vector.digest, 'The MetaMask EIP-712 payload must match the canonical batch digest');
  return { entity, encoded, weight, digest, vector };
}

export async function verifyDepositSignature(scenario: ReturnType<typeof buildE2R>, signature: string) {
  const { entity, weight, digest } = scenario;
  const full = wrapHanko(entity, signature, weight);
  assert.equal((await verifyHankoForHash(full, digest, entity)).valid, true);
  const proof = compactHankoForChain(full, digest);
  assert.equal(getBytes(proof).length === 65, weight === 1n);
  return proof;
}

export function requireRevert(call: Promise<unknown>, code: string) {
  return assert.rejects(call, error => isError(error, 'CALL_EXCEPTION') && error.revert?.name === code);
}
