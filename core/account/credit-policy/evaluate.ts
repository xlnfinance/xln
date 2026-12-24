import { deriveDelta } from '../../account/utils';
import { accountLendingRisk, type LendingRisk } from '../../account/validation/lending-risk';
import { anchoredAmountToUsdMicros } from '../../jurisdiction/machine/config/usd-reference-rate';
import { entityTokenUsdAnchors } from '../../jurisdiction/machine/jurisdiction-runtime';
import { rejectFailure } from '../../protocol/errors/failure-taxonomy';
import { asTokenId, isTokenId } from '../../protocol/units';
import type { AccountReplica } from '../../types/account';
import {
  DEFAULT_MAX_REBALANCE_FEE_BPS,
  MAX_REBALANCE_FEE_BPS_LIMIT,
  type AccountCreditorEvaluation,
  type AccountCreditorPolicy,
  type AccountCreditorPolicyRecord,
  type AccountCreditorPolicyStatus,
  type AccountCreditorTokenUsage,
  type CreditState,
} from './types';

/** A cap names a token as the record stores it: a positive protocol token id in plain decimals. */
export const isCapTokenKey = (key: string): boolean => /^[1-9]\d*$/.test(key) && isTokenId(Number(key));

const normalizeTokenHardLimits = (
  raw: Readonly<Record<number, bigint>> | undefined,
): Record<string, string> | undefined => {
  if (!raw) return undefined;
  const entries = Object.entries(raw);
  if (entries.length === 0) return undefined;
  const normalized: Record<string, string> = {};
  for (const [tokenKey, limit] of entries) {
    if (!isCapTokenKey(tokenKey)) {
      throw rejectFailure(
        'ACCOUNT_CREDIT_POLICY_TOKEN_ID_INVALID',
        `ACCOUNT_CREDIT_POLICY_TOKEN_ID_INVALID:${tokenKey}`,
      );
    }
    if (typeof limit !== 'bigint' || limit < 0n) {
      throw rejectFailure(
        'ACCOUNT_CREDIT_POLICY_TOKEN_LIMIT_INVALID',
        `ACCOUNT_CREDIT_POLICY_TOKEN_LIMIT_INVALID:token=${tokenKey}`,
      );
    }
    normalized[tokenKey] = limit.toString();
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
};

export const normalizeAccountCreditPolicyRecord = (
  policy: AccountCreditorPolicy,
  updatedAt: number,
): AccountCreditorPolicyRecord => {
  if (policy.usdCreditLimitMinor !== null && (typeof policy.usdCreditLimitMinor !== 'bigint' || policy.usdCreditLimitMinor < 0n)) {
    throw rejectFailure(
      'ACCOUNT_CREDIT_POLICY_USD_LIMIT_INVALID',
      `ACCOUNT_CREDIT_POLICY_USD_LIMIT_INVALID:${String(policy.usdCreditLimitMinor)}`,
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
    ...(policy.maxRebalanceFeeBps !== undefined ? { maxRebalanceFeeBps: policy.maxRebalanceFeeBps } : {}),
    updatedAt,
  };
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

/**
 * Dollars behind a debt at the one committed rate of its token, rounded up.
 * Null: the token has no rate. Its own signed limit and cap bound it, and it takes no part in the dollar limit.
 */
const debtUsdMinor = (entityState: CreditState, tokenId: number, debtMinor: bigint): bigint | null => {
  const anchor = entityTokenUsdAnchors(entityState.config.jurisdiction)(asTokenId(tokenId));
  return anchor.kind === 'anchored' ? anchoredAmountToUsdMicros(anchor, debtMinor) : null;
};

/** The most units of a token that the dollar limit still lets in. Null: this token is not counted there. */
const usdLimitHeadroom = (
  entityState: CreditState,
  { tokenId, debtMinor, usdMinor }: Pick<AccountCreditorTokenUsage, 'tokenId' | 'debtMinor' | 'usdMinor'>,
  usdRemainingMinor: bigint | null,
): bigint | null => {
  const anchor = entityTokenUsdAnchors(entityState.config.jurisdiction)(asTokenId(tokenId));
  if (anchor.kind === 'unanchored' || usdMinor === null || usdRemainingMinor === null) return null;
  return ((usdMinor + usdRemainingMinor) * 10n ** BigInt(anchor.decimals)) / anchor.usdMicros - debtMinor;
};

const evaluatePolicyStatus = (
  policy: AccountCreditorPolicy | null,
  tokens: readonly AccountCreditorTokenUsage[],
  usdUsedMinor: bigint,
): AccountCreditorPolicyStatus => {
  if (!policy) return 'unconfigured';
  if (tokens.some(token => token.hardLimitMinor !== null && token.debtMinor > token.hardLimitMinor)) {
    return 'over_token_hard_limit';
  }
  return policy.usdCreditLimitMinor !== null && usdUsedMinor > policy.usdCreditLimitMinor ? 'over_usd_limit' : 'ok';
};

const min = (left: bigint, right: bigint): bigint => (left < right ? left : right);
const positive = (value: bigint): bigint => (value > 0n ? value : 0n);

type CreditorTokenRow = AccountCreditorTokenUsage & { riskFreeReceive: bigint; signedHeadroom: bigint };

const collectCreditorTokenRows = (
  entityState: CreditState,
  account: AccountReplica,
  creditorIsLeft: boolean,
  policy: AccountCreditorPolicy | null,
): CreditorTokenRow[] => {
  const risk = accountLendingRisk(account);
  const tokenIds = new Set([
    ...risk.keys(),
    ...account.state.deltas.keys(),
    ...Object.keys(policy?.tokenHardLimits ?? {}).map(Number),
  ]);
  return [...tokenIds].sort((left, right) => left - right).map(tokenId => {
    const debtMinor = risk.get(tokenId)?.[creditorIsLeft ? 'right' : 'left'] ?? 0n;
    const delta = account.state.deltas.get(tokenId);
    const derived = delta ? deriveDelta(delta, creditorIsLeft) : null;
    const peerCreditLimitMinor = derived?.peerCreditLimit ?? 0n;
    const hardLimitMinor = policy?.tokenHardLimits?.[tokenId] ?? null;
    const signedHeadroom = min(derived?.inPeerCredit ?? 0n, positive(peerCreditLimitMinor - debtMinor));
    return {
      tokenId,
      debtMinor,
      peerCreditLimitMinor,
      hardLimitMinor,
      usdMinor: debtUsdMinor(entityState, tokenId, debtMinor),
      riskFreeReceive: derived ? positive(derived.inCapacity - derived.inPeerCredit) : 0n,
      signedHeadroom: hardLimitMinor === null
        ? signedHeadroom
        : min(signedHeadroom, positive(hardLimitMinor - debtMinor)),
    };
  });
};

export const formatCreditorPolicyFingerprint = (
  record: AccountCreditorPolicyRecord | undefined,
): string => {
  if (!record) return 'unconfigured';
  const sortedCaps = Object.entries(record.tokenHardLimits ?? {})
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(([tokenId, limit]) => `${tokenId}:${limit}`)
    .join(',');
  return [
    `usd=${record.usdCreditLimitMinor ?? 'null'}`,
    `fee=${record.maxRebalanceFeeBps ?? ''}`,
    `ts=${record.updatedAt}`,
    `caps=${sortedCaps}`,
  ].join('|');
};

export const evaluateAccountCreditorPolicy = (
  entityState: CreditState & { timestamp: number; accounts: Pick<ReadonlyMap<string, AccountReplica>, 'get'> },
  counterpartyId: string,
  accountOverride?: AccountReplica,
): AccountCreditorEvaluation => {
  const entityId = entityState.entityId.toLowerCase();
  const counterparty = counterpartyId.toLowerCase();
  const policy = readAccountCreditorPolicy(entityState, counterparty);
  const account = accountOverride ?? entityState.accounts.get(counterparty);
  const rows = account
    ? collectCreditorTokenRows(entityState, account, account.state.leftEntity.toLowerCase() === entityId, policy)
    : [];
  const usdUsedMinor = rows.reduce((total, row) => total + (row.usdMinor ?? 0n), 0n);
  const usdCreditLimitMinor = policy?.usdCreditLimitMinor ?? null;
  const usdRemainingMinor = usdCreditLimitMinor === null ? null : positive(usdCreditLimitMinor - usdUsedMinor);
  const status = evaluatePolicyStatus(policy, rows, usdUsedMinor);
  const reduceOnly = status === 'over_usd_limit' || status === 'over_token_hard_limit';
  return {
    entityId,
    counterpartyId: counterparty,
    evaluatedAt: entityState.timestamp,
    status,
    reduceOnly,
    usdCreditLimitMinor,
    usdUsedMinor,
    usdRemainingMinor,
    maxRebalanceFeeBps: policy?.maxRebalanceFeeBps ?? DEFAULT_MAX_REBALANCE_FEE_BPS,
    policyFingerprint: formatCreditorPolicyFingerprint(entityState.accountCreditPolicies?.[counterparty]),
    tokens: rows.map(({ riskFreeReceive, signedHeadroom, ...usage }) => {
      const usdHeadroom = usdLimitHeadroom(entityState, usage, usdRemainingMinor);
      const additionalCreditMinor = reduceOnly
        ? 0n
        : usdHeadroom === null ? signedHeadroom : min(signedHeadroom, usdHeadroom);
      return { ...usage, additionalCreditMinor, availableReceiveMinor: riskFreeReceive + additionalCreditMinor };
    }),
  };
};

const peerCreditLimitOf = (account: AccountReplica, tokenId: number, creditorIsLeft: boolean): bigint => {
  const delta = account.state.deltas.get(tokenId);
  if (!delta) return 0n;
  return creditorIsLeft ? delta.rightCreditLimit : delta.leftCreditLimit;
};

const usdLimitError = (
  entityState: CreditState,
  risk: LendingRisk,
  debtorSide: 'left' | 'right',
  usdLimitMinor: bigint,
): string | undefined => {
  let used = 0n;
  for (const [tokenId, tokenRisk] of risk) used += debtUsdMinor(entityState, tokenId, tokenRisk[debtorSide]) ?? 0n;
  return used > usdLimitMinor
    ? `ACCOUNT_CREDIT_POLICY_USD_LIMIT_EXCEEDED:used=${used}:limit=${usdLimitMinor}`
    : undefined;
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

  // Above a cap, repaying that debt must not buy room for another: A=101->100 with B=0->1000 is refused.
  const beforeEntries = Array.from(beforeRisk.entries()).sort(([leftId], [rightId]) => leftId - rightId);
  for (const [tokenId, beforeTokenRisk] of beforeEntries) {
    const hardCap = policy.tokenHardLimits?.[tokenId];
    if (hardCap !== undefined && beforeTokenRisk[debtorSide] > hardCap) {
      return `ACCOUNT_CREDIT_POLICY_TOKEN_CAP_EXCEEDED:token=${tokenId}:risk=${beforeTokenRisk[debtorSide]}:limit=${hardCap}`;
    }
  }

  const usdLimit = policy.usdCreditLimitMinor;
  if (usdLimit === null) return undefined;
  // Judge the debts before the frame too: above the limit, repaying one debt must not buy room for another.
  return usdLimitError(entityState, beforeRisk, debtorSide, usdLimit)
    ?? usdLimitError(entityState, afterRisk, debtorSide, usdLimit);
};
