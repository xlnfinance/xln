/**
 * Deploy full XLN contract stack
 * Usage: bunx hardhat run scripts/deploy-stack.cjs --network localhost
 */

const {
  STACK_ARTIFACTS,
  checkRuntimeSize,
  describeDeployGas,
  preflightDeployGas,
} = require('../../core/jurisdiction/adapter/stack-manager/artifacts.ts');
const { gasLimitWithinCap, transactionGasCap } = require('../../core/jurisdiction/adapter/chain-ids.ts');
const { mkdirSync, writeFileSync } = require('node:fs');
const { dirname } = require('node:path');
const { COURT_ARTIFACT, courtFactory, requireTokenList } = require('./deployment/prepare-court-deployment.cjs');
const {
  buildFoundationTokenListing,
  foundationEntityId,
  parseFoundationBoardSpec,
  preflightFoundationListingAuth,
  resolveInitialFoundationBoard,
} = require('./foundation-hanko.cjs');

const DEFAULT_HARDHAT_MNEMONIC = 'test test test test test test test test test test test junk';

/**
 * The Foundation single signer at genesis is foundationRecipient. Listing
 * tokens needs its raw key (DEPLOYER_PRIVATE_KEY, or the well-known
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

// The preflight linked and estimated against the CREATE address of each unit,
// so a unit that lands anywhere else must stop the deployment.
const deploymentEvidence = async (contract, address, label, plannedAddress = address) => {
  if (address !== plannedAddress) {
    throw new Error(`${label}_ADDRESS_UNPLANNED:planned=${plannedAddress}:actual=${address}`);
  }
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

const registerFoundationToken = async (ethers, entityRegistry, depository, token, privateKey, board, cappedSend) => {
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
  const listingArgs = [depository, 0, token, 0, listing.hankoData, listing.actionNonce];
  const registration = await entityRegistry.foundationRegisterExternalToken(
    ...listingArgs,
    await cappedSend(fees => entityRegistry.foundationRegisterExternalToken.estimateGas(...listingArgs, fees)),
  );
  const receipt = await registration.wait();
  if (!receipt || receipt.status !== 1) throw new Error('FOUNDATION_TOKEN_REGISTRATION_RECEIPT_INVALID');
  return { transactionHash: registration.hash, blockNumber: receipt.blockNumber };
};

const checkTokenDecimals = async (ethers, { symbol, address, decimals }) => {
  if (await ethers.provider.getCode(address) === '0x') throw new Error(`${symbol}_CODE_MISSING`);
  const token = new ethers.Contract(address, ['function decimals() view returns (uint8)'], ethers.provider);
  const actual = Number(await token.decimals());
  if (actual !== decimals) throw new Error(`${symbol}_DECIMALS_MISMATCH:expected=${decimals}:actual=${actual}`);
};

const preflightTokens = async (ethers, chainId) => {
  const tokens = requireTokenList(JSON.parse(process.env.XLN_LISTED_TOKENS || 'null'), chainId);
  for (const token of tokens) if (token.address) await checkTokenDecimals(ethers, token);
  return tokens;
};

async function main() {
  const { artifacts, network: networkManager } = await import('hardhat');
  for (const { contractName } of Object.values(STACK_ARTIFACTS)) {
    checkRuntimeSize(contractName, (await artifacts.readArtifact(contractName)).deployedBytecode);
  }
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
  const tokens = await preflightTokens(ethers, network.chainId);
  const initialBoardSpec = parseFoundationBoardSpec(ethers, foundationRecipient);
  const hasExternalFoundationAuth =
    Boolean(String(process.env.XLN_FOUNDATION_SIGNER_KEYS || '').trim()) ||
    Boolean(String(process.env.XLN_FOUNDATION_TOKEN_LISTING_HANKO_JSON || '').trim());
  const foundationSignerKey = (!initialBoardSpec.isCustom && !hasExternalFoundationAuth)
    ? resolveFoundationSignerKey(ethers, deployer.address)
    : undefined;
  const initialFoundationBoard = resolveInitialFoundationBoard(ethers, foundationRecipient, initialBoardSpec);
  // The deployer sends eight stack CREATEs, bindShareDepository (+8), then the faucet token (+9).
  const firstNonce = await deployer.getNonce('pending');
  const planned = offset => ethers.getCreateAddress({ from: deployer.address, nonce: firstNonce + offset });
  // A presigned listing for a faucet token is scoped to its CREATE address.
  const listingAddresses = tokens.map(token => token.address);
  if (tokens[0].deployTestToken && process.env.XLN_FOUNDATION_TOKEN_LISTING_HANKO_JSON?.trim()) {
    listingAddresses[0] = planned(9);
  }
  preflightFoundationListingAuth(ethers, network.chainId, listingAddresses, initialBoardSpec, foundationSignerKey);
  // Hardhat's last-block median can greatly exceed the RPC's current quote.
  // Supply fresh fees before gas estimation, which is capped by signer funds.
  const transactionFees = async () => {
    const { maxFeePerGas, maxPriorityFeePerGas } = await ethers.provider.getFeeData();
    if (maxFeePerGas === null || maxPriorityFeePerGas === null) {
      throw new Error('DEPLOYMENT_EIP1559_FEE_QUOTE_UNAVAILABLE');
    }
    return { maxFeePerGas, maxPriorityFeePerGas };
  };

  // No constructor calls another unit, so all seven creations are linked to
  // their planned addresses and estimated before the first one is sent.
  const Account = courtFactory(await artifacts.readArtifact(COURT_ARTIFACT), deployer);
  const HankoVerifier = await ethers.getContractFactory('HankoVerifier');
  const EntityRegistryOps = await ethers.getContractFactory('EntityRegistryOps');
  const EntityRegistry = await ethers.getContractFactory('EntityRegistry', {
    libraries: { HankoVerifier: planned(1), EntityRegistryOps: planned(2) },
  });
  const ClauseEvaluator = await ethers.getContractFactory('ClauseEvaluator');
  const DepositoryOps = await ethers.getContractFactory('DepositoryOps');
  const HashLadderRegistry = await ethers.getContractFactory('HashLadderRegistry');
  const Depository = await ethers.getContractFactory('Depository', {
    libraries: { Court: planned(0), DepositoryOps: planned(5), HashLadderRegistry: planned(6) },
  });
  const creation = async (unit, factory, ...args) => ({
    unit,
    data: (await factory.getDeployTransaction(...args)).data,
  });
  const latestBlockGasLimit = async () => {
    const block = await ethers.provider.getBlock('latest');
    if (!block) throw new Error('STACK_DEPLOY_LATEST_BLOCK_UNAVAILABLE');
    return block.gasLimit;
  };
  // The test stablecoin is the last creation of the deployer (nonce +8), after
  // the binding (+7). Its constructor reads no other unit, so it is estimated
  // with the stack and an over-cap faucet token stops the deploy before the
  // first creation is paid for.
  const TestStablecoin = tokens[0].deployTestToken ? await ethers.getContractFactory('ERC20Mock') : null;
  const stablecoinArgs = ['Tether USD Test', 'USDT', 6, ethers.parseUnits('1000000', 6)];
  const gasRows = await preflightDeployGas(
    { chainId: Number(network.chainId), blockGasLimit: await latestBlockGasLimit() },
    [
      await creation('Court', Account),
      await creation('HankoVerifier', HankoVerifier),
      await creation('EntityRegistryOps', EntityRegistryOps),
      await creation('EntityRegistry', EntityRegistry, foundationRecipient, initialFoundationBoard),
      await creation('ClauseEvaluator', ClauseEvaluator),
      await creation('DepositoryOps', DepositoryOps),
      await creation('HashLadderRegistry', HashLadderRegistry),
      await creation('Depository', Depository, planned(3), planned(4)),
      ...(TestStablecoin ? [await creation('TestStablecoin', TestStablecoin, ...stablecoinArgs)] : []),
    ],
    data => deployer.estimateGas({ data }),
  );
  for (const row of gasRows) console.log(`   ${describeDeployGas(row)}`);
  // Invariant: every transaction of this script leaves with a gas limit that
  // is proven within the chain's cap, through one of the two functions below.
  //
  // A creation is sent with the gas limit the preflight checked and the nonce
  // its planned address was derived from. Nothing is estimated again, and a
  // transaction of the deployer that lands in between makes the next pinned
  // nonce stale, so the node refuses the send before a contract can appear at
  // an address the others were not linked to.
  const creationSend = async (row, nonceOffset = row) => ({
    ...await transactionFees(),
    gasLimit: gasRows[row].gasLimit,
    nonce: firstNonce + nonceOffset,
  });
  // A call cannot be part of the preflight: its target has no code until the
  // creations are mined, so the node can only estimate it now. It still never
  // leaves above the cap: an over-cap estimate throws J_GAS_ESTIMATE_OVER_CAP
  // here, before this transaction is broadcast.
  const cappedSend = async (estimateWith, nonceOffset) => {
    const fees = await transactionFees();
    const cap = transactionGasCap(Number(network.chainId), await latestBlockGasLimit());
    return {
      ...fees,
      gasLimit: gasLimitWithinCap({ estimate: await estimateWith(fees), cap }),
      ...(nonceOffset === undefined ? {} : { nonce: firstNonce + nonceOffset }),
    };
  };

  // 1. Deploy Account library
  console.log('1️⃣ Deploying Account library...');
  const account = await Account.deploy(await creationSend(0));
  await account.waitForDeployment();
  const accountAddr = await account.getAddress();
  const accountDeployment = await deploymentEvidence(account, accountAddr, 'ACCOUNT', planned(0));
  console.log(`   Account: ${accountAddr}`);

  // 2. Deploy bounded Hanko verifier and linked EntityRegistry
  console.log('2️⃣ Deploying HankoVerifier + EntityRegistry...');
  const hankoVerifier = await HankoVerifier.deploy(await creationSend(1));
  await hankoVerifier.waitForDeployment();
  const hankoVerifierAddr = await hankoVerifier.getAddress();
  const hankoVerifierDeployment = await deploymentEvidence(
    hankoVerifier,
    hankoVerifierAddr,
    'HANKO_VERIFIER',
    planned(1),
  );
  const entityRegistryOps = await EntityRegistryOps.deploy(await creationSend(2));
  await entityRegistryOps.waitForDeployment();
  const entityRegistryOpsAddr = await entityRegistryOps.getAddress();
  const entityRegistryOpsDeployment = await deploymentEvidence(
    entityRegistryOps,
    entityRegistryOpsAddr,
    'ENTITY_REGISTRY_OPS',
    planned(2),
  );
  const entityRegistry = await EntityRegistry.deploy(
    foundationRecipient,
    initialFoundationBoard,
    await creationSend(3),
  );
  await entityRegistry.waitForDeployment();
  const entityRegistryAddr = await entityRegistry.getAddress();
  const entityRegistryDeployment = await deploymentEvidence(
    entityRegistry,
    entityRegistryAddr,
    'ENTITY_REGISTRY',
    planned(3),
  );
  console.log(`   EntityRegistry: ${entityRegistryAddr}`);
  console.log(`   EntityRegistryOps: ${entityRegistryOpsAddr}`);
  console.log(`   HankoVerifier: ${hankoVerifierAddr}`);
  console.log(`   Foundation recipient: ${foundationRecipient}`);

  // 3. Deploy the immutable canonical transformer and both code-size libraries.
  console.log('3️⃣ Deploying ClauseEvaluator + Depository libraries...');
  const clauseEvaluator = await ClauseEvaluator.deploy(await creationSend(4));
  await clauseEvaluator.waitForDeployment();
  const clauseEvaluatorAddr = await clauseEvaluator.getAddress();
  const clauseEvaluatorDeployment = await deploymentEvidence(
    clauseEvaluator,
    clauseEvaluatorAddr,
    'CLAUSE_EVALUATOR',
    planned(4),
  );
  const depositoryOps = await DepositoryOps.deploy(await creationSend(5));
  await depositoryOps.waitForDeployment();
  const depositoryOpsAddr = await depositoryOps.getAddress();
  const depositoryOpsDeployment = await deploymentEvidence(
    depositoryOps,
    depositoryOpsAddr,
    'DEPOSITORY_OPS',
    planned(5),
  );
  const hashLadderRegistry = await HashLadderRegistry.deploy(await creationSend(6));
  await hashLadderRegistry.waitForDeployment();
  const hashLadderRegistryAddr = await hashLadderRegistry.getAddress();
  const hashLadderRegistryDeployment = await deploymentEvidence(
    hashLadderRegistry,
    hashLadderRegistryAddr,
    'HASH_LADDER_REGISTRY',
    planned(6),
  );

  // 4. Deploy Depository with one immutable transformer and all linked logic.
  console.log('4️⃣ Deploying Depository...');
  const depository = await Depository.deploy(entityRegistryAddr, clauseEvaluatorAddr, await creationSend(7));
  await depository.waitForDeployment();
  const depositoryAddr = await depository.getAddress();
  const depositoryDeployment = await deploymentEvidence(depository, depositoryAddr, 'DEPOSITORY', planned(7));
  console.log(`   Depository: ${depositoryAddr}`);

  console.log(`   ClauseEvaluator: ${clauseEvaluatorAddr}`);

  const bindReceipt = await (await entityRegistry.bindShareDepository(
    depositoryAddr,
    await cappedSend(fees => entityRegistry.bindShareDepository.estimateGas(depositoryAddr, fees), 8),
  )).wait();
  if (!bindReceipt || bindReceipt.status !== 1) {
    throw new Error('SHARE_DEPOSITORY_BINDING_RECEIPT_INVALID');
  }
  if ((await entityRegistry.shareDepository()).toLowerCase() !== depositoryAddr.toLowerCase()) {
    throw new Error('SHARE_DEPOSITORY_BINDING_MISMATCH');
  }

  // 5. List the chain's tokens in order, so the position is the token id.
  // A public testnet may deploy its own USDT; mainnet must name the real one.
  let stablecoinDeployment;
  if (tokens[0].deployTestToken) {
    // A presigned listing is scoped to planned(9), so this send keeps that nonce.
    const stablecoin = await TestStablecoin.deploy(...stablecoinArgs, await creationSend(8, 9));
    await stablecoin.waitForDeployment();
    tokens[0].address = await stablecoin.getAddress();
    stablecoinDeployment = await deploymentEvidence(stablecoin, tokens[0].address, 'TEST_STABLECOIN', planned(9));
  }
  // Depository.registerExternalToken is callable only by the EntityRegistry.
  // Listing goes through EntityRegistry.foundationRegisterExternalToken under a
  // Foundation Hanko matching either the 1-of-1 genesis EOA or the configured
  // M-of-N Foundation board (XLN_FOUNDATION_SIGNER_KEYS / pre-signed Hankos).
  // Each Hanko uses the committed Foundation nonce, so it cannot be replayed
  // for a different asset, Depository or chain.
  const foundationNonce = await entityRegistry.entityActionNonces(foundationEntityId(ethers));
  const registeredTokens = {};
  const registrations = [];
  for (const [index, { symbol, address, decimals }] of tokens.entries()) {
    await checkTokenDecimals(ethers, { symbol, address, decimals });
    registrations.push(await registerFoundationToken(
      ethers,
      entityRegistry,
      depositoryAddr,
      address,
      foundationSignerKey,
      initialBoardSpec,
      cappedSend,
    ));
    const tokenId = Number((await depository.getTokensLength()) - 1n);
    if (tokenId !== index + 1) throw new Error(`LISTED_TOKEN_ID_MISMATCH:${symbol}:expected=${index + 1}:actual=${tokenId}`);
    registeredTokens[symbol] = { address, tokenId, decimals };
    console.log(`   ${symbol}: ${address} (tokenId ${tokenId})`);
  }
  const expectedNonce = foundationNonce + BigInt(tokens.length);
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
      depositoryOps: depositoryOpsAddr,
      hashLadderRegistry: hashLadderRegistryAddr,
      hankoVerifier: hankoVerifierAddr,
      entityRegistryOps: entityRegistryOpsAddr,
      entityRegistry: entityRegistryAddr,
      depository: depositoryAddr,
      clauseEvaluator: clauseEvaluatorAddr,
    },
    evmContracts: {
      account: accountDeployment,
      depositoryOps: depositoryOpsDeployment,
      hashLadderRegistry: hashLadderRegistryDeployment,
      hankoVerifier: hankoVerifierDeployment,
      entityRegistryOps: entityRegistryOpsDeployment,
      entityRegistry: entityRegistryDeployment,
      depository: depositoryDeployment,
      clauseEvaluator: clauseEvaluatorDeployment,
      ...(stablecoinDeployment ? { stablecoin: stablecoinDeployment } : {}),
      stablecoinRegistration: registrations[0],
      // Listings of token ids 2 and up, in order.
      ...(registrations.length > 1 ? { laterRegistrations: registrations.slice(1) } : {}),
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
