/**
 * External token listing through the Foundation lane.
 *
 * Depository.registerExternalToken is callable only by the EntityRegistry. A
 * token is listed by EntityRegistry.foundationRegisterExternalToken under a
 * Hanko from the Foundation entity (bytes32(1)) over
 * computeFoundationActionHash(FOUNDATION_REGISTER_TOKEN, keccak256(abi.encode(
 * depository, tokenType, contractAddress, externalTokenId)), actionNonce) with
 * actionNonce = entityActionNonces(bytes32(1)) + 1. At genesis the Foundation
 * board is the 1-of-1 foundationRecipient EOA.
 */

import { ethers } from 'ethers';

import type { EntityRegistry } from '../../../../jurisdictions/typechain-types/index.ts';
import { buildSingleSignerHanko } from '../../../hanko/batch';
import { gasLimitWithinCap, isTronChainId, transactionGasCap } from '../chain-ids';

const FOUNDATION_ENTITY_ID = ethers.zeroPadValue(ethers.toBeHex(1), 32) as `0x${string}`;

type FoundationTokenListing = Readonly<{
  depository: string;
  tokenType: number;
  contractAddress: string;
  externalTokenId: bigint;
}>;

const foundationTokenListingArgumentsHash = (listing: FoundationTokenListing): string =>
  ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
    ['address', 'uint8', 'address', 'uint256'],
    [listing.depository, listing.tokenType, listing.contractAddress, listing.externalTokenId],
  ));

/** Build (hankoData, actionNonce) for foundationRegisterExternalToken from the Foundation signer key. */
const buildFoundationTokenListingAuthorization = async (
  entityRegistry: Pick<EntityRegistry, 'entityActionNonces' | 'computeFoundationActionHash' | 'FOUNDATION_REGISTER_TOKEN'>,
  listing: FoundationTokenListing,
  foundationSignerPrivateKey: string | Uint8Array,
): Promise<{ hankoData: string; actionNonce: bigint }> => {
  const actionNonce = (await entityRegistry.entityActionNonces(FOUNDATION_ENTITY_ID)) + 1n;
  const actionHash = await entityRegistry.computeFoundationActionHash(
    await entityRegistry.FOUNDATION_REGISTER_TOKEN(),
    foundationTokenListingArgumentsHash(listing),
    actionNonce,
  );
  return {
    hankoData: buildSingleSignerHanko(FOUNDATION_ENTITY_ID, actionHash, foundationSignerPrivateKey),
    actionNonce,
  };
};

/** Submit the Foundation-authorized listing and wait for its receipt. */
export const foundationRegisterExternalToken = async (
  entityRegistry: EntityRegistry,
  listing: FoundationTokenListing,
  foundationSignerPrivateKey: string | Uint8Array,
): Promise<ethers.TransactionReceipt> => {
  const authorization = await buildFoundationTokenListingAuthorization(
    entityRegistry,
    listing,
    foundationSignerPrivateKey,
  );
  const provider = entityRegistry.runner?.provider;
  if (!provider) throw new Error('FOUNDATION_TOKEN_LISTING_PROVIDER_MISSING');
  const [network, block] = await Promise.all([provider.getNetwork(), provider.getBlock('latest')]);
  const chainId = Number(network.chainId);
  if (isTronChainId(chainId)) throw new Error(`FOUNDATION_TOKEN_LISTING_TRON_RPC_UNSUPPORTED:${chainId}`);
  if (!block) throw new Error('FOUNDATION_TOKEN_LISTING_LATEST_BLOCK_UNAVAILABLE');
  const args = [
    listing.depository,
    listing.tokenType,
    listing.contractAddress,
    listing.externalTokenId,
    authorization.hankoData,
    authorization.actionNonce,
  ] as const;
  // The caller supplies the signer, so the gas limit is bounded here (gasLimitWithinCap).
  const tx = await entityRegistry.foundationRegisterExternalToken(...args, {
    gasLimit: gasLimitWithinCap({
      estimate: await entityRegistry.foundationRegisterExternalToken.estimateGas(...args),
      cap: transactionGasCap(chainId, block.gasLimit),
    }),
  });
  const receipt = await tx.wait();
  if (!receipt || receipt.status !== 1) {
    throw new Error(`FOUNDATION_TOKEN_LISTING_RECEIPT_INVALID:${listing.contractAddress}`);
  }
  return receipt;
};
