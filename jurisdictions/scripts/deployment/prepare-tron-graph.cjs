const { ethers } = require('ethers');
const { TronWeb, providers } = require('tronweb');
const { parseNativeTronHeader, assertTronRpcHeaderBinding } = require('../../../core/jurisdiction/adapter/operations/tron-authority.ts');
const { TRON_MAX_FEE_LIMIT_SUN, tronTaposFromNativeHeader } = require('../../../core/protocol/wire/tron-transaction.ts');
const { parseFoundationBoardSpec, resolveInitialFoundationBoard } = require('../foundation-hanko.cjs');

const onlyFields = (object, fields, error) => {
  if (!object || typeof object !== 'object' || Array.isArray(object) || Object.keys(object).some(key => !fields.includes(key))) {
    throw new Error(error);
  }
};
const integer = (value, min, max, field) => {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error('TRON_OFFLINE_INVALID:' + field);
  return value;
};

// The SDK requires a provider to instantiate its protobuf builder. A network lookup is never valid in this mode.
class OfflineProvider extends providers.HttpProvider {
  request() { throw new Error('TRON_OFFLINE_NODE_REQUEST'); }
}

const prepareTronGraph = async (chain, input, { createTronStack, prepareTronContract, tronAddressInfo }) => {
  onlyFields(input, ['chainId', 'deployer', 'nativeBlock', 'rpcBlock', 'expiration', 'resources', 'board'], 'TRON_OFFLINE_INPUT_INVALID');
  const id = input.chainId;
  if (!(Number.isSafeInteger(id) || (typeof id === 'string' && /^(0x[0-9a-f]+|[0-9]+)$/i.test(id))) ||
      BigInt(id) !== BigInt(chain.chainId)) throw new Error('TRON_OFFLINE_CHAIN_ID_MISMATCH');
  const native = parseNativeTronHeader(input.nativeBlock);
  assertTronRpcHeaderBinding(native, input.rpcBlock);
  // java-tron's MAXIMUM_TIME_UNTIL_EXPIRATION is one day. Never replace an operator's header with the local clock.
  const expiration = integer(input.expiration, native.timestamp + 1, native.timestamp + 86_400_000, 'expiration');
  const blockHeader = tronTaposFromNativeHeader(native, expiration);
  const resources = input.resources;
  onlyFields(resources, ['feeLimit', 'userFeePercentage', 'originEnergyLimit'], 'TRON_OFFLINE_RESOURCES_REQUIRED');
  integer(resources.feeLimit, 1, TRON_MAX_FEE_LIMIT_SUN, 'feeLimit');
  integer(resources.userFeePercentage, 0, 100, 'userFeePercentage');
  // TronWeb replaces zero originEnergyLimit with its default.
  integer(resources.originEnergyLimit, 1, 10_000_000, 'originEnergyLimit');
  const node = new OfflineProvider('http://127.0.0.1:1');
  const client = new TronWeb({ fullNode: node, solidityNode: node, eventServer: node });
  if (typeof input.deployer !== 'string' || !(input.deployer.startsWith('T') || /^(?:0x)?41[0-9a-f]{40}$/i.test(input.deployer))) {
    throw new Error('TRON_OFFLINE_DEPLOYER_INVALID');
  }
  const address = input.deployer.replace(/^0x/i, '');
  if (!TronWeb.isAddress(address)) throw new Error('TRON_OFFLINE_DEPLOYER_INVALID');
  const owner = tronAddressInfo(client, address);
  if (owner.evm.toLowerCase() === ethers.ZeroAddress) throw new Error('TRON_OFFLINE_DEPLOYER_INVALID');
  client.setAddress(owner.base58);
  const board = parseFoundationBoardSpec(ethers, owner.evm, input.board === undefined ? '' : JSON.stringify(input.board));
  const genesisBoard = resolveInitialFoundationBoard(ethers, owner.evm, board);
  const build = async (contract, parameters = [], libraries = {}) => {
    const transaction = await prepareTronContract(client, contract, parameters, libraries, blockHeader, resources);
    const predicted = tronAddressInfo(client, transaction.contract_address);
    const initCode = transaction.raw_data.contract[0].parameter.value.new_contract.bytecode;
    return { ...predicted, contract, initCodeKeccak256: ethers.keccak256('0x' + initCode), transaction };
  };
  const graph = await createTronStack(build, owner.base58, genesisBoard);
  return {
    scope: 'eight_unsigned_native_creates', network: chain.id, chainId: chain.chainId,
    referenceBlock: native, blockHeader, resources, deployer: owner,
    genesis: { foundationRecipient: owner, board, boardHash: ethers.keccak256(genesisBoard) },
    drafts: Object.values(graph),
    remaining: ['confirm_create_receipts_and_runtime', 'bind_share_depository', `list_${chain.tokens.map(token => token.symbol).join('_and_')}_with_foundation_hankos`],
    activation: 'not_started',
  };
};

module.exports = { prepareTronGraph };
