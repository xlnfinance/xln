import {
  requireArray,
  requireChainAmount,
  requireBoolean,
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireExactBoundaryKeys,
  requireString,
  requireStringArray,
} from '../../protocol/boundary-validation';
import { asTokenId } from '../../protocol/units';
import { LIMITS } from '../../config/constants';

type EntityTxFieldKind =
  | 'array'
  | 'bigint'
  | 'boolean'
  | 'entityId'
  | 'entityIdArray'
  | 'integer'
  | 'nullableBigint'
  | 'observers'
  | 'record'
  | 'string'
  | 'tokenId';

export type EntityTxDataSchema = Readonly<{
  required?: Readonly<Record<string, EntityTxFieldKind>>;
  optional?: Readonly<Record<string, EntityTxFieldKind>>;
  literals?: Readonly<Record<string, readonly unknown[]>>;
  /** What the fields must say together, asked after each one passed on its own. */
  refine?: (data: Record<string, unknown>, code: string) => void;
}>;

const requireCanonicalEntityId = (value: unknown, code: string): void => {
  if (!/^0x[0-9a-f]{64}$/.test(requireString(value, code))) throw new Error(`${code}_NONCANONICAL`);
};

/** Signer addresses in ascending order, each one once: the same people always make the same state hash. */
export const isObserverList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length <= LIMITS.MAX_OBSERVERS &&
  Array.from<unknown>(value).every((signerId, index) =>
    typeof signerId === 'string' && /^0x[0-9a-f]{40}$/.test(signerId) && (index === 0 || String(value[index - 1]) < signerId));

const validateField = (
  value: unknown,
  kind: EntityTxFieldKind,
  code: string,
): void => {
  switch (kind) {
    case 'array':
      requireArray(value, code);
      return;
    case 'bigint':
      requireChainAmount(value, code);
      return;
    case 'boolean':
      requireBoolean(value, code);
      return;
    // The Account map finds an id in any case, but what a command stores and prints keeps its text.
    case 'entityId':
      requireCanonicalEntityId(value, code);
      return;
    case 'entityIdArray':
      requireStringArray(value, code).forEach(id => requireCanonicalEntityId(id, code));
      return;
    case 'integer':
      requireBoundaryInteger(value, code);
      return;
    case 'nullableBigint':
      if (value !== null) requireChainAmount(value, code);
      return;
    case 'observers':
      if (!isObserverList(value)) throw new Error(`${code}_INVALID`);
      return;
    case 'record':
      requireBoundaryRecord(value, code);
      return;
    case 'string':
      requireString(value, code);
      return;
    case 'tokenId':
      asTokenId(value, `${code}_DOMAIN`);
      return;
  }
};

export const validateEntityTxDataFields = (
  data: Record<string, unknown>,
  schema: EntityTxDataSchema,
  code: string,
): void => {
  const { required = {}, optional = {} } = schema;
  requireExactBoundaryKeys(
    data,
    Object.keys(required),
    Object.keys(optional),
    `${code}_FIELDS`,
  );
  for (const [field, kind] of Object.entries(required)) {
    validateField(data[field], kind, `${code}_${field.toUpperCase()}`);
  }
  for (const [field, kind] of Object.entries(optional)) {
    if (data[field] !== undefined) {
      validateField(data[field], kind, `${code}_${field.toUpperCase()}`);
    }
  }
  for (const [field, allowed] of Object.entries(schema.literals ?? {})) {
    if (data[field] !== undefined && !allowed.includes(data[field])) {
      throw new Error(`${code}_${field.toUpperCase()}_VALUE`);
    }
  }
  schema.refine?.(data, code);
};
