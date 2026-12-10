/**
 * Deploy full XLN contract stack
 * Usage: bunx hardhat run scripts/deploy-stack.cjs --network localhost
 */

const { mkdirSync, writeFileSync } = require('node:fs');
const { dirname } = require('node:path');
const { COURT_ARTIFACT, courtFactory } = require('./deployment/prepare-court-deployment.cjs');
const {
  buildFoundationTokenListing,
  foundationEntityId,
  parseFoundationBoardSpec,
  preflightFoundationListingAuth,
  resolveInitialFoundationBoard,
} = require('./foundation-hanko.cjs');

const DEFAULT_HARDHAT_MNEMONIC = 'test test test test test test test test test test test junk';

/**
 * The Foundation single signer at genesis is foundationRecipient. Listing the
 * stablecoin needs its raw key (DEPLOYER_PRIVATE_KEY, or the well-known
 * Hardhat/Anvil account #0 on local nodes that unlock it).
 */
const resolveFoundationSignerKey = (ethers, deployerAddress) => {
  const configured = String(process.env.DEPLOYER_PRIVATE_KEY || '').trim();
  const candidates = [];
  if (configured) candidates.push(configured.startsWith('0x') ? configured : `0x${configured}`);
  candidates.push(ethers.HDNodeWallet.fromPhrase(DEFAULT_HARDHAT_MNEMONIC, undefined, "m/44'/60'/0'/0/0").privateKey);
  for (const key of candidates) {
    if (new ethers.Wallet(key).address.toLowerCase() === deployerAddress.toLowerCase()) return key;
  }
  throw new Error(`FOUNDATION_SIGNER_KEY_UNAVAILABLE:${deployerAddress}`);
};

const deploymentEvidence = async (contract, address, label) => {
  const transaction = contract.deploymentTransaction();
  if (!transaction) throw new Error(`${label}_DEPLOYMENT_TRANSACTION_MISSING`);
  const receipt = await transaction.wait();
  if (!receipt || receipt.status !== 1 || !Number.isSafeInteger(receipt.blockNumber)) {
    throw new Error(`${label}_DEPLOYMENT_RECEIPT_INVALID`);
  }
  return {
    address,
    deploymentBlock: receipt.blockNumber,
    transactionHash: transaction.hash,
  };
};

const registerFoundationToken = async (ethers, entityRegistry, depository, token, privateKey, board, fees) => {
  const listing = buildFoundationTokenListing(ethers, {
    chainId: (await entityRegistry.runner.provider.getNetwork()).chainId,
    entityRegistryAddress: await entityRegistry.getAddress(),
    foundationNonce: await entityRegistry.entityActionNonces(foundationEntityId(ethers)),
    depository,
    tokenType: 0,
    contractAddress: token,
    externalTokenId: 0,
    privateKey,
    board,
  });
  const actionHash = await entityRegistry.computeFoundationActionHash(
    await entityRegistry.FOUNDATION_REGISTER_TOKEN(),
    listing.argumentsHash,
    listing.actionNonce,
  );
  if (actionHash.toLowerCase() !== listing.actionHash.toLowerCase()) {
    throw new Error(`FOUNDATION_ACTION_HASH_MISMATCH:${actionHash}:${listing.actionHash}`);
  }
  const registration = await entityRegistry.foundationRegisterExternalToken(
    depository,
    0,
    token,
    0,
    listing.hankoData,
    listing.actionNonce,
    fees,
  );
  const receipt = await registration.wait();
  if (!receipt || receipt.status !== 1) throw new Error('FOUNDATION_TOKEN_REGISTRATION_RECEIPT_INVALID');
  return { transactionHash: registration.hash, blockNumber: receipt.blockNumber };
};

const checkTokenDecimals = async (ethers, address, expected, label) => {
  if (await ethers.provider.getCode(address) === '0x') throw new Error(`${label}_CODE_MISSING`);
  const token = new ethers.Contract(address, ['function decimals() view returns (uint8)'], ethers.provider);
  const decimals = Number(await token.decimals());
  if (decimals !== expected) throw new Error(`${label}_DECIMALS_MISMATCH:expected=${expected}:actual=${decimals}`);
  return decimals;
};

const preflightTokens = async (ethers, chainId) => {
  const stablecoin = String(process.env.XLN_STABLECOIN_ADDRESS || '').trim();
  const stablecoinAddress = stablecoin ? ethers.getAddress(stablecoin) : '';
  if (!stablecoinAddress && (chainId === 1n || process.env.XLN_DEPLOY_TEST_STABLECOIN !== '1')) {
    throw new Error('XLN_STABLECOIN_ADDRESS_REQUIRED');
  }
  if (stablecoinAddress) await checkTokenDecimals(ethers, stablecoinAddress, 6, 'STABLECOIN');
  const wrapped = String(process.env.XLN_WRAPPED_NATIVE_ADDRESS || '').trim();
  const wrappedNative = wrapped ? ethers.getAddress(wrapped) : '';
  if (wrappedNative) {
    if (wrappedNative === stablecoinAddress) throw new Error('WRAPPED_NATIVE_DUPLICATES_USDT');
    await checkTokenDecimals(ethers, wrappedNative, 18, 'WRAPPED_NATIVE');
  }
  return { stablecoinAddress, wrappedNative };
};

async function main() {
  const { artifacts, network: networkManager } = await import('hardhat');
  const connection = await networkManager.create();
  const { ethers } = connection;
  console.log('🚀 Deploying XLN Contract Stack...\n');
  const network = await ethers.provider.getNetwork();
  const [deployer] = await ethers.getSigners();
  const foundationRecipient = ethers.getAddress(process.env.XLN_FOUNDATION_ADDRESS || deployer.address);
  if (foundationRecipient === ethers.ZeroAddress) throw new Error('FOUNDATION_RECIPIENT_ZERO');
  // bindShareDepository is sent by this deployer and requires the genesis recipient as msg.sender.
  if (foundationRecipient !== ethers.getAddress(deployer.address)) {
    throw new Error(`FOUNDATION_BINDING_SIGNER_MISMATCH:foundation=${foundationRecipient}:deployer=${deployer.address}`);
  }
  const { stablecoinAddress: configuredStablecoin, wrappedNative } = await preflightTokens(ethers, network.chainId);
  const initialBoardSpec = parseFoundationBoardSpec(ethers, foundationRecipient);
  const hasExternalFoundationAuth =
    Boolean(String(process.env.XLN_FOUNDATION_SIGNER_KEYS || '').trim()) ||
    Boolean(String(process.env.XLN_FOUNDATION_TOKEN_LISTING_HANKO_JSON || '').trim());
  const foundationSignerKey = (!initialBoardSpec.isCustom && !hasExternalFoundationAuth)
    ? resolveFoundationSignerKey(ethers, deployer.address)
    : undefined;
  const initialFoundationBoard = resolveInitialFoundationBoard(ethers, foundationRecipient, initialBoardSpec);
  // A presigned listing for a faucet token is scoped to its CREATE address.
  // Eight stack CREATEs and bindShareDepository precede that token.
  let listingToken = configuredStablecoin;
  if (!listingToken && process.env.XLN_FOUNDATION_TOKEN_LISTING_HANKO_JSON?.trim()) {
    listingToken = ethers.getCreateAddress({ from: deployer.address, nonce: (await deployer.getNonce('pending')) + 9 });
  }
  const listingTokens = wrappedNative ? [listingToken, wrappedNative] : [listingToken];
  preflightFoundationListingAuth(ethers, network.chainId, listingTokens, initialBoardSpec, foundationSignerKey);
  // Hardhat's last-block median can greatly exceed the RPC's current quote.
  // Supply fresh fees before gas estimation, which is capped by signer funds.
  const transactionFees = async () => {
    const { maxFeePerGas, maxPriorityFeePerGas } = await ethers.provider.getFeeData();
    if (maxFeePerGas === null || maxPriorityFeePerGas === null) {
      throw new Error('DEPLOYMENT_EIP1559_FEE_QUOTE_UNAVAILABLE');
    }
    return { maxFeePerGas, maxPriorityFeePerGas };
  };

  // 1. Deploy Account library
  console.log('1️⃣ Deploying Account library...');
  const Account = courtFactory(await artifacts.readArtifact(COURT_ARTIFACT), deployer);
  const account = await Account.deploy(await transactionFees());
  await account.waitForDeployment();
  const accountAddr = await account.getAddress();
  const accountDeployment = await deploymentEvidence(account, accountAddr, 'ACCOUNT');
  console.log(`   Account: ${accountAddr}`);

  // 2. Deploy bounded Hanko verifier and linked EntityRegistry
  console.log('2️⃣ Deploying HankoVerifier + EntityRegistry...');
  const HankoVerifier = await ethers.getContractFactory('HankoVerifier');
  const hankoVerifier = await HankoVerifier.deploy(await transactionFees());
  await hankoVerifier.waitForDeployment();
  const hankoVerifierAddr = await hankoVerifier.getAddress();
  const hankoVerifierDeployment = await deploymentEvidence(hankoVerifier, hankoVerifierAddr, 'HANKO_VERIFIER');
  const EntityRegistry = await ethers.getContractFactory('EntityRegistry', {
    libraries: { HankoVerifier: hankoVerifierAddr },
  });
  const entityRegistry = await EntityRegistry.deploy(
    foundationRecipient,
    initialFoundationBoard,
    await transactionFees(),
  );
  await entityRegistry.waitForDeployment();
  const entityRegistryAddr = await entityRegistry.getAddress();
  const entityRegistryDeployment = await deploymentEvidence(entityRegistry, entityRegistryAddr, 'ENTITY_REGISTRY');
  console.log(`   EntityRegistry: ${entityRegistryAddr}`);
  console.log(`   HankoVerifier: ${hankoVerifierAddr}`);
  console.log(`   Foundation recipient: ${foundationRecipient}`);

  // 3. Deploy the immutable canonical transformer and both code-size libraries.
  console.log('3️⃣ Deploying ClauseEvaluator + Depository libraries...');
  const ClauseEvaluator = await ethers.getContractFactory('ClauseEvaluator');
  const clauseEvaluator = await ClauseEvaluator.deploy(await transactionFees());
  await clauseEvaluator.waitForDeployment();
  const clauseEvaluatorAddr = await clauseEvaluator.getAddress();
  const clauseEvaluatorDeployment = await deploymentEvidence(
    clauseEvaluator,
    clauseEvaluatorAddr,
    'CLAUSE_EVALUATOR',
  );
  const DepositoryBounds = await ethers.getContractFactory('DepositoryBounds');
  const depositoryBounds = await DepositoryBounds.deploy(await transactionFees());
  await depositoryBounds.waitForDeployment();
  const depositoryBoundsAddr = await depositoryBounds.getAddress();
  const depositoryBoundsDeployment = await deploymentEvidence(
    depositoryBounds,
    depositoryBoundsAddr,
    'DEPOSITORY_BOUNDS',
  );
  const HashLadderRegistry = await ethers.getContractFactory('HashLadderRegistry');
  const hashLadderRegistry = await HashLadderRegistry.deploy(await transactionFees());
  await hashLadderRegistry.waitForDeployment();
  const hashLadderRegistryAddr = await hashLadderRegistry.getAddress();
  const hashLadderRegistryDeployment = await deploymentEvidence(
    hashLadderRegistry,
    hashLadderRegistryAddr,
    'HASH_LADDER_REGISTRY',
  );
  const NftCustody = await ethers.getContractFactory('NftCustody');
  const nftCustody = await NftCustody.deploy(await transactionFees());
  await nftCustody.waitForDeployment();
  const nftCustodyAddr = await nftCustody.getAddress();
  const nftCustodyDeployment = await deploymentEvidence(nftCustody, nftCustodyAddr, 'NFT_CUSTODY');

  // 4. Deploy Depository with one immutable transformer and all linked logic.
  console.log('4️⃣ Deploying Depository...');
  const Depository = await ethers.getContractFactory('Depository', {
    libraries: {
      Court: accountAddr,
      DepositoryBounds: depositoryBoundsAddr,
      HashLadderRegistry: hashLadderRegistryAddr,
      NftCustody: nftCustodyAddr,
    },
  });
  const depository = await Depository.deploy(entityRegistryAddr, clauseEvaluatorAddr, await transactionFees());
  await depository.waitForDeployment();
  const depositoryAddr = await depository.getAddress();
  const depositoryDeployment = await deploymentEvidence(depository, depositoryAddr, 'DEPOSITORY');
  console.log(`   Depository: ${depositoryAddr}`);

  console.log(`   ClauseEvaluator: ${clauseEvaluatorAddr}`);

  const bindReceipt = await (await entityRegistry.bindShareDepository(depositoryAddr, await transactionFees())).wait();
  if (!bindReceipt || bindReceipt.status !== 1) {
    throw new Error('SHARE_DEPOSITORY_BINDING_RECEIPT_INVALID');
  }
  if ((await entityRegistry.shareDepository()).toLowerCase() !== depositoryAddr.toLowerCase()) {
    throw new Error('SHARE_DEPOSITORY_BINDING_MISMATCH');
  }

  // 5. Register the canonical external stablecoin as tokenId 1. Public
  // testnets deploy an explicit faucet token when no address is configured;
  // mainnet callers must provide the real token address.
  let stablecoinAddress = configuredStablecoin;
  let stablecoinDeployment;
  if (!stablecoinAddress) {
    const ERC20Mock = await ethers.getContractFactory('ERC20Mock');
    const stablecoin = await ERC20Mock.deploy(
      'Tether USD Test',
      'USDT',
      6,
      ethers.parseUnits('1000000', 6),
      await transactionFees(),
    );
    await stablecoin.waitForDeployment();
    stablecoinAddress = await stablecoin.getAddress();
    stablecoinDeployment = await deploymentEvidence(stablecoin, stablecoinAddress, 'TEST_STABLECOIN');
  }
  const stablecoinDecimals = await checkTokenDecimals(ethers, stablecoinAddress, 6, 'STABLECOIN');
  // Depository.registerExternalToken is callable only by the EntityRegistry.
  // Listing goes through EntityRegistry.foundationRegisterExternalToken under a
  // Foundation Hanko matching either the 1-of-1 genesis EOA or the configured
  // M-of-N Foundation board (XLN_FOUNDATION_SIGNER_KEYS / pre-signed Hankos).
  const foundationNonce = await entityRegistry.entityActionNonces(foundationEntityId(ethers));
  const stablecoinRegistration = await registerFoundationToken(
    ethers,
    entityRegistry,
    depositoryAddr,
    stablecoinAddress,
    foundationSignerKey,
    initialBoardSpec,
    await transactionFees(),
  );
  const stablecoinTokenId = (await depository.getTokensLength()) - 1n;
  if (stablecoinTokenId !== 1n) {
    throw new Error(`STABLECOIN_TOKEN_ID_MISMATCH:expected=1:actual=${stablecoinTokenId}`);
  }
  console.log(`   USDT: ${stablecoinAddress} (tokenId 1)`);
  const registeredTokens = {
    USDT: { address: stablecoinAddress, tokenId: Number(stablecoinTokenId), decimals: stablecoinDecimals },
  };
  let wrappedNativeRegistration;
  if (wrappedNative) {
    const decimals = await checkTokenDecimals(ethers, wrappedNative, 18, 'WRAPPED_NATIVE');
    // The second listing uses the committed Foundation nonce after USDT. Its
    // Hanko cannot be replayed for a different asset, Depository or chain.
    wrappedNativeRegistration = await registerFoundationToken(
      ethers,
      entityRegistry,
      depositoryAddr,
      wrappedNative,
      foundationSignerKey,
      initialBoardSpec,
      await transactionFees(),
    );
    const tokenId = (await depository.getTokensLength()) - 1n;
    if (tokenId !== 2n) throw new Error(`WRAPPED_NATIVE_TOKEN_ID_MISMATCH:expected=2:actual=${tokenId}`);
    registeredTokens.WETH = { address: wrappedNative, tokenId: Number(tokenId), decimals };
  }
  const expectedNonce = foundationNonce + BigInt(Object.keys(registeredTokens).length);
  if ((await entityRegistry.entityActionNonces(foundationEntityId(ethers))) !== expectedNonce) {
    throw new Error('FOUNDATION_LISTING_NONCE_MISMATCH');
  }
  for (const token of Object.values(registeredTokens)) {
    const actual = await depository._tokens(token.tokenId);
    if (
      actual.contractAddress.toLowerCase() !== token.address.toLowerCase() ||
      actual.tokenType !== 0n ||
      actual.externalTokenId !== 0n
    ) {
      throw new Error(`DEPLOYED_TOKEN_REGISTRY_MISMATCH:${token.tokenId}`);
    }
  }

  const result = {
    stackVersion: 'V1',
    network: connection.networkName,
    chainId: Number(network.chainId),
    deployer: deployer.address,
    foundationRecipient,
    entityRegistryDeploymentBlock: entityRegistryDeployment.deploymentBlock,
    contracts: {
      account: accountAddr,
      depositoryBounds: depositoryBoundsAddr,
      hashLadderRegistry: hashLadderRegistryAddr,
      nftCustody: nftCustodyAddr,
      hankoVerifier: hankoVerifierAddr,
      entityRegistry: entityRegistryAddr,
      depository: depositoryAddr,
      clauseEvaluator: clauseEvaluatorAddr,
    },
    evmContracts: {
      account: accountDeployment,
      depositoryBounds: depositoryBoundsDeployment,
      hashLadderRegistry: hashLadderRegistryDeployment,
      nftCustody: nftCustodyDeployment,
      hankoVerifier: hankoVerifierDeployment,
      entityRegistry: entityRegistryDeployment,
      depository: depositoryDeployment,
      clauseEvaluator: clauseEvaluatorDeployment,
      ...(stablecoinDeployment ? { stablecoin: stablecoinDeployment } : {}),
      stablecoinRegistration,
      ...(wrappedNativeRegistration ? { wrappedNativeRegistration } : {}),
    },
    registeredTokens,
  };

  if (process.env.XLN_DEPLOY_OUTPUT) {
    mkdirSync(dirname(process.env.XLN_DEPLOY_OUTPUT), { recursive: true });
    writeFileSync(process.env.XLN_DEPLOY_OUTPUT, JSON.stringify(result, null, 2));
  }

  console.log('\n✅ Stack deployed successfully!\n');
  console.log('Update jurisdictions.json with:');
  console.log(JSON.stringify(result, null, 2));
}

main()
  .then(() => process.exit(0))
  .catch(error => {
    console.error(error);
    process.exit(1);
  });
