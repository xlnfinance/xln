import {
  requantizeRemainingSwapAtPriceForDimensions,
} from '../../books/swap';
import type { AccountState } from '../../types/account';
import type { CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';
import type { EntityTx } from '../../types/entity-tx';
import type { RuntimeInput } from '../types';
import { rejectFailure, retryFailure } from '../../protocol/errors/failure-taxonomy';
import { normalizeEntityRef } from '../../support/boundary-guards';
import {
  planReceiveCapacity,
  readAccountCapacity,
  type AccountCapacitySource,
  type ReceiveCapacityPlan,
} from '../../account/capacity-plan';
import {
  buildCrossJurisdictionSwapIntent,
  buildDeterministicSwapOfferId,
} from '../../account/swap/swap-command-route';
import {
  requantizeSwapNetAuthorization,
  type SwapNetAuthorization,
} from '../../account/swap/swap-net-authorization';
import { deriveCanonicalCrossJurisdictionMarketForLegs } from '../../extensions/cross-j/market';
import {
  defaultAccountDisputeConfigForRoleEvidence,
  type AccountRoleEvidence,
} from '../../account/config/dispute-config';

type SwapSourceAccount = AccountCapacitySource & Pick<AccountState, 'disputeConfig'>;

type SwapCommandParty = Readonly<{
  entityId: string;
  signerId: string;
  hubEntityId: string;
  hubSignerId: string;
  jurisdiction: string;
  entityRoleEvidence: AccountRoleEvidence;
  hubRoleEvidence: AccountRoleEvidence;
  committedRoles: ReadonlyMap<string, boolean>;
  account: SwapSourceAccount | null;
}>;

export type SwapCommandPlanInput = Readonly<{
  mode: 'same' | 'cross';
  logicalTimestamp: number;
  logicalHeight: number;
  routeValue: string;
  giveTokenId: number;
  giveTokenDecimals: number;
  wantTokenId: number;
  wantTokenDecimals: number;
  giveAmount: bigint;
  priceTicks: bigint;
  maxFee: bigint;
  minNetReceive: bigint;
  source: SwapCommandParty;
  target?: SwapCommandParty;
  allowOpenTargetAccount?: boolean;
  expiresInMs?: number;
}>;

export type SwapCommandPreparedOrder = Readonly<{
  priceTicks: bigint;
  effectiveGive: bigint;
  effectiveWant: bigint;
  unspentGiveAmount: bigint;
}>;

type SwapCommandPlanBase = Readonly<{
  offerId: string;
  preparedOrder: SwapCommandPreparedOrder;
  sourceOutCapacity: bigint;
}>;

export type SameJurisdictionSwapCommandPlan = SwapCommandPlanBase & Readonly<{
  mode: 'same';
  runtimeInput: RuntimeInput;
  targetSetupInput: null;
  crossJurisdictionIntent: null;
}>;

export type CrossJurisdictionSwapCommandPlan = SwapCommandPlanBase & Readonly<{
  mode: 'cross';
  runtimeInput: null;
  targetSetupInput: RuntimeInput | null;
  crossJurisdictionIntent: CrossJurisdictionSwapRoute;
}>;

export type SwapCommandPlan =
  | SameJurisdictionSwapCommandPlan
  | CrossJurisdictionSwapCommandPlan;

const requirePositiveInteger = (value: number, code: string): number => {
  if (!Number.isSafeInteger(value) || value <= 0) throw rejectFailure(code, `${code}:${value}`);
  return value;
};

const requireParty = (party: SwapCommandParty, label: 'SOURCE' | 'TARGET'): SwapCommandParty => {
  const normalized = {
    ...party,
    entityId: normalizeEntityRef(party.entityId),
    signerId: normalizeEntityRef(party.signerId),
    hubEntityId: normalizeEntityRef(party.hubEntityId),
    hubSignerId: normalizeEntityRef(party.hubSignerId),
    jurisdiction: String(party.jurisdiction || '').trim().toLowerCase(),
  };
  if (
    !normalized.entityId ||
    !normalized.signerId ||
    !normalized.hubEntityId ||
    !normalized.hubSignerId ||
    !normalized.jurisdiction ||
    normalizeEntityRef(normalized.entityRoleEvidence?.entityId) !== normalized.entityId ||
    normalizeEntityRef(normalized.hubRoleEvidence?.entityId) !== normalized.hubEntityId ||
    normalized.hubRoleEvidence?.isHub !== true ||
    normalized.entityId === normalized.hubEntityId
  ) {
    throw rejectFailure(`SWAP_COMMAND_${label}_PARTY_INVALID`);
  }
  return normalized;
};

const prepareOrder = (input: SwapCommandPlanInput): SwapCommandPreparedOrder => {
  requirePositiveInteger(input.giveTokenId, 'SWAP_COMMAND_GIVE_TOKEN_INVALID');
  requirePositiveInteger(input.wantTokenId, 'SWAP_COMMAND_WANT_TOKEN_INVALID');
  if (input.giveAmount <= 0n) throw rejectFailure('SWAP_COMMAND_GIVE_AMOUNT_INVALID');
  if (input.priceTicks <= 0n) throw rejectFailure('SWAP_COMMAND_PRICE_TICKS_INVALID');
  const side: 0 | 1 | undefined = input.mode === 'cross' && input.target
    ? (deriveCanonicalCrossJurisdictionMarketForLegs(
        input.source.jurisdiction,
        input.giveTokenId,
        input.target.jurisdiction,
        input.wantTokenId,
      ).sourceIsBase
        ? 1
        : 0)
    : undefined;
  const prepared = requantizeRemainingSwapAtPriceForDimensions(
    input.giveTokenId,
    input.wantTokenId,
    input.giveAmount,
    input.priceTicks,
    {
      giveTokenDecimals: input.giveTokenDecimals,
      wantTokenDecimals: input.wantTokenDecimals,
      ...(side !== undefined ? { side } : {}),
    },
  );
  if (!prepared) throw rejectFailure('SWAP_COMMAND_ORDER_TOO_SMALL');
  return {
    priceTicks: input.priceTicks,
    effectiveGive: prepared.effectiveGive,
    effectiveWant: prepared.effectiveWant,
    unspentGiveAmount: prepared.releasedGiveDust,
  };
};

const requireSourceCapacity = (
  source: SwapCommandParty,
  account: SwapSourceAccount,
  tokenId: number,
  amount: bigint,
): bigint => {
  const capacity = readAccountCapacity({
    account,
    ownerEntityId: source.entityId,
    counterpartyEntityId: source.hubEntityId,
    tokenId,
  });
  if (!capacity.tokenActive || capacity.outCapacity < amount) {
    throw rejectFailure(
      'SWAP_COMMAND_SOURCE_CAPACITY_INSUFFICIENT',
      `SWAP_COMMAND_SOURCE_CAPACITY_INSUFFICIENT:required=${amount}:available=${capacity.outCapacity}`,
    );
  }
  return capacity.outCapacity;
};

const inboundPlan = (
  party: SwapCommandParty,
  tokenId: number,
  amount: bigint,
  allowOpenAccount: boolean,
): ReceiveCapacityPlan => {
  const plan = planReceiveCapacity({
    account: party.account,
    ownerEntityId: party.entityId,
    counterpartyEntityId: party.hubEntityId,
    tokenId,
    requiredInboundAmount: amount,
    collateralPercent: 0,
    creditBufferBps: 0,
    allowOpenAccount,
    ...(party.account
      ? {}
      : {
          newAccountDisputeConfig: defaultAccountDisputeConfigForRoleEvidence(
            party.entityRoleEvidence,
            party.hubRoleEvidence,
            party.committedRoles,
          ),
        }),
  });
  if (plan.status === 'credit-unavailable') {
    throw rejectFailure(
      'SWAP_COMMAND_INBOUND_CREDIT_LIMIT_EXCEEDED',
      `SWAP_COMMAND_INBOUND_CREDIT_LIMIT_EXCEEDED:required=${plan.requiredPeerCreditLimit}:maximum=${plan.maximumPeerCreditLimit}`,
    );
  }
  return plan;
};

const runtimeInputFor = (
  party: SwapCommandParty,
  entityTxs: readonly EntityTx[],
): RuntimeInput => ({
  runtimeTxs: [],
  entityInputs: [{
    entityId: party.entityId,
    signerId: party.signerId,
    entityTxs: [...entityTxs],
  }],
});

const buildCrossIntent = (
  input: SwapCommandPlanInput,
  source: SwapCommandParty,
  sourceAccount: SwapSourceAccount,
  target: SwapCommandParty,
  offerId: string,
  preparedOrder: SwapCommandPreparedOrder,
): CrossJurisdictionSwapRoute => {
  return buildCrossJurisdictionSwapIntent({
    offerId,
    logicalTimestamp: input.logicalTimestamp,
    expiresInMs: input.expiresInMs ?? 24 * 60 * 60 * 1_000,
    giveTokenId: input.giveTokenId,
    wantTokenId: input.wantTokenId,
    giveAmount: preparedOrder.effectiveGive,
    wantAmount: preparedOrder.effectiveWant,
    priceTicks: preparedOrder.priceTicks,
    source: {
      ...source,
      disputeConfig: { ...sourceAccount.disputeConfig },
    },
    target: {
      ...target,
      disputeConfig: target.account
        ? { ...target.account.disputeConfig }
        : defaultAccountDisputeConfigForRoleEvidence(
            target.entityRoleEvidence,
            target.hubRoleEvidence,
            target.committedRoles,
          ),
    },
  });
};

const resolveSameJurisdictionAuthorization = (
  input: SwapCommandPlanInput,
  preparedOrder: SwapCommandPreparedOrder,
): SwapNetAuthorization => {
  if (input.maxFee < 0n || input.minNetReceive <= 0n) {
    throw rejectFailure('SWAP_COMMAND_NET_AUTHORIZATION_INVALID');
  }
  const fitsEffective =
    input.maxFee < preparedOrder.effectiveWant &&
    input.minNetReceive <= preparedOrder.effectiveWant &&
    input.maxFee + input.minNetReceive <= preparedOrder.effectiveWant;
  if (fitsEffective) {
    return { maxFee: input.maxFee, minNetReceive: input.minNetReceive };
  }
  if (preparedOrder.unspentGiveAmount <= 0n) {
    throw rejectFailure('SWAP_COMMAND_NET_AUTHORIZATION_INVALID');
  }
  const unquantizedWantCeiling =
    (preparedOrder.effectiveWant * input.giveAmount + preparedOrder.effectiveGive - 1n)
    / preparedOrder.effectiveGive;
  if (
    input.maxFee >= unquantizedWantCeiling ||
    input.minNetReceive > unquantizedWantCeiling ||
    input.maxFee + input.minNetReceive > unquantizedWantCeiling
  ) {
    throw rejectFailure('SWAP_COMMAND_NET_AUTHORIZATION_INVALID');
  }
  const requantized = requantizeSwapNetAuthorization(
    {
      giveAmount: input.giveAmount,
      wantAmount: unquantizedWantCeiling,
      maxFee: input.maxFee,
      minNetReceive: input.minNetReceive,
    },
    preparedOrder.effectiveGive,
    preparedOrder.effectiveWant,
  );
  if (
    requantized.maxFee < 0n ||
    requantized.minNetReceive <= 0n ||
    requantized.maxFee >= preparedOrder.effectiveWant ||
    requantized.minNetReceive > preparedOrder.effectiveWant ||
    requantized.maxFee + requantized.minNetReceive > preparedOrder.effectiveWant
  ) {
    throw rejectFailure('SWAP_COMMAND_NET_AUTHORIZATION_INVALID');
  }
  return requantized;
};

const buildSameJurisdictionPlan = (
  input: SwapCommandPlanInput,
  source: SwapCommandParty,
  offerId: string,
  preparedOrder: SwapCommandPreparedOrder,
  sourceOutCapacity: bigint,
): SameJurisdictionSwapCommandPlan => {
  if (input.giveTokenId === input.wantTokenId) {
    throw rejectFailure('SWAP_COMMAND_SAME_J_TOKEN_PAIR_INVALID');
  }
  const netAuth = resolveSameJurisdictionAuthorization(input, preparedOrder);
  const capacityPlan = inboundPlan(source, input.wantTokenId, preparedOrder.effectiveWant, false);
  return {
    mode: 'same',
    offerId,
    preparedOrder,
    sourceOutCapacity,
    runtimeInput: runtimeInputFor(source, [
      ...capacityPlan.setupTxs,
      {
        type: 'placeSwapOffer',
        data: {
          offerId,
          counterpartyEntityId: source.hubEntityId,
          giveTokenId: input.giveTokenId,
          giveTokenDecimals: input.giveTokenDecimals,
          giveAmount: preparedOrder.effectiveGive,
          wantTokenId: input.wantTokenId,
          wantTokenDecimals: input.wantTokenDecimals,
          wantAmount: preparedOrder.effectiveWant,
          maxFee: netAuth.maxFee,
          minNetReceive: netAuth.minNetReceive,
          priceTicks: preparedOrder.priceTicks,
        },
      },
    ]),
    targetSetupInput: null,
    crossJurisdictionIntent: null,
  };
};

export const planSwapCommand = (input: SwapCommandPlanInput): SwapCommandPlan => {
  const source = requireParty(input.source, 'SOURCE');
  const preparedOrder = prepareOrder(input);
  if (!source.account) throw rejectFailure('SWAP_COMMAND_SOURCE_ACCOUNT_MISSING');
  const sourceOutCapacity = requireSourceCapacity(
    source,
    source.account,
    input.giveTokenId,
    preparedOrder.effectiveGive,
  );
  const offerId = buildDeterministicSwapOfferId({
    logicalTimestamp: input.logicalTimestamp,
    logicalHeight: input.logicalHeight,
    sourceEntityId: source.entityId,
    counterpartyEntityId: source.hubEntityId,
    sellToken: input.giveTokenId,
    buyToken: input.wantTokenId,
    sellAmount: preparedOrder.effectiveGive,
    buyAmount: preparedOrder.effectiveWant,
    priceTicks: preparedOrder.priceTicks,
    routeValue: input.routeValue,
  });

  if (input.mode === 'same') {
    return buildSameJurisdictionPlan(input, source, offerId, preparedOrder, sourceOutCapacity);
  }

  const target = input.target ? requireParty(input.target, 'TARGET') : null;
  if (!target) throw rejectFailure('SWAP_COMMAND_TARGET_REQUIRED');
  const unquantizedCrossWantCeiling = preparedOrder.unspentGiveAmount > 0n
    ? (preparedOrder.effectiveWant * input.giveAmount + preparedOrder.effectiveGive - 1n)
      / preparedOrder.effectiveGive
    : preparedOrder.effectiveWant;
  if (
    input.maxFee !== 0n ||
    input.minNetReceive < preparedOrder.effectiveWant ||
    input.minNetReceive > unquantizedCrossWantCeiling
  ) {
    throw rejectFailure('SWAP_COMMAND_CROSS_J_NET_AUTHORIZATION_INVALID');
  }
  if (source.jurisdiction === target.jurisdiction) {
    throw rejectFailure('SWAP_COMMAND_CROSS_J_REQUIRES_DISTINCT_JURISDICTIONS');
  }
  const targetCapacityPlan = inboundPlan(
    target,
    input.wantTokenId,
    preparedOrder.effectiveWant,
    input.allowOpenTargetAccount === true,
  );
  const crossJurisdictionIntent = buildCrossIntent(
    input,
    source,
    source.account,
    target,
    offerId,
    preparedOrder,
  );
  return {
    mode: 'cross',
    offerId,
    preparedOrder,
    sourceOutCapacity,
    runtimeInput: null,
    targetSetupInput: targetCapacityPlan.setupTxs.length > 0
      ? runtimeInputFor(target, targetCapacityPlan.setupTxs)
      : null,
    crossJurisdictionIntent,
  };
};

export const assertCrossJurisdictionSwapTargetReady = (
  route: CrossJurisdictionSwapRoute,
  targetAccount: AccountState | null,
): void => {
  const plan = planReceiveCapacity({
    account: targetAccount,
    ownerEntityId: route.target.counterpartyEntityId,
    counterpartyEntityId: route.target.entityId,
    tokenId: route.target.tokenId,
    requiredInboundAmount: route.target.amount,
    collateralPercent: 0,
    creditBufferBps: 0,
    allowOpenAccount: false,
  });
  if (plan.status !== 'ready') {
    throw retryFailure(
      'CROSS_J_TARGET_INBOUND_NOT_READY',
      `CROSS_J_TARGET_INBOUND_NOT_READY:${route.orderId}:required=${route.target.amount}:` +
        `current=${plan.currentInboundCapacity}`,
    );
  }
};
