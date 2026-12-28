import { rejectFailure } from '../../protocol/errors/failure-taxonomy';
import type { AccountTx } from '../../types/account';
import { type AccountTxDataSchema, type AccountTxDataValidator, validateAccountTxDataFields } from './fields';
import { ACCOUNT_TX_LENDING_SCHEMAS } from './lending-schemas';
import { ACCOUNT_TX_PAYMENT_SCHEMAS } from './payment-schemas';
import { ACCOUNT_TX_SPECIAL_RULES } from './special';
import {
  requireBoundaryRecord,
  requireExactBoundaryKeys,
} from '../../protocol/boundary-validation';

/** One rule per kind: a new AccountTx kind does not compile without its rule. */
const ACCOUNT_TX_RULES: Readonly<Record<AccountTx['type'], AccountTxDataSchema | AccountTxDataValidator>> = {
  ...ACCOUNT_TX_PAYMENT_SCHEMAS,
  ...ACCOUNT_TX_LENDING_SCHEMAS,
  ...ACCOUNT_TX_SPECIAL_RULES,
};

const isAccountTxType = (type: string): type is AccountTx['type'] => Object.hasOwn(ACCOUNT_TX_RULES, type);

function assertDecodedAccountTx(
  value: unknown,
  code: string,
): asserts value is AccountTx {
  const tx = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(tx, ['type', 'data'], [], `${code}_FIELDS`);
  const type = tx['type'];
  if (typeof type !== 'string') throw new Error(`${code}_TYPE`);
  if (type === 'subcontract_transition') {
    throw rejectFailure('ACCOUNT_TX_KIND_OUT_OF_PROFILE', 'ACCOUNT_TX_KIND_OUT_OF_PROFILE:subcontract_transition');
  }
  const data = requireBoundaryRecord(tx['data'], `${code}_DATA`);
  if (!isAccountTxType(type)) throw new Error(`${code}_TYPE_UNKNOWN:${type}`);
  const rule = ACCOUNT_TX_RULES[type];
  if (typeof rule === 'function') rule(data, `${code}_DATA`);
  else validateAccountTxDataFields(data, rule, `${code}_DATA`);
}

export const decodeAccountTx = (
  value: unknown,
  code: string,
): AccountTx => {
  assertDecodedAccountTx(value, code);
  return value;
};

export const decodeAccountTxs = (
  value: unknown,
  code: string,
): AccountTx[] => {
  if (!Array.isArray(value)) throw new Error(code);
  return value.map((tx, index) => decodeAccountTx(tx, `${code}_${index}`));
};
