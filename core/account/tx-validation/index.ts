import { rejectFailure } from '../../protocol/errors/failure-taxonomy';
import type { AccountTx } from '../../types/account';
import {
  type AccountTxDataSchema,
  validateAccountTxDataFields,
} from './fields';
import { ACCOUNT_TX_LENDING_SCHEMAS } from './lending-schemas';
import { ACCOUNT_TX_PAYMENT_SCHEMAS } from './payment-schemas';
import {
  validateSpecialAccountTxData,
} from './special';
import {
  requireBoundaryRecord,
  requireExactBoundaryKeys,
} from '../../protocol/boundary-validation';

const isCrossJLeg = (value: unknown): value is 'source' | 'target' =>
  value === 'source' || value === 'target';

const assertCrossJurisdictionTxNestedFields = (
  type: SimpleAccountTxType,
  data: Record<string, unknown>,
  code: string,
): void => {
  if (type === 'cross_pull_close') {
    const binding = requireBoundaryRecord(data['crossJurisdiction'], `${code}_CROSSJURISDICTION`);
    requireExactBoundaryKeys(binding, ['orderId', 'routeHash', 'leg'], [], `${code}_CROSSJURISDICTION_FIELDS`);
    if (typeof binding['orderId'] !== 'string' || binding['orderId'].length === 0) {
      throw new Error(`${code}_CROSSJURISDICTION_ORDERID`);
    }
    if (typeof binding['routeHash'] !== 'string') {
      throw new Error(`${code}_CROSSJURISDICTION_ROUTEHASH`);
    }
    if (!isCrossJLeg(binding['leg'])) {
      throw new Error(`${code}_CROSSJURISDICTION_LEG`);
    }
    return;
  }
  if (type === 'cross_pull_lock') {
    if (!isCrossJLeg(data['leg'])) {
      throw new Error(`${code}_LEG`);
    }
    const route = requireBoundaryRecord(data['route'], `${code}_ROUTE`);
    if (typeof route['orderId'] !== 'string' || route['orderId'].length === 0) {
      throw new Error(`${code}_ROUTE_ORDERID`);
    }
    if (route['routeHash'] !== undefined && typeof route['routeHash'] !== 'string') {
      throw new Error(`${code}_ROUTE_ROUTEHASH`);
    }
  }
};

const ACCOUNT_TX_SIMPLE_SCHEMAS = {
  ...ACCOUNT_TX_PAYMENT_SCHEMAS,
  ...ACCOUNT_TX_LENDING_SCHEMAS,
} as const;

type SimpleAccountTxType = keyof typeof ACCOUNT_TX_SIMPLE_SCHEMAS;
type SpecialAccountTxType =
  | 'htlc_lock'
  | 'htlc_resolve'
  | 'j_event_claim'
  | 'settle_transition';

type MissingAccountTxType = Exclude<
  AccountTx['type'],
  SimpleAccountTxType | SpecialAccountTxType
>;
type ExtraAccountTxType = Exclude<
  SimpleAccountTxType | SpecialAccountTxType,
  AccountTx['type']
>;
const ACCOUNT_TX_TYPES_ARE_EXHAUSTIVE: MissingAccountTxType extends never
  ? ExtraAccountTxType extends never
    ? true
    : never
  : never = true;
void ACCOUNT_TX_TYPES_ARE_EXHAUSTIVE;

const isSimpleAccountTxType = (
  type: string,
): type is SimpleAccountTxType => Object.hasOwn(ACCOUNT_TX_SIMPLE_SCHEMAS, type);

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
  if (validateSpecialAccountTxData(type, data, `${code}_DATA`)) return;
  if (!isSimpleAccountTxType(type)) throw new Error(`${code}_TYPE_UNKNOWN:${type}`);
  const schema: AccountTxDataSchema = ACCOUNT_TX_SIMPLE_SCHEMAS[type];
  validateAccountTxDataFields(data, schema, `${code}_DATA`);
  assertCrossJurisdictionTxNestedFields(type, data, `${code}_DATA`);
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
