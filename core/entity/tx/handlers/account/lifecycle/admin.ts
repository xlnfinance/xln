import { asTokenId } from '../../../../../protocol/units';
import { compareStableText } from '../../../../../protocol/serialization';
import type { AccountReplica, AccountTx } from '../../../../../types/account';
import type { EntityState } from '../../../../types';
import { createStructuredLogger, shortId } from '../../../../../support/logger';
import { normalizeRebalanceMatchingStrategy } from '../../../../../extensions/rebalance/policy';
import { addMessage } from '../../../../frame-events';
import { approveCoveredRequest } from '../../../../../books/lend/requests';
import { checkAutoRebalance } from '../../../../../account/tx/handlers/rebalance/request-collateral';
import {
  getDefaultRebalanceBaseFee,
  tokenlessHubRawOverrideFields,
} from '../../../../../account/config/defaults';
import type { AnchoredToken } from '../../../../../jurisdiction/machine/config/usd-reference-rate';
import { entityTokenUsdAnchors, type EntityTokenUsdAnchors } from '../../../../../jurisdiction/machine/jurisdiction-runtime';
import type { AccountTxTarget } from '..';
import { getEntityAccountForWrite } from '../../../../state/persistent-account-map';
import { applyEntityAccountEnvelopeUpdate } from '../../../../account-envelope-update';
import { refuse } from '../../../processing/failures';
import { rejectFailure } from '../../../../../protocol/errors/failure-taxonomy';
import { DEFAULT_TERM_NOTICE_SECONDS, validTermNoticeSeconds } from '../../../../../account/config/term-notice';
import {
  DEFAULT_MAX_REBALANCE_FEE_BPS,
  formatCreditorPolicyFingerprint,
  normalizeAccountCreditPolicyRecord,
  readAccountCreditorPolicy,
  resolveAccountMaxRebalanceFeeBps,
} from '../../../../../account/credit-policy';
import type { EntityTxHandler, EntityTxOf, EntityTxReducerResult } from '../../../apply';
import { queueAccountTx, wakeLocalProposer } from '../../../processing/results';

const log = createStructuredLogger('entity.tx.account-admin');

type RebalancePolicyTx = Extract<AccountTx, { type: 'rebalance_policy' }>;

const buildHubRebalancePolicyTx = (
  config: NonNullable<EntityState['hubRebalanceConfig']>,
  anchor: AnchoredToken,
): RebalancePolicyTx => ({
  type: 'rebalance_policy',
  data: {
    tokenId: anchor.tokenId,
    policyVersion: config.policyVersion,
    baseFee: getDefaultRebalanceBaseFee(anchor),
    liquidityFeeBps: config.rebalanceLiquidityFeeBps,
    gasFee: 0n,
    noticePeriodSeconds: config.termNoticePeriodSeconds ?? DEFAULT_TERM_NOTICE_SECONDS,
  },
});

/**
 * The hub's rebalance offer for each token, in the given order.
 * INVARIANT: a hub publishes a rebalance policy only for an anchored token. Its
 * base fee is a USD amount; for an unanchored token the hub offers no automatic
 * rebalance at all instead of a fee computed from another asset's rate.
 */
export const buildHubRebalancePolicyTxs = (
  config: NonNullable<EntityState['hubRebalanceConfig']>,
  tokenIds: readonly number[],
  anchorOf: EntityTokenUsdAnchors,
): RebalancePolicyTx[] =>
  tokenIds.flatMap(tokenId => {
    const anchor = anchorOf(asTokenId(tokenId));
    return anchor.kind === 'anchored' ? [buildHubRebalancePolicyTx(config, anchor)] : [];
  });

type HubRebalanceConfig = NonNullable<EntityState['hubRebalanceConfig']>;

const resolveHubPolicyVersion = (
  requestedRaw: number | undefined,
  previous: HubRebalanceConfig | undefined,
  feePolicyChanged: boolean,
): number => {
  if (
    requestedRaw !== undefined &&
    (!Number.isSafeInteger(requestedRaw) || Number(requestedRaw) <= 0)
  ) {
    throw refuse('HUB_REBALANCE_POLICY_VERSION_INVALID', String(requestedRaw));
  }
  const previousVersion = previous?.policyVersion ?? 0;
  if (requestedRaw !== undefined) {
    const requested = Number(requestedRaw);
    if (requested < previousVersion) {
      throw refuse('HUB_REBALANCE_POLICY_VERSION_STALE', `${requested}<${previousVersion}`);
    }
    if (requested === previousVersion && feePolicyChanged) {
      throw refuse('HUB_REBALANCE_POLICY_EQUIVOCATION', `version=${requested}`);
    }
    return requested;
  }
  if (previousVersion <= 0) return 1;
  return feePolicyChanged ? previousVersion + 1 : previousVersion;
};

// A negative fee, threshold, routing fee or timeout has no meaning, and the
// Entity document schema refuses one on every read, so committing it bricked
// the next restart. Every invalid field of the signer's tx is a typed reject
// before mutation instead. Parity: Rust apply_set_hub_config
// (entity-kernel local_control.rs).
const rejectNegativeHubAmount = (value: bigint | number | undefined, code: string): void => {
  if (value !== undefined && value < 0) throw rejectFailure(code, `${code}:${value}`);
};

const resolveSwapTakerFeeBps = (value: number | undefined): number => {
  if (value === undefined) return 0;
  if (!Number.isSafeInteger(value) || value < 0 || value >= 10_000) {
    throw refuse('HUB_CONFIG_SWAP_TAKER_FEE_BPS_INVALID', value);
  }
  return value;
};

export const buildHubConfig = (
  previous: HubRebalanceConfig | undefined,
  data: EntityTxOf<'setHubConfig'>['data'],
): { config: HubRebalanceConfig; feePolicyChanged: boolean } => {
  const tokenlessOverrides = tokenlessHubRawOverrideFields(data);
  if (tokenlessOverrides.length > 0) {
    throw refuse('HUB_REBALANCE_TOKENLESS_RAW_OVERRIDE_FORBIDDEN', tokenlessOverrides.join(','));
  }
  rejectNegativeHubAmount(data.baseFee, 'HUB_CONFIG_BASE_FEE_NEGATIVE');
  rejectNegativeHubAmount(data.minCollateralThreshold, 'HUB_CONFIG_MIN_COLLATERAL_THRESHOLD_NEGATIVE');
  rejectNegativeHubAmount(data.routingFeePPM, 'HUB_CONFIG_ROUTING_FEE_PPM_NEGATIVE');
  rejectNegativeHubAmount(data.rebalanceTimeoutMs, 'HUB_CONFIG_REBALANCE_TIMEOUT_MS_NEGATIVE');
  const swapTakerFeeBps = resolveSwapTakerFeeBps(data.swapTakerFeeBps);
  const termNoticePeriodSeconds = data.termNoticePeriodSeconds ?? previous?.termNoticePeriodSeconds ?? DEFAULT_TERM_NOTICE_SECONDS;
  if (!validTermNoticeSeconds(termNoticePeriodSeconds)) {
    throw refuse('HUB_TERM_NOTICE_INVALID', termNoticePeriodSeconds);
  }
  const liquidityFeeBps = data.rebalanceLiquidityFeeBps ?? 1n;
  if (liquidityFeeBps < 0n || liquidityFeeBps > 10_000n) {
    throw refuse('HUB_REBALANCE_LIQUIDITY_FEE_BPS_INVALID', liquidityFeeBps);
  }
  const feePolicyChanged =
    !previous ||
    previous.rebalanceLiquidityFeeBps !== liquidityFeeBps ||
    (previous.termNoticePeriodSeconds ?? DEFAULT_TERM_NOTICE_SECONDS) !== termNoticePeriodSeconds;
  const hubName = typeof data.hubName === 'string' && data.hubName.trim()
    ? data.hubName.trim()
    : previous?.hubName;
  return {
    feePolicyChanged,
    config: {
      ...(hubName ? { hubName } : {}),
      matchingStrategy: normalizeRebalanceMatchingStrategy(data.matchingStrategy ?? 'amount'),
      policyVersion: resolveHubPolicyVersion(data.policyVersion, previous, feePolicyChanged),
      routingFeePPM: data.routingFeePPM ?? 1,
      baseFee: data.baseFee ?? 0n,
      swapTakerFeeBps,
      termNoticePeriodSeconds,
      disputeAutoFinalizeMode: data.disputeAutoFinalizeMode ?? 'auto',
      minCollateralThreshold: data.minCollateralThreshold ?? 0n,
      rebalanceLiquidityFeeBps: liquidityFeeBps,
      rebalanceTimeoutMs: data.rebalanceTimeoutMs ?? 10 * 60 * 1000,
    },
  };
};

const buildHubPolicyTargets = (
  state: EntityState,
  config: HubRebalanceConfig,
): AccountTxTarget[] => {
  const anchorOf = entityTokenUsdAnchors(state.config.jurisdiction);
  return Array.from(state.accounts.entries())
    .sort(([left], [right]) => compareStableText(left, right))
    .flatMap(([accountId, account]) =>
      buildHubRebalancePolicyTxs(config, Array.from(account.state.deltas.keys()).sort((left, right) => left - right), anchorOf)
        .map(tx => ({ accountId, tx })),
    );
};

/** A hub sets its own rebalance offers and never asks a counterparty to rebalance. */
const autoRebalanceTargets = (
  state: EntityState,
  accountId: string,
  account: AccountReplica,
  maxFeeBps: number,
): AccountTxTarget[] => state.hubRebalanceConfig ? [] : checkAutoRebalance(
  account,
  state.entityId,
  accountId,
  Math.max(account.currentFrame.timestamp, state.timestamp),
  maxFeeBps,
).map(tx => ({ accountId, tx }));

const queueAccountTxs = (newState: EntityState, accountTxs: AccountTxTarget[]): EntityTxReducerResult => ({
  newState,
  outputs: accountTxs.length > 0 ? wakeLocalProposer(newState) : [],
  accountTxs,
});

export const handleExtendCreditEntityTx: EntityTxHandler<'extendCredit'> = (newState, { data }) => {
  const { counterpartyEntityId, tokenId, amount } = data;
  const account = newState.accounts.get(counterpartyEntityId);
  if (!account) {
    log.warn('extend_credit.missing_account', { entity: shortId(newState.entityId), counterparty: shortId(counterpartyEntityId) });
    return { newState, outputs: [] };
  }

  const delta = account.state.deltas.get(tokenId);
  const creditorIsLeft = account.state.leftEntity.toLowerCase() === newState.entityId.toLowerCase();
  const currentLimit = delta ? (creditorIsLeft ? delta.rightCreditLimit : delta.leftCreditLimit) : 0n;
  const hardCap = readAccountCreditorPolicy(newState, counterpartyEntityId)?.tokenHardLimits?.[tokenId];
  if (hardCap !== undefined && amount > hardCap && amount > currentLimit) {
    throw refuse('ACCOUNT_CREDIT_POLICY_TOKEN_CAP_EXCEEDED', `token=${tokenId}:limitRequested=${amount}:limit=${hardCap}`);
  }

  approveCoveredRequest(newState.lending, counterpartyEntityId, tokenId, 'credit', amount);
  addMessage(newState, `💳 Extended credit of ${amount} to ${counterpartyEntityId.slice(-4)}`);
  log.info('extend_credit.queued', {
    entity: shortId(newState.entityId),
    counterparty: shortId(counterpartyEntityId),
    tokenId,
    amount,
  });

  return queueAccountTx(newState, counterpartyEntityId, { type: 'set_credit_limit', data: { tokenId, amount } });
};

export const handleSetHubConfigEntityTx: EntityTxHandler<'setHubConfig'> = (newState, { data }) => {
  const { config, feePolicyChanged } = buildHubConfig(newState.hubRebalanceConfig, data);
  newState.hubRebalanceConfig = config;
  newState.profile = { ...newState.profile, isHub: true };

  addMessage(
    newState,
    `🏦 Hub config activated: ${config.matchingStrategy} strategy v${config.policyVersion}, ` +
    `${config.routingFeePPM}ppm routing fee, swapTakerFee=${config.swapTakerFeeBps}bps, ` +
    `rebalance(base=token-default, liqBps=${config.rebalanceLiquidityFeeBps}, gas=token-default, ` +
    'c2rWithdrawSoftLimit=token-default)',
  );
  log.info('hub_config.updated', {
    entity: shortId(newState.entityId),
    matchingStrategy: config.matchingStrategy,
    policyVersion: config.policyVersion,
    routingFeePPM: config.routingFeePPM,
    swapTakerFeeBps: config.swapTakerFeeBps,
    feePolicyChanged,
  });

  return queueAccountTxs(newState, buildHubPolicyTargets(newState, config));
};

export const handleSetAccountCreditPolicyEntityTx: EntityTxHandler<'setAccountCreditPolicy'> = (newState, { data }) => {
  const counterpartyId = String(data.counterpartyEntityId ?? '').trim().toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(counterpartyId) || counterpartyId === newState.entityId.toLowerCase()) {
    throw refuse('ACCOUNT_CREDIT_POLICY_COUNTERPARTY_INVALID', counterpartyId || 'missing');
  }
  if (!newState.accounts.has(counterpartyId)) {
    throw refuse('ACCOUNT_CREDIT_POLICY_ACCOUNT_MISSING', counterpartyId);
  }
  const {
    usdCreditLimitMinor,
    tokenHardLimits,
    maxRebalanceFeeBps,
    expectedPolicyFingerprint,
  } = data;
  if (
    expectedPolicyFingerprint !== undefined
    && expectedPolicyFingerprint !== formatCreditorPolicyFingerprint(newState.accountCreditPolicies?.[counterpartyId])
  ) {
    throw refuse('ACCOUNT_CREDIT_POLICY_STALE_REVISION', counterpartyId);
  }
  const record = normalizeAccountCreditPolicyRecord(
    {
      usdCreditLimitMinor,
      ...(tokenHardLimits !== undefined ? { tokenHardLimits } : {}),
      ...(maxRebalanceFeeBps !== undefined ? { maxRebalanceFeeBps } : {}),
    },
    newState.timestamp,
  );
  newState.accountCreditPolicies = {
    ...(newState.accountCreditPolicies ?? {}),
    [counterpartyId]: record,
  };
  addMessage(
    newState,
    `Credit policy updated for ${counterpartyId.slice(-4)}: usdLimit=${record.usdCreditLimitMinor ?? 'none'}`,
  );
  const account = getEntityAccountForWrite(newState.accounts, counterpartyId);
  const effectiveFeeBps = record.maxRebalanceFeeBps ?? DEFAULT_MAX_REBALANCE_FEE_BPS;
  return queueAccountTxs(newState, account && effectiveFeeBps > 0
    ? autoRebalanceTargets(newState, counterpartyId, account, effectiveFeeBps)
    : []);
};

export const handleSetRebalancePolicyEntityTx: EntityTxHandler<'setRebalancePolicy'> = (newState, { data }, env) => {
  const { counterpartyEntityId, tokenId, r2cRequestSoftLimit, hardLimit, maxAcceptableFee } = data;

  if (r2cRequestSoftLimit < 0n || hardLimit < r2cRequestSoftLimit || maxAcceptableFee < 0n) {
    throw refuse('REBALANCE_POLICY_INVALID', ` token=${tokenId}`);
  }
  if (!newState.accounts.has(counterpartyEntityId)) {
    log.warn('rebalance_policy.missing_account', { entity: shortId(newState.entityId), counterparty: shortId(counterpartyEntityId) });
    return { newState, outputs: [] };
  }

  const account = getEntityAccountForWrite(newState.accounts, counterpartyEntityId);
  if (!account) throw new Error(`REBALANCE_POLICY_ACCOUNT_MISSING:${counterpartyEntityId}`);
  applyEntityAccountEnvelopeUpdate(env, counterpartyEntityId, account, {
    type: 'setRebalancePolicy',
    tokenId,
    policy: { r2cRequestSoftLimit, hardLimit, maxAcceptableFee },
  });
  return queueAccountTxs(newState, autoRebalanceTargets(
    newState,
    counterpartyEntityId,
    account,
    resolveAccountMaxRebalanceFeeBps(newState, counterpartyEntityId),
  ));
};

export const handleRequestCollateralEntityTx: EntityTxHandler<'requestCollateral'> = (newState, { data }) => {
  const { counterpartyEntityId, tokenId, amount, feeTokenId, feeAmount, policyVersion } = data;

  if (!newState.accounts.has(counterpartyEntityId)) {
    log.warn('collateral_request.missing_account', { entity: shortId(newState.entityId), counterparty: shortId(counterpartyEntityId) });
    return { newState, outputs: [] };
  }

  return queueAccountTx(newState, counterpartyEntityId, {
    type: 'request_collateral',
    data: {
      tokenId,
      amount,
      ...(feeTokenId !== undefined ? { feeTokenId } : {}),
      feeAmount,
      policyVersion,
    },
  });
};
