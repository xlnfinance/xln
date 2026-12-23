import { decodePreparedJTransaction } from './prepared-j-wire';
import { validateEvmFeeAuthorization } from '../j-submit/evm/evm-fee-authorization';
import { validateDisputeReferences } from '../../protocol/dispute/reference-state';
import { validateRuntimeAdapterCommandMarker } from '../command/frontier';
import { normalizeJurisdictionImportRequest } from '../j-submit/jurisdiction-import-request';
import type { JurisdictionImportRequest, RuntimeTx } from '../types';
import { validateBrowserVmState } from './browser';
import { validateJObservationData } from './j-observation';
import {
  requireArray,
  requireBigInt,
  requireBoolean,
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireExactBoundaryKeys,
  requireString,
  requireStringArray,
  validateStorageSafeValue,
} from '../../protocol/boundary-validation';
import {
  validateConsensusConfig,
  validateEntityPosition,
  validateJurisdictionImportRequest,
  validateNumberedRecord,
  validateRegistrationEvidence,
  validateUsdReferenceTokens,
} from './registrations';

const SUBMIT_OUTCOMES = new Set(['submitted', 'eventBarrier', 'transientFailure', 'terminalFailure', 'reconciled']);
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const BYTES32 = /^0x[0-9a-fA-F]{64}$/;

const requireAddress = (value: unknown, code: string): string => {
  const address = requireString(value, code);
  if (!ADDRESS.test(address)) throw new Error(code);
  return address;
};

const requireBytes32 = (value: unknown, code: string): string => {
  const hash = requireString(value, code);
  if (!BYTES32.test(hash)) throw new Error(code);
  return hash;
};

const validateAdapterFailure = (value: unknown, code: string): void => {
  const failure = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(failure, ['category', 'code', 'message'], [], `${code}_FIELDS`);
  if (failure['category'] !== 'transient' && failure['category'] !== 'terminal') {
    throw new Error(`${code}_CATEGORY`);
  }
  requireString(failure['code'], `${code}_CODE`);
  requireString(failure['message'], `${code}_MESSAGE`);
};

const validateFeeOverrides = (value: unknown, code: string): void => {
  const fees = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(
    fees,
    [],
    ['gasBumpBps', 'maxFeePerGasWei', 'maxPriorityFeePerGasWei'],
    `${code}_FIELDS`,
  );
  if (fees['gasBumpBps'] !== undefined) requireBoundaryInteger(fees['gasBumpBps'], `${code}_BUMP`);
  if (fees['maxFeePerGasWei'] !== undefined) requireString(fees['maxFeePerGasWei'], `${code}_MAX_FEE`);
  if (fees['maxPriorityFeePerGasWei'] !== undefined) {
    requireString(fees['maxPriorityFeePerGasWei'], `${code}_PRIORITY_FEE`);
  }
};

const validateNumberedResolution = (value: unknown, code: string): void => {
  const data = requireBoundaryRecord(value, code);
  if (data['kind'] === 'completed') {
    requireExactBoundaryKeys(
      data,
      ['kind', 'intentId', 'requestHash', 'transactionHash', 'results'],
      [],
      `${code}_FIELDS`,
    );
    for (const field of ['intentId', 'requestHash', 'transactionHash']) {
      requireString(data[field], `${code}_${field.toUpperCase()}`);
    }
    requireArray(data['results'], `${code}_RESULTS`).forEach((raw, index) => {
      const result = requireBoundaryRecord(raw, `${code}_RESULT_${index}`);
      requireExactBoundaryKeys(
        result,
        ['entityNumber', 'entityId', 'registrationBlock', 'evidenceHash'],
        [],
        `${code}_RESULT_${index}_FIELDS`,
      );
      requireBoundaryInteger(result['entityNumber'], `${code}_RESULT_${index}_NUMBER`, 1);
      requireString(result['entityId'], `${code}_RESULT_${index}_ENTITY`);
      requireBoundaryInteger(result['registrationBlock'], `${code}_RESULT_${index}_BLOCK`, 1);
      requireString(result['evidenceHash'], `${code}_RESULT_${index}_EVIDENCE`);
    });
    return;
  }
  if (data['kind'] === 'quarantined') {
    requireExactBoundaryKeys(
      data,
      ['kind', 'intentId', 'requestHash', 'transactionHash', 'reason'],
      [],
      `${code}_FIELDS`,
    );
    for (const field of ['intentId', 'requestHash', 'transactionHash', 'reason']) {
      requireString(data[field], `${code}_${field.toUpperCase()}`);
    }
    return;
  }
  throw new Error(`${code}_KIND`);
};

const validateImportReplica = (tx: Record<string, unknown>, code: string): void => {
  requireExactBoundaryKeys(tx, ['type', 'entityId', 'signerId', 'data'], [], `${code}_FIELDS`);
  requireString(tx['entityId'], `${code}_ENTITY`);
  requireString(tx['signerId'], `${code}_SIGNER`);
  const data = requireBoundaryRecord(tx['data'], `${code}_DATA`);
  requireExactBoundaryKeys(
    data,
    ['config', 'isProposer', 'entitySeed'],
    ['profileName', 'position', 'signsFrom'],
    `${code}_DATA_FIELDS`,
  );
  validateConsensusConfig(data['config'], `${code}_DATA_CONFIG`);
  requireBoolean(data['isProposer'], `${code}_DATA_PROPOSER`);
  requireString(data['entitySeed'], `${code}_DATA_ENTITY_SEED`);
  if (!/^0x[0-9a-f]{128}$/.test(data['entitySeed'] as string)) {
    throw new Error(`${code}_DATA_ENTITY_SEED_CANONICAL`);
  }
  if (data['profileName'] !== undefined) requireString(data['profileName'], `${code}_DATA_PROFILE`);
  if (data['position'] !== undefined) validateEntityPosition(data['position'], `${code}_DATA_POSITION`);
  if (data['signsFrom'] !== undefined) requireBoundaryInteger(data['signsFrom'], `${code}_DATA_SIGNS_FROM`);
};

const validateJSubmitIdentity = (data: Record<string, unknown>, code: string): void => {
  for (const field of ['entityId', 'signerId', 'jurisdictionName']) {
    requireString(data[field], `${code}_${field.toUpperCase()}`);
  }
  requireBytes32(data['batchHash'], `${code}_BATCH_HASH`);
  requireBoundaryInteger(data['entityNonce'], `${code}_ENTITY_NONCE`);
  requireBoundaryInteger(data['batchGeneration'], `${code}_BATCH_GENERATION`);
};

const validateJSubmit = (value: unknown, code: string, result: boolean): void => {
  const data = requireBoundaryRecord(value, code);
  const resultFields = ['attemptId', 'attemptNumber', 'attemptedAt', 'outcome'] as const;
  requireExactBoundaryKeys(
    data,
    ['entityId', 'signerId', 'jurisdictionName', 'batchHash', 'entityNonce', 'batchGeneration', ...(result ? resultFields : [])],
    result ? ['message', 'adapterFailure', 'txHash'] : ['feeOverrides'],
    `${code}_FIELDS`,
  );
  validateJSubmitIdentity(data, code);
  if (!result) {
    if (data['feeOverrides'] !== undefined) validateFeeOverrides(data['feeOverrides'], `${code}_FEES`);
    return;
  }
  requireString(data['attemptId'], `${code}_ATTEMPT_ID`);
  requireBoundaryInteger(data['attemptNumber'], `${code}_ATTEMPT_NUMBER`, 1);
  requireBoundaryInteger(data['attemptedAt'], `${code}_ATTEMPTED_AT`);
  if (!SUBMIT_OUTCOMES.has(String(data['outcome']))) throw new Error(`${code}_OUTCOME`);
  if (data['message'] !== undefined) requireString(data['message'], `${code}_MESSAGE`);
  if (data['adapterFailure'] !== undefined) validateAdapterFailure(data['adapterFailure'], `${code}_ADAPTER_FAILURE`);
  if (data['txHash'] !== undefined) requireString(data['txHash'], `${code}_TX_HASH`);
};

const validateEntityRegistrySubmit = (value: unknown, code: string, result: boolean): void => {
  const data = requireBoundaryRecord(value, code);
  const resultFields = ['attemptId', 'attemptNumber', 'attemptedAt', 'outcome'] as const;
  requireExactBoundaryKeys(
    data,
    ['entityId', 'signerId', 'jurisdictionName', 'actionHash', 'actionNonce', 'generation', ...(result ? resultFields : [])],
    result ? ['message', 'adapterFailure', 'txHash'] : [],
    `${code}_FIELDS`,
  );
  for (const field of ['entityId', 'signerId', 'jurisdictionName']) {
    requireString(data[field], `${code}_${field.toUpperCase()}`);
  }
  requireBytes32(data['actionHash'], `${code}_ACTION_HASH`);
  requireBigInt(data['actionNonce'], `${code}_ACTION_NONCE`, 0n);
  requireBoundaryInteger(data['generation'], `${code}_GENERATION`);
  if (!result) return;
  requireString(data['attemptId'], `${code}_ATTEMPT_ID`);
  requireBoundaryInteger(data['attemptNumber'], `${code}_ATTEMPT_NUMBER`, 1);
  requireBoundaryInteger(data['attemptedAt'], `${code}_ATTEMPTED_AT`);
  const outcome = requireString(data['outcome'], `${code}_OUTCOME`);
  if (!SUBMIT_OUTCOMES.has(outcome)) throw new Error(`${code}_OUTCOME`);
  if (outcome === 'eventBarrier' && (data['txHash'] !== undefined || data['adapterFailure'] !== undefined)) {
    throw new Error(`${code}_BARRIER_SUBMIT_EVIDENCE`);
  }
  if (data['message'] !== undefined) requireString(data['message'], `${code}_MESSAGE`);
  if (data['adapterFailure'] !== undefined) validateAdapterFailure(data['adapterFailure'], `${code}_ADAPTER_FAILURE`);
  if (data['txHash'] !== undefined) requireString(data['txHash'], `${code}_TX_HASH`);
};

const validateGovernanceSubmitResult = (value: unknown, code: string): void => {
  const data = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(data, [
    'entityId', 'signerId', 'jurisdictionName', 'proposalHash', 'payloadHash',
    'attemptId', 'attemptNumber', 'attemptedAt', 'outcome',
  ], ['message', 'adapterFailure', 'txHash'], `${code}_FIELDS`);
  for (const field of ['entityId', 'signerId', 'jurisdictionName']) {
    requireString(data[field], `${code}_${field.toUpperCase()}`);
  }
  requireBytes32(data['proposalHash'], `${code}_PROPOSAL_HASH`);
  requireBytes32(data['payloadHash'], `${code}_PAYLOAD_HASH`);
  requireBytes32(data['attemptId'], `${code}_ATTEMPT_ID`);
  requireBoundaryInteger(data['attemptNumber'], `${code}_ATTEMPT_NUMBER`, 1);
  requireBoundaryInteger(data['attemptedAt'], `${code}_ATTEMPTED_AT`);
  if (!['submitted', 'transientFailure', 'terminalFailure', 'reconciled'].includes(String(data['outcome']))) {
    throw new Error(`${code}_OUTCOME`);
  }
  if (data['message'] !== undefined) requireString(data['message'], `${code}_MESSAGE`);
  if (data['adapterFailure'] !== undefined) validateAdapterFailure(data['adapterFailure'], `${code}_ADAPTER_FAILURE`);
  if (data['txHash'] !== undefined) requireString(data['txHash'], `${code}_TX_HASH`);
};

const validateTokenRegistry = (value: unknown, code: string): void => {
  const tokenRegistry = requireArray(value, `${code}_TOKEN_REGISTRY`);
  for (const [index, raw] of tokenRegistry.entries()) {
    const token = requireBoundaryRecord(raw, `${code}_TOKEN_${index}`);
    requireExactBoundaryKeys(token, [
      'symbol', 'name', 'address', 'decimals', 'tokenId', 'tokenType', 'externalTokenId',
    ], [], `${code}_TOKEN_${index}_FIELDS`);
    requireString(token['symbol'], `${code}_TOKEN_${index}_SYMBOL`);
    requireString(token['name'], `${code}_TOKEN_${index}_NAME`);
    requireAddress(token['address'], `${code}_TOKEN_${index}_ADDRESS`);
    const decimals = requireBoundaryInteger(token['decimals'], `${code}_TOKEN_${index}_DECIMALS`);
    if (decimals > 255) throw new Error(`${code}_TOKEN_${index}_DECIMALS:${decimals}`);
    requireBoundaryInteger(token['tokenId'], `${code}_TOKEN_${index}_ID`, 1);
    const tokenType = requireBoundaryInteger(token['tokenType'], `${code}_TOKEN_${index}_TYPE`);
    if (tokenType > 2) throw new Error(`${code}_TOKEN_${index}_TYPE:${tokenType}`);
    requireBigInt(token['externalTokenId'], `${code}_TOKEN_${index}_EXTERNAL_ID`, 0n);
  }
};

const validateCompleteImport = (value: unknown, code: string): void => {
  const data = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(data, [
    'importId', 'requestHash', 'name', 'chainId', 'ticker', 'rpcs', 'blockNumber', 'stateRoot',
    'watcherConfirmationDepth', 'entityRegistryDeploymentBlock', 'contracts',
    'tokenRegistry', 'usdReferenceTokens',
  ], ['blockTimeMs', 'browserVMState', 'watcherReceiptCommitment', 'watcherLogQuorum'], `${code}_FIELDS`);
  for (const field of ['importId', 'requestHash', 'name', 'ticker', 'blockNumber']) {
    requireString(data[field], `${code}_${field.toUpperCase()}`);
  }
  requireBoundaryInteger(data['chainId'], `${code}_CHAIN_ID`, 1);
  requireStringArray(data['rpcs'], `${code}_RPCS`);
  if (!/^(0|[1-9][0-9]*)$/.test(String(data['blockNumber']))) throw new Error(`${code}_BLOCK_NUMBER`);
  if (data['stateRoot'] !== null) requireBytes32(data['stateRoot'], `${code}_STATE_ROOT`);
  requireBoundaryInteger(data['watcherConfirmationDepth'], `${code}_CONFIRMATION_DEPTH`);
  if (data['watcherLogQuorum'] !== undefined) requireBoundaryInteger(data['watcherLogQuorum'], `${code}_LOG_QUORUM`, 1);
  if (data['watcherReceiptCommitment'] !== undefined && data['watcherReceiptCommitment'] !== 'tron-rpc-attested') {
    throw new Error(`${code}_RECEIPT_COMMITMENT`);
  }
  requireBoundaryInteger(data['entityRegistryDeploymentBlock'], `${code}_DEPLOYMENT_BLOCK`, 1);
  validateTokenRegistry(data['tokenRegistry'], code);
  validateUsdReferenceTokens(data['usdReferenceTokens'], `${code}_USD_REFERENCE_TOKENS`);
  if (data['blockTimeMs'] !== undefined) requireBoundaryInteger(data['blockTimeMs'], `${code}_BLOCK_TIME`, 1);
  const contracts = requireBoundaryRecord(data['contracts'], `${code}_CONTRACTS`);
  requireExactBoundaryKeys(
    contracts,
    ['depository', 'entityRegistry', 'account', 'clauseEvaluator'],
    [],
    `${code}_CONTRACTS_FIELDS`,
  );
  for (const [name, address] of Object.entries(contracts)) requireAddress(address, `${code}_CONTRACT_${name}`);
  if (data['browserVMState'] !== undefined) validateBrowserVmState(data['browserVMState'], `${code}_BROWSER_VM`);
  if ((data['stateRoot'] === null) === (data['browserVMState'] !== undefined)) {
    throw new Error(`${code}_STATE_MODE`);
  }
};

const validateRuntimeTxData = (type: string, value: unknown, code: string): void => {
  if (type === 'checkpointBarrier') {
    const data = requireBoundaryRecord(value, code);
    requireExactBoundaryKeys(data, [], [], `${code}_FIELDS`);
  } else if (type === 'recordRuntimeAdapterCommand') {
    const data = requireBoundaryRecord(value, code);
    requireExactBoundaryKeys(data, ['laneId', 'sequence', 'commandId', 'inputHash', 'expiresAtMs'], [], `${code}_FIELDS`);
    validateRuntimeAdapterCommandMarker(data as never);
  } else if (type === 'recordNumberedRegistrationIntent') {
    const data = requireBoundaryRecord(value, code);
    if (data['status'] !== 'pending') throw new Error(`${code}_STATUS`);
    validateNumberedRecord(data, code);
  } else if (type === 'replaceNumberedRegistrationIntent' || type === 'replaceJPreparedTransaction') {
    const data = requireBoundaryRecord(value, code);
    const identity = type === 'replaceJPreparedTransaction' ? ['jurisdictionName', 'attemptId'] : ['intentId', 'requestHash'];
    requireExactBoundaryKeys(data, [...identity, 'previousTransactionHash', 'rawTransaction', 'evidence'], [], `${code}_FIELDS`);
    for (const key of identity) requireString(data[key], `${code}_${key}`);
    if (type === 'replaceNumberedRegistrationIntent') for (const key of identity) requireBytes32(data[key], `${code}_${key}`);
    requireBytes32(data['previousTransactionHash'], `${code}_PREVIOUS_HASH`);
    const raw = requireString(data['rawTransaction'], `${code}_RAW`);
    const evidence = requireBoundaryRecord(data['evidence'], `${code}_EVIDENCE`);
    if (type === 'replaceJPreparedTransaction') decodePreparedJTransaction(raw, evidence['kind'] !== 'evm-fee');
    else if (!/^0x(?:[0-9a-f]{2})+$/.test(raw) || raw.length > 524_290) throw new Error(`${code}_RAW`);
    if (type === 'replaceJPreparedTransaction' && evidence['kind'] === 'evm-fee') {
      requireExactBoundaryKeys(evidence, ['kind', 'minimumBumpBps'], [], `${code}_EVIDENCE_FIELDS`);
      requireBoundaryInteger(evidence['minimumBumpBps'], `${code}_BUMP`, 1000);
      if (Number(evidence['minimumBumpBps']) > 100_000) throw new Error(`${code}_BUMP`);
    } else {
    requireExactBoundaryKeys(evidence, ['oldTransactionHash', 'blockNumber', 'blockHash', 'timestamp'], [], `${code}_EVIDENCE_FIELDS`);
    requireBytes32(evidence['oldTransactionHash'], `${code}_OLD_HASH`);
    requireBytes32(evidence['blockHash'], `${code}_BLOCK_HASH`);
    requireBoundaryInteger(evidence['blockNumber'], `${code}_BLOCK_NUMBER`, 1);
    requireBoundaryInteger(evidence['timestamp'], `${code}_TIMESTAMP`, 1);
    }
  } else if (type === 'resolveNumberedRegistrationIntent') validateNumberedResolution(value, code);
  else if (type === 'recordAuthenticatedJAuthority') validateRegistrationEvidence(value, code);
  else if (type === 'observeJRange') validateJObservationData(value, code);
  else if (type === 'advanceJWatcherCursor') {
    const data = requireBoundaryRecord(value, code);
    requireExactBoundaryKeys(data, ['depositoryAddress', 'chainId', 'blockNumber'], ['disputeReferences', 'registeredTokens'], `${code}_FIELDS`);
    requireAddress(data['depositoryAddress'], `${code}_DEPOSITORY`);
    requireBoundaryInteger(data['blockNumber'], `${code}_BLOCK_NUMBER`);
    if (data['disputeReferences'] !== undefined) validateDisputeReferences(data['disputeReferences'], Number(data['blockNumber']));
    if (data['registeredTokens'] !== undefined) validateTokenRegistry(data['registeredTokens'], code);
    requireBoundaryInteger(data['chainId'], `${code}_CHAIN_ID`, 1);
  } else if (type === 'rewindJHistory') {
    const data = requireBoundaryRecord(value, code);
    requireExactBoundaryKeys(data, [
      'entityId', 'signerId', 'jurisdictionRef', 'conflictingHeight', 'conflictingBlockHash',
    ], [], `${code}_FIELDS`);
    for (const field of ['entityId', 'signerId', 'jurisdictionRef', 'conflictingBlockHash']) {
      requireString(data[field], `${code}_${field.toUpperCase()}`);
    }
    requireBoundaryInteger(data['conflictingHeight'], `${code}_HEIGHT`, 1);
  } else if (type === 'retryJSubmit') validateJSubmit(value, code, false);
  else if (type === 'recordJPreparedTransaction') {
    const data = requireBoundaryRecord(value, code);
    requireExactBoundaryKeys(data, ['jurisdictionName', 'attemptId', 'rawTransaction'], ['feeAuthorization'], `${code}_FIELDS`);
    if (data['feeAuthorization'] !== undefined) validateEvmFeeAuthorization(data['feeAuthorization']);
    for (const field of ['jurisdictionName', 'attemptId']) requireString(data[field], `${code}_${field}`);
    decodePreparedJTransaction(requireString(data['rawTransaction'], `${code}_RAW`));
  }
  else if (type === 'recordJSubmitResult') validateJSubmit(value, code, true);
  else if (type === 'retryEntityRegistryAction') validateEntityRegistrySubmit(value, code, false);
  else if (type === 'recordEntityRegistryActionSubmitResult') validateEntityRegistrySubmit(value, code, true);
  else if (type === 'recordGovernanceJSubmitResult') validateGovernanceSubmitResult(value, code);
  else if (type === 'importJ') {
    validateJurisdictionImportRequest(value, code);
    normalizeJurisdictionImportRequest(value as JurisdictionImportRequest);
  } else if (type === 'completeImportJ') validateCompleteImport(value, code);
  else throw new Error(`${code}_TYPE_UNKNOWN:${type}`);
};

function assertRuntimeTx(value: unknown, code: string): asserts value is RuntimeTx {
  validateStorageSafeValue(value, code);
  const tx = requireBoundaryRecord(value, code);
  const type = requireString(tx['type'], `${code}_TYPE`);
  if (type === 'importReplica') validateImportReplica(tx, code);
  else {
    requireExactBoundaryKeys(tx, ['type', 'data'], [], `${code}_FIELDS`);
    validateRuntimeTxData(type, tx['data'], `${code}_DATA`);
  }
}

export const validateRuntimeTx = (value: unknown, code: string): RuntimeTx => {
  assertRuntimeTx(value, code);
  return value;
};
