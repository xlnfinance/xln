const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { parseArgs } = require('node:util');
const { ContractFactory, ZeroAddress, getAddress, getCreateAddress, getUint, keccak256, toQuantity } = require('ethers');

const COURT_ARTIFACT = 'solidity/Court.sol:Court';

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

const prepareCourtDeployment = async ({ chainId, from, nonce }) => {
  const chain = getUint(chainId, 'chainId');
  const sequence = getUint(nonce, 'nonce');
  const sender = getAddress(from);
  if (chain === 0n || chain >= 1n << 256n) throw new Error('COURT_DEPLOYMENT_CHAIN_ID_INVALID');
  if (sequence >= (1n << 64n) - 1n) throw new Error('COURT_DEPLOYMENT_NONCE_INVALID');
  if (sender === ZeroAddress) throw new Error('COURT_DEPLOYMENT_SENDER_REQUIRED');
  const [sourceName, contractName] = COURT_ARTIFACT.split(':');
  const artifact = readFileSync(join(__dirname, '../../artifacts', sourceName, contractName + '.json'));
  const factory = courtFactory(JSON.parse(artifact.toString('utf8')));
  const { data } = await factory.getDeployTransaction();
  const transaction = Object.freeze({
    type: '0x2', chainId: toQuantity(chain), nonce: toQuantity(sequence), from: sender, to: null, value: '0x0', data,
  });
  return Object.freeze({
    contract: COURT_ARTIFACT,
    artifactSha256: createHash('sha256').update(artifact).digest('hex'),
    initCodeKeccak256: keccak256(data),
    predictedAddress: getCreateAddress({ from: sender, nonce: sequence }),
    gasQuote: null,
    transaction,
  });
};

module.exports = { COURT_ARTIFACT, courtFactory, prepareCourtDeployment };

if (require.main === module) {
  (async () => {
    const { values } = parseArgs({ options: {
      'chain-id': { type: 'string' }, from: { type: 'string' }, nonce: { type: 'string' },
    } });
    if (!values['chain-id'] || !values.from || !values.nonce) {
      throw new Error('Usage: bun scripts/deployment/prepare-court-deployment.cjs --chain-id <id> --from <public-address> --nonce <nonce>');
    }
    const draft = await prepareCourtDeployment({ chainId: values['chain-id'], from: values.from, nonce: values.nonce });
    console.log(JSON.stringify(draft, null, 2));
  })().catch(error => { console.error(error.message); process.exitCode = 1; });
}
