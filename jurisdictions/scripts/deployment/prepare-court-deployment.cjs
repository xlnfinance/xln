const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { parseArgs } = require('node:util');
const ethers = require('ethers');
const { ContractFactory, ZeroAddress, getAddress, getCreateAddress, getUint, keccak256, toQuantity } = ethers;
const { linkBytecode } = require('solc/linker');
const { parseFoundationBoardSpec, resolveInitialFoundationBoard } = require('../foundation-hanko.cjs');

const COURT_ARTIFACT = 'solidity/Court.sol:Court';
const HANKO_ARTIFACT = 'solidity/HankoVerifier.sol:HankoVerifier';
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

const prepareCreate = async ({ chainId, from, nonce }, contract, makeFactory, args = []) => {
  const chain = getUint(chainId, 'chainId');
  const sequence = getUint(nonce, 'nonce');
  const sender = getAddress(from);
  if (chain === 0n || chain >= 1n << 256n) throw new Error('COURT_DEPLOYMENT_CHAIN_ID_INVALID');
  if (sequence >= (1n << 64n) - 1n) {
    throw new Error(contract === COURT_ARTIFACT ? 'COURT_DEPLOYMENT_NONCE_INVALID' : 'FOUNDATION_DEPLOYMENT_NONCE_INVALID');
  }
  if (sender === ZeroAddress) throw new Error('COURT_DEPLOYMENT_SENDER_REQUIRED');
  const [sourceName, contractName] = contract.split(':');
  const artifact = readFileSync(join(__dirname, '../../artifacts', sourceName, contractName + '.json'));
  const parsed = JSON.parse(artifact.toString('utf8'));
  if (parsed.sourceName !== sourceName || parsed.contractName !== contractName) throw new Error('DEPLOYMENT_ARTIFACT_ID_MISMATCH');
  const factory = makeFactory(parsed);
  const { data } = await factory.getDeployTransaction(...args);
  const transaction = Object.freeze({
    type: '0x2', chainId: toQuantity(chain), nonce: toQuantity(sequence), from: sender, to: null, value: '0x0', data,
  });
  return Object.freeze({
    contract,
    artifactSha256: createHash('sha256').update(artifact).digest('hex'),
    initCodeKeccak256: keccak256(data),
    predictedAddress: getCreateAddress({ from: sender, nonce: sequence }),
    gasQuote: null,
    transaction,
  });
};

const prepareCourtDeployment = inputs => prepareCreate(inputs, COURT_ARTIFACT, courtFactory);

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
  const registry = await prepareCreate({ ...inputs, nonce: start + 2n }, REGISTRY_ARTIFACT, artifact => {
    // solc's hashed placeholder uses Hardhat's compiler source name, including its project/ prefix.
    const source = 'project/solidity/HankoVerifier.sol';
    const refs = artifact.linkReferences;
    if (Object.keys(refs).length !== 1 || Object.keys(refs[source] ?? {}).length !== 1 || !refs[source]?.HankoVerifier?.length) {
      throw new Error('ENTITY_REGISTRY_HANKO_LINK_REQUIRED');
    }
    const linked = linkBytecode(artifact.bytecode, { [source]: { HankoVerifier: hanko.predictedAddress } });
    if (linked === artifact.bytecode) throw new Error('ENTITY_REGISTRY_HANKO_LINK_REQUIRED');
    return new ContractFactory(artifact.abi, linked);
  }, [recipient, encodedBoard]);
  return {
    scope: 'first_three_evm_creates',
    genesis: { foundationRecipient: recipient, board, boardHash: keccak256(encodedBoard) },
    drafts: [court, hanko, registry],
  };
};

module.exports = { COURT_ARTIFACT, courtFactory, prepareCourtDeployment, prepareFoundationDeployments };

if (require.main === module) {
  (async () => {
    const { values } = parseArgs({ options: {
      'chain-id': { type: 'string' }, from: { type: 'string' }, nonce: { type: 'string' },
      foundation: { type: 'string' }, 'foundation-board': { type: 'string' },
    } });
    if (!values['chain-id'] || !values.from || !values.nonce) {
      throw new Error('Usage: bun scripts/deployment/prepare-court-deployment.cjs --chain-id <id> --from <public-address> --nonce <nonce> [--foundation <public-address> [--foundation-board <file>]]');
    }
    const inputs = { chainId: values['chain-id'], from: values.from, nonce: values.nonce };
    const boardFile = values['foundation-board'];
    if (boardFile !== undefined && values.foundation === undefined) throw new Error('FOUNDATION_RECIPIENT_REQUIRED');
    const draft = values.foundation === undefined ? await prepareCourtDeployment(inputs) : await prepareFoundationDeployments({
      ...inputs, foundation: values.foundation, boardJson: boardFile === undefined ? undefined : readFileSync(boardFile, 'utf8'),
    });
    console.log(JSON.stringify(draft, null, 2));
  })().catch(error => { console.error(error.message); process.exitCode = 1; });
}
