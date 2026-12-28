import { canonicalJurisdictionEventKey } from '../../jurisdiction/machine/events/event-normalization';
import type { JurisdictionEvent } from '../../types/jurisdiction-events';
import { assertOpaqueHtlcCiphertext } from '../../protocol/htlc/multi-recipient';
import {
  requireArray,
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireExactBoundaryKeys,
} from '../../protocol/boundary-validation';
import { type AccountTxDataSchema, type AccountTxDataValidator, validateAccountTxDataFields } from './fields';
import type { AccountTx } from '../../types/account';
import { assertSettlementTokenId } from '../../protocol/settlement/operations';
import { LIMITS } from '../../config/constants';
import { rejectFailure } from '../../protocol/errors/failure-taxonomy';

const UTF8_ENCODER = new TextEncoder();
const MAX_HTLC_REASON_BYTES = 1024;

const assertBoundedHtlcString = (value: unknown, code: string, maxBytes: number): void => {
  if (typeof value !== 'string' || value.length === 0) {
    throw rejectFailure('ACCOUNT_TX_ID_INVALID', code);
  }
  if (UTF8_ENCODER.encode(value).byteLength > maxBytes) {
    throw rejectFailure('ACCOUNT_TX_ID_TOO_LONG', code);
  }
};

const BYTES32 = /^0x[0-9a-f]{64}$/;
const DECIMAL = /^(?:0|-?[1-9][0-9]*)$/;

const HTLC_LOCK_SCHEMA: AccountTxDataSchema = {
  required: {
    lockId: 'string', hashlock: 'string', timelock: 'bigint',
    revealBeforeHeight: 'integer', amount: 'bigint', tokenId: 'tokenId',
  },
  optional: { deliveryMode: 'string', envelope: 'recordOrString' },
  literals: { deliveryMode: ['instant', 'async'] },
  check: (data, code) => {
    if (!BYTES32.test(String(data['hashlock']))) throw new Error(`${code}_HASHLOCK`);
    if (data['lockId'] !== data['hashlock']) throw new Error(`${code}_LOCK_ID_MUST_EQUAL_HASHLOCK`);
    if (data['envelope'] !== undefined) assertOpaqueHtlcCiphertext(data['envelope']);
  },
};

const validateHtlcResolve: AccountTxDataValidator = (data, code) => {
  if (data['outcome'] === 'secret') {
    requireExactBoundaryKeys(data, ['lockId', 'outcome', 'secret'], [], `${code}_FIELDS`);
    if (typeof data['lockId'] !== 'string' || typeof data['secret'] !== 'string') {
      throw rejectFailure('ACCOUNT_TX_ID_INVALID', `${code}_SECRET`);
    }
    assertBoundedHtlcString(data['lockId'], `${code}_LOCK_ID`, LIMITS.MAX_SWAP_OFFER_ID_LENGTH);
    assertBoundedHtlcString(data['secret'], `${code}_SECRET`, LIMITS.MAX_SWAP_OFFER_ID_LENGTH);
    return;
  }
  if (data['outcome'] !== 'error') throw rejectFailure('ACCOUNT_TX_ID_INVALID', `${code}_OUTCOME`);
  requireExactBoundaryKeys(data, ['lockId', 'outcome'], ['reason'], `${code}_FIELDS`);
  if (typeof data['lockId'] !== 'string') throw rejectFailure('ACCOUNT_TX_ID_INVALID', `${code}_LOCK_ID`);
  assertBoundedHtlcString(data['lockId'], `${code}_LOCK_ID`, LIMITS.MAX_SWAP_OFFER_ID_LENGTH);
  if (data['reason'] !== undefined) {
    if (typeof data['reason'] !== 'string') throw rejectFailure('ACCOUNT_TX_ID_INVALID', `${code}_REASON`);
    if (UTF8_ENCODER.encode(data['reason']).byteLength > MAX_HTLC_REASON_BYTES) {
      throw rejectFailure('ACCOUNT_TX_ID_TOO_LONG', `${code}_REASON`);
    }
  }
};

const checkOpToken: AccountTxDataValidator = (op, code) => {
  assertSettlementTokenId(op['tokenId'], code);
};
const TOKEN_AMOUNT_OP: AccountTxDataSchema = {
  required: { type: 'string', tokenId: 'integer', amount: 'bigint' },
  check: checkOpToken,
};
const SETTLEMENT_OP_SCHEMAS = new Map<unknown, AccountTxDataSchema>([
  ['r2c', TOKEN_AMOUNT_OP],
  ['c2r', TOKEN_AMOUNT_OP],
  ['r2r', TOKEN_AMOUNT_OP],
  ['rawDiff', {
    required: {
      type: 'string', tokenId: 'integer', leftDiff: 'bigint', rightDiff: 'bigint',
      collateralDiff: 'bigint', ondeltaDiff: 'bigint',
    },
    check: checkOpToken,
  }],
  ['forgive', {
    required: {
      type: 'string', leftIsDebtor: 'boolean', tokenId: 'integer', debtIndex: 'integer', createdSeq: 'bigint',
    },
    check: (op, code) => {
      assertSettlementTokenId(op['tokenId'], code);
      const createdSeq = op['createdSeq'] as bigint;
      if (createdSeq < 1n || createdSeq > (1n << 192n) - 1n) throw new Error(`${code}_CREATED_SEQ`);
    },
  }],
]);

const validateSettlementOps = (value: unknown, code: string): void => {
  if (!Array.isArray(value) || value.length === 0) throw new Error(code);
  value.forEach((raw, index) => {
    const opCode = `${code}_${index}`;
    const op = requireBoundaryRecord(raw, opCode);
    const schema = SETTLEMENT_OP_SCHEMAS.get(op['type']);
    if (!schema) throw new Error(`${opCode}_TYPE`);
    validateAccountTxDataFields(op, schema, opCode);
  });
};

const workspaceReference: AccountTxDataSchema = {
  required: { kind: 'string', revision: 'integer', workspaceHash: 'string' },
};
const SETTLEMENT_TRANSITION_SCHEMAS = new Map<unknown, AccountTxDataSchema>([
  ['upsert', {
    required: { kind: 'string', revision: 'integer', ops: 'array', executorIsLeft: 'boolean' },
    optional: { previousWorkspaceHash: 'string', memo: 'string' },
    check: (data, code) => validateSettlementOps(data['ops'], `${code}_OPS`),
  }],
  ['submit', workspaceReference],
  ['clear', workspaceReference],
  ['hanko', {
    required: {
      kind: 'string', revision: 'integer', workspaceHash: 'string',
      settlementNonce: 'integer', postProof: 'record',
    },
    optional: { settlementHash: 'string', settlementHanko: 'string' },
    check: (data, code) => validateAccountTxDataFields(data['postProof'], {
      required: {
        nonce: 'integer', proposerIsLeft: 'boolean', proofBodyHash: 'string', disputeHash: 'string',
      },
      optional: { hanko: 'string' },
    }, `${code}_POST_PROOF`),
  }],
]);

const validateSettlementTransition: AccountTxDataValidator = (data, code) => {
  const schema = SETTLEMENT_TRANSITION_SCHEMAS.get(data['kind']);
  if (!schema) throw new Error(`${code}_KIND`);
  validateAccountTxDataFields(data, schema, code);
};

/**
 * INVARIANT: the peer signs the event that both engines apply, so it has one spelling. The frame hash
 * reads `"5"` and `5` alike, and only the finalizing claim would meet the text and stop the Runtime.
 * Parity: Rust `decode_account_settled_event`.
 */
function assertAccountSettledEvent(value: unknown, code: string): asserts value is JurisdictionEvent {
  const event = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(
    event, ['type', 'data'], ['blockNumber', 'blockHash', 'transactionHash', 'logIndex', 'eventIndex'], code,
  );
  if (event['type'] !== 'AccountSettled') throw new Error(`${code}_TYPE`);
  for (const field of ['blockNumber', 'logIndex', 'eventIndex']) {
    if (Object.hasOwn(event, field)) requireBoundaryInteger(event[field], `${code}_${field}`);
  }
  const data = requireBoundaryRecord(event['data'], code);
  requireExactBoundaryKeys(data, [
    'leftEntity', 'rightEntity', 'tokenId', 'leftReserve', 'rightReserve', 'collateral', 'ondelta', 'nonce',
  ], [], code);
  const requireText = (record: Record<string, unknown>, field: string, spelling: RegExp): void => {
    const text = record[field];
    if (typeof text !== 'string' || !spelling.test(text)) throw new Error(`${code}_${field}`);
  };
  for (const field of ['blockHash', 'transactionHash']) if (Object.hasOwn(event, field)) requireText(event, field, BYTES32);
  for (const field of ['leftEntity', 'rightEntity']) requireText(data, field, BYTES32);
  for (const field of ['leftReserve', 'rightReserve', 'collateral', 'ondelta']) requireText(data, field, DECIMAL);
  assertSettlementTokenId(data['tokenId'], code);
  requireBoundaryInteger(data['nonce'], `${code}_nonce`);
}

const J_EVENT_CLAIM_SCHEMA: AccountTxDataSchema = {
  required: { jHeight: 'integer', jBlockHash: 'string', events: 'array' },
  // The claim handler throws on each of these shapes, so a peer's claim is
  // refused here, before the Account transition. Rust: account_input_json.rs.
  check: (data, code) => {
    if (requireBoundaryInteger(data['jHeight'], `${code}_JHEIGHT`) < 1) throw new Error(`${code}_JHEIGHT`);
    if (!BYTES32.test(String(data['jBlockHash']))) throw new Error(`${code}_JBLOCKHASH`);
    const events = requireArray(data['events'], `${code}_EVENTS`);
    if (events.length === 0) throw new Error(`${code}_EVENTS`);
    const keys = new Set<string>();
    for (const [index, event] of events.entries()) {
      assertAccountSettledEvent(event, `${code}_EVENT_${index}`);
      const key = canonicalJurisdictionEventKey(event);
      if (keys.has(key)) throw new Error(`${code}_EVENT_DUPLICATE_${index}`);
      keys.add(key);
    }
  },
};

/** Kinds whose data needs more than one flat field list. */
export const ACCOUNT_TX_SPECIAL_RULES = {
  htlc_lock: HTLC_LOCK_SCHEMA,
  htlc_resolve: validateHtlcResolve,
  settle_transition: validateSettlementTransition,
  j_event_claim: J_EVENT_CLAIM_SCHEMA,
} satisfies Partial<Record<AccountTx['type'], AccountTxDataSchema | AccountTxDataValidator>>;
