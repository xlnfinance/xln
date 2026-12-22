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

type EntityTxFieldKind =
  | 'array'
  | 'bigint'
  | 'boolean'
  | 'entityId'
  | 'entityIdArray'
  | 'integer'
  | 'nullableBigint'
  | 'record'
  | 'string'
  | 'stringArray'
  | 'tokenId';

export type EntityTxDataSchema = Readonly<{
  required?: Readonly<Record<string, EntityTxFieldKind>>;
  optional?: Readonly<Record<string, EntityTxFieldKind>>;
  literals?: Readonly<Record<string, readonly unknown[]>>;
}>;

const requireCanonicalEntityId = (value: unknown, code: string): void => {
  if (!/^0x[0-9a-f]{64}$/.test(requireString(value, code))) throw new Error(`${code}_NONCANONICAL`);
};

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
    case 'record':
      requireBoundaryRecord(value, code);
      return;
    case 'string':
      requireString(value, code);
      return;
    case 'stringArray':
      requireStringArray(value, code);
      return;
    case 'tokenId':
      asTokenId(value, `${code}_DOMAIN`);
      return;
  }
};

export const validateEntityTxDataFields = (
  value: unknown,
  schema: EntityTxDataSchema,
  code: string,
): void => {
  const data = requireBoundaryRecord(value, code);
  const required = schema.required ?? {};
  const optional = schema.optional ?? {};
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
};
