import type { AccountConsensusContext } from '../../account/consensus/context';
import {
  requireArray,
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireExactBoundaryKeys,
  requireString,
} from '../../protocol/boundary-validation';
import { isUsdReferenceAsset } from '../../jurisdiction/machine/config/usd-reference-rate';
import type { UsdReferenceToken } from '../../protocol/config/jurisdiction-config';
import {
  creditorRiskTransitionError,
  isCapTokenKey,
  resolveAccountMaxRebalanceFeeBps,
} from './evaluate';
import { MAX_REBALANCE_FEE_BPS_LIMIT, type AccountCreditorPolicyRecord, type CreditState } from './types';

const UINT_TEXT_RE = /^(?:0|[1-9]\d*)$/;

/** The creditor policy inputs of one Entity, as they travel to its Account workers. */
export type WorkerCreditorPolicySnapshot = Readonly<{
  policies: Readonly<Record<string, AccountCreditorPolicyRecord>>;
  usdReferenceTokens?: readonly UsdReferenceToken[];
}>;

export const buildWorkerCreditorPolicySnapshot = (
  entityState: CreditState,
): WorkerCreditorPolicySnapshot | undefined => {
  const policies = entityState.accountCreditPolicies;
  if (!policies || Object.keys(policies).length === 0) return undefined;
  const usdReferenceTokens = entityState.config.jurisdiction?.usdReferenceTokens;
  return { policies, ...(usdReferenceTokens ? { usdReferenceTokens } : {}) };
};

/** One decoder for storage and workers. A record with an unknown field belongs to another format and is refused. */
export const decodeCreditorPolicyRecord = (raw: unknown, code: string): AccountCreditorPolicyRecord => {
  const row = requireBoundaryRecord(raw, code);
  requireExactBoundaryKeys(
    row,
    ['usdCreditLimitMinor', 'updatedAt'],
    ['tokenHardLimits', 'maxRebalanceFeeBps'],
    `${code}_FIELDS`,
  );
  const rawLimit = row['usdCreditLimitMinor'];
  if (rawLimit !== null && (typeof rawLimit !== 'string' || !UINT_TEXT_RE.test(rawLimit))) {
    throw new Error(`${code}_USD_LIMIT`);
  }
  let tokenHardLimits: Record<string, string> | undefined;
  if (row['tokenHardLimits'] !== undefined) {
    const rawCaps = requireBoundaryRecord(row['tokenHardLimits'], `${code}_TOKEN_CAPS`);
    tokenHardLimits = {};
    for (const [tokenKey, cap] of Object.entries(rawCaps)) {
      if (!isCapTokenKey(tokenKey) || typeof cap !== 'string' || !UINT_TEXT_RE.test(cap)) {
        throw new Error(`${code}_TOKEN_CAP:${tokenKey}`);
      }
      tokenHardLimits[tokenKey] = cap;
    }
  }
  const maxRebalanceFeeBps = row['maxRebalanceFeeBps'] === undefined
    ? undefined
    : requireBoundaryInteger(row['maxRebalanceFeeBps'], `${code}_REBALANCE_FEE_BPS`, 0);
  if (maxRebalanceFeeBps !== undefined && maxRebalanceFeeBps > MAX_REBALANCE_FEE_BPS_LIMIT) {
    throw new Error(`${code}_REBALANCE_FEE_BPS_RANGE:${maxRebalanceFeeBps}`);
  }
  return {
    usdCreditLimitMinor: rawLimit,
    ...(tokenHardLimits ? { tokenHardLimits } : {}),
    ...(maxRebalanceFeeBps !== undefined ? { maxRebalanceFeeBps } : {}),
    updatedAt: requireBoundaryInteger(row['updatedAt'], `${code}_UPDATED_AT`, 0),
  };
};

export const decodeWorkerCreditorPolicySnapshot = (
  raw: unknown,
  code: string,
): WorkerCreditorPolicySnapshot | undefined => {
  if (raw === undefined) return undefined;
  const input = requireBoundaryRecord(raw, code);
  requireExactBoundaryKeys(input, ['policies'], ['usdReferenceTokens'], `${code}_FIELDS`);
  const usdReferenceTokens = input['usdReferenceTokens'] === undefined
    ? undefined
    : requireArray(input['usdReferenceTokens'], `${code}_USD_TOKENS`).map((item, index) => {
        const row = requireBoundaryRecord(item, `${code}_USD_TOKEN_${index}`);
        const asset = requireString(row['asset'], `${code}_USD_TOKEN_${index}_ASSET`);
        if (!isUsdReferenceAsset(asset)) throw new Error(`${code}_USD_TOKEN_${index}_ASSET_INVALID`);
        return {
          asset,
          tokenId: requireBoundaryInteger(row['tokenId'], `${code}_USD_TOKEN_${index}_ID`, 1),
          address: requireString(row['address'], `${code}_USD_TOKEN_${index}_ADDRESS`),
        };
      });
  const policies: Record<string, AccountCreditorPolicyRecord> = {};
  for (const [counterpartyId, policy] of Object.entries(requireBoundaryRecord(input['policies'], `${code}_POLICIES`))) {
    policies[counterpartyId] = decodeCreditorPolicyRecord(policy, `${code}_POLICY_${counterpartyId}`);
  }
  if (Object.keys(policies).length === 0) throw new Error(`${code}_POLICIES_EMPTY`);
  return { policies, ...(usdReferenceTokens ? { usdReferenceTokens } : {}) };
};

/** What Account consensus asks the policy of its own Entity, on the Entity thread and in a worker. */
export const createCreditorPolicyHooks = (
  view: CreditState,
): Pick<AccountConsensusContext, 'validateLocalCreditorRisk' | 'resolveMaxRebalanceFeeBps'> => {
  const owner = view.entityId.toLowerCase();
  const policies = view.accountCreditPolicies;
  const hasPolicies = policies !== undefined && Object.keys(policies).length > 0;
  return {
    ...(hasPolicies
      ? {
          validateLocalCreditorRisk: (before, after) => {
            const left = before.state.leftEntity.toLowerCase();
            const right = before.state.rightEntity.toLowerCase();
            const counterpartyId = owner === left
              ? right
              : owner === right
                ? left
                : before.proofHeader.toEntity.toLowerCase();
            return creditorRiskTransitionError(view, counterpartyId, before, after);
          },
        }
      : {}),
    resolveMaxRebalanceFeeBps: counterpartyId =>
      resolveAccountMaxRebalanceFeeBps(view, counterpartyId),
  };
};
