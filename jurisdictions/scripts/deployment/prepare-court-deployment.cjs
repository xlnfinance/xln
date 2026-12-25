const { checkRuntimeSize } = require('../../../core/jurisdiction/adapter/stack-manager/artifacts.ts');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { parseArgs } = require('node:util');
const ethers = require('ethers');
const { ContractFactory, ZeroAddress, getAddress, getCreateAddress, getUint, isAddress, keccak256, toQuantity } = ethers;
const { linkBytecode } = require('solc/linker');
const {
  computeFoundationActionHash, foundationEntityId, foundationRegisterTokenAction,
  parseFoundationBoardSpec, resolveInitialFoundationBoard, tokenListingArgumentsHash,
} = require('../foundation-hanko.cjs');

const COURT_ARTIFACT = 'solidity/Court.sol:Court';
const HANKO_ARTIFACT = 'solidity/HankoVerifier.sol:HankoVerifier';
const REGISTRY_OPS_ARTIFACT = 'solidity/EntityRegistryOps.sol:EntityRegistryOps';
const REGISTRY_ARTIFACT = 'solidity/EntityRegistry.sol:EntityRegistry';

// The live deployer and the offline draft use the same unlinked, zero-argument library factory.
const courtFactory = (artifact, signer = null) => {
  if (`${artifact.sourceName}:${artifact.contractName}` !== COURT_ARTIFACT ||
      !/^0x(?:[0-9a-f]{2})+$/i.test(artifact.bytecode) || Object.keys(artifact.linkReferences).length !== 0) {
    throw new Error('COURT_DEPLOYMENT_ARTIFACT_INVALID');
  }
  const factory = new ContractFactory(artifact.abi, artifact.bytecode, signer);
  if (factory.interface.deploy.inputs.length !== 0) throw new Error('COURT_CONSTRUCTOR_CHANGED');
  return factory;
};

const transactionEnvelope = ({ chainId, from, nonce }, contract) => {
  const chain = getUint(chainId, 'chainId');
  const sequence = getUint(nonce, 'nonce');
  const sender = getAddress(from);
  if (chain === 0n || chain >= 1n << 256n) throw new Error('COURT_DEPLOYMENT_CHAIN_ID_INVALID');
  if (sequence >= (1n << 64n) - 1n) {
    throw new Error(contract === COURT_ARTIFACT ? 'COURT_DEPLOYMENT_NONCE_INVALID' : 'FOUNDATION_DEPLOYMENT_NONCE_INVALID');
  }
  if (sender === ZeroAddress) throw new Error('COURT_DEPLOYMENT_SENDER_REQUIRED');
  return { type: '0x2', chainId: toQuantity(chain), nonce: toQuantity(sequence), from: sender };
};

const readArtifact = contract => {
  const [sourceName, contractName] = contract.split(':');
  const artifact = readFileSync(join(__dirname, '../../artifacts', sourceName, contractName + '.json'));
  const parsed = JSON.parse(artifact.toString('utf8'));
  if (parsed.sourceName !== sourceName || parsed.contractName !== contractName) throw new Error('DEPLOYMENT_ARTIFACT_ID_MISMATCH');
  checkRuntimeSize(contractName, parsed.deployedBytecode);
  return { bytes: artifact, parsed };
};

const prepareCreate = async (inputs, contract, makeFactory, args = []) => {
  const envelope = transactionEnvelope(inputs, contract);
  const { bytes, parsed } = readArtifact(contract);
  const factory = makeFactory(parsed);
  const { data } = await factory.getDeployTransaction(...args);
  const transaction = Object.freeze({
    ...envelope, to: null, value: '0x0', data,
  });
  return Object.freeze({
    contract,
    artifactSha256: createHash('sha256').update(bytes).digest('hex'),
    initCodeKeccak256: keccak256(data),
    predictedAddress: getCreateAddress({ from: envelope.from, nonce: envelope.nonce }),
    gasQuote: null,
    transaction,
  });
};

const prepareCourtDeployment = inputs => prepareCreate(inputs, COURT_ARTIFACT, courtFactory);

// Match Hardhat's compiler reference table, then check the actual linked slots before computing CREATE data.
const linkedFactory = (artifact, addresses) => {
  const libraries = {};
  const unused = new Set(Object.keys(addresses));
  const slots = [];
  for (const [source, refs] of Object.entries(artifact.linkReferences)) {
    libraries[source] = {};
    for (const [name, ranges] of Object.entries(refs)) {
      const id = source + ':' + name;
      if (!unused.delete(id) || !ranges.length) throw new Error('DEPLOYMENT_LIBRARY_MISMATCH:' + id);
      const address = addresses[id];
      libraries[source][name] = address;
      for (const ref of ranges) slots.push({ ...ref, address });
    }
  }
  if (unused.size) throw new Error('DEPLOYMENT_LIBRARY_MISMATCH');
  const linked = linkBytecode(artifact.bytecode, libraries);
  if (slots.length && linked === artifact.bytecode) throw new Error('DEPLOYMENT_LIBRARY_MISMATCH');
  for (const { start, length, address } of slots) {
    if (length !== 20 || ethers.dataSlice(linked, start, start + length).toLowerCase() !== address.toLowerCase()) {
      throw new Error('DEPLOYMENT_LIBRARY_SLOT_MISMATCH');
    }
  }
  return new ContractFactory(artifact.abi, linked);
};

const prepareFoundationDeployments = async ({ chainId, from, nonce, foundation, boardJson }) => {
  const recipient = getAddress(foundation);
  if (recipient === ZeroAddress) throw new Error('FOUNDATION_RECIPIENT_ZERO');
  if (boardJson !== undefined && (typeof boardJson !== 'string' || !boardJson.trim())) {
    throw new Error('FOUNDATION_BOARD_JSON_OBJECT_REQUIRED');
  }
  // The offline draft depends only on explicit public inputs, including the default 1-of-1 board.
  const board = parseFoundationBoardSpec(ethers, recipient, boardJson ?? '');
  const encodedBoard = resolveInitialFoundationBoard(ethers, recipient, board);
  const start = getUint(nonce, 'nonce');
  const inputs = { chainId, from, nonce: start };
  const court = await prepareCourtDeployment(inputs);
  const hanko = await prepareCreate({ ...inputs, nonce: start + 1n }, HANKO_ARTIFACT,
    artifact => new ContractFactory(artifact.abi, artifact.bytecode));
  const registryOps = await prepareCreate({ ...inputs, nonce: start + 2n }, REGISTRY_OPS_ARTIFACT,
    artifact => new ContractFactory(artifact.abi, artifact.bytecode));
  const registry = await prepareCreate({ ...inputs, nonce: start + 3n }, REGISTRY_ARTIFACT,
    artifact => linkedFactory(artifact, {
      ['project/' + HANKO_ARTIFACT]: hanko.predictedAddress,
      ['project/' + REGISTRY_OPS_ARTIFACT]: registryOps.predictedAddress,
    }), [recipient, encodedBoard]);
  return {
    scope: 'first_four_evm_creates',
    genesis: { foundationRecipient: recipient, board, boardHash: keccak256(encodedBoard) },
    drafts: [court, hanko, registryOps, registry],
  };
};

// The array order is the listing order, so it fixes the token ids. USDT must be
// id 1: signed jurisdiction announcements and the market cap read it there.
const requireTokenList = (tokens, chainId) => {
  if (!Array.isArray(tokens) || tokens[0]?.symbol !== 'USDT' || tokens[0].decimals !== 6) {
    throw new Error('LISTED_TOKENS_USDT_FIRST_REQUIRED');
  }
  const seen = new Set();
  return tokens.map(({ symbol, decimals, ...source }, index) => {
    if (typeof symbol !== 'string' || !/^[A-Z0-9]+$/.test(symbol) || !Number.isInteger(decimals)) {
      throw new Error(`LISTED_TOKEN_INVALID:${index + 1}`);
    }
    const deployTestToken = source.deployTestToken === true;
    if (deployTestToken && (index !== 0 || getUint(chainId) === 1n)) throw new Error(`LISTED_TOKEN_ADDRESS_REQUIRED:${symbol}`);
    if (Object.keys(source).join() !== (deployTestToken ? 'deployTestToken' : 'address')) throw new Error(`LISTED_TOKEN_FIELDS_INVALID:${symbol}`);
    if (!deployTestToken && (!isAddress(source.address) || getAddress(source.address) === ZeroAddress)) {
      throw new Error(`LISTED_TOKEN_ADDRESS_INVALID:${symbol}`);
    }
    const token = deployTestToken ? { symbol, decimals, deployTestToken } : { symbol, decimals, address: getAddress(source.address) };
    if (seen.has(symbol) || seen.has(token.address)) throw new Error(`LISTED_TOKEN_DUPLICATE:${symbol}`);
    seen.add(symbol).add(token.address);
    return token;
  });
};

const prepareStackDeployment = async inputs => {
  const { chainId, from, nonce, foundation } = inputs;
  const sender = getAddress(from);
  if (getAddress(foundation) !== sender) throw new Error('FOUNDATION_BINDING_SIGNER_MISMATCH');
  const tokens = requireTokenList(inputs.tokens, chainId);
  const { genesis, drafts } = await prepareFoundationDeployments(inputs);
  const start = getUint(nonce, 'nonce');
  const next = (offset = 0) => ({ chainId, from: sender, nonce: start + BigInt(drafts.length + offset) });
  const create = async (contract, addresses = {}, args = []) => {
    const draft = await prepareCreate(next(), contract, artifact => linkedFactory(artifact, addresses), args);
    drafts.push(draft);
    return draft.predictedAddress;
  };
  const registry = drafts[3].predictedAddress;
  const evaluator = await create('solidity/ClauseEvaluator.sol:ClauseEvaluator');
  const libraries = { ['project/' + COURT_ARTIFACT]: drafts[0].predictedAddress };
  for (const contract of [
    'solidity/DepositoryOps.sol:DepositoryOps',
    'solidity/HashLadderRegistry.sol:HashLadderRegistry',
  ]) {
    libraries['project/' + contract] = await create(contract);
  }
  const depository = await create('solidity/Depository.sol:Depository', libraries, [registry, evaluator]);
  const iface = new ethers.Interface(readArtifact(REGISTRY_ARTIFACT).parsed.abi);
  const data = iface.encodeFunctionData('bindShareDepository', [depository]);
  drafts.push({
    contract: REGISTRY_ARTIFACT, method: 'bindShareDepository', calldataKeccak256: keccak256(data), gasQuote: null,
    transaction: { ...transactionEnvelope(next(), REGISTRY_ARTIFACT), to: registry, value: '0x0', data },
  });
  const testTokenAddress = tokens[0].deployTestToken ? await create('solidity/ERC20Mock.sol:ERC20Mock', {},
    ['Tether USD Test', 'USDT', 6, ethers.parseUnits('1000000', 6)]) : undefined;
  if (tokens.some(({ address }) => address && drafts.some(draft => draft.predictedAddress === address))) {
    throw new Error('DEPLOYMENT_EXISTING_TOKEN_COLLIDES_WITH_CREATE');
  }

  // Fresh registry: entity #1 starts at action nonce zero. Binding consumes an EOA nonce only.
  const listings = tokens.map(({ address = testTokenAddress, decimals }, i) => {
    const actionNonce = BigInt(i + 1);
    const actionType = foundationRegisterTokenAction(ethers);
    const argumentsHash = tokenListingArgumentsHash(ethers, { depository, tokenType: 0, contractAddress: address, externalTokenId: 0 });
    const actionHash = computeFoundationActionHash(ethers, { chainId, entityRegistryAddress: registry, actionType, argumentsHash, actionNonce });
    return {
      status: 'foundation_hanko_required', method: 'foundationRegisterExternalToken',
      registry, depository, tokenType: 0, contractAddress: address, externalTokenId: '0',
      expectedDecimals: decimals, expectedTokenId: i + 1, foundationEntityId: foundationEntityId(ethers),
      actionType, actionNonce: actionNonce.toString(), argumentsHash, actionHash,
      sender, reservedEoaNonce: transactionEnvelope(next(i), REGISTRY_ARTIFACT).nonce,
    };
  });
  return { scope: 'evm_stack_and_binding', genesis, drafts, listings };
};

module.exports = {
  COURT_ARTIFACT, courtFactory, requireTokenList, prepareCourtDeployment, prepareFoundationDeployments, prepareStackDeployment,
};

if (require.main === module) {
  (async () => {
    const { values } = parseArgs({ options: {
      'chain-id': { type: 'string' }, from: { type: 'string' }, nonce: { type: 'string' },
      foundation: { type: 'string' }, 'foundation-board': { type: 'string' }, 'full-stack': { type: 'string' },
    } });
    if (!values['chain-id'] || !values.from || !values.nonce) {
      throw new Error('Usage: bun scripts/deployment/prepare-court-deployment.cjs --chain-id <id> --from <public-address> --nonce <nonce> [--foundation <public-address> [--foundation-board <file>] [--full-stack <tokens.json>]]');
    }
    const inputs = { chainId: values['chain-id'], from: values.from, nonce: values.nonce };
    const boardFile = values['foundation-board'];
    const graph = values['full-stack'];
    if ((boardFile !== undefined || graph !== undefined) && values.foundation === undefined) throw new Error('FOUNDATION_RECIPIENT_REQUIRED');
    const authority = { ...inputs, foundation: values.foundation, boardJson: boardFile === undefined ? undefined : readFileSync(boardFile, 'utf8') };
    let draft;
    if (graph !== undefined) draft = await prepareStackDeployment({ ...authority, tokens: JSON.parse(readFileSync(graph, 'utf8')) });
    else if (values.foundation !== undefined) draft = await prepareFoundationDeployments(authority);
    else draft = await prepareCourtDeployment(inputs);
    console.log(JSON.stringify(draft, null, 2));
  })().catch(error => { console.error(error.message); process.exitCode = 1; });
}
