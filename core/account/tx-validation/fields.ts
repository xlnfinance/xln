import {
  requireArray,
  requireBoolean,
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

// Identity must have one spelling before bank policy and Account authorization.
const requireEntityId = (value: unknown, code: string): void => {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{64}$/.test(value)) {
    throw rejectFailure('ACCOUNT_TX_ENTITY_ID_NON_CANONICAL', code);
  }
};

const requireBoundedId = (value: unknown, code: string): void => {
  if (typeof value !== 'string' || value.length === 0) throw rejectFailure('ACCOUNT_TX_ID_INVALID', code);
  if (UTF8_ENCODER.encode(value).byteLength > LIMITS.MAX_SWAP_OFFER_ID_LENGTH) {
    throw rejectFailure('ACCOUNT_TX_ID_TOO_LONG', code);
  }
};

const requireOfferId = (value: unknown, code: string): void => {
  if (typeof value !== 'string' || !isCanonicalOfferId(value)) throw rejectFailure('ACCOUNT_TX_OFFER_ID_INVALID', code);
};

const FIELD_CHECKS = {
  boundedId: requireBoundedId,
  offerId: requireOfferId,
  entityId: requireEntityId,
  entityIdArray: (value: unknown, code: string) =>
    Array.from(requireArray(value, code)).forEach((entry, index) => requireEntityId(entry, `${code}_${index}`)),
  array: requireArray,
  bigint: requireChainAmount,
  boolean: requireBoolean,
  integer: requireBoundaryInteger,
  record: requireBoundaryRecord,
  recordOrString: (value: unknown, code: string) => {
    if (typeof value !== 'string') requireBoundaryRecord(value, code);
  },
  string: (value: unknown, code: string) => {
    if (typeof value !== 'string') throw new Error(code);
  },
  tokenId: (value: unknown, code: string) => asTokenId(value, `${code}_DOMAIN`),
} satisfies Readonly<Record<string, (value: unknown, code: string) => unknown>>;

type AccountTxFields = Readonly<Record<string, keyof typeof FIELD_CHECKS>>;

export type AccountTxDataValidator = (data: Record<string, unknown>, code: string) => void;

export type AccountTxDataSchema = Readonly<{
  required?: AccountTxFields;
  optional?: AccountTxFields;
  literals?: Readonly<Record<string, readonly unknown[]>>;
  /** What the field kinds cannot say; it runs after them. */
  check?: AccountTxDataValidator;
}>;

export const validateAccountTxDataFields = (
  value: unknown,
  { required = {}, optional = {}, literals = {}, check }: AccountTxDataSchema,
  code: string,
): void => {
  const data = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(data, Object.keys(required), Object.keys(optional), `${code}_FIELDS`);
  const present = Object.entries(optional).filter(([field]) => data[field] !== undefined);
  for (const [field, kind] of [...Object.entries(required), ...present]) {
    FIELD_CHECKS[kind](data[field], `${code}_${field.toUpperCase()}`);
  }
  for (const [field, allowed] of Object.entries(literals)) {
    if (data[field] !== undefined && !allowed.includes(data[field])) {
      throw new Error(`${code}_${field.toUpperCase()}_VALUE`);
    }
  }
  check?.(data, code);
};
