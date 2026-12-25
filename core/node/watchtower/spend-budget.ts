/**
 * Exact-BigInt daily gas/sun spend budget ledger for watchtower submissions.
 *
 * Designed around LevelDB keys `budget:<chainId>:<YYYY-MM-DD>` (UTC calendar day)
 * updated inside the store's serialized write queue with `{ sync: true }`.
 *
 * Authority boundary:
 * - Only operator configuration limits tower spending; untrusted appointment
 *   envelopes (`maxFeeToken`, `feeBudget`) are never consulted.
 * - Supported action kinds are strictly `counter_dispute_only` and
 *   `payment_reveal` (no dispute-starting tower action).
 * - Missing chain budgets fail closed under the default `'deny'` policy.
 */
import { tronCallCostSun } from '../../jurisdiction/adapter/operations/tron-call-cost';
import {
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireExactBoundaryKeys,
  requireLowerHex,
  requireString,
} from '../../protocol/boundary-validation';
import { CodedError } from '../../protocol/errors/coded-error';
import { deserializeTaggedJson, serializeTaggedJson } from '../../protocol/serialization';
import { TRON_MAX_FEE_LIMIT_SUN } from '../../protocol/wire/tron-transaction';

export const WATCHTOWER_BUDGET_KEY_PREFIX = 'budget:';
export const WATCHTOWER_BUDGET_RECORD_VERSION = 1;
export const DEFAULT_MAX_REVERTS_PER_APPOINTMENT = 3;
export const DEFAULT_REVERT_BACKOFF_BASE_MS = 30_000;
export const DEFAULT_REVERT_BACKOFF_MAX_MS = 300_000;
export const DEFAULT_REVERT_BACKOFF_MAX_EXPONENT = 4;

const MAX_RESERVATION_ID_CHARS = 256;
const NON_NEGATIVE_CANONICAL_DECIMAL = /^(?:0|[1-9][0-9]*)$/;
const POSITIVE_CANONICAL_DECIMAL = /^[1-9][0-9]*$/;
const UTC_DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export const WATCHTOWER_SPEND_BUDGET_CODES = {
  dailyBudgetNotConfigured: 'WATCHTOWER_DAILY_GAS_BUDGET_NOT_CONFIGURED',
  dailyBudgetExceeded: 'WATCHTOWER_DAILY_GAS_BUDGET_EXCEEDED',
  maxTxFeeExceeded: 'WATCHTOWER_MAX_TX_FEE_EXCEEDED',
  tronFeeLimitExceeded: 'WATCHTOWER_TRON_FEE_LIMIT_EXCEEDED',
  revertCeilingReached: 'WATCHTOWER_REVERT_CEILING_REACHED',
  revertBackoffActive: 'WATCHTOWER_REVERT_BACKOFF_ACTIVE',
  configInvalid: 'WATCHTOWER_BUDGET_CONFIG_INVALID',
  amountInvalid: 'WATCHTOWER_BUDGET_AMOUNT_INVALID',
  chainIdInvalid: 'WATCHTOWER_BUDGET_CHAIN_ID_INVALID',
  utcDayInvalid: 'WATCHTOWER_BUDGET_UTC_DAY_INVALID',
  timestampInvalid: 'WATCHTOWER_BUDGET_TIMESTAMP_INVALID',
  reservationIdInvalid: 'WATCHTOWER_BUDGET_RESERVATION_ID_INVALID',
  reasonInvalid: 'WATCHTOWER_BUDGET_REASON_INVALID',
  reservationExists: 'WATCHTOWER_BUDGET_RESERVATION_EXISTS',
  reservationNotFound: 'WATCHTOWER_BUDGET_RESERVATION_NOT_FOUND',
  txHashInvalid: 'WATCHTOWER_BUDGET_TX_HASH_INVALID',
  lookupKeyInvalid: 'WATCHTOWER_BUDGET_LOOKUP_KEY_INVALID',
  actionKindInvalid: 'WATCHTOWER_BUDGET_ACTION_KIND_INVALID',
  ledgerCorrupt: 'WATCHTOWER_BUDGET_LEDGER_CORRUPT',
  invariantViolated: 'WATCHTOWER_BUDGET_INVARIANT_VIOLATED',
  feePriceMissing: 'WATCHTOWER_FEE_PRICE_MISSING',
  gasLimitInvalid: 'WATCHTOWER_GAS_LIMIT_INVALID',
  gasUsedInvalid: 'WATCHTOWER_GAS_USED_INVALID',
  maxRevertsInvalid: 'WATCHTOWER_MAX_REVERTS_INVALID',
  revertCountInvalid: 'WATCHTOWER_REVERT_COUNT_INVALID',
  tronFeeInputInvalid: 'WATCHTOWER_TRON_FEE_INPUT_INVALID',
  iteratorUnavailable: 'WATCHTOWER_BUDGET_ITERATOR_UNAVAILABLE',
} as const satisfies Record<string, string>;

export type WatchtowerBudgetActionKind = 'counter_dispute_only' | 'payment_reveal';
export type WatchtowerBudgetReservationState = 'reserved' | 'indeterminate';
export type WatchtowerUnconfiguredChainPolicy = 'deny' | 'allow';

export type WatchtowerSpendBudgetConfig = Readonly<{
  dailyBudgetByChain: ReadonlyMap<number, bigint>;
  maxTxFeeByChain: ReadonlyMap<number, bigint>;
  maxRevertsPerAppointment: number;
  unconfiguredChainPolicy: WatchtowerUnconfiguredChainPolicy;
}>;

export type WatchtowerBudgetReservation = Readonly<{
  id: string;
  actionKind: WatchtowerBudgetActionKind;
  state: WatchtowerBudgetReservationState;
  reservedFeeWei: bigint;
  createdAtMs: number;
  updatedAtMs: number;
  txHash?: string;
  lookupKey?: string;
  reason?: string;
}>;

export type WatchtowerBudgetDayRecord = Readonly<{
  version: typeof WATCHTOWER_BUDGET_RECORD_VERSION;
  chainId: number;
  utcDay: string;
  spentWei: bigint;
  reservedWei: bigint;
  overrunWei: bigint;
  succeededCount: number;
  revertedCount: number;
  refundedCount: number;
  reservations: readonly WatchtowerBudgetReservation[];
}>;

export type WatchtowerBudgetDaySnapshot = Readonly<{
  chainId: number;
  utcDay: string;
  configured: boolean;
  dailyBudgetWei: bigint | null;
  maxTxFeeWei: bigint | null;
  spentWei: bigint;
  reservedWei: bigint;
  overrunWei: bigint;
  remainingWei: bigint | null;
  exhausted: boolean;
  succeededCount: number;
  revertedCount: number;
  refundedCount: number;
  activeReservations: number;
  indeterminateReservations: number;
}>;

export type WatchtowerBudgetHealthJson = Readonly<{
  chainId: number;
  utcDay: string;
  configured: boolean;
  dailyBudgetWei: string | null;
  maxTxFeeWei: string | null;
  spentWei: string;
  reservedWei: string;
  overrunWei: string;
  remainingWei: string | null;
  exhausted: boolean;
  succeededCount: number;
  revertedCount: number;
  refundedCount: number;
  activeReservations: number;
  indeterminateReservations: number;
}>;

export type WatchtowerBudgetPutOp = Readonly<{
  type: 'put';
  key: string;
  value: string;
}>;

export type WatchtowerBudgetDb = Readonly<{
  get: (key: string) => Promise<string | undefined>;
  put: (key: string, value: string, options?: { sync?: boolean }) => Promise<void>;
  iterator?: (options: { gte: string; lte: string }) => AsyncIterable<[string, string]>;
}>;

export type WatchtowerBudgetDenial =
  | Readonly<{
      ok: false;
      code: typeof WATCHTOWER_SPEND_BUDGET_CODES.dailyBudgetNotConfigured;
      chainId: number;
      utcDay: string;
      estimatedFeeWei: bigint;
    }>
  | Readonly<{
      ok: false;
      code: typeof WATCHTOWER_SPEND_BUDGET_CODES.maxTxFeeExceeded;
      chainId: number;
      utcDay: string;
      estimatedFeeWei: bigint;
      maxTxFeeWei: bigint;
    }>
  | Readonly<{
      ok: false;
      code: typeof WATCHTOWER_SPEND_BUDGET_CODES.dailyBudgetExceeded;
      chainId: number;
      utcDay: string;
      estimatedFeeWei: bigint;
      dailyBudgetWei: bigint;
      spentWei: bigint;
      reservedWei: bigint;
      remainingWei: bigint;
    }>;

export type WatchtowerBudgetReservePrepared =
  | Readonly<{
      ok: true;
      chainId: number;
      utcDay: string;
      reservation: WatchtowerBudgetReservation;
      putOp: WatchtowerBudgetPutOp;
      snapshot: WatchtowerBudgetDaySnapshot;
    }>
  | WatchtowerBudgetDenial;

export type WatchtowerBudgetReserveResult =
  | Readonly<{
      ok: true;
      chainId: number;
      utcDay: string;
      reservation: WatchtowerBudgetReservation;
      snapshot: WatchtowerBudgetDaySnapshot;
    }>
  | WatchtowerBudgetDenial;

export type WatchtowerBudgetAttachTxHashResult = Readonly<{
  chainId: number;
  utcDay: string;
  reservation: WatchtowerBudgetReservation;
  changed: boolean;
  snapshot: WatchtowerBudgetDaySnapshot;
}>;

export type WatchtowerBudgetMarkIndeterminateResult = Readonly<{
  chainId: number;
  utcDay: string;
  reservation: WatchtowerBudgetReservation;
  snapshot: WatchtowerBudgetDaySnapshot;
}>;

export type WatchtowerBudgetCommitResult = Readonly<{
  chainId: number;
  utcDay: string;
  reservation: WatchtowerBudgetReservation;
  actualFeeWei: bigint;
  refundedWei: bigint;
  overrunWei: bigint;
  reverted: boolean;
  snapshot: WatchtowerBudgetDaySnapshot;
}>;

export type WatchtowerBudgetRefundResult = Readonly<{
  chainId: number;
  utcDay: string;
  reservation: WatchtowerBudgetReservation;
  refundedWei: bigint;
  reason: string;
  snapshot: WatchtowerBudgetDaySnapshot;
}>;

export type WatchtowerRevertBudgetDecision =
  | Readonly<{ allowed: true }>
  | Readonly<{
      allowed: false;
      code: typeof WATCHTOWER_SPEND_BUDGET_CODES.revertCeilingReached;
      revertCount: number;
      maxReverts: number;
    }>
  | Readonly<{
      allowed: false;
      code: typeof WATCHTOWER_SPEND_BUDGET_CODES.revertBackoffActive;
      revertCount: number;
      maxReverts: number;
      retryAfterMs: number;
      nextAllowedAtMs: number;
    }>;

export type WatchtowerBudgetReserveInput = Readonly<{
  reservationId: string;
  chainId: number;
  actionKind: WatchtowerBudgetActionKind;
  estimatedFeeWei: bigint;
  nowMs?: number;
  lookupKey?: string;
  txHash?: string;
}>;

export type WatchtowerBudgetAttachTxHashInput = Readonly<{
  reservationId: string;
  chainId: number;
  utcDay: string;
  txHash: string;
  nowMs?: number;
}>;

export type WatchtowerBudgetMarkIndeterminateInput = Readonly<{
  reservationId: string;
  chainId: number;
  utcDay: string;
  reason: string;
  txHash?: string;
  nowMs?: number;
}>;

export type WatchtowerBudgetCommitInput = Readonly<{
  reservationId: string;
  chainId: number;
  utcDay: string;
  actualFeeWei: bigint;
  reverted: boolean;
  txHash?: string;
  nowMs?: number;
}>;

export type WatchtowerBudgetRefundInput = Readonly<{
  reservationId: string;
  chainId: number;
  utcDay: string;
  reason: string;
  nowMs?: number;
}>;

type StoredReservationJson = {
  id: string;
  actionKind: WatchtowerBudgetActionKind;
  state: WatchtowerBudgetReservationState;
  reservedFeeWei: string;
  createdAtMs: number;
  updatedAtMs: number;
  txHash?: string;
  lookupKey?: string;
  reason?: string;
};

type StoredBudgetDayJson = {
  version: typeof WATCHTOWER_BUDGET_RECORD_VERSION;
  chainId: number;
  utcDay: string;
  spentWei: string;
  reservedWei: string;
  overrunWei: string;
  succeededCount: number;
  revertedCount: number;
  refundedCount: number;
  reservations: StoredReservationJson[];
};

const budgetError = (code: string, detail?: string, cause?: unknown): CodedError => {
  const message = detail === undefined ? code : `${code}:${detail}`;
  const error = new CodedError(code, message);
  return cause === undefined ? error : Object.assign(error, { cause });
};

const assertChainId = (chainId: unknown): number => {
  if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId <= 0) {
    throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.chainIdInvalid, String(chainId));
  }
  return chainId;
};

const assertTimestampMs = (timestampMs: unknown): number => {
  if (typeof timestampMs !== 'number' || !Number.isSafeInteger(timestampMs) || timestampMs < 0) {
    throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.timestampInvalid, String(timestampMs));
  }
  return timestampMs;
};

const assertNonNegativeBigInt = (value: unknown, code: string, label: string): bigint => {
  if (typeof value !== 'bigint' || value < 0n) {
    throw budgetError(code, `${label}=${String(value)}`);
  }
  return value;
};

const assertReservationId = (reservationId: unknown): string => {
  if (
    typeof reservationId !== 'string'
    || reservationId.length === 0
    || reservationId.length > MAX_RESERVATION_ID_CHARS
    || reservationId.trim() !== reservationId
  ) {
    throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.reservationIdInvalid);
  }
  return requireString(reservationId, WATCHTOWER_SPEND_BUDGET_CODES.reservationIdInvalid);
};

const assertActionKind = (actionKind: unknown): WatchtowerBudgetActionKind => {
  if (actionKind !== 'counter_dispute_only' && actionKind !== 'payment_reveal') {
    throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.actionKindInvalid, String(actionKind));
  }
  return actionKind;
};

const assertReason = (reason: unknown): string => {
  const checked = requireString(reason, WATCHTOWER_SPEND_BUDGET_CODES.reasonInvalid);
  if (checked.trim().length === 0) throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.reasonInvalid, 'empty');
  return checked;
};

const parseCanonicalNonNegativeDecimal = (value: unknown, code: string, label: string): bigint => {
  if (typeof value !== 'string' || !NON_NEGATIVE_CANONICAL_DECIMAL.test(value)) {
    throw budgetError(code, `${label}=${String(value)}`);
  }
  return BigInt(value);
};

export const formatUtcDay = (timestampMs: number): string => {
  const checked = assertTimestampMs(timestampMs);
  const date = new Date(checked);
  if (!Number.isFinite(date.getTime())) {
    throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.timestampInvalid, String(timestampMs));
  }
  const year = String(date.getUTCFullYear()).padStart(4, '0');
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

export const assertUtcDay = (utcDay: unknown): string => {
  if (typeof utcDay !== 'string') {
    throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.utcDayInvalid, String(utcDay));
  }
  const match = UTC_DAY_PATTERN.exec(utcDay);
  if (!match) {
    throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.utcDayInvalid, utcDay);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    !Number.isFinite(date.getTime())
    || date.getUTCFullYear() !== year
    || date.getUTCMonth() !== month - 1
    || date.getUTCDate() !== day
  ) {
    throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.utcDayInvalid, utcDay);
  }
  return utcDay;
};

export const budgetStorageKey = (chainId: number, utcDay: string): string =>
  `${WATCHTOWER_BUDGET_KEY_PREFIX}${assertChainId(chainId)}:${assertUtcDay(utcDay)}`;

const budgetChainPrefix = (chainId: number): string =>
  `${WATCHTOWER_BUDGET_KEY_PREFIX}${assertChainId(chainId)}:`;

/**
 * Parse `<chainId>=<weiOrSun>` comma-separated entries into exact BigInts.
 * A zero limit is allowed and explicitly freezes any nonzero spend on that chain.
 */
export const parseChainWeiMap = (
  raw: string | undefined,
  envName: string,
): ReadonlyMap<number, bigint> => {
  const trimmed = String(raw ?? '').trim();
  const map = new Map<number, bigint>();
  if (trimmed.length === 0) return map;
  for (const rawEntry of trimmed.split(',')) {
    const entry = rawEntry.trim();
    const sep = entry.indexOf('=');
    if (sep <= 0 || sep !== entry.lastIndexOf('=')) {
      throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.configInvalid, `${envName}:malformed_entry`);
    }
    const chainRaw = entry.slice(0, sep).trim();
    const amountRaw = entry.slice(sep + 1).trim();
    if (!POSITIVE_CANONICAL_DECIMAL.test(chainRaw)) {
      throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.configInvalid, `${envName}:chain_id=${chainRaw}`);
    }
    const chainId = Number(chainRaw);
    if (!Number.isSafeInteger(chainId) || chainId <= 0) {
      throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.configInvalid, `${envName}:chain_id=${chainRaw}`);
    }
    if (map.has(chainId)) {
      throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.configInvalid, `${envName}:duplicate_chain=${chainId}`);
    }
    if (!NON_NEGATIVE_CANONICAL_DECIMAL.test(amountRaw)) {
      throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.configInvalid, `${envName}:amount=${chainRaw}`);
    }
    map.set(chainId, BigInt(amountRaw));
  }
  return map;
};

export const parseMaxRevertsPerAppointment = (raw: string | undefined): number => {
  const trimmed = String(raw ?? '').trim();
  if (trimmed.length === 0) return DEFAULT_MAX_REVERTS_PER_APPOINTMENT;
  if (!POSITIVE_CANONICAL_DECIMAL.test(trimmed)) {
    throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.maxRevertsInvalid, trimmed);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.maxRevertsInvalid, trimmed);
  }
  return parsed;
};

export const parseWatchtowerSpendBudgetConfig = (
  env: Readonly<Record<string, string | undefined>>,
  options?: Readonly<{ unconfiguredChainPolicy?: WatchtowerUnconfiguredChainPolicy }>,
): WatchtowerSpendBudgetConfig => ({
  dailyBudgetByChain: parseChainWeiMap(
    env['XLN_WATCHTOWER_DAILY_GAS_BUDGET_BY_CHAIN'],
    'XLN_WATCHTOWER_DAILY_GAS_BUDGET_BY_CHAIN',
  ),
  maxTxFeeByChain: parseChainWeiMap(
    env['XLN_WATCHTOWER_MAX_TX_FEE_BY_CHAIN'],
    'XLN_WATCHTOWER_MAX_TX_FEE_BY_CHAIN',
  ),
  maxRevertsPerAppointment: parseMaxRevertsPerAppointment(
    env['XLN_WATCHTOWER_MAX_REVERTS_PER_APPOINTMENT'],
  ),
  unconfiguredChainPolicy: options?.unconfiguredChainPolicy ?? 'deny',
});

/** Exact worst-case EVM reservation: `gasLimit * (maxFeePerGas ?? gasPrice)`. */
export const computeWorstCaseEvmFeeWei = (params: Readonly<{
  gasLimit: bigint;
  maxFeePerGas?: bigint | null | undefined;
  gasPrice?: bigint | null | undefined;
}>): bigint => {
  if (typeof params.gasLimit !== 'bigint' || params.gasLimit <= 0n) {
    throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.gasLimitInvalid, String(params.gasLimit));
  }
  // Respect explicit EIP-1559 0n maxFeePerGas instead of falling through with `||`.
  const price = params.maxFeePerGas ?? params.gasPrice;
  if (price === null || price === undefined) {
    throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.feePriceMissing);
  }
  const checkedPrice = assertNonNegativeBigInt(price, WATCHTOWER_SPEND_BUDGET_CODES.amountInvalid, 'price');
  return params.gasLimit * checkedPrice;
};

/** Exact mined EVM fee paid: `gasUsed * effectiveGasPriceWei`. */
export const computeActualEvmFeeWei = (params: Readonly<{
  gasUsed: bigint;
  effectiveGasPriceWei: bigint;
}>): bigint => {
  const gasUsed = assertNonNegativeBigInt(params.gasUsed, WATCHTOWER_SPEND_BUDGET_CODES.gasUsedInvalid, 'gasUsed');
  const effectivePrice = assertNonNegativeBigInt(
    params.effectiveGasPriceWei,
    WATCHTOWER_SPEND_BUDGET_CODES.amountInvalid,
    'effectiveGasPriceWei',
  );
  return gasUsed * effectivePrice;
};

/**
 * Exact worst-case native TRON fee in sun, reusing canonical `tronCallCostSun`.
 * Defaults `resources` to `{}` so pre-send reservation never relies on staked
 * energy or free bandwidth that another transaction could consume before mining.
 */
export const computeWorstCaseTronFeeSun = (params: Readonly<{
  energyLimit: number;
  calldataBytes: number;
  prices: Readonly<{ energy: number; bandwidth: number }>;
  resources?: Parameters<typeof tronCallCostSun>[0]['resources'];
  feeLimitSun?: bigint | undefined;
}>): bigint => {
  if (!Number.isSafeInteger(params.energyLimit) || params.energyLimit <= 0) {
    throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.tronFeeInputInvalid, `energyLimit=${String(params.energyLimit)}`);
  }
  if (!Number.isSafeInteger(params.calldataBytes) || params.calldataBytes < 0) {
    throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.tronFeeInputInvalid, `calldataBytes=${String(params.calldataBytes)}`);
  }
  if (!Number.isSafeInteger(params.prices.energy) || params.prices.energy <= 0) {
    throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.tronFeeInputInvalid, `energyPrice=${String(params.prices.energy)}`);
  }
  if (!Number.isSafeInteger(params.prices.bandwidth) || params.prices.bandwidth < 0) {
    throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.tronFeeInputInvalid, `bandwidthPrice=${String(params.prices.bandwidth)}`);
  }
  if (params.feeLimitSun !== undefined) {
    if (
      typeof params.feeLimitSun !== 'bigint'
      || params.feeLimitSun <= 0n
      || params.feeLimitSun > BigInt(TRON_MAX_FEE_LIMIT_SUN)
    ) {
      throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.tronFeeInputInvalid, `feeLimitSun=${String(params.feeLimitSun)}`);
    }
    const energyFeeSun = BigInt(params.energyLimit) * BigInt(params.prices.energy);
    if (energyFeeSun > params.feeLimitSun) {
      throw budgetError(
        WATCHTOWER_SPEND_BUDGET_CODES.tronFeeLimitExceeded,
        `required=${energyFeeSun}:limit=${params.feeLimitSun}`,
      );
    }
  }
  return tronCallCostSun({
    energy: params.energyLimit,
    calldataBytes: params.calldataBytes,
    resources: params.resources ?? {},
    prices: params.prices,
  });
};

export const computeRevertBackoffMs = (revertCount: number): number => {
  if (!Number.isSafeInteger(revertCount) || revertCount < 0) {
    throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.revertCountInvalid, String(revertCount));
  }
  if (revertCount === 0) return 0;
  return Math.min(
    DEFAULT_REVERT_BACKOFF_MAX_MS,
    DEFAULT_REVERT_BACKOFF_BASE_MS * 2 ** Math.min(revertCount - 1, DEFAULT_REVERT_BACKOFF_MAX_EXPONENT),
  );
};

export const evaluateRevertCeiling = (params: Readonly<{
  revertCount: number;
  maxReverts: number;
  lastRevertAtMs: number;
  nowMs: number;
}>): WatchtowerRevertBudgetDecision => {
  if (!Number.isSafeInteger(params.revertCount) || params.revertCount < 0) {
    throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.revertCountInvalid, String(params.revertCount));
  }
  if (!Number.isSafeInteger(params.maxReverts) || params.maxReverts < 1) {
    throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.maxRevertsInvalid, String(params.maxReverts));
  }
  assertTimestampMs(params.lastRevertAtMs);
  assertTimestampMs(params.nowMs);
  if (params.revertCount === 0) return { allowed: true };
  if (params.revertCount >= params.maxReverts) {
    return {
      allowed: false,
      code: WATCHTOWER_SPEND_BUDGET_CODES.revertCeilingReached,
      revertCount: params.revertCount,
      maxReverts: params.maxReverts,
    };
  }
  const backoffMs = computeRevertBackoffMs(params.revertCount);
  const nextAllowedAtMs = params.lastRevertAtMs + backoffMs;
  if (params.nowMs < nextAllowedAtMs) {
    return {
      allowed: false,
      code: WATCHTOWER_SPEND_BUDGET_CODES.revertBackoffActive,
      revertCount: params.revertCount,
      maxReverts: params.maxReverts,
      retryAfterMs: nextAllowedAtMs - params.nowMs,
      nextAllowedAtMs,
    };
  }
  return { allowed: true };
};

export const emptyBudgetDayRecord = (chainId: number, utcDay: string): WatchtowerBudgetDayRecord => ({
  version: WATCHTOWER_BUDGET_RECORD_VERSION,
  chainId: assertChainId(chainId),
  utcDay: assertUtcDay(utcDay),
  spentWei: 0n,
  reservedWei: 0n,
  overrunWei: 0n,
  succeededCount: 0,
  revertedCount: 0,
  refundedCount: 0,
  reservations: [],
});

const assertBudgetDayInvariants = (record: WatchtowerBudgetDayRecord): void => {
  if (record.version !== WATCHTOWER_BUDGET_RECORD_VERSION) {
    throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.invariantViolated, `version=${record.version}`);
  }
  assertChainId(record.chainId);
  assertUtcDay(record.utcDay);
  if (record.spentWei < 0n || record.reservedWei < 0n || record.overrunWei < 0n) {
    throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.invariantViolated, 'negative_total');
  }
  if (record.overrunWei > record.spentWei) {
    throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.invariantViolated, 'overrun_exceeds_spent');
  }
  const seenIds = new Set<string>();
  let sumReserved = 0n;
  for (const reservation of record.reservations) {
    if (seenIds.has(reservation.id)) {
      throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.invariantViolated, `duplicate_reservation=${reservation.id}`);
    }
    seenIds.add(reservation.id);
    if (reservation.reservedFeeWei < 0n) {
      throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.invariantViolated, `negative_reservation=${reservation.id}`);
    }
    if (reservation.updatedAtMs < reservation.createdAtMs) {
      throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.invariantViolated, `timestamp_order=${reservation.id}`);
    }
    if (formatUtcDay(reservation.createdAtMs) !== record.utcDay) {
      throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.invariantViolated, `utc_day_mismatch=${reservation.id}`);
    }
    sumReserved += reservation.reservedFeeWei;
  }
  if (sumReserved !== record.reservedWei) {
    throw budgetError(
      WATCHTOWER_SPEND_BUDGET_CODES.invariantViolated,
      `reserved_sum_mismatch:expected=${record.reservedWei}:actual=${sumReserved}`,
    );
  }
};

export const encodeBudgetDayRecord = (record: WatchtowerBudgetDayRecord): string => {
  assertBudgetDayInvariants(record);
  const stored: StoredBudgetDayJson = {
    version: record.version,
    chainId: record.chainId,
    utcDay: record.utcDay,
    spentWei: record.spentWei.toString(),
    reservedWei: record.reservedWei.toString(),
    overrunWei: record.overrunWei.toString(),
    succeededCount: record.succeededCount,
    revertedCount: record.revertedCount,
    refundedCount: record.refundedCount,
    reservations: record.reservations.map((entry): StoredReservationJson => ({
      id: entry.id,
      actionKind: entry.actionKind,
      state: entry.state,
      reservedFeeWei: entry.reservedFeeWei.toString(),
      createdAtMs: entry.createdAtMs,
      updatedAtMs: entry.updatedAtMs,
      ...(entry.txHash === undefined ? {} : { txHash: entry.txHash }),
      ...(entry.lookupKey === undefined ? {} : { lookupKey: entry.lookupKey }),
      ...(entry.reason === undefined ? {} : { reason: entry.reason }),
    })),
  };
  return serializeTaggedJson(stored);
};

const decodeReservation = (raw: unknown): WatchtowerBudgetReservation => {
  const entry = requireBoundaryRecord(raw, WATCHTOWER_SPEND_BUDGET_CODES.ledgerCorrupt);
  requireExactBoundaryKeys(
    entry,
    ['id', 'actionKind', 'state', 'reservedFeeWei', 'createdAtMs', 'updatedAtMs'],
    ['txHash', 'lookupKey', 'reason'],
    WATCHTOWER_SPEND_BUDGET_CODES.ledgerCorrupt,
  );
  const id = assertReservationId(entry['id']);
  const actionKind = assertActionKind(entry['actionKind']);
  const state = entry['state'];
  if (state !== 'reserved' && state !== 'indeterminate') {
    throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.ledgerCorrupt, `state=${String(state)}`);
  }
  const reservedFeeWei = parseCanonicalNonNegativeDecimal(
    entry['reservedFeeWei'],
    WATCHTOWER_SPEND_BUDGET_CODES.ledgerCorrupt,
    'reservedFeeWei',
  );
  const createdAtMs = requireBoundaryInteger(entry['createdAtMs'], WATCHTOWER_SPEND_BUDGET_CODES.ledgerCorrupt, 0);
  const updatedAtMs = requireBoundaryInteger(entry['updatedAtMs'], WATCHTOWER_SPEND_BUDGET_CODES.ledgerCorrupt, 0);
  const txHash = entry['txHash'] === undefined
    ? undefined
    : requireLowerHex(entry['txHash'], 32, WATCHTOWER_SPEND_BUDGET_CODES.txHashInvalid);
  const lookupKey = entry['lookupKey'] === undefined
    ? undefined
    : requireLowerHex(entry['lookupKey'], 32, WATCHTOWER_SPEND_BUDGET_CODES.lookupKeyInvalid);
  const reason = entry['reason'] === undefined
    ? undefined
    : requireString(entry['reason'], WATCHTOWER_SPEND_BUDGET_CODES.ledgerCorrupt);
  return {
    id,
    actionKind,
    state,
    reservedFeeWei,
    createdAtMs,
    updatedAtMs,
    ...(txHash === undefined ? {} : { txHash }),
    ...(lookupKey === undefined ? {} : { lookupKey }),
    ...(reason === undefined ? {} : { reason }),
  };
};

export const decodeBudgetDayRecord = (
  raw: string,
  expectedChainId: number,
  expectedUtcDay: string,
): WatchtowerBudgetDayRecord => {
  const checkedChainId = assertChainId(expectedChainId);
  const checkedUtcDay = assertUtcDay(expectedUtcDay);
  const key = budgetStorageKey(checkedChainId, checkedUtcDay);
  try {
    const parsed = requireBoundaryRecord(deserializeTaggedJson(raw), WATCHTOWER_SPEND_BUDGET_CODES.ledgerCorrupt);
    requireExactBoundaryKeys(
      parsed,
      [
        'version',
        'chainId',
        'utcDay',
        'spentWei',
        'reservedWei',
        'overrunWei',
        'succeededCount',
        'revertedCount',
        'refundedCount',
        'reservations',
      ],
      [],
      WATCHTOWER_SPEND_BUDGET_CODES.ledgerCorrupt,
    );
    if (parsed['version'] !== WATCHTOWER_BUDGET_RECORD_VERSION) {
      throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.ledgerCorrupt, `version=${String(parsed['version'])}`);
    }
    const chainId = assertChainId(parsed['chainId']);
    const utcDay = assertUtcDay(parsed['utcDay']);
    if (chainId !== checkedChainId || utcDay !== checkedUtcDay) {
      throw budgetError(
        WATCHTOWER_SPEND_BUDGET_CODES.ledgerCorrupt,
        `key_mismatch:${chainId}:${utcDay}!=${checkedChainId}:${checkedUtcDay}`,
      );
    }
    if (!Array.isArray(parsed['reservations'])) {
      throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.ledgerCorrupt, 'reservations_not_array');
    }
    const record: WatchtowerBudgetDayRecord = {
      version: WATCHTOWER_BUDGET_RECORD_VERSION,
      chainId,
      utcDay,
      spentWei: parseCanonicalNonNegativeDecimal(parsed['spentWei'], WATCHTOWER_SPEND_BUDGET_CODES.ledgerCorrupt, 'spentWei'),
      reservedWei: parseCanonicalNonNegativeDecimal(parsed['reservedWei'], WATCHTOWER_SPEND_BUDGET_CODES.ledgerCorrupt, 'reservedWei'),
      overrunWei: parseCanonicalNonNegativeDecimal(parsed['overrunWei'], WATCHTOWER_SPEND_BUDGET_CODES.ledgerCorrupt, 'overrunWei'),
      succeededCount: requireBoundaryInteger(parsed['succeededCount'], WATCHTOWER_SPEND_BUDGET_CODES.ledgerCorrupt, 0),
      revertedCount: requireBoundaryInteger(parsed['revertedCount'], WATCHTOWER_SPEND_BUDGET_CODES.ledgerCorrupt, 0),
      refundedCount: requireBoundaryInteger(parsed['refundedCount'], WATCHTOWER_SPEND_BUDGET_CODES.ledgerCorrupt, 0),
      reservations: parsed['reservations'].map(decodeReservation),
    };
    assertBudgetDayInvariants(record);
    return record;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.ledgerCorrupt, `key=${key}:${detail}`, error);
  }
};

const readOrEmpty = (
  raw: string | undefined,
  chainId: number,
  utcDay: string,
): WatchtowerBudgetDayRecord => (
  raw === undefined ? emptyBudgetDayRecord(chainId, utcDay) : decodeBudgetDayRecord(raw, chainId, utcDay)
);

const resolveChainLimits = (
  config: WatchtowerSpendBudgetConfig,
  chainId: number,
): Readonly<{
  configured: boolean;
  dailyBudgetWei: bigint | null;
  maxTxFeeWei: bigint | null;
  explicitMaxTxFeeWei: bigint | null;
}> => {
  const daily = config.dailyBudgetByChain.get(chainId);
  const explicitMaxTx = config.maxTxFeeByChain.get(chainId) ?? null;
  if (daily === undefined) {
    return {
      configured: false,
      dailyBudgetWei: null,
      maxTxFeeWei: explicitMaxTx,
      explicitMaxTxFeeWei: explicitMaxTx,
    };
  }
  return {
    configured: true,
    dailyBudgetWei: daily,
    maxTxFeeWei: explicitMaxTx ?? daily,
    explicitMaxTxFeeWei: explicitMaxTx,
  };
};

export const buildBudgetDaySnapshot = (
  record: WatchtowerBudgetDayRecord,
  config: WatchtowerSpendBudgetConfig,
): WatchtowerBudgetDaySnapshot => {
  assertBudgetDayInvariants(record);
  const limits = resolveChainLimits(config, record.chainId);
  const committed = record.spentWei + record.reservedWei;
  const remainingWei = limits.dailyBudgetWei === null
    ? null
    : (limits.dailyBudgetWei > committed ? limits.dailyBudgetWei - committed : 0n);
  const exhausted = limits.dailyBudgetWei === null
    ? config.unconfiguredChainPolicy === 'deny'
    : committed >= limits.dailyBudgetWei;
  let indeterminateReservations = 0;
  for (const reservation of record.reservations) {
    if (reservation.state === 'indeterminate') indeterminateReservations += 1;
  }
  return {
    chainId: record.chainId,
    utcDay: record.utcDay,
    configured: limits.configured,
    dailyBudgetWei: limits.dailyBudgetWei,
    maxTxFeeWei: limits.maxTxFeeWei,
    spentWei: record.spentWei,
    reservedWei: record.reservedWei,
    overrunWei: record.overrunWei,
    remainingWei,
    exhausted,
    succeededCount: record.succeededCount,
    revertedCount: record.revertedCount,
    refundedCount: record.refundedCount,
    activeReservations: record.reservations.length,
    indeterminateReservations,
  };
};

export const toBudgetHealthJson = (
  snapshot: WatchtowerBudgetDaySnapshot,
): WatchtowerBudgetHealthJson => ({
  chainId: snapshot.chainId,
  utcDay: snapshot.utcDay,
  configured: snapshot.configured,
  dailyBudgetWei: snapshot.dailyBudgetWei === null ? null : snapshot.dailyBudgetWei.toString(),
  maxTxFeeWei: snapshot.maxTxFeeWei === null ? null : snapshot.maxTxFeeWei.toString(),
  spentWei: snapshot.spentWei.toString(),
  reservedWei: snapshot.reservedWei.toString(),
  overrunWei: snapshot.overrunWei.toString(),
  remainingWei: snapshot.remainingWei === null ? null : snapshot.remainingWei.toString(),
  exhausted: snapshot.exhausted,
  succeededCount: snapshot.succeededCount,
  revertedCount: snapshot.revertedCount,
  refundedCount: snapshot.refundedCount,
  activeReservations: snapshot.activeReservations,
  indeterminateReservations: snapshot.indeterminateReservations,
});

const buildPutOp = (record: WatchtowerBudgetDayRecord): WatchtowerBudgetPutOp => ({
  type: 'put',
  key: budgetStorageKey(record.chainId, record.utcDay),
  value: encodeBudgetDayRecord(record),
});

const findReservation = (
  record: WatchtowerBudgetDayRecord,
  reservationId: string,
): Readonly<{ index: number; existing: WatchtowerBudgetReservation }> => {
  const index = record.reservations.findIndex(entry => entry.id === reservationId);
  const existing = index === -1 ? undefined : record.reservations[index];
  if (existing === undefined) {
    throw budgetError(
      WATCHTOWER_SPEND_BUDGET_CODES.reservationNotFound,
      `chain=${record.chainId}:day=${record.utcDay}:id=${reservationId}`,
    );
  }
  return { index, existing };
};

const assertRequiredMatchingTxHash = (
  existing: WatchtowerBudgetReservation,
  incoming: string,
): string => {
  const checked = requireLowerHex(incoming, 32, WATCHTOWER_SPEND_BUDGET_CODES.txHashInvalid);
  if (existing.txHash !== undefined && existing.txHash !== checked) {
    throw budgetError(
      WATCHTOWER_SPEND_BUDGET_CODES.txHashInvalid,
      `mismatch:existing=${existing.txHash}:incoming=${checked}`,
    );
  }
  return checked;
};

const assertMatchingOrEmptyTxHash = (
  existing: WatchtowerBudgetReservation,
  incoming: string | undefined,
): string | undefined => (
  incoming === undefined ? existing.txHash : assertRequiredMatchingTxHash(existing, incoming)
);

/** Pure transition builder so callers can combine receipt + budget writes in one LevelDB batch. */
export const prepareBudgetReserve = (
  existingRaw: string | undefined,
  config: WatchtowerSpendBudgetConfig,
  input: WatchtowerBudgetReserveInput,
  nowMs: number,
): WatchtowerBudgetReservePrepared => {
  const reservationId = assertReservationId(input.reservationId);
  const chainId = assertChainId(input.chainId);
  const actionKind = assertActionKind(input.actionKind);
  const estimatedFeeWei = assertNonNegativeBigInt(
    input.estimatedFeeWei,
    WATCHTOWER_SPEND_BUDGET_CODES.amountInvalid,
    'estimatedFeeWei',
  );
  const checkedNowMs = assertTimestampMs(nowMs);
  const lookupKey = input.lookupKey === undefined
    ? undefined
    : requireLowerHex(input.lookupKey, 32, WATCHTOWER_SPEND_BUDGET_CODES.lookupKeyInvalid);
  const txHash = input.txHash === undefined
    ? undefined
    : requireLowerHex(input.txHash, 32, WATCHTOWER_SPEND_BUDGET_CODES.txHashInvalid);
  const utcDay = formatUtcDay(checkedNowMs);
  const record = readOrEmpty(existingRaw, chainId, utcDay);
  const limits = resolveChainLimits(config, chainId);

  if (limits.dailyBudgetWei === null && config.unconfiguredChainPolicy === 'deny') {
    return {
      ok: false,
      code: WATCHTOWER_SPEND_BUDGET_CODES.dailyBudgetNotConfigured,
      chainId,
      utcDay,
      estimatedFeeWei,
    };
  }
  if (limits.explicitMaxTxFeeWei !== null && estimatedFeeWei > limits.explicitMaxTxFeeWei) {
    return {
      ok: false,
      code: WATCHTOWER_SPEND_BUDGET_CODES.maxTxFeeExceeded,
      chainId,
      utcDay,
      estimatedFeeWei,
      maxTxFeeWei: limits.explicitMaxTxFeeWei,
    };
  }
  if (record.reservations.some(entry => entry.id === reservationId)) {
    throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.reservationExists, `chain=${chainId}:day=${utcDay}:id=${reservationId}`);
  }
  const committed = record.spentWei + record.reservedWei;
  if (limits.dailyBudgetWei !== null && committed + estimatedFeeWei > limits.dailyBudgetWei) {
    return {
      ok: false,
      code: WATCHTOWER_SPEND_BUDGET_CODES.dailyBudgetExceeded,
      chainId,
      utcDay,
      estimatedFeeWei,
      dailyBudgetWei: limits.dailyBudgetWei,
      spentWei: record.spentWei,
      reservedWei: record.reservedWei,
      remainingWei: limits.dailyBudgetWei > committed ? limits.dailyBudgetWei - committed : 0n,
    };
  }

  const reservation: WatchtowerBudgetReservation = {
    id: reservationId,
    actionKind,
    state: 'reserved',
    reservedFeeWei: estimatedFeeWei,
    createdAtMs: checkedNowMs,
    updatedAtMs: checkedNowMs,
    ...(txHash === undefined ? {} : { txHash }),
    ...(lookupKey === undefined ? {} : { lookupKey }),
  };
  const nextRecord: WatchtowerBudgetDayRecord = {
    ...record,
    reservedWei: record.reservedWei + estimatedFeeWei,
    reservations: [...record.reservations, reservation],
  };
  const putOp = buildPutOp(nextRecord);
  return {
    ok: true,
    chainId,
    utcDay,
    reservation,
    putOp,
    snapshot: buildBudgetDaySnapshot(nextRecord, config),
  };
};

export const prepareBudgetAttachTxHash = (
  existingRaw: string | undefined,
  config: WatchtowerSpendBudgetConfig,
  input: WatchtowerBudgetAttachTxHashInput,
  nowMs: number,
): WatchtowerBudgetAttachTxHashResult & Readonly<{ putOp: WatchtowerBudgetPutOp | null }> => {
  const reservationId = assertReservationId(input.reservationId);
  const chainId = assertChainId(input.chainId);
  const utcDay = assertUtcDay(input.utcDay);
  const txHash = requireLowerHex(input.txHash, 32, WATCHTOWER_SPEND_BUDGET_CODES.txHashInvalid);
  const checkedNowMs = assertTimestampMs(nowMs);
  const record = readOrEmpty(existingRaw, chainId, utcDay);
  const { index, existing } = findReservation(record, reservationId);
  const boundTxHash = assertRequiredMatchingTxHash(existing, txHash);
  if (existing.txHash === boundTxHash) {
    return {
      chainId,
      utcDay,
      reservation: existing,
      changed: false,
      putOp: null,
      snapshot: buildBudgetDaySnapshot(record, config),
    };
  }
  const updated: WatchtowerBudgetReservation = {
    ...existing,
    txHash: boundTxHash,
    updatedAtMs: Math.max(existing.updatedAtMs, checkedNowMs),
  };
  const reservations = [...record.reservations];
  reservations[index] = updated;
  const nextRecord: WatchtowerBudgetDayRecord = { ...record, reservations };
  return {
    chainId,
    utcDay,
    reservation: updated,
    changed: true,
    putOp: buildPutOp(nextRecord),
    snapshot: buildBudgetDaySnapshot(nextRecord, config),
  };
};

export const prepareBudgetMarkIndeterminate = (
  existingRaw: string | undefined,
  config: WatchtowerSpendBudgetConfig,
  input: WatchtowerBudgetMarkIndeterminateInput,
  nowMs: number,
): WatchtowerBudgetMarkIndeterminateResult & Readonly<{ putOp: WatchtowerBudgetPutOp }> => {
  const reservationId = assertReservationId(input.reservationId);
  const chainId = assertChainId(input.chainId);
  const utcDay = assertUtcDay(input.utcDay);
  const reason = assertReason(input.reason);
  const checkedNowMs = assertTimestampMs(nowMs);
  const record = readOrEmpty(existingRaw, chainId, utcDay);
  const { index, existing } = findReservation(record, reservationId);
  const txHash = assertMatchingOrEmptyTxHash(existing, input.txHash);
  const updated: WatchtowerBudgetReservation = {
    ...existing,
    state: 'indeterminate',
    updatedAtMs: Math.max(existing.updatedAtMs, checkedNowMs),
    reason,
    ...(txHash === undefined ? {} : { txHash }),
  };
  const reservations = [...record.reservations];
  reservations[index] = updated;
  const nextRecord: WatchtowerBudgetDayRecord = { ...record, reservations };
  return {
    chainId,
    utcDay,
    reservation: updated,
    putOp: buildPutOp(nextRecord),
    snapshot: buildBudgetDaySnapshot(nextRecord, config),
  };
};

export const prepareBudgetCommit = (
  existingRaw: string | undefined,
  config: WatchtowerSpendBudgetConfig,
  input: WatchtowerBudgetCommitInput,
  nowMs: number,
): WatchtowerBudgetCommitResult & Readonly<{ putOp: WatchtowerBudgetPutOp }> => {
  const reservationId = assertReservationId(input.reservationId);
  const chainId = assertChainId(input.chainId);
  const utcDay = assertUtcDay(input.utcDay);
  const actualFeeWei = assertNonNegativeBigInt(
    input.actualFeeWei,
    WATCHTOWER_SPEND_BUDGET_CODES.amountInvalid,
    'actualFeeWei',
  );
  const checkedNowMs = assertTimestampMs(nowMs);
  const record = readOrEmpty(existingRaw, chainId, utcDay);
  const { index, existing } = findReservation(record, reservationId);
  const txHash = assertMatchingOrEmptyTxHash(existing, input.txHash);
  const settledReservation: WatchtowerBudgetReservation = {
    ...existing,
    updatedAtMs: Math.max(existing.updatedAtMs, checkedNowMs),
    ...(txHash === undefined ? {} : { txHash }),
  };
  const refundedWei = existing.reservedFeeWei > actualFeeWei ? existing.reservedFeeWei - actualFeeWei : 0n;
  const overrunWei = actualFeeWei > existing.reservedFeeWei ? actualFeeWei - existing.reservedFeeWei : 0n;
  const nextReservations = record.reservations.filter((_, entryIndex) => entryIndex !== index);
  const nextRecord: WatchtowerBudgetDayRecord = {
    ...record,
    spentWei: record.spentWei + actualFeeWei,
    reservedWei: record.reservedWei - existing.reservedFeeWei,
    overrunWei: record.overrunWei + overrunWei,
    succeededCount: record.succeededCount + (input.reverted ? 0 : 1),
    revertedCount: record.revertedCount + (input.reverted ? 1 : 0),
    reservations: nextReservations,
  };
  return {
    chainId,
    utcDay,
    reservation: settledReservation,
    actualFeeWei,
    refundedWei,
    overrunWei,
    reverted: input.reverted,
    putOp: buildPutOp(nextRecord),
    snapshot: buildBudgetDaySnapshot(nextRecord, config),
  };
};

export const prepareBudgetRefund = (
  existingRaw: string | undefined,
  config: WatchtowerSpendBudgetConfig,
  input: WatchtowerBudgetRefundInput,
  nowMs: number,
): WatchtowerBudgetRefundResult & Readonly<{ putOp: WatchtowerBudgetPutOp }> => {
  const reservationId = assertReservationId(input.reservationId);
  const chainId = assertChainId(input.chainId);
  const utcDay = assertUtcDay(input.utcDay);
  const reason = assertReason(input.reason);
  const checkedNowMs = assertTimestampMs(nowMs);
  const record = readOrEmpty(existingRaw, chainId, utcDay);
  const { index, existing } = findReservation(record, reservationId);
  const refundedReservation: WatchtowerBudgetReservation = {
    ...existing,
    updatedAtMs: Math.max(existing.updatedAtMs, checkedNowMs),
    reason,
  };
  const nextReservations = record.reservations.filter((_, entryIndex) => entryIndex !== index);
  const nextRecord: WatchtowerBudgetDayRecord = {
    ...record,
    reservedWei: record.reservedWei - existing.reservedFeeWei,
    refundedCount: record.refundedCount + 1,
    reservations: nextReservations,
  };
  return {
    chainId,
    utcDay,
    reservation: refundedReservation,
    refundedWei: existing.reservedFeeWei,
    reason,
    putOp: buildPutOp(nextRecord),
    snapshot: buildBudgetDaySnapshot(nextRecord, config),
  };
};

export type WatchtowerSpendBudgetLedgerOptions = Readonly<{
  db: WatchtowerBudgetDb;
  runSerialized: <T>(operation: () => Promise<T>) => Promise<T>;
  config: WatchtowerSpendBudgetConfig;
  now?: () => number;
}>;

export const createWatchtowerSpendBudgetLedger = (options: WatchtowerSpendBudgetLedgerOptions) => {
  const { db, runSerialized, config } = options;
  const clock = options.now ?? (() => Date.now());

  const getDaySnapshotForUtcDay = async (
    chainId: number,
    utcDay: string,
  ): Promise<WatchtowerBudgetDaySnapshot> => {
    const key = budgetStorageKey(chainId, utcDay);
    const raw = await db.get(key);
    return buildBudgetDaySnapshot(readOrEmpty(raw, chainId, utcDay), config);
  };

  return {
    config,
    reserve: (input: WatchtowerBudgetReserveInput): Promise<WatchtowerBudgetReserveResult> =>
      runSerialized(async () => {
        const nowMs = input.nowMs ?? clock();
        const key = budgetStorageKey(input.chainId, formatUtcDay(nowMs));
        const existingRaw = await db.get(key);
        const prepared = prepareBudgetReserve(existingRaw, config, input, nowMs);
        if (!prepared.ok) return prepared;
        await db.put(prepared.putOp.key, prepared.putOp.value, { sync: true });
        return {
          ok: true,
          chainId: prepared.chainId,
          utcDay: prepared.utcDay,
          reservation: prepared.reservation,
          snapshot: prepared.snapshot,
        };
      }),

    attachTxHash: (input: WatchtowerBudgetAttachTxHashInput): Promise<WatchtowerBudgetAttachTxHashResult> =>
      runSerialized(async () => {
        const nowMs = input.nowMs ?? clock();
        const key = budgetStorageKey(input.chainId, input.utcDay);
        const existingRaw = await db.get(key);
        const prepared = prepareBudgetAttachTxHash(existingRaw, config, input, nowMs);
        if (prepared.putOp !== null) {
          await db.put(prepared.putOp.key, prepared.putOp.value, { sync: true });
        }
        return {
          chainId: prepared.chainId,
          utcDay: prepared.utcDay,
          reservation: prepared.reservation,
          changed: prepared.changed,
          snapshot: prepared.snapshot,
        };
      }),

    markIndeterminate: (
      input: WatchtowerBudgetMarkIndeterminateInput,
    ): Promise<WatchtowerBudgetMarkIndeterminateResult> =>
      runSerialized(async () => {
        const nowMs = input.nowMs ?? clock();
        const key = budgetStorageKey(input.chainId, input.utcDay);
        const existingRaw = await db.get(key);
        const prepared = prepareBudgetMarkIndeterminate(existingRaw, config, input, nowMs);
        await db.put(prepared.putOp.key, prepared.putOp.value, { sync: true });
        return {
          chainId: prepared.chainId,
          utcDay: prepared.utcDay,
          reservation: prepared.reservation,
          snapshot: prepared.snapshot,
        };
      }),

    commit: (input: WatchtowerBudgetCommitInput): Promise<WatchtowerBudgetCommitResult> =>
      runSerialized(async () => {
        const nowMs = input.nowMs ?? clock();
        const key = budgetStorageKey(input.chainId, input.utcDay);
        const existingRaw = await db.get(key);
        const prepared = prepareBudgetCommit(existingRaw, config, input, nowMs);
        await db.put(prepared.putOp.key, prepared.putOp.value, { sync: true });
        return {
          chainId: prepared.chainId,
          utcDay: prepared.utcDay,
          reservation: prepared.reservation,
          actualFeeWei: prepared.actualFeeWei,
          refundedWei: prepared.refundedWei,
          overrunWei: prepared.overrunWei,
          reverted: prepared.reverted,
          snapshot: prepared.snapshot,
        };
      }),

    refund: (input: WatchtowerBudgetRefundInput): Promise<WatchtowerBudgetRefundResult> =>
      runSerialized(async () => {
        const nowMs = input.nowMs ?? clock();
        const key = budgetStorageKey(input.chainId, input.utcDay);
        const existingRaw = await db.get(key);
        const prepared = prepareBudgetRefund(existingRaw, config, input, nowMs);
        await db.put(prepared.putOp.key, prepared.putOp.value, { sync: true });
        return {
          chainId: prepared.chainId,
          utcDay: prepared.utcDay,
          reservation: prepared.reservation,
          refundedWei: prepared.refundedWei,
          reason: prepared.reason,
          snapshot: prepared.snapshot,
        };
      }),

    getDaySnapshot: (chainId: number, nowMs?: number): Promise<WatchtowerBudgetDaySnapshot> =>
      getDaySnapshotForUtcDay(chainId, formatUtcDay(nowMs ?? clock())),

    getDaySnapshotForUtcDay,

    getHealthSnapshots: async (
      chainIds: readonly number[],
      nowMs?: number,
    ): Promise<WatchtowerBudgetHealthJson[]> => {
      const utcDay = formatUtcDay(nowMs ?? clock());
      const snapshots = await Promise.all(
        chainIds.map(chainId => getDaySnapshotForUtcDay(chainId, utcDay)),
      );
      return snapshots.map(toBudgetHealthJson);
    },

    listChainBudgetDays: async (chainId: number): Promise<WatchtowerBudgetDayRecord[]> => {
      const iterator = db.iterator;
      if (typeof iterator !== 'function') {
        throw budgetError(WATCHTOWER_SPEND_BUDGET_CODES.iteratorUnavailable);
      }
      const prefix = budgetChainPrefix(chainId);
      const records: WatchtowerBudgetDayRecord[] = [];
      for await (const [rawKey, rawValue] of iterator.call(db, { gte: prefix, lte: `${prefix}\xff` })) {
        const key = String(rawKey);
        const utcDay = key.slice(prefix.length);
        records.push(decodeBudgetDayRecord(String(rawValue), chainId, utcDay));
      }
      records.sort((left, right) => (left.utcDay < right.utcDay ? -1 : left.utcDay > right.utcDay ? 1 : 0));
      return records;
    },
  };
};

export type WatchtowerSpendBudgetLedger = ReturnType<typeof createWatchtowerSpendBudgetLedger>;
