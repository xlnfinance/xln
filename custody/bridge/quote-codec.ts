import type { DeliveryQuote } from './delivery';
import type { PayoutQuote } from './payouts';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const parseJsonObject = (raw: string, errorCode: string): Record<string, unknown> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(errorCode, { cause: error });
  }
  if (!isRecord(parsed)) throw new Error(errorCode);
  return parsed;
};

const requireString = (record: Record<string, unknown>, key: string, errorCode: string): string => {
  const value = record[key];
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${errorCode}:${key}`);
  return value;
};

const requireSafePositiveInt = (record: Record<string, unknown>, key: string, errorCode: string): number => {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw new Error(`${errorCode}:${key}`);
  return value;
};

/** Decode and validate a persisted DeliveryQuote row; fail loudly on corrupt JSON or wrong shapes. */
export function decodeDeliveryQuote(raw: string): DeliveryQuote {
  const r = parseJsonObject(raw, 'CORRUPT_DELIVERY_QUOTE');
  return {
    id: requireString(r, 'id', 'CORRUPT_DELIVERY_QUOTE'),
    source: requireString(r, 'source', 'CORRUPT_DELIVERY_QUOTE'),
    asset: requireString(r, 'asset', 'CORRUPT_DELIVERY_QUOTE'),
    amount: requireString(r, 'amount', 'CORRUPT_DELIVERY_QUOTE'),
    entityId: requireString(r, 'entityId', 'CORRUPT_DELIVERY_QUOTE'),
    net: requireString(r, 'net', 'CORRUPT_DELIVERY_QUOTE'),
    routeFee: requireString(r, 'routeFee', 'CORRUPT_DELIVERY_QUOTE'),
    tradeFee: requireString(r, 'tradeFee', 'CORRUPT_DELIVERY_QUOTE'),
    gross: requireString(r, 'gross', 'CORRUPT_DELIVERY_QUOTE'),
    price: requireString(r, 'price', 'CORRUPT_DELIVERY_QUOTE'),
    expiresAt: requireSafePositiveInt(r, 'expiresAt', 'CORRUPT_DELIVERY_QUOTE'),
  };
}

/** Decode and validate a persisted PayoutQuote row; fail loudly on corrupt JSON or wrong shapes. */
export function decodePayoutQuote(raw: string): PayoutQuote {
  const r = parseJsonObject(raw, 'CORRUPT_PAYOUT_QUOTE');
  const symbol = requireString(r, 'symbol', 'CORRUPT_PAYOUT_QUOTE');
  if (symbol !== 'BTC' && symbol !== 'SOL') throw new Error('CORRUPT_PAYOUT_QUOTE:symbol');
  return {
    id: requireString(r, 'id', 'CORRUPT_PAYOUT_QUOTE'),
    symbol,
    network: requireString(r, 'network', 'CORRUPT_PAYOUT_QUOTE'),
    amount: requireString(r, 'amount', 'CORRUPT_PAYOUT_QUOTE'),
    address: requireString(r, 'address', 'CORRUPT_PAYOUT_QUOTE'),
    price: requireString(r, 'price', 'CORRUPT_PAYOUT_QUOTE'),
    cost: requireString(r, 'cost', 'CORRUPT_PAYOUT_QUOTE'),
    maxCost: requireString(r, 'maxCost', 'CORRUPT_PAYOUT_QUOTE'),
    fee: requireString(r, 'fee', 'CORRUPT_PAYOUT_QUOTE'),
    networkFee: requireString(r, 'networkFee', 'CORRUPT_PAYOUT_QUOTE'),
    net: requireString(r, 'net', 'CORRUPT_PAYOUT_QUOTE'),
    expiresAt: requireSafePositiveInt(r, 'expiresAt', 'CORRUPT_PAYOUT_QUOTE'),
  };
}
