import { deriveDelta, nonNegative } from '../utils';
import { accountLendingRisk, type LendingRisk } from '../validation/lending-risk';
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

const policyRejected = (code: string, detail: unknown) => rejectFailure(code, `${code}:${String(detail)}`);

export const normalizeAccountCreditPolicyRecord = (
  policy: AccountCreditorPolicy,
  updatedAt: number,
): AccountCreditorPolicyRecord => {
  const { usdCreditLimitMinor, maxRebalanceFeeBps, tokenHardLimits } = policy;
  if (usdCreditLimitMinor !== null && (typeof usdCreditLimitMinor !== 'bigint' || usdCreditLimitMinor < 0n)) {
    throw policyRejected('ACCOUNT_CREDIT_POLICY_USD_LIMIT_INVALID', usdCreditLimitMinor);
  }
  if (
    maxRebalanceFeeBps !== undefined &&
    (!Number.isSafeInteger(maxRebalanceFeeBps) ||
      maxRebalanceFeeBps < 0 ||
      maxRebalanceFeeBps > MAX_REBALANCE_FEE_BPS_LIMIT)
  ) {
    throw policyRejected('ACCOUNT_CREDIT_POLICY_REBALANCE_FEE_BPS_INVALID', maxRebalanceFeeBps);
  }
  if (!Number.isSafeInteger(updatedAt) || updatedAt < 0) {
    throw policyRejected('ACCOUNT_CREDIT_POLICY_UPDATED_AT_INVALID', updatedAt);
  }
  const caps = Object.entries(tokenHardLimits ?? {}).map(([tokenKey, limit]) => {
    if (!isCapTokenKey(tokenKey)) throw policyRejected('ACCOUNT_CREDIT_POLICY_TOKEN_ID_INVALID', tokenKey);
    if (typeof limit !== 'bigint' || limit < 0n) {
      throw policyRejected('ACCOUNT_CREDIT_POLICY_TOKEN_LIMIT_INVALID', `token=${tokenKey}`);
    }
    return [tokenKey, limit.toString()] as const;
  });
  return {
    usdCreditLimitMinor: usdCreditLimitMinor === null ? null : usdCreditLimitMinor.toString(),
    ...(caps.length > 0 ? { tokenHardLimits: Object.fromEntries(caps) } : {}),
    ...(maxRebalanceFeeBps !== undefined ? { maxRebalanceFeeBps } : {}),
    updatedAt,
  };
};

export const readAccountCreditorPolicy = (
  entityState: CreditState,
  counterpartyId: string,
): AccountCreditorPolicy | null => {
  const record = entityState.accountCreditPolicies?.[counterpartyId.toLowerCase()];
  if (!record) return null;
  const { usdCreditLimitMinor, maxRebalanceFeeBps, tokenHardLimits = {} } = record;
  const caps = Object.entries(tokenHardLimits).map(([tokenKey, limit]) => [tokenKey, BigInt(limit)] as const);
  return {
    usdCreditLimitMinor: usdCreditLimitMinor === null ? null : BigInt(usdCreditLimitMinor),
    ...(caps.length > 0 ? { tokenHardLimits: Object.fromEntries(caps) } : {}),
    ...(maxRebalanceFeeBps !== undefined ? { maxRebalanceFeeBps } : {}),
  };
};

export const resolveAccountMaxRebalanceFeeBps = (
  entityState: CreditState | undefined,
  counterpartyId: string,
): number => {
  if (!entityState) return DEFAULT_MAX_REBALANCE_FEE_BPS;
  return readAccountCreditorPolicy(entityState, counterpartyId)?.maxRebalanceFeeBps ?? DEFAULT_MAX_REBALANCE_FEE_BPS;
};

const usdAnchor = (entityState: CreditState, tokenId: number) =>
  entityTokenUsdAnchors(entityState.config.jurisdiction)(asTokenId(tokenId));

/**
 * Dollars behind a debt at the one committed rate of its token, rounded up.
 * Null: the token has no rate. Its own signed limit and cap bound it, and it takes no part in the dollar limit.
 */
const debtUsdMinor = (entityState: CreditState, tokenId: number, debtMinor: bigint): bigint | null => {
  const anchor = usdAnchor(entityState, tokenId);
  return anchor.kind === 'anchored' ? anchoredAmountToUsdMicros(anchor, debtMinor) : null;
};

/** The most units of a token that the dollar limit still lets in. Null: this token is not counted there. */
const usdLimitHeadroom = (
  entityState: CreditState,
  { tokenId, debtMinor, usdMinor }: Pick<AccountCreditorTokenUsage, 'tokenId' | 'debtMinor' | 'usdMinor'>,
  usdRemainingMinor: bigint | null,
): bigint | null => {
  const anchor = usdAnchor(entityState, tokenId);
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
    const signedHeadroom = min(derived?.inPeerCredit ?? 0n, nonNegative(peerCreditLimitMinor - debtMinor));
    return {
      tokenId,
      debtMinor,
      peerCreditLimitMinor,
      hardLimitMinor,
      usdMinor: debtUsdMinor(entityState, tokenId, debtMinor),
      riskFreeReceive: derived ? nonNegative(derived.inCapacity - derived.inPeerCredit) : 0n,
      signedHeadroom: hardLimitMinor === null
        ? signedHeadroom
        : min(signedHeadroom, nonNegative(hardLimitMinor - debtMinor)),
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
  const usdRemainingMinor = usdCreditLimitMinor === null ? null : nonNegative(usdCreditLimitMinor - usdUsedMinor);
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
  return delta ? deriveDelta(delta, creditorIsLeft).peerCreditLimit : 0n;
};

const tokenCapExceeded = (tokenId: number, amount: string, hardCap: bigint): string =>
  `ACCOUNT_CREDIT_POLICY_TOKEN_CAP_EXCEEDED:token=${tokenId}:${amount}:limit=${hardCap}`;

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
  const creditorIsLeft = owner === afterAccount.state.leftEntity.toLowerCase();
  if (!creditorIsLeft && owner !== afterAccount.state.rightEntity.toLowerCase()) {
    throw new Error(`CREDITOR_POLICY_OWNER_MISMATCH:${owner}`);
  }
  const debtorSide = creditorIsLeft ? 'right' : 'left';

  for (const [tokenKey, hardCap] of Object.entries(policy.tokenHardLimits ?? {})) {
    const tokenId = Number(tokenKey);
    const afterLimit = peerCreditLimitOf(afterAccount, tokenId, creditorIsLeft);
    if (afterLimit > hardCap && afterLimit > peerCreditLimitOf(beforeAccount, tokenId, creditorIsLeft)) {
      return tokenCapExceeded(tokenId, `limitRequested=${afterLimit}`, hardCap);
    }
  }

  const beforeRisk = accountLendingRisk(beforeAccount);
  const afterRisk = accountLendingRisk(afterAccount);
  /** The lowest token whose debt is above its cap, of the debts that `counts` selects. */
  const debtAboveCap = (risk: LendingRisk, counts: (tokenId: number, debt: bigint) => boolean): string | undefined => {
    for (const [tokenId, sides] of [...risk].sort(([left], [right]) => left - right)) {
      const debt = sides[debtorSide];
      const hardCap = policy.tokenHardLimits?.[tokenId];
      if (hardCap !== undefined && debt > hardCap && counts(tokenId, debt)) {
        return tokenCapExceeded(tokenId, `risk=${debt}`, hardCap);
      }
    }
    return undefined;
  };
  const grows = (tokenId: number, debt: bigint): boolean => debt > (beforeRisk.get(tokenId)?.[debtorSide] ?? 0n);
  if (![...afterRisk].some(([tokenId, sides]) => grows(tokenId, sides[debtorSide]))) return undefined;
  // Above a cap, repaying that debt must not buy room for another: A=101->100 with B=0->1000 is refused.
  const capError = debtAboveCap(afterRisk, grows) ?? debtAboveCap(beforeRisk, () => true);
  if (capError) return capError;

  const usdLimit = policy.usdCreditLimitMinor;
  if (usdLimit === null) return undefined;
  // Judge the debts before the frame too: above the limit, repaying one debt must not buy room for another.
  return usdLimitError(entityState, beforeRisk, debtorSide, usdLimit)
    ?? usdLimitError(entityState, afterRisk, debtorSide, usdLimit);
};
