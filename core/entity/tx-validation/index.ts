import { decodeAccountInput } from '../../account/validation/input-validation';
import type { EntityTx } from '../../types/entity-tx';
import { assertEntityProposalAction } from '../auth/authorization';
import { getRuntimeOutputEnvelopeError } from '../consensus/output/envelope';
import { validateConsensusConfig } from '../consensus/config-validation';
import { normalizeSignedEntityCommand } from '../command/command-codec';
import type { ProposalAction } from '../types';
import { requireKnownEntityTxType } from '../tx/processing/catalog';
import {
  requireArray,
  requireBigInt,
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireExactBoundaryKeys,
  requireString,
  validateStorageSafeValue,
} from '../../protocol/boundary/boundary-primitives';
import {
  isSimpleEntityTxType,
  validateSimpleEntityTxData,
} from './simple';
import { validateCrossJurisdictionRouteEntityTx } from './cross-j-route';
import { assertCrossJurisdictionSwapRoute } from '../../extensions/cross-j/route-shape';

const ENTITY_TX_NESTING_LIMIT = 16;

const validateNestedTxs = (value: unknown, code: string, depth: number): void => {
  if (depth > ENTITY_TX_NESTING_LIMIT) throw new Error(`${code}_NESTING_LIMIT`);
  requireArray(value, code).forEach((tx, index) =>
    validateEntityTxRecord(tx, `${code}_${index}`, depth));
};

const validateEntityCommand = (value: unknown, code: string, depth: number): void => {
  const command = normalizeSignedEntityCommand(value);
  validateNestedTxs(command.txs, `${code}_TXS`, depth + 1);
};

const validateProposal = (value: unknown, code: string, depth: number): void => {
  const data = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(data, ['action', 'proposer'], [], `${code}_FIELDS`);
  requireString(data['proposer'], `${code}_PROPOSER`);
  const action: ProposalAction = assertEntityProposalAction(data['action']);
  if (action.type === 'entity_transaction') {
    validateNestedTxs(action.data.txs, `${code}_ACTION_TXS`, depth + 1);
  }
};

const validateRuntimeOutput = (value: unknown, code: string, depth: number): void => {
  const data = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(
    data,
    ['protocol', 'sourceEntityId', 'sourceSignerId', 'targetEntityId', 'entityTxs'],
    [],
    `${code}_FIELDS`,
  );
  if (data['protocol'] !== 'cross-j') throw new Error(`${code}_PROTOCOL`);
  requireString(data['sourceEntityId'], `${code}_SOURCE`);
  requireString(data['sourceSignerId'], `${code}_SOURCE_SIGNER`);
  requireString(data['targetEntityId'], `${code}_TARGET`);
  validateNestedTxs(data['entityTxs'], `${code}_ENTITY_TXS`, depth + 1);
  const envelopeError = getRuntimeOutputEnvelopeError(data['entityTxs'] as EntityTx[]);
  if (envelopeError) throw new Error(`${code}_${envelopeError}`);
};

const validateScheduledWake = (value: unknown, code: string): void => {
  const data = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(data, ['version', 'proposerSignerId', 'dueAt', 'jobs'], [], `${code}_FIELDS`);
  if (data['version'] !== 1) throw new Error(`${code}_VERSION`);
  requireString(data['proposerSignerId'], `${code}_PROPOSER`);
  requireBoundaryInteger(data['dueAt'], `${code}_DUE_AT`);
  requireArray(data['jobs'], `${code}_JOBS`).forEach((raw, index) => {
    const job = requireBoundaryRecord(raw, `${code}_JOB_${index}`);
    requireExactBoundaryKeys(job, ['kind', 'id', 'dueAt'], [], `${code}_JOB_${index}_FIELDS`);
    if (job['kind'] !== 'hook' && job['kind'] !== 'task') {
      throw new Error(`${code}_JOB_${index}_KIND`);
    }
    requireString(job['id'], `${code}_JOB_${index}_ID`);
    requireBoundaryInteger(job['dueAt'], `${code}_JOB_${index}_DUE_AT`);
  });
};

const validateProposeAccountsNow = (value: unknown, code: string): void => {
  const data = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(data, ['version', 'proposerSignerId', 'counterparties'], [], `${code}_FIELDS`);
  if (data['version'] !== 1) throw new Error(`${code}_VERSION`);
  requireString(data['proposerSignerId'], `${code}_PROPOSER`);
  requireArray(data['counterparties'], `${code}_COUNTERPARTIES`).forEach((raw, index) => {
    requireString(raw, `${code}_COUNTERPARTY_${index}`);
  });
};

const validateBoardHandover = (value: unknown, code: string): void => {
  const data = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(data, ['board'], [], `${code}_FIELDS`);
  const board = requireBoundaryRecord(data['board'], `${code}_BOARD`);
  requireExactBoundaryKeys(
    board,
    ['mode', 'threshold', 'validators', 'shares'],
    [],
    `${code}_BOARD_FIELDS`,
  );
  validateConsensusConfig(board, `${code}_BOARD`);
};

const HTLC_PAYMENT_FIELDS = ['amount', 'deliveryMode', 'maxSenderDebit', 'route', 'targetEntityId', 'tokenId'] as const;

const validatePreparedHtlcPayment = (value: unknown, code: string): void => {
  const data = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(data, HTLC_PAYMENT_FIELDS, ['description', 'hashlock', 'startedAtMs'], `${code}_FIELDS`);
  requireBigInt(data['maxSenderDebit'], `${code}_MAX_SENDER_DEBIT`, 1n);
  requireBigInt(data['amount'], `${code}_AMOUNT`, 1n);
  requireBoundaryInteger(data['tokenId'], `${code}_TOKEN_ID`);
  requireString(data['targetEntityId'], `${code}_TARGET`);
  requireString(data['deliveryMode'], `${code}_DELIVERY_MODE`);
  requireArray(data['route'], `${code}_ROUTE`).forEach((entityId, index) =>
    requireString(entityId, `${code}_ROUTE_${index}`));
  if (data['description'] !== undefined) requireString(data['description'], `${code}_DESCRIPTION`);
  if (data['hashlock'] !== undefined) requireString(data['hashlock'], `${code}_HASHLOCK`);
  if (data['startedAtMs'] !== undefined) requireBoundaryInteger(data['startedAtMs'], `${code}_STARTED_AT`);
};

const validateSimpleIdentityTx = (type: string, value: unknown, code: string): boolean => {
  const data = requireBoundaryRecord(value, code);
  if (type === 'chat') {
    requireExactBoundaryKeys(data, ['from', 'message'], [], `${code}_FIELDS`);
    requireString(data['from'], `${code}_FROM`);
    if (typeof data['message'] !== 'string') throw new Error(`${code}_MESSAGE`);
    return true;
  }
  if (type === 'vote') {
    requireExactBoundaryKeys(data, ['proposalId', 'voter', 'choice'], ['comment'], `${code}_FIELDS`);
    requireString(data['proposalId'], `${code}_PROPOSAL`);
    requireString(data['voter'], `${code}_VOTER`);
    if (data['choice'] !== 'yes' && data['choice'] !== 'no' && data['choice'] !== 'abstain') {
      throw new Error(`${code}_CHOICE`);
    }
    if (data['comment'] !== undefined && (typeof data['comment'] !== 'string' || data['comment'].length > 280)) {
      throw new Error(`${code}_COMMENT`);
    }
    return true;
  }
  return false;
};

const validateCrossJMaterialization = (value: unknown, code: string): void => {
  const data = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(data, ['proposerSignerId', 'route'], [], `${code}_FIELDS`);
  requireString(data['proposerSignerId'], `${code}_PROPOSER_SIGNER`);
  assertCrossJurisdictionSwapRoute(data['route'], `${code}_ROUTE`);
};

const validateCrossJClearMaterialization = (value: unknown, code: string): void => {
  const data = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(
    data,
    ['proposerSignerId', 'orderId', 'binary', 'proof'],
    [],
    `${code}_FIELDS`,
  );
  requireString(data['proposerSignerId'], `${code}_PROPOSER_SIGNER`);
  requireString(data['orderId'], `${code}_ORDER_ID`);
  requireString(data['binary'], `${code}_BINARY`);
  const proof = requireBoundaryRecord(data['proof'], `${code}_PROOF`);
  requireExactBoundaryKeys(proof, [
    'orderId', 'routeHash', 'sourcePullId', 'targetPullId', 'fillRatio',
    'cumulativeSourceAmount', 'cumulativeTargetAmount', 'binaryHash', 'closeMode',
  ], [], `${code}_PROOF_FIELDS`);
  for (const field of ['orderId', 'routeHash', 'sourcePullId', 'targetPullId', 'binaryHash']) {
    requireString(proof[field], `${code}_PROOF_${field.toUpperCase()}`);
  }
  requireBoundaryInteger(proof['fillRatio'], `${code}_PROOF_FILL_RATIO`);
  requireBigInt(proof['cumulativeSourceAmount'], `${code}_PROOF_SOURCE_AMOUNT`, 0n);
  requireBigInt(proof['cumulativeTargetAmount'], `${code}_PROOF_TARGET_AMOUNT`, 0n);
  if (!['full', 'partial_cancel_remainder', 'pure_cancel'].includes(String(proof['closeMode']))) {
    throw new Error(`${code}_PROOF_CLOSE_MODE`);
  }
};

const J_ANCHOR_BOARD_RECORD_KEYS = [
  'stackKey', 'entityId', 'boardHash', 'boardEpoch',
  'previousBoardHash', 'previousBoardValidUntil',
  'previousBoardHash2', 'previousBoardValidUntil2',
  'source',
] as const;

const validateJAnchor = (value: unknown, code: string): void => {
  const data = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(data, [
    'from', 'jurisdictionRef', 'baseHeight', 'anchorHeight', 'anchorBlockHash', 'stateRoot',
    'provenValuesRoot', 'signature', 'values',
  ], [], `${code}_FIELDS`);
  for (const field of ['from', 'jurisdictionRef', 'anchorBlockHash', 'stateRoot', 'provenValuesRoot', 'signature']) {
    requireString(data[field], `${code}_${field.toUpperCase()}`);
  }
  requireBoundaryInteger(data['baseHeight'], `${code}_BASE_HEIGHT`);
  requireBoundaryInteger(data['anchorHeight'], `${code}_ANCHOR_HEIGHT`);
  const values = requireBoundaryRecord(data['values'], `${code}_VALUES`);
  requireExactBoundaryKeys(
    values,
    ['tokenCount', 'boardRecords', 'reserves', 'batchNonce', 'actionNonce'],
    [],
    `${code}_VALUES_FIELDS`,
  );
  requireBigInt(values['tokenCount'], `${code}_TOKEN_COUNT`, 0n);
  requireBigInt(values['batchNonce'], `${code}_BATCH_NONCE`, 0n);
  if (values['actionNonce'] !== null) requireBigInt(values['actionNonce'], `${code}_ACTION_NONCE`, 0n);
  requireArray(values['boardRecords'], `${code}_BOARD_RECORDS`).forEach((entry, index) => {
    const record = requireBoundaryRecord(entry, `${code}_BOARD_RECORD_${index}`);
    requireExactBoundaryKeys(record, J_ANCHOR_BOARD_RECORD_KEYS, [], `${code}_BOARD_RECORD_${index}_FIELDS`);
    for (const field of ['stackKey', 'entityId', 'boardHash', 'previousBoardHash', 'previousBoardHash2', 'source']) {
      requireString(record[field], `${code}_BOARD_RECORD_${index}_${field.toUpperCase()}`);
    }
    requireBoundaryInteger(record['boardEpoch'], `${code}_BOARD_RECORD_${index}_EPOCH`);
    requireBoundaryInteger(record['previousBoardValidUntil'], `${code}_BOARD_RECORD_${index}_VALID_UNTIL`);
    requireBoundaryInteger(record['previousBoardValidUntil2'], `${code}_BOARD_RECORD_${index}_VALID_UNTIL_2`);
  });
  const reserves = values['reserves'];
  if (!(reserves instanceof Map)) throw new Error(`${code}_RESERVES`);
  for (const [tokenId, amount] of reserves) {
    requireBoundaryInteger(tokenId, `${code}_RESERVE_TOKEN`);
    requireBigInt(amount, `${code}_RESERVE_AMOUNT`, 0n);
  }
};

function assertEntityTxRecord(
  value: unknown,
  code: string,
  depth: number,
): asserts value is EntityTx {
  if (depth > ENTITY_TX_NESTING_LIMIT) throw new Error(`${code}_NESTING_LIMIT`);
  const tx = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(tx, ['type', 'data'], [], `${code}_FIELDS`);
  const type = requireKnownEntityTxType(tx, code);
  requireBoundaryRecord(tx['data'], `${code}_DATA`);
  if (type === 'entityCommand') validateEntityCommand(tx['data'], `${code}_DATA`, depth);
  else if (type === 'boardHandover') validateBoardHandover(tx['data'], `${code}_DATA`);
  else if (type === 'j_anchor') validateJAnchor(tx['data'], `${code}_DATA`);
  else if (type === 'propose') validateProposal(tx['data'], `${code}_DATA`, depth);
  else if (type === 'runtimeOutput') validateRuntimeOutput(tx['data'], `${code}_DATA`, depth);
  else if (type === 'scheduledWake') validateScheduledWake(tx['data'], `${code}_DATA`);
  else if (type === 'proposeAccountsNow') validateProposeAccountsNow(tx['data'], `${code}_DATA`);
  else if (type === 'htlcPayment') validatePreparedHtlcPayment(tx['data'], `${code}_DATA`);
  else if (type === 'accountInput') decodeAccountInput(tx['data'], `${code}_DATA`);
  else if (type === 'materializeCrossJurisdictionClear') validateCrossJClearMaterialization(tx['data'], `${code}_DATA`);
  else if (type === 'materializeCrossJurisdictionSwap') validateCrossJMaterialization(tx['data'], `${code}_DATA`);
  else if (type === 'chat' || type === 'vote') validateSimpleIdentityTx(type, tx['data'], `${code}_DATA`);
  else if (isSimpleEntityTxType(type)) {
    validateSimpleEntityTxData(type, tx['data'], `${code}_DATA`);
    validateCrossJurisdictionRouteEntityTx(type, tx['data'], `${code}_DATA`);
  }
  else {
    const unhandledType: never = type;
    throw new Error(`${code}_TYPE_UNHANDLED:${String(unhandledType)}`);
  }
}

const validateEntityTxRecord = (value: unknown, code: string, depth: number): EntityTx => {
  assertEntityTxRecord(value, code, depth);
  return value;
};

export const validateEntityTx = (value: unknown, code: string): EntityTx => {
  validateStorageSafeValue(value, code);
  return validateEntityTxRecord(value, code, 0);
};

export const validateEntityTxs = (value: unknown, code: string): EntityTx[] => {
  validateStorageSafeValue(value, code);
  return requireArray(value, code).map((tx, index) =>
    validateEntityTxRecord(tx, `${code}_${index}`, 0));
};
