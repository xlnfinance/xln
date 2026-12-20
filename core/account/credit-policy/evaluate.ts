import { keccak256, toUtf8Bytes } from 'ethers';
import { deriveDelta, getSwapPairOrientation } from '../../account/utils';
import { accountLendingRisk } from '../../account/validation/lending-risk';
import type { JurisdictionConfig } from '../../protocol/config/jurisdiction-config';
import { rejectFailure } from '../../protocol/errors/failure-taxonomy';
import type { AccountReplica } from '../../types/account';
import {
  DEFAULT_CREDITOR_MAX_QUOTE_AGE_MS,
  DEFAULT_MAX_REBALANCE_FEE_BPS,
  MAX_REBALANCE_FEE_BPS_LIMIT,
  type AccountCreditorEvaluation,
  type AccountCreditorPolicy,
  type AccountCreditorPolicyRecord,
  type AccountCreditorPolicyStatus,
  type AccountCreditorTokenUsage,
  type ObservedMarketQuoteBookRecord,
  type ObservedMarketQuoteOrderRecord,
} from './types';
import { type CreditState, validQuoteDecimals, valueOwnOrderbookTokenUsdMinor } from './valuation';

const CANONICAL_TOKEN_KEY_RE = /^(?:[1-9]\d*)$/;
const CANONICAL_PAIR_KEY_RE = /^([1-9]\d*)\/([1-9]\d*)$/;
const UINT_TEXT_RE = /^(?:0|[1-9]\d*)$/;
const MAX_OBSERVED_ORDERS_PER_SIDE = 64;

const normalizeTokenHardLimits = (
  raw: Readonly<Record<number, bigint>> | undefined,
): Record<string, string> | undefined => {
  if (!raw) return undefined;
  const entries = Object.entries(raw);
  if (entries.length === 0) return undefined;
  const normalized: Record<string, string> = {};
  for (const [tokenKey, limit] of entries) {
    if (!CANONICAL_TOKEN_KEY_RE.test(tokenKey)) {
      throw rejectFailure(
        'ACCOUNT_CREDIT_POLICY_TOKEN_ID_INVALID',
        `ACCOUNT_CREDIT_POLICY_TOKEN_ID_INVALID:${tokenKey}`,
      );
    }
    const tokenId = Number(tokenKey);
    if (!Number.isSafeInteger(tokenId) || tokenId <= 0) {
      throw rejectFailure(
        'ACCOUNT_CREDIT_POLICY_TOKEN_ID_INVALID',
        `ACCOUNT_CREDIT_POLICY_TOKEN_ID_INVALID:${tokenKey}`,
      );
    }
    if (typeof limit !== 'bigint' || limit < 0n) {
      throw rejectFailure(
        'ACCOUNT_CREDIT_POLICY_TOKEN_LIMIT_INVALID',
        `ACCOUNT_CREDIT_POLICY_TOKEN_LIMIT_INVALID:token=${tokenId}`,
      );
    }
    normalized[String(tokenId)] = limit.toString();
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
};

const normalizeObservedOrders = (
  orders: readonly ObservedMarketQuoteOrderRecord[],
  pairId: string,
  maxPlacedAt?: number,
): ObservedMarketQuoteOrderRecord[] => {
  if (!Array.isArray(orders) || orders.length > MAX_OBSERVED_ORDERS_PER_SIDE) {
    throw rejectFailure('ACCOUNT_CREDIT_POLICY_QUOTES_INVALID', `OBSERVED_QUOTES_ORDERS_INVALID:${pairId}`);
  }
  return orders.map(order => {
    if (
      !order ||
      typeof order.orderId !== 'string' ||
      !order.orderId.trim() ||
      typeof order.ownerId !== 'string' ||
      !order.ownerId.trim() ||
      typeof order.priceTicks !== 'string' ||
      !UINT_TEXT_RE.test(order.priceTicks) ||
      BigInt(order.priceTicks) <= 0n ||
      typeof order.qtyLots !== 'string' ||
      !UINT_TEXT_RE.test(order.qtyLots) ||
      BigInt(order.qtyLots) <= 0n ||
      !Number.isSafeInteger(order.placedAt) ||
      order.placedAt <= 0 ||
      (maxPlacedAt !== undefined && order.placedAt > maxPlacedAt)
    ) {
      throw rejectFailure('ACCOUNT_CREDIT_POLICY_QUOTES_INVALID', `OBSERVED_QUOTES_ORDER_INVALID:${pairId}`);
    }
    return {
      orderId: order.orderId.trim(),
      ownerId: order.ownerId.trim().toLowerCase(),
      priceTicks: order.priceTicks,
      qtyLots: order.qtyLots,
      placedAt: order.placedAt,
    };
  });
};

const validateObservedPairDecimals = (
  pairKey: string,
  baseTokenDecimals: number,
  quoteTokenDecimals: number,
  jurisdiction?: Pick<JurisdictionConfig, 'usdReferenceTokens'>,
): void => {
  const match = CANONICAL_PAIR_KEY_RE.exec(pairKey);
  if (!match?.[1] || !match[2]) {
    throw rejectFailure('ACCOUNT_CREDIT_POLICY_QUOTES_INVALID', `OBSERVED_QUOTES_BOOK_INVALID:${pairKey}`);
  }
  const firstId = Number(match[1]);
  const secondId = Number(match[2]);
  // Pair keys sort by ID, but decimal precision follows market orientation.
  const pair = getSwapPairOrientation(firstId, secondId);
  if (
    !Number.isSafeInteger(firstId) ||
    !Number.isSafeInteger(secondId) ||
    firstId === secondId ||
    pair.pairId !== pairKey
  ) {
    throw rejectFailure('ACCOUNT_CREDIT_POLICY_QUOTES_INVALID', `OBSERVED_QUOTES_PAIR_NON_CANONICAL:${pairKey}`);
  }
  if (!validQuoteDecimals(jurisdiction, pair, baseTokenDecimals, quoteTokenDecimals)) {
    throw rejectFailure('ACCOUNT_CREDIT_POLICY_QUOTES_INVALID', `OBSERVED_QUOTES_DECIMALS_MISMATCH:${pairKey}`);
  }
};

export const normalizeObservedQuoteBooks = (
  raw: Readonly<Record<string, ObservedMarketQuoteBookRecord>>,
  jurisdiction?: Pick<JurisdictionConfig, 'usdReferenceTokens'>,
  maxPlacedAt?: number,
): Record<string, ObservedMarketQuoteBookRecord> => {
  const result: Record<string, ObservedMarketQuoteBookRecord> = {};
  for (const [pairKey, book] of Object.entries(raw)) {
    if (
      !book ||
      typeof pairKey !== 'string' ||
      !pairKey.trim() ||
      book.pairId !== pairKey ||
      !Number.isSafeInteger(book.baseTokenDecimals) ||
      book.baseTokenDecimals < 0 ||
      book.baseTokenDecimals > 255 ||
      !Number.isSafeInteger(book.quoteTokenDecimals) ||
      book.quoteTokenDecimals < 0 ||
      book.quoteTokenDecimals > 255
    ) {
      throw rejectFailure('ACCOUNT_CREDIT_POLICY_QUOTES_INVALID', `OBSERVED_QUOTES_BOOK_INVALID:${pairKey}`);
    }
    validateObservedPairDecimals(pairKey, book.baseTokenDecimals, book.quoteTokenDecimals, jurisdiction);
    const bids = normalizeObservedOrders(book.bids, pairKey, maxPlacedAt);
    const asks = normalizeObservedOrders(book.asks, pairKey, maxPlacedAt);
    const seenOrderIds = new Set<string>();
    for (const order of [...bids, ...asks]) {
      const normalizedOrderId = order.orderId.trim().toLowerCase();
      if (seenOrderIds.has(normalizedOrderId)) {
        throw rejectFailure('ACCOUNT_CREDIT_POLICY_QUOTES_INVALID', `OBSERVED_QUOTES_DUPLICATE_ORDER:${pairKey}:${normalizedOrderId}`);
      }
      seenOrderIds.add(normalizedOrderId);
    }
    result[pairKey] = {
      pairId: book.pairId,
      baseTokenDecimals: book.baseTokenDecimals,
      quoteTokenDecimals: book.quoteTokenDecimals,
      bids,
      asks,
    };
  }
  return result;
};

export const normalizeAccountCreditPolicyRecord = (
  policy: AccountCreditorPolicy,
  updatedAt: number,
  observedQuotes?: Readonly<Record<string, ObservedMarketQuoteBookRecord>>,
): AccountCreditorPolicyRecord => {
  if (policy.usdCreditLimitMinor !== null && (typeof policy.usdCreditLimitMinor !== 'bigint' || policy.usdCreditLimitMinor < 0n)) {
    throw rejectFailure(
      'ACCOUNT_CREDIT_POLICY_USD_LIMIT_INVALID',
      `ACCOUNT_CREDIT_POLICY_USD_LIMIT_INVALID:${String(policy.usdCreditLimitMinor)}`,
    );
  }
  if (
    policy.maxQuoteAgeMs !== undefined &&
    (!Number.isSafeInteger(policy.maxQuoteAgeMs) || policy.maxQuoteAgeMs <= 0)
  ) {
    throw rejectFailure(
      'ACCOUNT_CREDIT_POLICY_MAX_QUOTE_AGE_INVALID',
      `ACCOUNT_CREDIT_POLICY_MAX_QUOTE_AGE_INVALID:${String(policy.maxQuoteAgeMs)}`,
    );
  }
  if (
    policy.maxRebalanceFeeBps !== undefined &&
    (!Number.isSafeInteger(policy.maxRebalanceFeeBps) ||
      policy.maxRebalanceFeeBps < 0 ||
      policy.maxRebalanceFeeBps > MAX_REBALANCE_FEE_BPS_LIMIT)
  ) {
    throw rejectFailure(
      'ACCOUNT_CREDIT_POLICY_REBALANCE_FEE_BPS_INVALID',
      `ACCOUNT_CREDIT_POLICY_REBALANCE_FEE_BPS_INVALID:${String(policy.maxRebalanceFeeBps)}`,
    );
  }
  if (!Number.isSafeInteger(updatedAt) || updatedAt < 0) {
    throw rejectFailure(
      'ACCOUNT_CREDIT_POLICY_UPDATED_AT_INVALID',
      `ACCOUNT_CREDIT_POLICY_UPDATED_AT_INVALID:${String(updatedAt)}`,
    );
  }
  const tokenHardLimits = normalizeTokenHardLimits(policy.tokenHardLimits);
  return {
    usdCreditLimitMinor: policy.usdCreditLimitMinor === null ? null : policy.usdCreditLimitMinor.toString(),
    ...(tokenHardLimits ? { tokenHardLimits } : {}),
    ...(policy.maxQuoteAgeMs !== undefined ? { maxQuoteAgeMs: policy.maxQuoteAgeMs } : {}),
    ...(policy.maxRebalanceFeeBps !== undefined ? { maxRebalanceFeeBps: policy.maxRebalanceFeeBps } : {}),
    ...(observedQuotes && Object.keys(observedQuotes).length > 0 ? { observedQuotes } : {}),
    updatedAt,
  };
};

const effectiveCreditStateForCounterparty = (
  entityState: CreditState,
  counterpartyId: string,
): CreditState => {
  const peerObserved = entityState.accountCreditPolicies?.[counterpartyId.toLowerCase()]?.observedQuotes;
  if (!peerObserved) return entityState;
  return { ...entityState, observedQuoteBooks: peerObserved };
};

export const readAccountCreditorPolicy = (
  entityState: CreditState,
  counterpartyId: string,
): AccountCreditorPolicy | null => {
  const record = entityState.accountCreditPolicies?.[counterpartyId.toLowerCase()];
  if (!record) return null;
  let tokenHardLimits: Record<number, bigint> | undefined;
  if (record.tokenHardLimits) {
    tokenHardLimits = {};
    for (const [tokenKey, rawLimit] of Object.entries(record.tokenHardLimits)) {
      tokenHardLimits[Number(tokenKey)] = BigInt(rawLimit);
    }
  }
  return {
    usdCreditLimitMinor: record.usdCreditLimitMinor === null ? null : BigInt(record.usdCreditLimitMinor),
    ...(tokenHardLimits && Object.keys(tokenHardLimits).length > 0 ? { tokenHardLimits } : {}),
    ...(record.maxQuoteAgeMs !== undefined ? { maxQuoteAgeMs: record.maxQuoteAgeMs } : {}),
    ...(record.maxRebalanceFeeBps !== undefined ? { maxRebalanceFeeBps: record.maxRebalanceFeeBps } : {}),
  };
};

export const resolveAccountMaxRebalanceFeeBps = (
  entityState: CreditState | undefined,
  counterpartyId: string,
): number => {
  if (!entityState) return DEFAULT_MAX_REBALANCE_FEE_BPS;
  return readAccountCreditorPolicy(entityState, counterpartyId)?.maxRebalanceFeeBps ?? DEFAULT_MAX_REBALANCE_FEE_BPS;
};

const evaluatePolicyStatus = (
  policy: AccountCreditorPolicy | null,
  tokens: readonly AccountCreditorTokenUsage[],
  usdUsedMinor: bigint | null,
): AccountCreditorPolicyStatus => {
  if (!policy) return 'unconfigured';
  if (tokens.some(token => token.hardLimitMinor !== null && token.debtMinor > token.hardLimitMinor)) {
    return 'over_token_hard_limit';
  }
  if (policy.usdCreditLimitMinor !== null) {
    if (tokens.some(token => token.debtMinor > 0n && token.quoteStatus === 'stale_quote')) {
      return 'stale_quote';
    }
    if (tokens.some(token => token.debtMinor > 0n && token.quoteStatus === 'missing_quote')) {
      return 'missing_quote';
    }
    if (tokens.some(token => token.debtMinor > 0n && token.quoteStatus === 'insufficient_quote_depth')) {
      return 'insufficient_quote_depth';
    }
    if (usdUsedMinor !== null && usdUsedMinor > policy.usdCreditLimitMinor) {
      return 'over_usd_limit';
    }
  }
  return 'ok';
};

const maxAdditionalTokenCredit = (
  entityState: CreditState,
  counterparty: string,
  tokenId: number,
  debtMinor: bigint,
  currentUsdMinor: bigint | null,
  protocolCap: bigint,
  usdBudgetMinor: bigint,
  maxQuoteAgeMs: number,
): bigint => {
  if (protocolCap <= 0n || usdBudgetMinor <= 0n) return 0n;
  const maxAllowedTokenUsd = (debtMinor > 0n ? (currentUsdMinor ?? 0n) : 0n) + usdBudgetMinor;
  const fits = (add: bigint): boolean => {
    const val = valueOwnOrderbookTokenUsdMinor(entityState, tokenId, debtMinor + add, maxQuoteAgeMs, counterparty);
    return val.usdMinor !== null && val.usdMinor <= maxAllowedTokenUsd;
  };
  if (fits(protocolCap)) return protocolCap;
  let low = 0n;
  let high = protocolCap;
  for (let step = 0; step < 256 && high - low > 1n; step += 1) {
    const mid = (low + high) / 2n;
    if (fits(mid)) low = mid;
    else high = mid;
  }
  return low;
};

type RawCreditorTokenRow = AccountCreditorTokenUsage & {
  riskFreeReceive: bigint;
  hardClampedHeadroom: bigint;
};

const collectRawCreditorTokenRows = (
  entityState: CreditState,
  account: AccountReplica,
  counterparty: string,
  creditorIsLeft: boolean,
  policy: AccountCreditorPolicy | null,
  effectiveMaxQuoteAgeMs: number,
): { rawTokens: RawCreditorTokenRow[]; unquotable: boolean; totalUsd: bigint } => {
  const debtorSide = creditorIsLeft ? 'right' : 'left';
  const risk = accountLendingRisk(account);
  const tokenIds = Array.from(
    new Set<number>([
      ...risk.keys(),
      ...account.state.deltas.keys(),
      ...Object.keys(policy?.tokenHardLimits ?? {}).map(Number),
    ]),
  ).sort((left, right) => left - right);

  const rawTokens: RawCreditorTokenRow[] = [];
  let unquotable = false;
  let totalUsd = 0n;

  for (const tokenId of tokenIds) {
    const debtMinor = risk.get(tokenId)?.[debtorSide] ?? 0n;
    const delta = account.state.deltas.get(tokenId);
    const derived = delta ? deriveDelta(delta, creditorIsLeft) : null;
    const peerCreditLimitMinor = derived ? derived.peerCreditLimit : 0n;
    const hardLimitMinor = policy?.tokenHardLimits?.[tokenId] ?? null;
    const valuation = valueOwnOrderbookTokenUsdMinor(
      entityState,
      tokenId,
      debtMinor,
      effectiveMaxQuoteAgeMs,
      counterparty,
    );
    if (debtMinor > 0n) {
      if (valuation.usdMinor === null) unquotable = true;
      else totalUsd += valuation.usdMinor;
    }
    const riskFreeReceive = derived && derived.inCapacity > derived.inPeerCredit
      ? derived.inCapacity - derived.inPeerCredit
      : 0n;
    const limitLeft = peerCreditLimitMinor > debtMinor ? peerCreditLimitMinor - debtMinor : 0n;
    const protocolCreditHeadroom = derived
      ? (derived.inPeerCredit < limitLeft ? derived.inPeerCredit : limitLeft)
      : 0n;
    const hardLeft = hardLimitMinor !== null && hardLimitMinor > debtMinor ? hardLimitMinor - debtMinor : 0n;
    const hardClampedHeadroom = hardLimitMinor === null
      ? protocolCreditHeadroom
      : (protocolCreditHeadroom < hardLeft ? protocolCreditHeadroom : hardLeft);
    rawTokens.push({
      tokenId,
      debtMinor,
      peerCreditLimitMinor,
      hardLimitMinor,
      usdMinor: valuation.usdMinor,
      quoteStatus: valuation.status,
      quoteUpdatedAt: valuation.quoteUpdatedAt,
      riskFreeReceive,
      hardClampedHeadroom,
    });
  }
  return { rawTokens, unquotable, totalUsd };
};

const compareCodeUnits = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const compareObservedOrderTuples = (
  left: ObservedMarketQuoteOrderRecord,
  right: ObservedMarketQuoteOrderRecord,
): number =>
  compareCodeUnits(left.orderId, right.orderId)
  || compareCodeUnits(left.ownerId, right.ownerId)
  || compareCodeUnits(left.priceTicks, right.priceTicks)
  || compareCodeUnits(left.qtyLots, right.qtyLots)
  || compareCodeUnits(String(left.placedAt), String(right.placedAt));

// Match escape_observed_id in Rust. Keep ordinary IDs unchanged and sort raw tuples.
const escapeObservedId = (id: string): string => id.replace(/[%,;|[\]]/g, encodeURIComponent);

const formatObservedOrderSide = (orders: readonly ObservedMarketQuoteOrderRecord[]): string =>
  [...orders]
    .sort(compareObservedOrderTuples)
    .map(order => `${escapeObservedId(order.orderId)},${escapeObservedId(order.ownerId)},${order.priceTicks},${order.qtyLots},${order.placedAt}`)
    .join(';');

const observedQuotesDigest = (
  observedQuotes: Readonly<Record<string, ObservedMarketQuoteBookRecord>> | undefined,
): string | undefined => {
  if (!observedQuotes) return undefined;
  const entries = Object.entries(observedQuotes);
  if (entries.length === 0) return undefined;
  const canonical = entries
    .sort(([leftPair], [rightPair]) => compareCodeUnits(leftPair, rightPair))
    .map(([pairId, book]) =>
      `${pairId}:${book.baseTokenDecimals}/${book.quoteTokenDecimals}:B[${formatObservedOrderSide(book.bids)}]:A[${formatObservedOrderSide(book.asks)}]`)
    .join('|');
  return keccak256(toUtf8Bytes(canonical)).toLowerCase();
};

export const formatCreditorPolicyFingerprint = (
  record: AccountCreditorPolicyRecord | undefined,
): string => {
  if (!record) return 'unconfigured';
  const sortedCaps = Object.entries(record.tokenHardLimits ?? {})
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(([tokenId, limit]) => `${tokenId}:${limit}`)
    .join(',');
  const parts = [
    'v1',
    `usd=${record.usdCreditLimitMinor ?? 'null'}`,
    `age=${record.maxQuoteAgeMs ?? ''}`,
    `fee=${record.maxRebalanceFeeBps ?? ''}`,
    `ts=${record.updatedAt}`,
    `caps=${sortedCaps}`,
  ];
  const quotesHash = observedQuotesDigest(record.observedQuotes);
  if (quotesHash !== undefined) parts.push(`quotes=${quotesHash}`);
  return parts.join('|');
};

export const evaluateAccountCreditorPolicy = (
  entityState: CreditState & { accounts: Pick<ReadonlyMap<string, AccountReplica>, 'get'> },
  counterpartyId: string,
  accountOverride?: AccountReplica,
): AccountCreditorEvaluation => {
  const entityId = entityState.entityId.toLowerCase();
  const counterparty = counterpartyId.toLowerCase();
  const policyFingerprint = formatCreditorPolicyFingerprint(entityState.accountCreditPolicies?.[counterparty]);
  const policy = readAccountCreditorPolicy(entityState, counterparty);
  const account = accountOverride ?? entityState.accounts.get(counterparty);
  const usdCreditLimitMinor = policy?.usdCreditLimitMinor ?? null;
  const maxQuoteAgeMs = policy ? (policy.maxQuoteAgeMs ?? DEFAULT_CREDITOR_MAX_QUOTE_AGE_MS) : null;
  const maxRebalanceFeeBps = policy?.maxRebalanceFeeBps ?? DEFAULT_MAX_REBALANCE_FEE_BPS;

  if (!account) {
    return {
      entityId,
      counterpartyId: counterparty,
      evaluatedAt: entityState.timestamp,
      status: policy ? 'ok' : 'unconfigured',
      reduceOnly: false,
      usdCreditLimitMinor,
      usdUsedMinor: 0n,
      usdRemainingMinor: usdCreditLimitMinor,
      maxQuoteAgeMs,
      maxRebalanceFeeBps,
      policyFingerprint,
      tokens: [],
    };
  }

  const valuationState = effectiveCreditStateForCounterparty(entityState, counterparty);
  const creditorIsLeft = account.state.leftEntity.toLowerCase() === entityId;
  const effectiveMaxQuoteAgeMs = maxQuoteAgeMs ?? DEFAULT_CREDITOR_MAX_QUOTE_AGE_MS;
  const { rawTokens, unquotable, totalUsd } = collectRawCreditorTokenRows(
    valuationState,
    account,
    counterparty,
    creditorIsLeft,
    policy,
    effectiveMaxQuoteAgeMs,
  );
  const usdUsedMinor = unquotable ? null : totalUsd;
  const usdRemainingMinor = usdCreditLimitMinor === null || usdUsedMinor === null
    ? null
    : usdCreditLimitMinor > usdUsedMinor ? usdCreditLimitMinor - usdUsedMinor : 0n;
  const status = evaluatePolicyStatus(policy, rawTokens, usdUsedMinor);
  const reduceOnly = policy !== null && status !== 'ok' && status !== 'unconfigured';

  const tokens: AccountCreditorTokenUsage[] = rawTokens.map(entry => {
    const { riskFreeReceive, hardClampedHeadroom, ...base } = entry;
    const additionalCreditMinor = reduceOnly
      ? 0n
      : policy !== null && policy.usdCreditLimitMinor !== null
        ? (usdRemainingMinor === null || usdRemainingMinor <= 0n
            ? 0n
            : maxAdditionalTokenCredit(
                valuationState, counterparty, base.tokenId, base.debtMinor,
                base.usdMinor, hardClampedHeadroom, usdRemainingMinor, effectiveMaxQuoteAgeMs,
              ))
        : hardClampedHeadroom;
    return { ...base, additionalCreditMinor, availableReceiveMinor: riskFreeReceive + additionalCreditMinor };
  });

  return {
    entityId, counterpartyId: counterparty, evaluatedAt: entityState.timestamp,
    status, reduceOnly, usdCreditLimitMinor, usdUsedMinor, usdRemainingMinor,
    maxQuoteAgeMs, maxRebalanceFeeBps, policyFingerprint, tokens,
  };
};

const peerCreditLimitOf = (account: AccountReplica, tokenId: number, creditorIsLeft: boolean): bigint => {
  const delta = account.state.deltas.get(tokenId);
  if (!delta) return 0n;
  return creditorIsLeft ? delta.rightCreditLimit : delta.leftCreditLimit;
};

const checkUsdPortfolioCeiling = (
  valuationState: CreditState,
  entries: ReadonlyArray<readonly [number, { left: bigint; right: bigint }]>,
  debtorSide: 'left' | 'right',
  counterpartyId: string,
  usdLimitMinor: bigint,
  maxQuoteAgeMs: number,
): string | undefined => {
  let totalUsdMinor = 0n;
  for (const [tokenId, tokenRisk] of entries) {
    const debt = tokenRisk[debtorSide];
    if (debt <= 0n) continue;
    const valuation = valueOwnOrderbookTokenUsdMinor(
      valuationState,
      tokenId,
      debt,
      maxQuoteAgeMs,
      counterpartyId,
    );
    if (valuation.usdMinor === null) {
      return `ACCOUNT_CREDIT_POLICY_QUOTE_${valuation.status.toUpperCase()}:token=${tokenId}`;
    }
    totalUsdMinor += valuation.usdMinor;
  }
  if (totalUsdMinor > usdLimitMinor) {
    return `ACCOUNT_CREDIT_POLICY_USD_LIMIT_EXCEEDED:used=${totalUsdMinor}:limit=${usdLimitMinor}`;
  }
  return undefined;
};

export const creditorRiskTransitionError = (
  entityState: CreditState,
  counterpartyId: string,
  beforeAccount: AccountReplica,
  afterAccount: AccountReplica,
): string | undefined => {
  const policy = readAccountCreditorPolicy(entityState, counterpartyId);
  if (!policy) return undefined;

  const owner = entityState.entityId.toLowerCase();
  const left = afterAccount.state.leftEntity.toLowerCase();
  const right = afterAccount.state.rightEntity.toLowerCase();
  if (owner !== left && owner !== right) {
    throw new Error(`CREDITOR_POLICY_OWNER_MISMATCH:${owner}`);
  }
  const creditorIsLeft = owner === left;
  const debtorSide = creditorIsLeft ? 'right' : 'left';

  if (policy.tokenHardLimits) {
    for (const [tokenKey, hardCap] of Object.entries(policy.tokenHardLimits)) {
      const tokenId = Number(tokenKey);
      const beforeLimit = peerCreditLimitOf(beforeAccount, tokenId, creditorIsLeft);
      const afterLimit = peerCreditLimitOf(afterAccount, tokenId, creditorIsLeft);
      if (afterLimit > hardCap && afterLimit > beforeLimit) {
        return `ACCOUNT_CREDIT_POLICY_TOKEN_CAP_EXCEEDED:token=${tokenId}:limitRequested=${afterLimit}:limit=${hardCap}`;
      }
    }
  }

  const beforeRisk = accountLendingRisk(beforeAccount);
  const afterRisk = accountLendingRisk(afterAccount);
  const afterEntries = Array.from(afterRisk.entries()).sort(([leftId], [rightId]) => leftId - rightId);
  let anyGrows = false;

  for (const [tokenId, afterTokenRisk] of afterEntries) {
    const afterDebt = afterTokenRisk[debtorSide];
    const beforeDebt = beforeRisk.get(tokenId)?.[debtorSide] ?? 0n;
    if (afterDebt <= beforeDebt) continue;
    anyGrows = true;
    const hardCap = policy.tokenHardLimits?.[tokenId];
    if (hardCap !== undefined && afterDebt > hardCap) {
      return `ACCOUNT_CREDIT_POLICY_TOKEN_CAP_EXCEEDED:token=${tokenId}:risk=${afterDebt}:limit=${hardCap}`;
    }
  }

  if (!anyGrows) return undefined;

  // Portfolio-wide reduceOnly: if any token was already above its configured
  // hard cap before this transition OR remains above it after, block new debt
  // growth on every other token too (prevents A=101->100, B=0->1000 bypass).
  const beforeEntries = Array.from(beforeRisk.entries()).sort(([leftId], [rightId]) => leftId - rightId);
  for (const [tokenId, beforeTokenRisk] of beforeEntries) {
    const hardCap = policy.tokenHardLimits?.[tokenId];
    if (hardCap !== undefined && beforeTokenRisk[debtorSide] > hardCap) {
      return `ACCOUNT_CREDIT_POLICY_TOKEN_CAP_EXCEEDED:token=${tokenId}:risk=${beforeTokenRisk[debtorSide]}:limit=${hardCap}`;
    }
  }
  for (const [tokenId, afterTokenRisk] of afterEntries) {
    const hardCap = policy.tokenHardLimits?.[tokenId];
    if (hardCap !== undefined && afterTokenRisk[debtorSide] > hardCap) {
      return `ACCOUNT_CREDIT_POLICY_TOKEN_CAP_EXCEEDED:token=${tokenId}:risk=${afterTokenRisk[debtorSide]}:limit=${hardCap}`;
    }
  }

  if (policy.usdCreditLimitMinor !== null) {
    const valuationState = effectiveCreditStateForCounterparty(entityState, counterpartyId);
    const effectiveMaxQuoteAgeMs = policy.maxQuoteAgeMs ?? DEFAULT_CREDITOR_MAX_QUOTE_AGE_MS;
    // Portfolio-wide USD reduceOnly: check pre-transition and post-transition
    // portfolios so stale/over-cap debt cannot be cleared while adding new debt.
    return (
      checkUsdPortfolioCeiling(
        valuationState,
        beforeEntries,
        debtorSide,
        counterpartyId,
        policy.usdCreditLimitMinor,
        effectiveMaxQuoteAgeMs,
      )
      ?? checkUsdPortfolioCeiling(
        valuationState,
        afterEntries,
        debtorSide,
        counterpartyId,
        policy.usdCreditLimitMinor,
        effectiveMaxQuoteAgeMs,
      )
    );
  }

  return undefined;
};
