/**
 * Foundation Hanko helpers for deployment scripts.
 *
 * After "deploy once", no deployer key holds listing power: external tokens are
 * listed through EntityRegistry.foundationRegisterExternalToken under a Hanko
 * from the Foundation entity (id bytes32(1)). At genesis the Foundation board is
 * the 1-of-1 EOA passed to the EntityRegistry constructor (foundationRecipient),
 * so a single raw secp256k1 signature over the action hash authorizes it.
 *
 * Reference: jurisdictions/test/helpers/hanko.ts buildClaimsHanko/buildFoundationAction
 * and EntityRegistry.computeFoundationActionHash / _authorizeFoundation.
 */

const { buildSingleSignerHanko } = require('../../core/hanko/batch.ts');

const foundationEntityId = (ethers) => ethers.zeroPadValue(ethers.toBeHex(1), 32);

const foundationActionDomain = (ethers) =>
  ethers.keccak256(ethers.toUtf8Bytes('XLN_ENTITY_PROVIDER_FOUNDATION_ACTION_V1'));

const foundationRegisterTokenAction = (ethers) =>
  ethers.keccak256(ethers.toUtf8Bytes('REGISTER_EXTERNAL_TOKEN'));

/** keccak256(abi.encodePacked(domain, chainId, entityRegistry, actionType, argumentsHash, actionNonce)). */
const computeFoundationActionHash = (ethers, { chainId, entityRegistryAddress, actionType, argumentsHash, actionNonce }) =>
  ethers.keccak256(ethers.solidityPacked(
    ['bytes32', 'uint256', 'address', 'bytes32', 'bytes32', 'uint256'],
    [foundationActionDomain(ethers), BigInt(chainId), entityRegistryAddress, actionType, argumentsHash, BigInt(actionNonce)],
  ));

/** keccak256(abi.encode(depository, tokenType, contractAddress, externalTokenId)). */
const tokenListingArgumentsHash = (ethers, { depository, tokenType, contractAddress, externalTokenId }) =>
  ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
    ['address', 'uint8', 'address', 'uint256'],
    [depository, tokenType, contractAddress, BigInt(externalTokenId)],
  ));

/**
 * Build the (hankoData, actionNonce) pair for
 * EntityRegistry.foundationRegisterExternalToken(depository, tokenType, contractAddress, externalTokenId, hankoData, actionNonce).
 * `foundationNonce` is the current entityActionNonces(bytes32(1)); the action uses nonce + 1.
 */
const buildFoundationTokenListing = (ethers, {
  chainId,
  entityRegistryAddress,
  foundationNonce,
  depository,
  tokenType,
  contractAddress,
  externalTokenId,
  privateKey,
}) => {
  const actionNonce = BigInt(foundationNonce) + 1n;
  const argumentsHash = tokenListingArgumentsHash(ethers, { depository, tokenType, contractAddress, externalTokenId });
  const actionHash = computeFoundationActionHash(ethers, {
    chainId,
    entityRegistryAddress,
    actionType: foundationRegisterTokenAction(ethers),
    argumentsHash,
    actionNonce,
  });
  return {
    actionNonce,
    argumentsHash,
    actionHash,
    // Numbered Foundation authority uses the same complete envelope as Runtime;
    // a copied deployment ABI silently omitted memberSignatures and reverted on TVM.
    hankoData: buildSingleSignerHanko(
      foundationEntityId(ethers), actionHash, privateKey.startsWith('0x') ? privateKey : `0x${privateKey}`,
    ),
  };
};

const FOUNDATION_BOARD_ABI = ['tuple(uint16,bytes32[],uint16[],uint32,uint32,uint32)'];

const encodeSingleSignerFoundationBoard = (ethers, recipientAddress) =>
  ethers.AbiCoder.defaultAbiCoder().encode(FOUNDATION_BOARD_ABI, [[
    1,
    [ethers.zeroPadValue(ethers.getAddress(recipientAddress), 32)],
    [1],
    0,
    0,
    0,
  ]]);

const resolveInitialFoundationBoard = (ethers, fallbackRecipient) => {
  const raw = String(process.env.XLN_FOUNDATION_BOARD_JSON || '').trim();
  if (!raw) return encodeSingleSignerFoundationBoard(ethers, fallbackRecipient);
  const parsed = JSON.parse(raw);
  return ethers.AbiCoder.defaultAbiCoder().encode(FOUNDATION_BOARD_ABI, [[
    Number(parsed.votingThreshold),
    parsed.entityIds.map((id) => ethers.zeroPadValue(id, 32)),
    parsed.votingPowers.map((power) => Number(power)),
    Number(parsed.boardChangeDelay || 0),
    Number(parsed.controlChangeDelay || 0),
    Number(parsed.dividendChangeDelay || 0),
  ]]);
};

module.exports = {
  foundationEntityId,
  foundationActionDomain,
  foundationRegisterTokenAction,
  computeFoundationActionHash,
  tokenListingArgumentsHash,
  buildFoundationTokenListing,
  encodeSingleSignerFoundationBoard,
  resolveInitialFoundationBoard,
};
