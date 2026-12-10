import type { AccountReplica } from '../../../../types/account';

export type OffchainFaucetAccountState = {
  exists: boolean;
  currentHeight: number;
  pendingFrameHeight: number | null;
  mempool: number;
  settledCapacitySnapshot: boolean;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

const readOwnNonNegativeSafeInt = (obj: Record<string, unknown>, key: string): number | null => {
  if (!Object.hasOwn(obj, key)) return null;
  const value = obj[key];
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
};

const isDenseArray = (value: unknown): value is readonly unknown[] => {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i += 1) {
    if (!Object.hasOwn(value, i)) return false;
  }
  return true;
};

const hasSettledOffchainFaucetCapacitySnapshot = (
  account: AccountReplica | null | undefined,
): boolean => {
  if (!isPlainObject(account)) return false;
  const currentFrame = Object.hasOwn(account, 'currentFrame') ? account['currentFrame'] : undefined;
  const currentHeight = readOwnNonNegativeSafeInt(account, 'currentHeight');
  const pendingFrame = Object.hasOwn(account, 'pendingFrame') ? account['pendingFrame'] : undefined;
  const mempool = Object.hasOwn(account, 'mempool') ? account['mempool'] : undefined;
  return (
    isPlainObject(currentFrame) &&
    currentHeight !== null &&
    currentHeight > 0 &&
    pendingFrame === undefined &&
    isDenseArray(mempool) &&
    mempool.length === 0
  );
};

export const describeOffchainFaucetAccountState = (
  account: AccountReplica | null | undefined,
): OffchainFaucetAccountState => {
  if (!isPlainObject(account)) {
    return {
      exists: false,
      currentHeight: 0,
      pendingFrameHeight: null,
      mempool: 0,
      settledCapacitySnapshot: false,
    };
  }
  const currentHeight = readOwnNonNegativeSafeInt(account, 'currentHeight') ?? 0;
  const pendingFrame = Object.hasOwn(account, 'pendingFrame') ? account['pendingFrame'] : undefined;
  const pendingFrameHeight = isPlainObject(pendingFrame)
    ? (readOwnNonNegativeSafeInt(pendingFrame, 'height') ?? 0)
    : null;
  const mempool = Object.hasOwn(account, 'mempool') ? account['mempool'] : undefined;
  return {
    exists: true,
    currentHeight,
    pendingFrameHeight,
    mempool: Array.isArray(mempool) ? mempool.length : 0,
    settledCapacitySnapshot: hasSettledOffchainFaucetCapacitySnapshot(account),
  };
};

export const shouldRejectOffchainFaucetForSettledCapacity = (input: {
  account: AccountReplica | null | undefined;
  senderOutCapacity: bigint;
  amount: bigint;
}): boolean => {
  if (!isPlainObject(input)) return true;
  const senderOutCapacity = Object.hasOwn(input, 'senderOutCapacity')
    ? input['senderOutCapacity']
    : undefined;
  const amount = Object.hasOwn(input, 'amount') ? input['amount'] : undefined;
  if (typeof senderOutCapacity !== 'bigint' || typeof amount !== 'bigint') {
    return true;
  }
  if (senderOutCapacity < 0n || amount <= 0n) {
    return true;
  }
  return (
    hasSettledOffchainFaucetCapacitySnapshot(
      (Object.hasOwn(input, 'account') ? input['account'] : undefined) as AccountReplica | null | undefined,
    ) && senderOutCapacity < amount
  );
};
