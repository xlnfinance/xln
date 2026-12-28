import { canonicalJurisdictionEventKey } from '../../jurisdiction/machine/events/event-normalization';
import type { JurisdictionEvent } from '../../types/jurisdiction-events';
import { assertOpaqueHtlcCiphertext } from '../../protocol/htlc/multi-recipient';
import {
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireExactBoundaryKeys,
} from '../../protocol/boundary-validation';
import { validateAccountTxDataFields } from './fields';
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

const validateHtlcEnvelope = (value: unknown): void => {
  assertOpaqueHtlcCiphertext(value);
};

const validateHtlcLock = (value: unknown, code: string): void => {
  const data = validateAccountTxDataFields(value, {
    required: {
      lockId: 'string', hashlock: 'string', timelock: 'bigint',
      revealBeforeHeight: 'integer', amount: 'bigint', tokenId: 'tokenId',
    },
    optional: { deliveryMode: 'string', envelope: 'recordOrString' },
    literals: { deliveryMode: ['instant', 'async'] },
  }, code);
  if (typeof data['hashlock'] !== 'string' || !/^0x[0-9a-f]{64}$/.test(data['hashlock'])) {
    throw new Error(`${code}_HASHLOCK`);
  }
  if (data['lockId'] !== data['hashlock']) throw new Error(`${code}_LOCK_ID_MUST_EQUAL_HASHLOCK`);
  if (data['envelope'] !== undefined) validateHtlcEnvelope(data['envelope']);
};

const validateHtlcResolve = (value: unknown, code: string): void => {
  const data = requireBoundaryRecord(value, code);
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

const validateSettlementOps = (value: unknown, code: string): void => {
  if (!Array.isArray(value) || value.length === 0) throw new Error(code);
  value.forEach((raw, index) => {
    const opCode = `${code}_${index}`;
    const op = requireBoundaryRecord(raw, opCode);
    if (op['type'] === 'forgive') {
      validateAccountTxDataFields(
        op,
        {
          required: {
            type: 'string',
            leftIsDebtor: 'boolean',
            tokenId: 'integer',
            debtIndex: 'integer',
            createdSeq: 'bigint',
          },
        },
        opCode,
      );
      assertSettlementTokenId(op['tokenId'], opCode);
      if ((op['debtIndex'] as number) < 0) throw new Error(`${opCode}_DEBT_INDEX`);
      if ((op['createdSeq'] as bigint) < 1n || (op['createdSeq'] as bigint) > (1n << 192n) - 1n) {
        throw new Error(`${opCode}_CREATED_SEQ`);
      }
      return;
    }
    if (op['type'] === 'r2c' || op['type'] === 'c2r' || op['type'] === 'r2r') {
      validateAccountTxDataFields(
        op,
        { required: { type: 'string', tokenId: 'integer', amount: 'bigint' } },
        opCode,
      );
      assertSettlementTokenId(op['tokenId'], opCode);
      return;
    }
    if (op['type'] !== 'rawDiff') throw new Error(`${opCode}_TYPE`);
    validateAccountTxDataFields(op, {
      required: {
        type: 'string', tokenId: 'integer', leftDiff: 'bigint', rightDiff: 'bigint',
        collateralDiff: 'bigint', ondeltaDiff: 'bigint',
      },
    }, opCode);
    assertSettlementTokenId(op['tokenId'], opCode);
  });
};

const validatePostProof = (value: unknown, code: string): void => {
  validateAccountTxDataFields(value, {
    required: {
      nonce: 'integer', proposerIsLeft: 'boolean', proofBodyHash: 'string', disputeHash: 'string',
    },
    optional: { hanko: 'string' },
  }, code);
};

const validateSettlementTransition = (value: unknown, code: string): void => {
  const data = requireBoundaryRecord(value, code);
  if (data['kind'] === 'upsert') {
    validateAccountTxDataFields(data, {
      required: { kind: 'string', revision: 'integer', ops: 'array', executorIsLeft: 'boolean' },
      optional: { previousWorkspaceHash: 'string', memo: 'string' },
    }, code);
    validateSettlementOps(data['ops'], `${code}_OPS`);
    return;
  }
  if (data['kind'] === 'submit' || data['kind'] === 'clear') {
    validateAccountTxDataFields(
      data,
      { required: { kind: 'string', revision: 'integer', workspaceHash: 'string' } },
      code,
    );
    return;
  }
  if (data['kind'] !== 'hanko') throw new Error(`${code}_KIND`);
  validateAccountTxDataFields(data, {
    required: {
      kind: 'string', revision: 'integer', workspaceHash: 'string',
      settlementNonce: 'integer', postProof: 'record',
    },
    optional: { settlementHash: 'string', settlementHanko: 'string' },
  }, code);
  validatePostProof(data['postProof'], `${code}_POST_PROOF`);
};

const BYTES32 = /^0x[0-9a-f]{64}$/;
const DECIMAL = /^(?:0|-?[1-9][0-9]*)$/;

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

const validateJEventClaim = (value: unknown, code: string): void => {
  const data = validateAccountTxDataFields(value, {
    required: { jHeight: 'integer', jBlockHash: 'string', events: 'array' },
  }, code);
  // The claim handler throws on each of these shapes, so a peer's claim is
  // refused here, before the Account transition. Rust: account_input_json.rs.
  if (requireBoundaryInteger(data['jHeight'], `${code}_JHEIGHT`) < 1) throw new Error(`${code}_JHEIGHT`);
  if (!BYTES32.test(String(data['jBlockHash']))) throw new Error(`${code}_JBLOCKHASH`);
  const events = data['events'];
  if (!Array.isArray(events) || events.length === 0) throw new Error(`${code}_EVENTS`);
  const keys = new Set<string>();
  for (const [index, event] of events.entries()) {
    assertAccountSettledEvent(event, `${code}_EVENT_${index}`);
    const key = canonicalJurisdictionEventKey(event);
    if (keys.has(key)) throw new Error(`${code}_EVENT_DUPLICATE_${index}`);
    keys.add(key);
  }
};

export const validateSpecialAccountTxData = (
  type: string,
  value: unknown,
  code: string,
): boolean => {
  if (type === 'htlc_lock') validateHtlcLock(value, code);
  else if (type === 'htlc_resolve') validateHtlcResolve(value, code);
  else if (type === 'settle_transition') validateSettlementTransition(value, code);
  else if (type === 'j_event_claim') validateJEventClaim(value, code);
  else return false;
  return true;
};
