import {
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireExactBoundaryKeys,
} from '../../protocol/boundary-validation';
import { TOKENS } from '../../config/constants';
import { rejectFailure } from '../../protocol/errors/failure-taxonomy';

type AccountTxFieldKind =
  | 'entityId'
  | 'array'
  | 'bigint'
  | 'boolean'
  | 'integer'
  | 'record'
  | 'recordOrString'
  | 'string'
  | 'stringArray'
  | 'tokenId';

export type AccountTxDataSchema = Readonly<{
  required?: Readonly<Record<string, AccountTxFieldKind>>;
  optional?: Readonly<Record<string, AccountTxFieldKind>>;
  literals?: Readonly<Record<string, readonly unknown[]>>;
}>;

const isDenseArray = (value: unknown): value is readonly unknown[] => {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) {
    if (!(i in value)) return false;
  }
  return true;
};

const isDenseStringArray = (value: unknown): boolean => {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) {
    if (!(i in value) || typeof value[i] !== 'string') return false;
  }
  return true;
};

const validateField = (value: unknown, kind: AccountTxFieldKind, code: string): void => {
  // Identity must have one spelling before bank policy and Account authorization.
  if (kind === 'entityId') {
    if (typeof value !== 'string' || !/^0x[0-9a-f]{64}$/.test(value)) {
      throw rejectFailure('ACCOUNT_TX_ENTITY_ID_NON_CANONICAL', code);
    }
    return;
  }
  if (kind === 'array' && isDenseArray(value)) return;
  if (kind === 'bigint' && typeof value === 'bigint') return;
  if (kind === 'boolean' && typeof value === 'boolean') return;
  if (kind === 'integer') {
    requireBoundaryInteger(value, code);
    return;
  }
  // Rust decodes every token id as u16. Without the upper bound a peer frame
  // reached createDeltaDraft with id 65536 and failed inside the transition.
  if (kind === 'tokenId') {
    if (requireBoundaryInteger(value, code) > TOKENS.MAX_TOKEN_ID) throw new Error(`${code}_DOMAIN`);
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
  if (kind === 'stringArray' && isDenseStringArray(value)) return;
  throw new Error(code);
};

export const validateAccountTxDataFields = (
  value: unknown,
  schema: AccountTxDataSchema,
  code: string,
): Record<string, unknown> => {
  const data = requireBoundaryRecord(value, code);
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    throw new Error(`${code}_SCHEMA`);
  }
  const required = schema.required ?? {};
  const optional = schema.optional ?? {};
  requireExactBoundaryKeys(data, Object.keys(required), Object.keys(optional), `${code}_FIELDS`);
  for (const [field, kind] of Object.entries(required)) {
    validateField(data[field], kind, `${code}_${field.toUpperCase()}`);
  }
  for (const [field, kind] of Object.entries(optional)) {
    if (Object.hasOwn(data, field) && data[field] !== undefined) {
      validateField(data[field], kind, `${code}_${field.toUpperCase()}`);
    }
  }
  for (const [field, allowed] of Object.entries(schema.literals ?? {})) {
    if (!isDenseArray(allowed)) {
      throw new Error(`${code}_${field.toUpperCase()}_LITERALS`);
    }
    if (Object.hasOwn(data, field) && data[field] !== undefined && !allowed.includes(data[field])) {
      throw new Error(`${code}_${field.toUpperCase()}_VALUE`);
    }
  }
  return data;
};
