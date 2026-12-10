import {
  requireArray,
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireExactBoundaryKeys,
  requireString,
} from '../../protocol/boundary/boundary-primitives';

const requireDenseArray = (value: unknown, code: string): unknown[] => {
  const list = requireArray(value, code);
  for (let index = 0; index < list.length; index += 1) {
    if (!(index in list)) throw new Error(`${code}_${index}_SPARSE`);
  }
  return list;
};

const requireDenseTuple = (value: unknown, code: string): [unknown, unknown] => {
  if (!Array.isArray(value) || value.length !== 2 || !(0 in value) || !(1 in value)) {
    throw new Error(code);
  }
  return [value[0], value[1]];
};

const validateNumberStringTuple = (value: unknown, code: string): void => {
  for (const [index, entry] of requireDenseArray(value, code).entries()) {
    const [num, str] = requireDenseTuple(entry, `${code}_${index}_TUPLE`);
    requireBoundaryInteger(num, `${code}_${index}_NUMBER`, 0);
    requireString(str, `${code}_${index}_STRING`);
  }
};

const validateReceipt = (value: unknown, code: string): void => {
  const receipt = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(receipt, [
    'transactionHash', 'data', 'blockNumber', 'blockHash', 'from', 'to', 'contractAddress',
    'status', 'type', 'transactionIndex', 'cumulativeGasUsed', 'logsBloom', 'logs',
  ], [], `${code}_FIELDS`);
  for (const field of ['transactionHash', 'data', 'blockHash', 'from', 'cumulativeGasUsed', 'logsBloom']) {
    requireString(receipt[field], `${code}_${field.toUpperCase()}`);
  }
  for (const field of ['to', 'contractAddress']) {
    if (receipt[field] !== null) requireString(receipt[field], `${code}_${field.toUpperCase()}`);
  }
  for (const field of ['blockNumber', 'status', 'type', 'transactionIndex']) {
    requireBoundaryInteger(receipt[field], `${code}_${field.toUpperCase()}`, 0);
  }
  for (const [index, raw] of requireDenseArray(receipt['logs'], `${code}_LOGS`).entries()) {
    const log = requireBoundaryRecord(raw, `${code}_LOG_${index}`);
    requireExactBoundaryKeys(
      log,
      ['address', 'topics', 'data', 'blockNumber', 'transactionHash', 'logIndex'],
      [],
      `${code}_LOG_${index}_FIELDS`,
    );
    requireString(log['address'], `${code}_LOG_${index}_ADDRESS`);
    const topics = requireDenseArray(log['topics'], `${code}_LOG_${index}_TOPICS`);
    for (let topicIndex = 0; topicIndex < topics.length; topicIndex += 1) {
      requireString(topics[topicIndex], `${code}_LOG_${index}_TOPIC_${topicIndex}`);
    }
    requireString(log['data'], `${code}_LOG_${index}_DATA`);
    requireBoundaryInteger(log['blockNumber'], `${code}_LOG_${index}_BLOCK`, 0);
    requireString(log['transactionHash'], `${code}_LOG_${index}_TX`);
    requireBoundaryInteger(log['logIndex'], `${code}_LOG_${index}_INDEX`, 0);
  }
};

export const validateBrowserVmState = (value: unknown, code: string): void => {
  const state = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(
    state,
    ['chainId', 'stateRoot', 'trieData', 'nonce', 'chain', 'addresses'],
    ['version', 'entityRegistryDeploymentBlock'],
    `${code}_FIELDS`,
  );
  if (Object.hasOwn(state, 'version') && state['version'] !== undefined) {
    requireBoundaryInteger(state['version'], `${code}_VERSION`, 1);
  }
  requireBoundaryInteger(state['chainId'], `${code}_CHAIN_ID`, 1);
  requireString(state['stateRoot'], `${code}_STATE_ROOT`);
  for (const [index, entry] of requireDenseArray(state['trieData'], `${code}_TRIE`).entries()) {
    const [key, val] = requireDenseTuple(entry, `${code}_TRIE_${index}_TUPLE`);
    requireString(key, `${code}_TRIE_${index}_KEY`);
    requireString(val, `${code}_TRIE_${index}_VALUE`);
  }
  requireString(state['nonce'], `${code}_NONCE`);
  if (Object.hasOwn(state, 'entityRegistryDeploymentBlock') && state['entityRegistryDeploymentBlock'] !== undefined) {
    requireBoundaryInteger(state['entityRegistryDeploymentBlock'], `${code}_DEPLOYMENT_BLOCK`, 0);
  }
  const chain = requireBoundaryRecord(state['chain'], `${code}_CHAIN`);
  requireExactBoundaryKeys(chain, [
    'blockHeight', 'blockHash', 'blockTimestamp', 'entityRegistryDeploymentBlock',
    'blockHashes', 'blockReceiptRoots', 'txReceipts',
  ], [], `${code}_CHAIN_FIELDS`);
  requireBoundaryInteger(chain['blockHeight'], `${code}_CHAIN_HEIGHT`, 0);
  requireString(chain['blockHash'], `${code}_CHAIN_HASH`);
  requireBoundaryInteger(chain['blockTimestamp'], `${code}_CHAIN_TIMESTAMP`, 0);
  requireBoundaryInteger(chain['entityRegistryDeploymentBlock'], `${code}_CHAIN_DEPLOYMENT_BLOCK`, 0);
  validateNumberStringTuple(chain['blockHashes'], `${code}_CHAIN_BLOCK_HASHES`);
  validateNumberStringTuple(chain['blockReceiptRoots'], `${code}_CHAIN_RECEIPT_ROOTS`);
  for (const [index, entry] of requireDenseArray(chain['txReceipts'], `${code}_CHAIN_RECEIPTS`).entries()) {
    const [hash, receipt] = requireDenseTuple(entry, `${code}_CHAIN_RECEIPT_${index}_TUPLE`);
    requireString(hash, `${code}_CHAIN_RECEIPT_${index}_HASH`);
    validateReceipt(receipt, `${code}_CHAIN_RECEIPT_${index}_VALUE`);
  }
  const addresses = requireBoundaryRecord(state['addresses'], `${code}_ADDRESSES`);
  requireExactBoundaryKeys(addresses, ['depository', 'entityRegistry'], [], `${code}_ADDRESSES_FIELDS`);
  requireString(addresses['depository'], `${code}_DEPOSITORY`);
  requireString(addresses['entityRegistry'], `${code}_ENTITY_REGISTRY`);
};
