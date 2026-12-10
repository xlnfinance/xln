export type TokenBucket = {
  capacity: number;
  tokens: number;
  refillPerSecond: number;
  updatedAt: number;
};

const isFiniteNonNegative = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

const isFinitePositive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;

export const createTokenBucket = (capacity: number, refillPerSecond: number): TokenBucket => {
  if (!isFiniteNonNegative(capacity)) {
    throw new RangeError('RATE_LIMIT_CAPACITY_INVALID');
  }
  if (!isFiniteNonNegative(refillPerSecond)) {
    throw new RangeError('RATE_LIMIT_REFILL_INVALID');
  }
  return {
    capacity,
    tokens: capacity,
    refillPerSecond,
    updatedAt: Date.now(),
  };
};

export const consumeToken = (bucket: TokenBucket, amount = 1): boolean => {
  if (!bucket || typeof bucket !== 'object') return false;
  if (!isFinitePositive(amount)) return false;
  if (
    !isFiniteNonNegative(bucket.capacity)
    || !isFiniteNonNegative(bucket.tokens)
    || !isFiniteNonNegative(bucket.refillPerSecond)
    || typeof bucket.updatedAt !== 'number'
    || !Number.isFinite(bucket.updatedAt)
  ) {
    return false;
  }
  const now = Date.now();
  const elapsedSeconds = Math.max(0, (now - bucket.updatedAt) / 1000);
  bucket.updatedAt = now;
  const refilled = bucket.tokens + elapsedSeconds * bucket.refillPerSecond;
  bucket.tokens = Number.isFinite(refilled) ? Math.min(bucket.capacity, refilled) : bucket.capacity;
  if (bucket.tokens < amount) return false;
  bucket.tokens -= amount;
  return true;
};

export const tokenRetryAfterMs = (bucket: TokenBucket, amount = 1): number => {
  if (!bucket || typeof bucket !== 'object') return 1_000;
  if (!isFinitePositive(amount)) return 1_000;
  if (!isFiniteNonNegative(bucket.tokens) || !isFiniteNonNegative(bucket.refillPerSecond)) {
    return 1_000;
  }
  if (bucket.tokens >= amount) return 0;
  if (bucket.refillPerSecond <= 0) return 1_000;
  const waitMs = Math.ceil(((amount - bucket.tokens) / bucket.refillPerSecond) * 1_000);
  return Number.isFinite(waitMs) ? Math.max(1, waitMs) : 1_000;
};
