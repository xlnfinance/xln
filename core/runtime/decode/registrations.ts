import type { UsdReferenceToken } from '../../protocol/config/jurisdiction-config';
import { normalizeUsdReferenceTokens } from '../../jurisdiction/machine/config/usd-reference-rate';
import {
  requireArray,
  requireBigInt,
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireExactBoundaryKeys,
  requireFiniteNumber,
  requireString,
  requireStringArray,
} from '../../protocol/boundary-validation';

const validateJurisdictionConfig = (value: unknown, code: string): void => {
  const jurisdiction = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(jurisdiction, ['address', 'name', 'entityRegistryAddress', 'depositoryAddress'], [
    'chainId', 'blockTimeMs', 'registrationBlock', 'entityRegistryDeploymentBlock',
    'accountDisputeFloorSeconds', 'rebalancePolicyUsd', 'usdReferenceTokens',
  ], `${code}_FIELDS`);
  for (const field of ['address', 'name', 'entityRegistryAddress', 'depositoryAddress']) {
    requireString(jurisdiction[field], `${code}_${field.toUpperCase()}`);
  }
  for (const field of [
    'chainId', 'blockTimeMs', 'registrationBlock', 'entityRegistryDeploymentBlock', 'accountDisputeFloorSeconds',
  ]) {
    if (jurisdiction[field] !== undefined) requireBoundaryInteger(jurisdiction[field], `${code}_${field.toUpperCase()}`);
  }
  if (jurisdiction['accountDisputeFloorSeconds'] !== undefined) {
    requireBoundaryInteger(jurisdiction['accountDisputeFloorSeconds'], `${code}_ACCOUNTDISPUTEFLOORSECONDS`, 1);
  }
  if (jurisdiction['rebalancePolicyUsd'] !== undefined) {
    const policy = requireBoundaryRecord(jurisdiction['rebalancePolicyUsd'], `${code}_REBALANCE`);
    requireExactBoundaryKeys(policy, ['r2cRequestSoftLimit', 'hardLimit', 'maxFee'], [], `${code}_REBALANCE_FIELDS`);
    for (const field of ['r2cRequestSoftLimit', 'hardLimit', 'maxFee']) {
      if (typeof policy[field] !== 'number' || !Number.isFinite(policy[field])) throw new Error(`${code}_REBALANCE_${field}`);
    }
  }
  if (jurisdiction['usdReferenceTokens'] !== undefined) {
    validateUsdReferenceTokens(jurisdiction['usdReferenceTokens'], `${code}_USD_REFERENCE_TOKENS`);
  }
};

export const validateUsdReferenceTokens = (value: unknown, code: string): void => {
  const rows = requireArray(value, code).map((raw, index) => {
    const row = requireBoundaryRecord(raw, `${code}_${index}`);
    requireExactBoundaryKeys(row, ['asset', 'tokenId', 'address'], [], `${code}_${index}_FIELDS`);
    const asset = requireString(row['asset'], `${code}_${index}_ASSET`);
    const tokenId = requireBoundaryInteger(row['tokenId'], `${code}_${index}_ID`, 1);
    const address = requireString(row['address'], `${code}_${index}_ADDRESS`);
    return { asset, tokenId, address } as UsdReferenceToken;
  });
  normalizeUsdReferenceTokens(rows);
};

export const validateConsensusConfig = (value: unknown, code: string): void => {
  const config = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(config, ['mode', 'threshold', 'validators', 'shares'], ['jurisdiction'], `${code}_FIELDS`);
  if (config['mode'] !== 'proposer-based' && config['mode'] !== 'gossip-based') throw new Error(`${code}_MODE`);
  requireBigInt(config['threshold'], `${code}_THRESHOLD`, 1n);
  requireStringArray(config['validators'], `${code}_VALIDATORS`);
  const shares = requireBoundaryRecord(config['shares'], `${code}_SHARES`);
  for (const [validator, share] of Object.entries(shares)) {
    requireString(validator, `${code}_SHARE_VALIDATOR`);
    requireBigInt(share, `${code}_SHARE_${validator}`, 1n);
  }
  if (config['jurisdiction'] !== undefined) validateJurisdictionConfig(config['jurisdiction'], `${code}_JURISDICTION`);
};

export const validateEntityPosition = (value: unknown, code: string): void => {
  const position = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(position, ['x', 'y', 'z'], ['jurisdiction'], `${code}_FIELDS`);
  for (const axis of ['x', 'y', 'z']) requireFiniteNumber(position[axis], `${code}_${axis.toUpperCase()}`);
  if (position['jurisdiction'] !== undefined) requireString(position['jurisdiction'], `${code}_JURISDICTION`);
};

export const validateJurisdictionImportRequest = (value: unknown, code: string): void => {
  const request = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(request, ['name', 'chainId', 'ticker', 'rpcs'], [
    'entityRegistryDeploymentBlock', 'blockTimeMs', 'rpcPolicy', 'watcherReads', 'contracts', 'tokens',
  ], `${code}_FIELDS`);
  requireString(request['name'], `${code}_NAME`);
  requireBoundaryInteger(request['chainId'], `${code}_CHAIN_ID`);
  requireString(request['ticker'], `${code}_TICKER`);
  requireStringArray(request['rpcs'], `${code}_RPCS`);
  for (const field of ['entityRegistryDeploymentBlock', 'blockTimeMs']) {
    if (request[field] !== undefined) requireBoundaryInteger(request[field], `${code}_${field.toUpperCase()}`);
  }
  if (request['rpcPolicy'] !== undefined && request['rpcPolicy'] !== 'single' && request['rpcPolicy'] !== 'failover') {
    const policy = requireBoundaryRecord(request['rpcPolicy'], `${code}_RPC_POLICY`);
    requireExactBoundaryKeys(policy, ['mode', 'min'], [], `${code}_RPC_POLICY_FIELDS`);
    if (policy['mode'] !== 'quorum') throw new Error(`${code}_RPC_POLICY_MODE`);
    requireBoundaryInteger(policy['min'], `${code}_RPC_POLICY_MIN`, 1);
  }
  if (request['watcherReads'] !== undefined && request['watcherReads'] !== 'event-list' && request['watcherReads'] !== 'every-block') {
    throw new Error(`${code}_WATCHER_READS`);
  }
  if (request['contracts'] !== undefined) {
    const contracts = requireBoundaryRecord(request['contracts'], `${code}_CONTRACTS`);
    requireExactBoundaryKeys(contracts, [], ['depository', 'entityRegistry', 'account', 'clauseEvaluator'], `${code}_CONTRACTS_FIELDS`);
    for (const [key, address] of Object.entries(contracts)) requireString(address, `${code}_CONTRACT_${key}`);
  }
  if (request['tokens'] !== undefined) {
    for (const [index, raw] of requireArray(request['tokens'], `${code}_TOKENS`).entries()) {
      const token = requireBoundaryRecord(raw, `${code}_TOKEN_${index}`);
      requireExactBoundaryKeys(token, ['symbol', 'decimals'], ['initialSupply'], `${code}_TOKEN_${index}_FIELDS`);
      requireString(token['symbol'], `${code}_TOKEN_${index}_SYMBOL`);
      requireBoundaryInteger(token['decimals'], `${code}_TOKEN_${index}_DECIMALS`);
      if (token['initialSupply'] !== undefined) requireBigInt(token['initialSupply'], `${code}_TOKEN_${index}_SUPPLY`, 0n);
    }
  }
};

export const validatePendingImport = (value: unknown, code: string): void => {
  const pending = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(pending, ['importId', 'requestHash', 'request'], [], `${code}_FIELDS`);
  requireString(pending['importId'], `${code}_ID`);
  requireString(pending['requestHash'], `${code}_HASH`);
  validateJurisdictionImportRequest(pending['request'], `${code}_REQUEST`);
};

export const validateNumberedRecord = (value: unknown, code: string): void => {
  const record = requireBoundaryRecord(value, code);
  if (record['status'] === 'pending' || record['status'] === 'quarantined') {
    requireExactBoundaryKeys(record, [
      'status', 'request', 'requestHash', 'rawTransaction', 'transactionHash', 'transactionNonce',
    ], record['status'] === 'quarantined' ? ['reason'] : [], `${code}_FIELDS`);
    const request = requireBoundaryRecord(record['request'], `${code}_REQUEST`);
    requireExactBoundaryKeys(request, [
      'version', 'intentId', 'stackKey', 'payerSignerId', 'entityRegistryAddress', 'entities',
    ], [], `${code}_REQUEST_FIELDS`);
    if (request['version'] !== 1) throw new Error(`${code}_REQUEST_VERSION`);
    for (const field of ['intentId', 'stackKey', 'payerSignerId', 'entityRegistryAddress']) {
      requireString(request[field], `${code}_REQUEST_${field.toUpperCase()}`);
    }
    for (const [index, raw] of requireArray(request['entities'], `${code}_REQUEST_ENTITIES`).entries()) {
      const entity = requireBoundaryRecord(raw, `${code}_REQUEST_ENTITY_${index}`);
      requireExactBoundaryKeys(
        entity,
        ['name', 'boardHash', 'encodedBoard', 'config', 'localSignerId', 'entitySeed'],
        ['profileName', 'position'],
        `${code}_REQUEST_ENTITY_${index}_FIELDS`,
      );
      requireString(entity['name'], `${code}_REQUEST_ENTITY_${index}_NAME`);
      requireString(entity['boardHash'], `${code}_REQUEST_ENTITY_${index}_BOARD`);
      requireString(entity['encodedBoard'], `${code}_REQUEST_ENTITY_${index}_ENCODED_BOARD`);
      validateConsensusConfig(entity['config'], `${code}_REQUEST_ENTITY_${index}_CONFIG`);
      if (entity['localSignerId'] !== null) {
        requireString(entity['localSignerId'], `${code}_REQUEST_ENTITY_${index}_LOCAL_SIGNER`);
        requireString(entity['entitySeed'], `${code}_REQUEST_ENTITY_${index}_SEED`);
        if (!/^0x[0-9a-f]{128}$/.test(entity['entitySeed'] as string)) {
          throw new Error(`${code}_REQUEST_ENTITY_${index}_SEED_CANONICAL`);
        }
      } else if (entity['entitySeed'] !== null) {
        throw new Error(`${code}_REQUEST_ENTITY_${index}_PAYER_ONLY_SEED_FORBIDDEN`);
      }
      if (entity['profileName'] !== undefined) requireString(entity['profileName'], `${code}_REQUEST_ENTITY_${index}_PROFILE`);
      if (entity['position'] !== undefined) validateEntityPosition(entity['position'], `${code}_REQUEST_ENTITY_${index}_POSITION`);
    }
    for (const field of ['requestHash', 'rawTransaction', 'transactionHash']) requireString(record[field], `${code}_${field.toUpperCase()}`);
    requireBoundaryInteger(record['transactionNonce'], `${code}_NONCE`);
    if (record['reason'] !== undefined) requireString(record['reason'], `${code}_REASON`);
  } else if (record['status'] === 'completed') {
    requireExactBoundaryKeys(record, ['status', 'intentId', 'requestHash', 'transactionHash', 'results'], [], `${code}_FIELDS`);
    for (const field of ['intentId', 'requestHash', 'transactionHash']) requireString(record[field], `${code}_${field.toUpperCase()}`);
    for (const [index, raw] of requireArray(record['results'], `${code}_RESULTS`).entries()) {
      const result = requireBoundaryRecord(raw, `${code}_RESULT_${index}`);
      requireExactBoundaryKeys(result, ['entityNumber', 'entityId', 'registrationBlock', 'evidenceHash'], [], `${code}_RESULT_${index}_FIELDS`);
      requireBoundaryInteger(result['entityNumber'], `${code}_RESULT_${index}_NUMBER`);
      requireString(result['entityId'], `${code}_RESULT_${index}_ENTITY`);
      requireBoundaryInteger(result['registrationBlock'], `${code}_RESULT_${index}_BLOCK`);
      requireString(result['evidenceHash'], `${code}_RESULT_${index}_EVIDENCE`);
    }
  } else throw new Error(`${code}_STATUS`);
};

export const validateRegistrationEvidence = (value: unknown, code: string): void => {
  const evidence = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(evidence, [
    'version', 'source', 'stackKey', 'entityId', 'boardHash', 'activationHeight', 'blockHash',
    'transactionHash', 'transactionIndex', 'logIndex', 'emitter', 'topics', 'data', 'rawLogDigest',
    'receiptLogIndex', 'observedThroughHeight',
    'observedTipBlockHash', 'observedHeadHeight', 'confirmationDepth', 'witnessRuntimeId', 'witnessSignature',
    ...(evidence['receiptKind'] === 'tron-rpc-attested'
      ? ['receiptKind', 'chainId', 'rpcEndpointHash', 'finality']
      : ['receiptsRoot', 'encodedReceipt', 'receiptProofNodes']),
  ], [], `${code}_FIELDS`);
  if (evidence['version'] !== 1) throw new Error(`${code}_VERSION`);
  if (evidence['source'] !== 'FoundationBootstrapped' && evidence['source'] !== 'EntityRegistered') throw new Error(`${code}_SOURCE`);
  for (const field of [
    'stackKey', 'entityId', 'boardHash', 'blockHash', 'transactionHash', 'emitter', 'data',
    'rawLogDigest', 'observedTipBlockHash', 'witnessRuntimeId', 'witnessSignature',
  ]) requireString(evidence[field], `${code}_${field.toUpperCase()}`);
  for (const field of [
    'activationHeight', 'transactionIndex', 'logIndex', 'receiptLogIndex', 'observedThroughHeight',
    'observedHeadHeight', 'confirmationDepth',
  ]) requireBoundaryInteger(evidence[field], `${code}_${field.toUpperCase()}`);
  requireStringArray(evidence['topics'], `${code}_TOPICS`);
  if (evidence['receiptKind'] === 'tron-rpc-attested') {
    requireBoundaryInteger(evidence['chainId'], `${code}_CHAIN_ID`, 1);
    requireString(evidence['rpcEndpointHash'], `${code}_RPC_ENDPOINT_HASH`);
    if (evidence['finality'] !== 'tron-solidified') throw new Error(`${code}_NATIVE_FINALITY`);
  } else {
    requireString(evidence['receiptsRoot'], `${code}_RECEIPTSROOT`);
    requireString(evidence['encodedReceipt'], `${code}_ENCODEDRECEIPT`);
    requireStringArray(evidence['receiptProofNodes'], `${code}_PROOF_NODES`);
  }
};
