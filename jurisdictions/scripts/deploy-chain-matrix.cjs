#!/usr/bin/env bun

const { STACK_ARTIFACTS, checkRuntimeSize } = require('../../core/jurisdiction/adapter/stack-manager/artifacts.ts');
const { spawnSync } = require('node:child_process');
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const path = require('node:path');

const {
  buildFoundationTokenListing,
  foundationEntityId,
  parseFoundationBoardSpec,
  preflightFoundationListingAuth,
  resolveInitialFoundationBoard,
} = require('./foundation-hanko.cjs');
const { requireTokenList } = require('./deployment/prepare-court-deployment.cjs');
const { tronFeeLimit } = require('../../core/protocol/wire/tron-transaction.ts');
const { broadcastTronTransaction } = require('../../core/jurisdiction/adapter/operations/tron-broadcast.ts');
const { readBoundTronSolidHeader } = require('../../core/jurisdiction/adapter/operations/tron-authority.ts');

const repoRoot = path.resolve(__dirname, '..');
const deploymentsDir = path.join(repoRoot, 'deployments');
const jurisdictionsPath = path.join(repoRoot, 'jurisdictions.json');

// Listing order is the token id on chain: USDT 1, WETH 2, USDC 3.
const ethereumTokens = (usdt, weth, usdc) => [
  { symbol: 'USDT', decimals: 6, ...usdt },
  { symbol: 'WETH', decimals: 18, address: weth },
  { symbol: 'USDC', decimals: 6, address: usdc },
];
// TRON lists USDT alone. Its id 2 would be WTRX with 6 decimals, but the shared
// token catalog reads id 2 as 18-decimal WETH, so USD amounts would be wrong.
const tronTokens = address => [{ symbol: 'USDT', decimals: 6, address }];

const TRON_MAINNET_USDT = {
  base58: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
  hex41: '0x41a614f803b6fd780986a42c78ec9c7f77e6ded13c',
  evm: '0xa614f803b6fd780986a42c78ec9c7f77e6ded13c',
};
const TRON_NILE_USDT = {
  base58: 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf',
  hex41: '0x41eca9bc828a3005b9a3b909f2cc5c2a54794de05f',
  evm: '0xeca9bc828a3005b9a3b909f2cc5c2a54794de05f',
};

const profiles = {
  testnet: {
    ethereum: {
      id: 'ethereum-sepolia',
      name: 'Ethereum Sepolia',
      kind: 'evm',
      chainId: 11155111,
      hardhatNetwork: 'ethereum-sepolia',
      rpcEnv: 'ETH_SEPOLIA_RPC',
      currency: 'ETH',
      explorer: 'https://sepolia.etherscan.io',
      tokens: ethereumTokens(
        { addressEnv: 'ETH_SEPOLIA_USDT' },
        '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14',
        '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
      ),
    },
    tron: {
      id: 'tron-nile',
      name: 'TRON Nile',
      kind: 'tron',
      chainId: 3448148188,
      rpcEnv: 'TRON_NILE_RPC',
      fullHostEnv: 'TRON_NILE_FULL_HOST',
      defaultRpc: 'https://nile.trongrid.io/jsonrpc',
      defaultFullHost: 'https://nile.trongrid.io',
      currency: 'TRX',
      explorer: 'https://nile.tronscan.org',
      tokens: tronTokens(TRON_NILE_USDT),
    },
  },
  mainnet: {
    ethereum: {
      id: 'ethereum-mainnet',
      name: 'Ethereum Mainnet',
      kind: 'evm',
      chainId: 1,
      hardhatNetwork: 'ethereum-mainnet',
      rpcEnv: 'ETH_MAINNET_RPC',
      currency: 'ETH',
      explorer: 'https://etherscan.io',
      tokens: ethereumTokens(
        { address: '0xdAC17F958D2ee523a2206206994597C13D831ec7' },
        '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
        '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
      ),
    },
    tron: {
      id: 'tron-mainnet',
      name: 'TRON Mainnet',
      kind: 'tron',
      chainId: 728126428,
      rpcEnv: 'TRON_MAINNET_RPC',
      fullHostEnv: 'TRON_MAINNET_FULL_HOST',
      defaultRpc: 'https://api.trongrid.io/jsonrpc',
      defaultFullHost: 'https://api.trongrid.io',
      currency: 'TRX',
      explorer: 'https://tronscan.org',
      tokens: tronTokens(TRON_MAINNET_USDT),
    },
  },
};

const parseArgs = () => {
  const out = {
    profile: 'testnet',
    chain: 'all',
    dryRun: false,
    skipCompile: false,
    writeJurisdictions: false,
    yes: false,
    replace: false,
  };
  for (const arg of process.argv.slice(2)) {
    if (arg === '--dry-run') out.dryRun = true;
    else if (arg === '--skip-compile') out.skipCompile = true;
    else if (arg === '--write-jurisdictions') out.writeJurisdictions = true;
    else if (arg === '--yes') out.yes = true;
    else if (arg === '--replace') out.replace = true;
    else if (arg.startsWith('--prepare-tron=')) out.prepareTron = arg.slice('--prepare-tron='.length);
    else if (arg.startsWith('--profile=')) out.profile = arg.slice('--profile='.length);
    else if (arg.startsWith('--chain=')) out.chain = arg.slice('--chain='.length);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return out;
};

const requireHexPrivateKey = () => {
  const raw = String(process.env.DEPLOYER_PRIVATE_KEY || '').trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(raw) && !/^[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error('DEPLOYER_PRIVATE_KEY must be a 32-byte secp256k1 private key');
  }
  return raw.replace(/^0x/, '');
};

const rpcUrlFor = chain => {
  const configured = String(process.env[chain.rpcEnv] || '').trim();
  if (configured) return configured;
  if (chain.defaultRpc) return chain.defaultRpc;
  throw new Error(`${chain.rpcEnv} is required for ${chain.id}`);
};

const tronFullHostFor = chain => {
  const explicit = String(process.env[chain.fullHostEnv] || '').trim();
  if (explicit) return explicit.replace(/\/jsonrpc\/?$/i, '').replace(/\/$/, '');
  return String(chain.defaultFullHost || rpcUrlFor(chain))
    .replace(/\/jsonrpc\/?$/i, '')
    .replace(/\/$/, '');
};

const jsonRpcUrlFor = chain => {
  const rpc = rpcUrlFor(chain).replace(/\/$/, '');
  return rpc.endsWith('/jsonrpc') ? rpc : `${rpc}/jsonrpc`;
};

const tronGridHeaders = () =>
  process.env.TRONGRID_API_KEY ? { 'TRON-PRO-API-KEY': process.env.TRONGRID_API_KEY } : {};

const tronWebConnection = chain => ({
  fullHost: tronFullHostFor(chain),
  ...(chain.defaultSolidityHost ? { solidityNode: chain.defaultSolidityHost } : {}),
  headers: tronGridHeaders(),
});

const rpc = async (url, method, params = [], extraHeaders = {}) => {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...extraHeaders },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!response.ok) throw new Error(`RPC ${method} failed at ${url}: HTTP ${response.status}`);
  const payload = await response.json();
  if (payload.error) throw new Error(`RPC ${method} failed at ${url}: ${JSON.stringify(payload.error)}`);
  return payload.result;
};

// Only Sepolia takes its USDT from the environment. Without one it deploys a test token.
const evmTokensFor = (chain, env = process.env) =>
  requireTokenList(chain.tokens.map(({ addressEnv, ...token }) => {
    const address = addressEnv ? String(env[addressEnv] || '').trim() : token.address;
    return address ? { ...token, address } : { ...token, deployTestToken: true };
  }), chain.chainId);

const preflightEvmToken = async (chain, url, token, rpcCall = rpc) => {
  const { symbol, address, decimals: expectedDecimals } = token;
  const code = await rpcCall(url, 'eth_getCode', [address, 'latest']);
  if (typeof code !== 'string' || !/^0x[0-9a-fA-F]+$/.test(code) || code === '0x') {
    throw new Error(`EVM_${symbol}_CODE_MISSING:${chain.id}:${address}`);
  }
  const encodedDecimals = await rpcCall(url, 'eth_call', [{ to: address, data: '0x313ce567' }, 'latest']);
  if (typeof encodedDecimals !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(encodedDecimals)) {
    throw new Error(`EVM_${symbol}_DECIMALS_RESPONSE_INVALID:${chain.id}:${address}`);
  }
  const decimals = Number(BigInt(encodedDecimals));
  if (decimals !== expectedDecimals) {
    throw new Error(`EVM_${symbol}_DECIMALS_MISMATCH:${chain.id}:expected=${expectedDecimals}:actual=${decimals}`);
  }
};

const preflightChain = async chain => {
  const url = chain.kind === 'tron' ? jsonRpcUrlFor(chain) : rpcUrlFor(chain);
  const chainIdHex = await rpc(url, 'eth_chainId', [], chain.kind === 'tron' ? tronGridHeaders() : {});
  const chainId = Number(BigInt(chainIdHex));
  if (chainId !== chain.chainId) {
    throw new Error(`${chain.id} chainId mismatch: expected=${chain.chainId} actual=${chainId} url=${url}`);
  }
  return { url, chainId };
};

const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, {
    cwd: options.cwd || repoRoot,
    env: { ...process.env, ...(options.env || {}) },
    stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    const details = options.capture ? `\nstdout=${result.stdout}\nstderr=${result.stderr}` : '';
    throw new Error(`${command} ${args.join(' ')} failed with code ${result.status}${details}`);
  }
  return result;
};

const deployEvm = async (chain, options) => {
  const tokens = evmTokensFor(chain);
  const preflight = await preflightChain(chain);
  for (const token of tokens) if (token.address) await preflightEvmToken(chain, preflight.url, token);
  if (options.dryRun) {
    return { chain, preflight, dryRun: true };
  }

  requireHexPrivateKey();
  if (!process.env[chain.rpcEnv]) throw new Error(`${chain.rpcEnv} is required for ${chain.id}`);
  run('bunx', ['hardhat', 'compile']);
  mkdirSync(deploymentsDir, { recursive: true });
  const outputPath = path.join(deploymentsDir, `${chain.id}.json`);
  run('bunx', ['hardhat', 'run', 'scripts/deploy-stack.cjs', '--network', chain.hardhatNetwork], {
    env: {
      XLN_DEPLOY_OUTPUT: outputPath,
      XLN_LISTED_TOKENS: JSON.stringify(tokens),
    },
  });
  const deployed = JSON.parse(readFileSync(outputPath, 'utf8'));
  return { chain, preflight, ...deployed };
};

const artifactPath = contractName =>
  contractName === 'WTRX'
    ? path.join(repoRoot, 'external', 'wtrx.json')
    : path.join(repoRoot, 'build-tron', 'contracts', `${contractName}.json`);

const loadTronArtifact = contractName => {
  const file = artifactPath(contractName);
  if (!existsSync(file)) {
    throw new Error(`Missing TRON artifact ${file}. Run: bun scripts/compile-tron.cjs --all`);
  }
  return JSON.parse(readFileSync(file, 'utf8'));
};

const libraryMarker = libraryName => {
  let marker = `__${libraryName}`;
  while (marker.length < 40) marker += '_';
  return marker;
};

const stripHexPrefix = value => String(value).replace(/^0x/i, '');

const tronRuntimeCodeHash = (contractName, contractInfo) => {
  // getContract().bytecode includes constructor code. Only getContractInfo's
  // runtimecode identifies the program executed after deployment.
  const runtimeCode = contractInfo.runtimecode;
  if (typeof runtimeCode !== 'string' || !/^(?:[0-9a-fA-F]{2})+$/.test(runtimeCode)) {
    throw new Error(`TRON_DEPLOY_RUNTIME_CODE_INVALID:${contractName}`);
  }
  return require('ethers').keccak256(`0x${runtimeCode}`);
};

const tronAddressInfo = (tronWeb, address) => {
  const raw = String(address || '').trim();
  if (!raw) throw new Error('TRON deployment returned empty address');
  let normalizedHex41;
  if (raw.startsWith('T')) {
    normalizedHex41 = String(tronWeb.address.toHex(raw)).toLowerCase();
  } else {
    const stripped = stripHexPrefix(raw).toLowerCase();
    if (/^41[0-9a-f]{40}$/.test(stripped)) normalizedHex41 = stripped;
    else if (/^[0-9a-f]{40}$/.test(stripped)) normalizedHex41 = `41${stripped}`;
    else throw new Error(`TRON deployment returned invalid address hex: ${raw}`);
  }
  if (!/^41[0-9a-f]{40}$/.test(normalizedHex41)) {
    throw new Error(`TRON deployment returned invalid 41-prefixed address: ${normalizedHex41}`);
  }
  return {
    base58: tronWeb.address.fromHex(normalizedHex41),
    hex41: `0x${normalizedHex41}`,
    evm: `0x${normalizedHex41.slice(2)}`,
  };
};

const tronTokensFor = (chain, tronWeb) => {
  const tokens = chain.tokens.map(({ address, ...token }) => {
    const info = tronAddressInfo(tronWeb, typeof address === 'string' ? address : address.base58);
    if (typeof address === 'object') {
      for (const field of ['base58', 'hex41', 'evm']) {
        if (String(address[field]).toLowerCase() !== String(info[field]).toLowerCase()) {
          throw new Error(`TRON_TOKEN_ADDRESS_MISMATCH:${chain.id}:${field}`);
        }
      }
    }
    return { ...token, ...info };
  });
  requireTokenList(tokens.map(({ symbol, decimals, evm }) => ({ symbol, decimals, address: evm })), chain.chainId);
  return tokens;
};

const preflightTronToken = async (chain, tronWeb, token, reader = {}) => {
  const { symbol, decimals: expectedDecimals } = token;
  const getContract = reader.getContract || (address => tronWeb.trx.getContract(address));
  const readDecimals =
    reader.readDecimals ||
    (address => tronWeb.transactionBuilder.triggerConstantContract(address, 'decimals()', {}, [], address));
  const contract = await getContract(token.base58);
  let contractAddress;
  try {
    contractAddress = tronAddressInfo(tronWeb, contract?.contract_address);
  } catch {
    throw new Error(`TRON_${symbol}_CONTRACT_IDENTITY_INVALID:${chain.id}:${token.base58}`);
  }
  if (contractAddress.hex41.toLowerCase() !== token.hex41.toLowerCase()) {
    throw new Error(
      `TRON_${symbol}_CONTRACT_IDENTITY_MISMATCH:${chain.id}:` +
        `expected=${token.hex41}:actual=${contractAddress.hex41}`,
    );
  }
  const bytecode = typeof contract?.bytecode === 'string' ? stripHexPrefix(contract.bytecode) : '';
  if (!/^[0-9a-fA-F]+$/.test(bytecode)) {
    throw new Error(`TRON_${symbol}_CODE_MISSING:${chain.id}:${token.base58}`);
  }
  const response = await readDecimals(token.base58);
  if (response?.result?.result !== true) {
    throw new Error(`TRON_${symbol}_DECIMALS_CALL_FAILED:${chain.id}:${token.base58}`);
  }
  const encodedDecimals = stripHexPrefix(response.constant_result?.[0] || '');
  if (response.constant_result?.length !== 1 || !/^[0-9a-fA-F]{64}$/.test(encodedDecimals)) {
    throw new Error(`TRON_${symbol}_DECIMALS_RESPONSE_INVALID:${chain.id}:${token.base58}`);
  }
  const decimals = Number(BigInt(`0x${encodedDecimals}`));
  if (decimals !== expectedDecimals) {
    throw new Error(`TRON_${symbol}_DECIMALS_MISMATCH:${chain.id}:expected=${expectedDecimals}:actual=${decimals}`);
  }
};

const patchLinkReferences = (bytecode, linkReferences, libraries) => {
  const refs = linkReferences || {};
  const patches = [];
  for (const fileRefs of Object.values(refs)) {
    for (const [libraryName, ranges] of Object.entries(fileRefs)) {
      const address = libraries[libraryName];
      if (!address) continue;
      const evmAddress = stripHexPrefix(address.evm).toLowerCase();
      for (const range of ranges) {
        patches.push({ start: range.start * 2, end: (range.start + range.length) * 2, evmAddress });
      }
    }
  }
  let linked = bytecode;
  for (const patch of patches.sort((a, b) => b.start - a.start)) {
    linked = `${linked.slice(0, patch.start)}${patch.evmAddress}${linked.slice(patch.end)}`;
  }
  return linked;
};

const linkBytecode = (artifact, libraries) => {
  let linked = stripHexPrefix(artifact.bytecode);
  linked = patchLinkReferences(linked, artifact.linkReferences, libraries);
  for (const [libraryName, address] of Object.entries(libraries)) {
    const evmAddress = stripHexPrefix(address.evm).toLowerCase();
    linked = linked.split(libraryMarker(libraryName)).join(evmAddress);
  }
  if (linked.includes('__')) throw new Error('TRON bytecode still contains unresolved library link placeholders');
  return linked;
};

// Build the exact deployment bytes without accessing a key or broadcasting.
// A supplied TAPOS header also makes preparation offline and reproducible;
// changing it changes the transaction id and every downstream linked address.
const prepareTronContract = async (tronWeb, contractName, parameters = [], libraries = {}, blockHeader, resources = {
  feeLimit: tronFeeLimit(process.env.TRON_FEE_LIMIT),
  userFeePercentage: Number(process.env.TRON_USER_FEE_PERCENTAGE || '100'),
  originEnergyLimit: Number(process.env.TRON_ORIGIN_ENERGY_LIMIT || '10000000'),
}) => {
  const artifact = loadTronArtifact(contractName);
  const bytecode = linkBytecode(artifact, libraries);
  const options = {
    abi: artifact.abi,
    bytecode,
    feeLimit: resources.feeLimit,
    callValue: 0,
    userFeePercentage: resources.userFeePercentage,
    originEnergyLimit: resources.originEnergyLimit,
    parameters,
  };
  return tronWeb.transactionBuilder.createSmartContract(
    { ...options, ...(blockHeader ? { blockHeader } : {}) },
    tronWeb.defaultAddress.base58,
  );
};

const deployTronContract = async (tronWeb, contractName, parameters = [], libraries = {}, preparedTransaction) => {
  const previous = preparedTransaction ? await tronWeb.trx.getTransaction(preparedTransaction) : undefined;
  const transaction = await prepareTronContract(tronWeb, contractName, parameters, libraries, previous?.raw_data);
  if (
    preparedTransaction &&
    (transaction.txID !== preparedTransaction || transaction.raw_data_hex !== previous.raw_data_hex)
  ) {
    throw new Error(`TRON_PREPARED_DEPLOYMENT_MISMATCH:${contractName}:${preparedTransaction}`);
  }
  const signed = await tronWeb.trx.sign(transaction, tronWeb.defaultPrivateKey);
  if (!preparedTransaction) {
    const broadcast = await broadcastTronTransaction(tronWeb, signed);
    if (!broadcast?.result)
      throw new Error(`TRON_DEPLOY_BROADCAST_FAILED:${contractName}:${JSON.stringify(broadcast)}`);
    console.log(`[tron-deploy] broadcast contract=${contractName} tx=${signed.txID}`);
  }
  const receiptDeadline = Date.now() + 300_000;
  while (Date.now() < receiptDeadline) {
    const receipt = await tronWeb.trx.getTransactionInfo(signed.txID);
    if (Object.keys(receipt || {}).length > 0) {
      if (receipt.receipt?.result !== 'SUCCESS') {
        throw new Error(
          `TRON_DEPLOY_EXECUTION_FAILED:${contractName}:${signed.txID}:` +
            `${receipt.receipt?.result || 'UNKNOWN'}:${receipt.resMessage || ''}`,
        );
      }
      if (!Number.isSafeInteger(receipt.blockNumber) || receipt.blockNumber < 1) {
        throw new Error(`TRON_DEPLOY_BLOCK_MISSING:${contractName}:${signed.txID}`);
      }
      console.log(
        `[tron-deploy] solid contract=${contractName} block=${receipt.blockNumber} energy=${receipt.receipt.energy_usage_total}`,
      );
      const deployedCode = await tronWeb.trx.getContractInfo(signed.contract_address);
      return {
        ...tronAddressInfo(tronWeb, signed.contract_address),
        deploymentBlock: receipt.blockNumber,
        transactionHash: signed.txID,
        runtimeCodeHash: tronRuntimeCodeHash(contractName, deployedCode),
      };
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error(`TRON_DEPLOY_RECEIPT_TIMEOUT:${contractName}:${signed.txID}`);
};

// Both the receipt-driven deployer and the offline builder use this exact dependency graph.
const createTronStack = async (deploy, foundationRecipient, initialFoundationBoard) => {
  for (const { contractName } of Object.values(STACK_ARTIFACTS)) {
    checkRuntimeSize(contractName, loadTronArtifact(contractName).deployedBytecode);
  }
  // Native TRON has no sender nonce. Resolve all five independent library/entry-point
  // addresses before linking consumers. The live callback waits for confirmed receipts.
  const [account, depositoryOps, hashLadderRegistry, clauseEvaluator, hankoVerifier, entityRegistryOps] =
    await Promise.all(
      ['Court', 'DepositoryOps', 'HashLadderRegistry', 'ClauseEvaluator', 'HankoVerifier', 'EntityRegistryOps'].map(
        name => deploy(name),
      ),
    );
  const entityRegistry = await deploy(
    'EntityRegistry',
    [foundationRecipient, initialFoundationBoard],
    { HankoVerifier: hankoVerifier, EntityRegistryOps: entityRegistryOps },
  );
  const depository = await deploy('Depository', [entityRegistry.base58, clauseEvaluator.base58], {
    Court: account,
    DepositoryOps: depositoryOps,
    HashLadderRegistry: hashLadderRegistry,
  });
  return { account, depositoryOps, hashLadderRegistry, clauseEvaluator, hankoVerifier, entityRegistryOps, entityRegistry, depository };
};

const deployTron = async (chain, options) => {
  const preflight = await preflightChain(chain);
  const { TronWeb } = require('tronweb');
  const readOnlyTronWeb = new TronWeb({
    ...tronWebConnection(chain),
  });
  preflight.solidifiedBlock = await readBoundTronSolidHeader(readOnlyTronWeb, {
    send: (method, params) => rpc(preflight.url, method, params, tronGridHeaders()),
  });

  const tokens = tronTokensFor(chain, readOnlyTronWeb);
  for (const token of tokens) await preflightTronToken(chain, readOnlyTronWeb, token);
  if (options.dryRun) {
    return { chain, preflight, dryRun: true };
  }

  const privateKey = requireHexPrivateKey();
  const tronWeb = new TronWeb({
    ...tronWebConnection(chain),
    privateKey,
  });
  const foundationRecipient = tronWeb.defaultAddress.base58;
  const { ethers: tronBoardEthers } = require('ethers');
  const recipientEvm = tronAddressInfo(tronWeb, foundationRecipient).evm;
  const tronBoardSpec = parseFoundationBoardSpec(tronBoardEthers, recipientEvm);
  const initialFoundationBoard = resolveInitialFoundationBoard(tronBoardEthers, recipientEvm, tronBoardSpec);
  preflightFoundationListingAuth(tronBoardEthers, chain.chainId, tokens.map(token => token.evm), tronBoardSpec, privateKey);
  if (!options.skipCompile) run('bun', ['scripts/compile-tron.cjs', '--all', '--quiet']);
  const deploy = (name, parameters = [], libraries = {}) =>
    deployTronContract(tronWeb, name, parameters, libraries, options.preparedTransactions?.[name]);

  const { account, depositoryOps, hashLadderRegistry, clauseEvaluator, hankoVerifier, entityRegistryOps, entityRegistry, depository } =
    await createTronStack(deploy, foundationRecipient, initialFoundationBoard);
  const entityRegistryArtifact = loadTronArtifact('EntityRegistry');
  const entityRegistryContract = await tronWeb.contract(entityRegistryArtifact.abi, entityRegistry.base58);
  const boundDepository = tronAddressInfo(tronWeb, await entityRegistryContract.shareDepository().call());
  if (/^0x0{40}$/i.test(boundDepository.evm)) {
    await entityRegistryContract.bindShareDepository(depository.base58).send({
      feeLimit: tronFeeLimit(process.env.TRON_FEE_LIMIT),
      shouldPollResponse: true,
    });
  } else if (boundDepository.evm.toLowerCase() !== depository.evm.toLowerCase()) {
    throw new Error(`TRON_PREPARED_DEPOSITORY_BINDING_MISMATCH:${boundDepository.evm}`);
  }
  const depositoryArtifact = loadTronArtifact('Depository');
  const depositoryContract = await tronWeb.contract(depositoryArtifact.abi, depository.base58);
  // Depository.registerExternalToken is callable only by the
  // EntityRegistry, so tokens are listed through
  // EntityRegistry.foundationRegisterExternalToken under a Foundation Hanko
  // signed by the deployer key (the genesis 1-of-1 Foundation board). The
  // action hash binds block.chainid (TRON EVM chain id) and the EVM-form
  // EntityRegistry address; abi.encode uses the EVM-form addresses.
  const { ethers: tronEthers } = require('ethers');
  const foundationNonce = BigInt(
    (await entityRegistryContract.entityActionNonces(foundationEntityId(tronEthers)).call()).toString(),
  );
  const registeredTokens = {};
  for (const [index, { symbol, decimals, ...address }] of tokens.entries()) {
    const committedNonce = BigInt(
      (await entityRegistryContract.entityActionNonces(foundationEntityId(tronEthers)).call()).toString(),
    );
    if (committedNonce !== foundationNonce + BigInt(index)) throw new Error('TRON_FOUNDATION_LISTING_NONCE_MISMATCH');
    const listing = buildFoundationTokenListing(tronEthers, {
      chainId: chain.chainId,
      entityRegistryAddress: entityRegistry.evm,
      foundationNonce: committedNonce,
      depository: depository.evm,
      tokenType: 0,
      contractAddress: address.evm,
      externalTokenId: 0,
      privateKey,
      board: tronBoardSpec,
    });
    const actionHash = await entityRegistryContract
      .computeFoundationActionHash(
        await entityRegistryContract.FOUNDATION_REGISTER_TOKEN().call(),
        listing.argumentsHash,
        listing.actionNonce.toString(),
      )
      .call();
    if (actionHash.toLowerCase() !== listing.actionHash.toLowerCase())
      throw new Error('TRON_FOUNDATION_ACTION_HASH_MISMATCH');
    const receipt = await entityRegistryContract
      .foundationRegisterExternalToken(
        depository.base58,
        0,
        address.base58,
        0,
        listing.hankoData,
        listing.actionNonce.toString(),
      )
      .send({
        feeLimit: tronFeeLimit(process.env.TRON_FEE_LIMIT),
        shouldPollResponse: true,
        rawResponse: true,
      });
    if (receipt.receipt?.result !== 'SUCCESS') throw new Error(`TRON_TOKEN_REGISTRATION_FAILED:${symbol}`);
    const tokenId = index + 1;
    const tokenCount = BigInt((await depositoryContract.getTokensLength().call()).toString());
    const token = await depositoryContract._tokens(tokenId).call();
    const registeredAddress = tronAddressInfo(tronWeb, token.contractAddress);
    if (
      tokenCount !== BigInt(tokenId + 1) ||
      registeredAddress.evm.toLowerCase() !== address.evm.toLowerCase() ||
      BigInt(token.tokenType.toString()) !== 0n ||
      BigInt(token.externalTokenId.toString()) !== 0n
    ) {
      throw new Error(`TRON_TOKEN_REGISTRATION_MISMATCH:${symbol}:${tokenCount}:${registeredAddress.evm}`);
    }
    const afterNonce = BigInt(
      (await entityRegistryContract.entityActionNonces(foundationEntityId(tronEthers)).call()).toString(),
    );
    if (afterNonce !== listing.actionNonce) throw new Error('TRON_FOUNDATION_LISTING_NONCE_MISMATCH');
    registeredTokens[symbol] = { ...address, tokenId, decimals };
  }
  if (
    tronAddressInfo(tronWeb, await entityRegistryContract.shareDepository().call()).evm.toLowerCase() !==
    depository.evm.toLowerCase()
  ) {
    throw new Error('TRON_SHARE_DEPOSITORY_BINDING_MISMATCH');
  }

  return {
    chain,
    preflight,
    network: chain.id,
    chainId: chain.chainId,
    entityRegistryDeploymentBlock: entityRegistry.deploymentBlock,
    contracts: {
      account: account.evm,
      depositoryOps: depositoryOps.evm,
      hashLadderRegistry: hashLadderRegistry.evm,
      hankoVerifier: hankoVerifier.evm,
      entityRegistryOps: entityRegistryOps.evm,
      entityRegistry: entityRegistry.evm,
      depository: depository.evm,
      clauseEvaluator: clauseEvaluator.evm,
    },
    tronContracts: {
      account,
      depositoryOps,
      hashLadderRegistry,
      hankoVerifier,
      entityRegistryOps,
      entityRegistry,
      depository,
      clauseEvaluator,
    },
    registeredTokens,
  };
};

const tokenConfig = (chain, registeredTokens) => {
  if (!registeredTokens?.USDT) throw new Error(`DEPLOYED_TOKEN_REGISTRY_MISSING:${chain.id}`);
  return Object.fromEntries(
    Object.entries(registeredTokens).map(([symbol, token]) => [
      symbol,
      {
        symbol,
        decimals: token.decimals,
        tokenId: token.tokenId,
        address: chain.kind === 'tron' ? token.evm : token.address,
        ...(chain.kind === 'tron' ? { tron: { base58: token.base58, hex41: token.hex41, evm: token.evm } } : {}),
      },
    ]),
  );
};

const jurisdictionEntry = result => ({
  name: result.chain.name,
  chainId: result.chain.chainId,
  // Use the profile's published native hosts, not private deployment overrides.
  ...(result.chain.kind === 'tron' ? {
    mode: 'tron',
    tronFullHost: result.chain.defaultFullHost,
    // The start requires it; TronGrid serves both APIs on one host.
    tronSolidityHost: result.chain.defaultSolidityHost ?? result.chain.defaultFullHost,
  } : { mode: 'rpc' }),
  rpc: result.preflight.url,
  blockTimeMs: result.chain.kind === 'tron' ? 3000 : 12000,
  entityRegistryDeploymentBlock: result.entityRegistryDeploymentBlock,
  // Runtime binds the four entry points. Linked library
  // addresses and receipts remain in evmContracts/tronContracts, not its schema.
  contracts: {
    account: result.contracts.account,
    entityRegistry: result.contracts.entityRegistry,
    depository: result.contracts.depository,
    clauseEvaluator: result.contracts.clauseEvaluator,
  },
  explorer: result.chain.explorer,
  currency: result.chain.currency,
  // Deployment evidence never activates a jurisdiction. Promotion to active
  // is a separate reviewed config change after authority-proof gates pass.
  status: 'pending',
  description: `${result.chain.name} XLN deployment`,
  tokens: tokenConfig(result.chain, result.registeredTokens),
  ...(result.evmContracts ? { evmContracts: result.evmContracts } : {}),
  ...(result.tronContracts ? { tronContracts: result.tronContracts } : {}),
});

const writeDeploymentOutputs = (profileName, results, writeJurisdictions) => {
  mkdirSync(deploymentsDir, { recursive: true });
  const deploymentPath = path.join(deploymentsDir, `${profileName}.json`);
  const existingDeployments = readJsonIfPresent(deploymentPath)?.jurisdictions || {};
  // The written file is the record a stack starts from once its entries are reviewed and set to active.
  const { version, defaults } = JSON.parse(readFileSync(jurisdictionsPath, 'utf8'));
  const deployPayload = {
    version,
    lastUpdated: new Date().toISOString(),
    defaults,
    jurisdictions: {
      ...existingDeployments,
      ...Object.fromEntries(results.map(result => [result.chain.id, jurisdictionEntry(result)])),
    },
  };
  writeFileSync(deploymentPath, JSON.stringify(deployPayload, null, 2));
  console.log(`[deploy-chains] wrote ${path.relative(repoRoot, deploymentPath)}`);

  if (!writeJurisdictions) return;
  const current = JSON.parse(readFileSync(jurisdictionsPath, 'utf8'));
  current.lastUpdated = deployPayload.lastUpdated;
  current.jurisdictions = {
    ...(current.jurisdictions || {}),
    ...deployPayload.jurisdictions,
  };
  current.deployVersion = `chains-${profileName}-${deployPayload.lastUpdated}`;
  current.networkVersion = current.deployVersion;
  writeFileSync(jurisdictionsPath, `${JSON.stringify(current, null, 2)}\n`);
  console.log(`[deploy-chains] updated ${path.relative(repoRoot, jurisdictionsPath)}`);
};

const selectChains = (profile, chainSelector) => {
  if (chainSelector === 'all') return [profile.ethereum, profile.tron];
  if (chainSelector === 'ethereum' || chainSelector === 'eth') return [profile.ethereum];
  if (chainSelector === 'tron') return [profile.tron];
  throw new Error(`Unknown --chain=${chainSelector}`);
};

const readJsonIfPresent = file => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined);

const assertFreshDeploymentTargets = (profileName, chains, options) => {
  if (options.dryRun || options.replace) return;
  const configured = readJsonIfPresent(jurisdictionsPath)?.jurisdictions || {};
  const recorded = readJsonIfPresent(path.join(deploymentsDir, `${profileName}.json`))?.jurisdictions || {};
  const existing = chains.map(chain => chain.id).filter(id => configured[id] || recorded[id]);
  if (existing.length > 0) {
    throw new Error(
      `DEPLOYMENT_ALREADY_EXISTS:${existing.join(',')}:` +
        'refusing to broadcast replacement transactions without explicit --replace',
    );
  }
};

const main = async () => {
  const options = parseArgs();
  const profile = profiles[options.profile];
  if (!profile) throw new Error(`Unknown --profile=${options.profile}`);
  if (options.prepareTron !== undefined) {
    if (!options.prepareTron || options.chain !== 'tron' || options.yes || options.replace || options.dryRun ||
        options.skipCompile || options.writeJurisdictions) throw new Error('TRON_OFFLINE_MODE_REQUIRES_ONLY_PROFILE_CHAIN_AND_INPUT');
    const { prepareTronGraph } = require('./deployment/prepare-tron-graph.cjs');
    const inputBytes = readFileSync(options.prepareTron);
    const input = JSON.parse(inputBytes.toString('utf8'));
    const packet = await prepareTronGraph(profile.tron, input, { createTronStack, prepareTronContract, tronAddressInfo });
    const inputSha256 = require('node:crypto').createHash('sha256').update(inputBytes).digest('hex');
    console.log(JSON.stringify({ inputSha256, ...packet }, null, 2));
    return;
  }
  if (options.profile === 'mainnet' && !options.dryRun && !options.yes) {
    throw new Error('Mainnet deployment requires --yes');
  }

  const selected = selectChains(profile, options.chain);
  assertFreshDeploymentTargets(options.profile, selected, options);
  const results = [];
  for (const chain of selected) {
    console.log(`[deploy-chains] preflight ${chain.id}`);
    const result = chain.kind === 'tron' ? await deployTron(chain, options) : await deployEvm(chain, options);
    results.push(result);
    console.log(`[deploy-chains] ${chain.id} ${options.dryRun ? 'dry-run ok' : 'deployed'}`);
    if (!options.dryRun) {
      // A multi-chain broadcast cannot be transactionally atomic. Persist each
      // completed immutable graph before touching the next chain so a process
      // crash never turns a paid deployment into an unknown target that gets
      // redeployed by accident. Jurisdiction activation still happens only
      // after the whole selected matrix succeeds below.
      writeDeploymentOutputs(options.profile, [result], false);
    }
  }

  if (options.dryRun) {
    console.log(
      JSON.stringify(
        {
          profile: options.profile,
          dryRun: true,
          chains: results.map(result => ({
            id: result.chain.id,
            chainId: result.preflight.chainId,
            rpc: result.preflight.url,
            ...(result.preflight.solidifiedBlock ? { solidifiedBlock: result.preflight.solidifiedBlock } : {}),
          })),
        },
        null,
        2,
      ),
    );
    return;
  }

  writeDeploymentOutputs(options.profile, results, options.writeJurisdictions);
};

if (require.main === module) {
  main().catch(error => {
    console.error(error?.stack || error?.message || error);
    process.exit(1);
  });
}

module.exports = {
  jurisdictionEntry,
  deployTron,
  prepareTronContract,
  deployTronContract,
  tronRuntimeCodeHash,
  evmTokensFor,
  preflightEvmToken,
  preflightTronToken,
  profiles,
};
