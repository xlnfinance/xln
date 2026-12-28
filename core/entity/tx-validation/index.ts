import { decodeAccountInput } from '../../account/validation/input-validation';
import type { EntityTx } from '../../types/entity-tx';
import { assertEntityProposalAction } from '../auth/authorization';
import { getRuntimeOutputEnvelopeError } from '../consensus/output/envelope';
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
} from '../../protocol/boundary-validation';
import { assertCrossJurisdictionSwapRoute } from '../../extensions/cross-j/route-shape';
import { ENTITY_TX_CROSS_J_SCHEMAS } from './cross-j-schemas';
import { validateEntityTxDataFields } from './fields';
import { ENTITY_TX_OPERATION_SCHEMAS } from './operation-schemas';
import { ENTITY_TX_PAYMENT_SCHEMAS } from './payment-schemas';

const ENTITY_TX_NESTING_LIMIT = 16;

type DataRecord = Record<string, unknown>;
type DataValidator = (data: DataRecord, code: string, depth: number) => void;

const requireFields = (
  data: DataRecord,
  required: readonly string[],
  code: string,
  optional: readonly string[] = [],
): void => requireExactBoundaryKeys(data, required, optional, `${code}_FIELDS`);

const validateNestedTxs = (value: unknown, code: string, depth: number): void => {
  if (depth > ENTITY_TX_NESTING_LIMIT) throw new Error(`${code}_NESTING_LIMIT`);
  requireArray(value, code).forEach((tx, index) =>
    assertEntityTxRecord(tx, `${code}_${index}`, depth));
};

const validateEntityCommand: DataValidator = (data, code, depth) => {
  validateNestedTxs(normalizeSignedEntityCommand(data).txs, `${code}_TXS`, depth + 1);
};

const validateProposal: DataValidator = (data, code, depth) => {
  requireFields(data, ['action', 'proposer'], code);
  requireString(data['proposer'], `${code}_PROPOSER`);
  const action: ProposalAction = assertEntityProposalAction(data['action']);
  if (action.type === 'entity_transaction') {
    validateNestedTxs(action.data.txs, `${code}_ACTION_TXS`, depth + 1);
  }
};

const validateRuntimeOutput: DataValidator = (data, code, depth) => {
  requireFields(data, ['protocol', 'sourceEntityId', 'sourceSignerId', 'targetEntityId', 'entityTxs'], code);
  if (data['protocol'] !== 'cross-j') throw new Error(`${code}_PROTOCOL`);
  requireString(data['sourceEntityId'], `${code}_SOURCE`);
  requireString(data['sourceSignerId'], `${code}_SOURCE_SIGNER`);
  requireString(data['targetEntityId'], `${code}_TARGET`);
  validateNestedTxs(data['entityTxs'], `${code}_ENTITY_TXS`, depth + 1);
  const envelopeError = getRuntimeOutputEnvelopeError(data['entityTxs'] as EntityTx[]);
  if (envelopeError) throw new Error(`${code}_${envelopeError}`);
};

const validateScheduledWake: DataValidator = (data, code) => {
  requireFields(data, ['version', 'proposerSignerId', 'dueAt', 'jobs'], code);
  if (data['version'] !== 1) throw new Error(`${code}_VERSION`);
  requireString(data['proposerSignerId'], `${code}_PROPOSER`);
  requireBoundaryInteger(data['dueAt'], `${code}_DUE_AT`);
  requireArray(data['jobs'], `${code}_JOBS`).forEach((raw, index) => {
    const job = requireBoundaryRecord(raw, `${code}_JOB_${index}`);
    requireFields(job, ['kind', 'id', 'dueAt'], `${code}_JOB_${index}`);
    if (job['kind'] !== 'hook' && job['kind'] !== 'task') {
      throw new Error(`${code}_JOB_${index}_KIND`);
    }
    requireString(job['id'], `${code}_JOB_${index}_ID`);
    requireBoundaryInteger(job['dueAt'], `${code}_JOB_${index}_DUE_AT`);
  });
};

const validateProposeAccountsNow: DataValidator = (data, code) => {
  requireFields(data, ['version', 'proposerSignerId', 'counterparties'], code);
  if (data['version'] !== 1) throw new Error(`${code}_VERSION`);
  requireString(data['proposerSignerId'], `${code}_PROPOSER`);
  requireArray(data['counterparties'], `${code}_COUNTERPARTIES`).forEach((raw, index) => {
    requireString(raw, `${code}_COUNTERPARTY_${index}`);
  });
};

const HTLC_PAYMENT_FIELDS = ['amount', 'deliveryMode', 'maxSenderDebit', 'route', 'targetEntityId', 'tokenId'] as const;

const validatePreparedHtlcPayment: DataValidator = (data, code) => {
  requireFields(data, HTLC_PAYMENT_FIELDS, code, ['description', 'hashlock', 'startedAtMs']);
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

const validateChat: DataValidator = (data, code) => {
  requireFields(data, ['from', 'message'], code);
  requireString(data['from'], `${code}_FROM`);
  if (typeof data['message'] !== 'string') throw new Error(`${code}_MESSAGE`);
};

const validateVote: DataValidator = (data, code) => {
  requireFields(data, ['proposalId', 'voter', 'choice'], code, ['comment']);
  requireString(data['proposalId'], `${code}_PROPOSAL`);
  requireString(data['voter'], `${code}_VOTER`);
  if (data['choice'] !== 'yes' && data['choice'] !== 'no' && data['choice'] !== 'abstain') {
    throw new Error(`${code}_CHOICE`);
  }
  if (data['comment'] !== undefined && (typeof data['comment'] !== 'string' || data['comment'].length > 280)) {
    throw new Error(`${code}_COMMENT`);
  }
};

const validateCrossJMaterialization: DataValidator = (data, code) => {
  requireFields(data, ['proposerSignerId', 'route'], code);
  requireString(data['proposerSignerId'], `${code}_PROPOSER_SIGNER`);
  assertCrossJurisdictionSwapRoute(data['route'], `${code}_ROUTE`);
};

const validateCrossJClearMaterialization: DataValidator = (data, code) => {
  requireFields(data, ['proposerSignerId', 'orderId', 'binary'], code);
  requireString(data['proposerSignerId'], `${code}_PROPOSER_SIGNER`);
  requireString(data['orderId'], `${code}_ORDER_ID`);
  requireString(data['binary'], `${code}_BINARY`);
};

const J_ANCHOR_BOARD_RECORD_KEYS = [
  'stackKey', 'entityId', 'boardHash', 'boardEpoch',
  'previousBoardHash', 'previousBoardValidUntil',
  'previousBoardHash2', 'previousBoardValidUntil2',
  'source',
] as const;

const validateJAnchor: DataValidator = (data, code) => {
  requireFields(data, [
    'from', 'jurisdictionRef', 'baseHeight', 'anchorHeight', 'anchorBlockHash', 'stateRoot',
    'provenValuesRoot', 'signature', 'values',
  ], code);
  for (const field of ['from', 'jurisdictionRef', 'anchorBlockHash', 'stateRoot', 'provenValuesRoot', 'signature']) {
    requireString(data[field], `${code}_${field.toUpperCase()}`);
  }
  requireBoundaryInteger(data['baseHeight'], `${code}_BASE_HEIGHT`);
  requireBoundaryInteger(data['anchorHeight'], `${code}_ANCHOR_HEIGHT`);
  const values = requireBoundaryRecord(data['values'], `${code}_VALUES`);
  requireFields(values, ['tokenCount', 'boardRecords', 'reserves', 'batchNonce', 'actionNonce'], `${code}_VALUES`);
  requireBigInt(values['tokenCount'], `${code}_TOKEN_COUNT`, 0n);
  requireBigInt(values['batchNonce'], `${code}_BATCH_NONCE`, 0n);
  if (values['actionNonce'] !== null) requireBigInt(values['actionNonce'], `${code}_ACTION_NONCE`, 0n);
  requireArray(values['boardRecords'], `${code}_BOARD_RECORDS`).forEach((entry, index) => {
    const record = requireBoundaryRecord(entry, `${code}_BOARD_RECORD_${index}`);
    requireFields(record, J_ANCHOR_BOARD_RECORD_KEYS, `${code}_BOARD_RECORD_${index}`);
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

const ENTITY_TX_SCHEMAS = {
  ...ENTITY_TX_PAYMENT_SCHEMAS,
  ...ENTITY_TX_CROSS_J_SCHEMAS,
  ...ENTITY_TX_OPERATION_SCHEMAS,
};
type SchemaTxType = keyof typeof ENTITY_TX_SCHEMAS;

/** What a table of fields cannot say: nested transactions, nested records and codes of their own. */
const SPECIAL_VALIDATORS: Readonly<Record<Exclude<EntityTx['type'], SchemaTxType>, DataValidator>> = {
  accountInput: (data, code) => void decodeAccountInput(data, code),
  chat: validateChat,
  entityCommand: validateEntityCommand,
  htlcPayment: validatePreparedHtlcPayment,
  j_anchor: validateJAnchor,
  materializeCrossJurisdictionClear: validateCrossJClearMaterialization,
  materializeCrossJurisdictionSwap: validateCrossJMaterialization,
  propose: validateProposal,
  proposeAccountsNow: validateProposeAccountsNow,
  runtimeOutput: validateRuntimeOutput,
  scheduledWake: validateScheduledWake,
  vote: validateVote,
};

const hasSchema = (type: EntityTx['type']): type is SchemaTxType => Object.hasOwn(ENTITY_TX_SCHEMAS, type);

function assertEntityTxRecord(value: unknown, code: string, depth: number): asserts value is EntityTx {
  if (depth > ENTITY_TX_NESTING_LIMIT) throw new Error(`${code}_NESTING_LIMIT`);
  const tx = requireBoundaryRecord(value, code);
  requireFields(tx, ['type', 'data'], code);
  const type = requireKnownEntityTxType(tx, code);
  const dataCode = `${code}_DATA`;
  const data = requireBoundaryRecord(tx['data'], dataCode);
  if (hasSchema(type)) validateEntityTxDataFields(data, ENTITY_TX_SCHEMAS[type], dataCode);
  else SPECIAL_VALIDATORS[type](data, dataCode, depth);
}

export const validateEntityTx = (value: unknown, code: string): EntityTx => {
  validateStorageSafeValue(value, code);
  assertEntityTxRecord(value, code, 0);
  return value;
};

export const validateEntityTxs = (value: unknown, code: string): EntityTx[] => {
  validateStorageSafeValue(value, code);
  return requireArray(value, code).map((tx, index) => {
    assertEntityTxRecord(tx, `${code}_${index}`, 0);
    return tx;
  });
};
