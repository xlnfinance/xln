import {
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireChainAmount,
  requireExactBoundaryKeys,
} from '../../protocol/boundary-validation';
import { LIMITS } from '../../config/constants';
import { isCanonicalOfferId } from '../../books/swap/swap-keys';
import { asTokenId } from '../../protocol/units';
import { rejectFailure } from '../../protocol/errors/failure-taxonomy';

const UTF8_ENCODER = new TextEncoder();
const MAX_BOUNDED_ID_BYTES = LIMITS.MAX_SWAP_OFFER_ID_LENGTH;

type AccountTxFieldKind =
  | 'boundedId'
  | 'offerId'
  | 'entityId'
  | 'entityIdArray'
  | 'array'
  | 'bigint'
  | 'boolean'
  | 'integer'
  | 'record'
  | 'recordOrString'
  | 'string'
  | 'tokenId';

export type AccountTxDataSchema = Readonly<{
  required?: Readonly<Record<string, AccountTxFieldKind>>;
  optional?: Readonly<Record<string, AccountTxFieldKind>>;
  literals?: Readonly<Record<string, readonly unknown[]>>;
}>;

const validateField = (value: unknown, kind: AccountTxFieldKind, code: string): void => {
  // Identity must have one spelling before bank policy and Account authorization.
  if (kind === 'boundedId') {
    if (typeof value !== 'string' || value.length === 0) {
      throw rejectFailure('ACCOUNT_TX_ID_INVALID', code);
    }
    if (UTF8_ENCODER.encode(value).byteLength > MAX_BOUNDED_ID_BYTES) {
      throw rejectFailure('ACCOUNT_TX_ID_TOO_LONG', code);
    }
    return;
  }
  if (kind === 'offerId') {
    if (typeof value !== 'string' || !isCanonicalOfferId(value)) {
      throw rejectFailure('ACCOUNT_TX_OFFER_ID_INVALID', code);
    }
    return;
  }
  if (kind === 'entityId') {
    if (typeof value !== 'string' || !/^0x[0-9a-f]{64}$/.test(value)) {
      throw rejectFailure('ACCOUNT_TX_ENTITY_ID_NON_CANONICAL', code);
    }
    return;
  }
  if (kind === 'entityIdArray' && Array.isArray(value)) {
    Array.from(value).forEach((entry, index) => validateField(entry, 'entityId', `${code}_${index}`));
    return;
  }
  if (kind === 'array' && Array.isArray(value)) return;
  if (kind === 'bigint') {
    requireChainAmount(value, code);
    return;
  }
  if (kind === 'boolean' && typeof value === 'boolean') return;
  if (kind === 'integer') {
    requireBoundaryInteger(value, code);
    return;
  }
  if (kind === 'tokenId') {
    asTokenId(value, `${code}_DOMAIN`);
    return;
  }
  if (kind === 'record') {
    requireBoundaryRecord(value, code);
    return;
  }
  if (kind === 'recordOrString') {
    if (typeof value === 'string') return;
    requireBoundaryRecord(value, code);
    return;
  }
  if (kind === 'string' && typeof value === 'string') return;
  throw new Error(code);
};

export const validateAccountTxDataFields = (
  value: unknown,
  schema: AccountTxDataSchema,
  code: string,
): Record<string, unknown> => {
  const data = requireBoundaryRecord(value, code);
  const required = schema.required ?? {};
  const optional = schema.optional ?? {};
  requireExactBoundaryKeys(data, Object.keys(required), Object.keys(optional), `${code}_FIELDS`);
  for (const [field, kind] of Object.entries(required)) {
    validateField(data[field], kind, `${code}_${field.toUpperCase()}`);
  }
  for (const [field, kind] of Object.entries(optional)) {
    if (data[field] !== undefined) validateField(data[field], kind, `${code}_${field.toUpperCase()}`);
  }
  for (const [field, allowed] of Object.entries(schema.literals ?? {})) {
    if (data[field] !== undefined && !allowed.includes(data[field])) {
      throw new Error(`${code}_${field.toUpperCase()}_VALUE`);
    }
  }
  return data;
};
