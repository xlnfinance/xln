import {
  requireArray,
  requireBigInt,
  requireBoolean,
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireExactBoundaryKeys,
  requireString,
  requireStringArray,
} from '../../protocol/boundary/boundary-primitives';

type EntityTxFieldKind =
  | 'array'
  | 'bigint'
  | 'boolean'
  | 'integer'
  | 'record'
  | 'string'
  | 'stringArray';

export type EntityTxDataSchema = Readonly<{
  required?: Readonly<Record<string, EntityTxFieldKind>>;
  optional?: Readonly<Record<string, EntityTxFieldKind>>;
  literals?: Readonly<Record<string, readonly unknown[]>>;
}>;

const requireDenseArray = (value: readonly unknown[], code: string): void => {
  for (let i = 0; i < value.length; i += 1) {
    if (!Object.hasOwn(value, i)) {
      throw new Error(code);
    }
  }
};

const validateField = (
  value: unknown,
  kind: EntityTxFieldKind,
  code: string,
): void => {
  switch (kind) {
    case 'array': {
      const items = requireArray(value, code);
      requireDenseArray(items, code);
      return;
    }
    case 'bigint':
      requireBigInt(value, code);
      return;
    case 'boolean':
      requireBoolean(value, code);
      return;
    case 'integer':
      requireBoundaryInteger(value, code);
      return;
    case 'record':
      requireBoundaryRecord(value, code);
      return;
    case 'string':
      requireString(value, code);
      return;
    case 'stringArray': {
      const items = requireStringArray(value, code);
      requireDenseArray(items, code);
      return;
    }
    default:
      throw new Error(`${code}_KIND`);
  }
};

export const validateEntityTxDataFields = (
  value: unknown,
  schema: EntityTxDataSchema,
  code: string,
): void => {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    throw new Error(`${code}_SCHEMA`);
  }
  const data = requireBoundaryRecord(value, code);
  const required = schema.required ?? {};
  const optional = schema.optional ?? {};
  const literals = schema.literals ?? {};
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
    if (Object.hasOwn(data, field) && data[field] !== undefined) {
      validateField(data[field], kind, `${code}_${field.toUpperCase()}`);
    }
  }
  for (const [field, allowed] of Object.entries(literals)) {
    if (!Array.isArray(allowed)) {
      throw new Error(`${code}_${field.toUpperCase()}_SCHEMA`);
    }
    requireDenseArray(allowed, `${code}_${field.toUpperCase()}_SCHEMA`);
    if (Object.hasOwn(data, field) && data[field] !== undefined && !allowed.includes(data[field])) {
      throw new Error(`${code}_${field.toUpperCase()}_VALUE`);
    }
  }
};
