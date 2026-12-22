import { toEntityId } from '../../../protocol/identity';
import { validTermNoticeSeconds } from '../../../account/config/term-notice';
import { validateSpreadDistribution } from '../../../books/swap';
import { isProfileEntityKind, isProfileEntitySector } from '../../../entity/profile';
import { compareStableText } from '../../../protocol/serialization';
import { assertAccountFrameHash } from '../../../account/consensus/frame/hash';
import { canonicalAccountDisputeConfig } from '../../../account/config/dispute-config';
import { validateAccountReplica } from '../../../account/validation/state-validation';
import { assertCanonicalSettlementWorkspace } from '../../../account/tx/handlers/settlement/transition';
import { assertSettlementWorkspacePhase } from '../../../account/tx/handlers/settlement/workspace-views';
import { validateEntityState } from '../../../entity/state/state-validation';
import { FINANCIAL, TOKENS } from '../../../config/constants';
import { normalizeAccountWatchSeed } from '../../../protocol/identity/account-watch-seed';
import { UINT256_MAX } from '../../../protocol/boundary/integer-ranges';
import { assertLendingCovenant } from '../../../protocol/dispute/lending-covenant';
import { HASHABLE_DELTA_FIELDS } from '../../../types/hash-coverage/account-nested';
import type { AccountFrame, AccountState } from '../../../types/account';
import type { StorageAccountDoc, StorageEntityCoreDoc } from '../types';

import { validateSettlementContinuationValue } from '../../../entity/account/account-metadata-validation';
import {
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireExactBoundaryKeys,
  requireStorageArray,
  requireStorageBigInt,
  requireStorageBoolean,
  requireStorageMap,
  requireStorageString,
} from './schema-primitives';

const ENTITY_REQUIRED = [
  'entityId',
  'height',
  'timestamp',
  'nonces',
  'proposals',
  'config',
  'reserves',
  'lastFinalizedJHeight',
  'profile',
  'paybook',
  'entityEncryptionPublicKey',
] as const;

const ENTITY_OPTIONAL = [
  'entityCommandNonces',
  'prevFrameHash',
  'leaderState',
  'externalWallet',
  'deferredAccountProposals',
  'settlementContinuations',
  'pendingSelfContinuations',
  'jHistoryFinality',
  'certifiedBoardState',
  'crontabState',
  'jBatchState',
  'entityRegistryActionState',
  'outDebtsByToken',
  'inDebtsByToken',
  'swapTradingPairs',
  'crossJurisdictionSwaps',
  'crossJurisdictionAuthorizations',
  'crossJurisdictionBookAdmissions',
  'hubRebalanceConfig',
  'orderbookHubProfile',
  'orderbookReferrals',
  'orderbookPairDimensions',
  'lending',
  'accountCreditPolicies',
  'orderQuotePlacedAt',
  'observedQuoteBooks',
] as const;

const HUB_REBALANCE_CONFIG_REQUIRED = [
  'matchingStrategy',
  'policyVersion',
  'routingFeePPM',
  'baseFee',
  'rebalanceLiquidityFeeBps',
] as const;
const HUB_REBALANCE_CONFIG_OPTIONAL = [
  'hubName',
  'swapTakerFeeBps',
  'termNoticePeriodSeconds',
  'disputeAutoFinalizeMode',
  'minCollateralThreshold',
  'c2rWithdrawSoftLimit',
  'rebalanceBaseFee',
  'rebalanceGasFee',
  'rebalanceTimeoutMs',
] as const;

const validateStorageHubRebalanceConfig = (value: unknown, code: string): void => {
  if (value === undefined) return;
  const config = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(config, HUB_REBALANCE_CONFIG_REQUIRED, HUB_REBALANCE_CONFIG_OPTIONAL, `${code}_FIELDS`);
  if (!['amount', 'time', 'fee'].includes(String(config['matchingStrategy']))) {
    throw new Error(`${code}_MATCHING_STRATEGY`);
  }
  requireBoundaryInteger(config['policyVersion'], `${code}_POLICY_VERSION`, 1);
  requireBoundaryInteger(config['routingFeePPM'], `${code}_ROUTING_FEE_PPM`);
  requireStorageBigInt(config['baseFee'], `${code}_BASE_FEE`);
  requireStorageBigInt(config['rebalanceLiquidityFeeBps'], `${code}_LIQUIDITY_FEE_BPS`, 0n, 10_000n);
  if (config['termNoticePeriodSeconds'] !== undefined && !validTermNoticeSeconds(
    requireBoundaryInteger(config['termNoticePeriodSeconds'], `${code}_TERM_NOTICE_SECONDS`, 1),
  )) throw new Error(`${code}_TERM_NOTICE_SECONDS_INVALID`);
  if (config['hubName'] !== undefined) requireStorageString(config['hubName'], `${code}_HUB_NAME`);
  if (config['swapTakerFeeBps'] !== undefined)
    requireBoundaryInteger(config['swapTakerFeeBps'], `${code}_SWAP_TAKER_FEE_BPS`);
  if (
    config['disputeAutoFinalizeMode'] !== undefined &&
    config['disputeAutoFinalizeMode'] !== 'auto' &&
    config['disputeAutoFinalizeMode'] !== 'ignore'
  ) {
    throw new Error(`${code}_DISPUTE_AUTO_FINALIZE_MODE`);
  }
  for (const field of ['minCollateralThreshold', 'c2rWithdrawSoftLimit', 'rebalanceBaseFee', 'rebalanceGasFee']) {
    if (config[field] !== undefined) requireStorageBigInt(config[field], `${code}_${field}`);
  }
  if (config['rebalanceTimeoutMs'] !== undefined)
    requireBoundaryInteger(config['rebalanceTimeoutMs'], `${code}_REBALANCE_TIMEOUT_MS`);
};

const validateStorageOrderbookHubProfile = (value: unknown, entityId: string, code: string): void => {
  if (value === undefined) return;
  const profile = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(
    profile,
    [
      'entityId',
      'name',
      'spreadDistribution',
      'referenceTokenId',
      'usdQuoteAuthorityEntityId',
      'minTradeSize',
      'supportedPairs',
    ],
    [],
    `${code}_FIELDS`,
  );
  if (requireStorageString(profile['entityId'], `${code}_ENTITY`) !== entityId) {
    throw new Error(`${code}_ENTITY_MISMATCH`);
  }
  requireStorageString(profile['name'], `${code}_NAME`);
  const authority = requireStorageString(profile['usdQuoteAuthorityEntityId'], `${code}_USD_AUTHORITY`).toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(authority)) throw new Error(`${code}_USD_AUTHORITY`);
  requireBoundaryInteger(profile['referenceTokenId'], `${code}_REFERENCE_TOKEN`, 1);
  requireStorageBigInt(profile['minTradeSize'], `${code}_MIN_TRADE`, 0n);
  requireStorageArray(profile['supportedPairs'], `${code}_SUPPORTED_PAIRS`).forEach((pair, index) =>
    requireStorageString(pair, `${code}_PAIR_${index}`),
  );
  const spread = requireBoundaryRecord(profile['spreadDistribution'], `${code}_SPREAD`);
  requireExactBoundaryKeys(
    spread,
    ['makerBps', 'takerBps', 'hubBps', 'makerReferrerBps', 'takerReferrerBps'],
    [],
    `${code}_SPREAD_FIELDS`,
  );
  const canonicalSpread = {
    makerBps: requireBoundaryInteger(spread['makerBps'], `${code}_MAKER_BPS`),
    takerBps: requireBoundaryInteger(spread['takerBps'], `${code}_TAKER_BPS`),
    hubBps: requireBoundaryInteger(spread['hubBps'], `${code}_HUB_BPS`),
    makerReferrerBps: requireBoundaryInteger(spread['makerReferrerBps'], `${code}_MAKER_REFERRER_BPS`),
    takerReferrerBps: requireBoundaryInteger(spread['takerReferrerBps'], `${code}_TAKER_REFERRER_BPS`),
  };
  if (!validateSpreadDistribution(canonicalSpread)) throw new Error(`${code}_SPREAD_TOTAL`);
};

const validateStorageOrderbookPairDimensions = (value: unknown, code: string): void => {
  const dimensions = requireStorageMap(value, code);
  for (const [pairIdValue, dimensionValue] of dimensions) {
    const pairId = requireStorageString(pairIdValue, `${code}_PAIR_ID`);
    const match = /^(0|[1-9]\d*)\/(0|[1-9]\d*)$/.exec(pairId);
    if (!match) throw new Error(`${code}_PAIR_ID`);
    const leftTokenId = requireBoundaryInteger(Number(match[1]), `${code}_LEFT_TOKEN`);
    const rightTokenId = requireBoundaryInteger(Number(match[2]), `${code}_RIGHT_TOKEN`);
    if (leftTokenId <= 0 || leftTokenId >= rightTokenId || rightTokenId > TOKENS.MAX_TOKEN_ID)
      throw new Error(`${code}_PAIR_ID`);
    const dimension = requireBoundaryRecord(dimensionValue, `${code}_DIMENSION`);
    requireExactBoundaryKeys(dimension, ['baseTokenDecimals', 'quoteTokenDecimals'], [], `${code}_DIMENSION_FIELDS`);
    for (const field of ['baseTokenDecimals', 'quoteTokenDecimals']) {
      if (requireBoundaryInteger(dimension[field], `${code}_${field}`) > 255) {
        throw new Error(`${code}_${field}`);
      }
    }
  }
};

const ACCOUNT_REPLICA_REQUIRED = [
  'state',
  'status',
  'mempool',
  'currentFrame',
  'currentHeight',
  'rollbackCount',
  'proofHeader',
  'pendingWithdrawals',
  'shadow',
] as const;

const ACCOUNT_REPLICA_OPTIONAL = [
  'pendingFrame',
  'pendingAccountInput',
  'lastOutboundAckFrame',
  'lastRollbackFrameHash',
  'currentFrameHanko',
  'counterpartyFrameHanko',
  'boardHankoRefreshMigration',
  'counterpartyBoardHankoRefresh',
  'currentDisputeProofHanko',
  'currentDisputeProofNonce',
  'currentDisputeProofBodyHash',
  'currentDisputeHash',
  'counterpartyDisputeProofHanko',
  'counterpartyDisputeProofNonce',
  'counterpartyDisputeProofBodyHash',
  'currentDisputeProofProposerIsLeft',
  'counterpartyDisputeProofProposerIsLeft',
  'counterpartyDisputeHash',
  'counterpartySettlementHanko',
  'disputePrepare',
  'activeDispute',
  'publicPinned',
] as const;
const ACCOUNT_STATE_REQUIRED = [
  'leftEntity',
  'rightEntity',
  'domain',
  'watchSeed',
  'deltas',
  'locks',
  'swapOffers',
  'leftPendingJClaims',
  'rightPendingJClaims',
  'lastFinalizedJHeight',
  'disputeConfig',
  'jNonce',
  'requestedRebalance',
  'requestedRebalanceFeeState',
] as const;

const ACCOUNT_STATE_OPTIONAL = [
  'pulls',
  'subcontracts',
  'lendingIntents',
  'settlementWorkspace',
  'rebalanceFeePolicies',
] as const;
// Storage owns only the encoding of a Delta row: exact hashed fields, bigint
// money words and the Map key binding. Money ranges are the live engine's,
// enforced once by validateDelta inside validateAccountReplica below.
const validateStorageDeltaEncoding = (key: unknown, value: unknown, code: string): void => {
  const delta = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(delta, HASHABLE_DELTA_FIELDS, [], `${code}_FIELDS`);
  for (const field of HASHABLE_DELTA_FIELDS) {
    if (field !== 'tokenId' && typeof delta[field] !== 'bigint') throw new Error(`${code}_${field}`);
  }
  if (requireBoundaryInteger(key, `${code}_KEY`) !== delta['tokenId']) throw new Error(`${code}_KEY_MISMATCH`);
};

const validateStorageAccountStateCore = (state: Record<string, unknown>, code: string): void => {
  normalizeAccountWatchSeed(state['watchSeed'], code);
  for (const [key, value] of requireStorageMap(state['deltas'], `${code}_DELTAS`)) {
    validateStorageDeltaEncoding(key, value, `${code}_DELTA`);
  }
  requireBoundaryInteger(state['jNonce'], `${code}_J_NONCE`);
  const dispute = requireBoundaryRecord(state['disputeConfig'], `${code}_DISPUTE`);
  requireExactBoundaryKeys(dispute, ['leftResponseSeconds', 'rightResponseSeconds'], [], `${code}_DISPUTE_FIELDS`);
  // Account clocks are signed uint32 seconds, not uint16 reveal ratios. A user
  // default is 86,400 seconds, so truncating this storage boundary to uint16
  // makes a healthy hub fail-stop on its first authoritative restart.
  canonicalAccountDisputeConfig({
    leftResponseSeconds: requireBoundaryInteger(dispute['leftResponseSeconds'], `${code}_leftResponseSeconds`),
    rightResponseSeconds: requireBoundaryInteger(dispute['rightResponseSeconds'], `${code}_rightResponseSeconds`),
  });
};

const validateStorageAccountStateMaps = (state: AccountState, code: string): void => {
  for (const offer of requireStorageMap(state.swapOffers, `${code}_OFFERS`).values()) {
    const row = requireBoundaryRecord(offer, `${code}_OFFER`);
    for (const field of ['giveTokenId', 'wantTokenId'])
      if (requireBoundaryInteger(row[field], `${code}_OFFER_TOKEN`) > TOKENS.MAX_TOKEN_ID)
        throw new Error(`${code}_OFFER_TOKEN`);
    for (const field of ['giveTokenDecimals', 'wantTokenDecimals']) {
      if (requireBoundaryInteger(row[field], `${code}_OFFER_DECIMALS`) > 255) {
        throw new Error(`${code}_OFFER_DECIMALS`);
      }
    }
    // Zero persisted offers are inert financial state and must not survive hydration.
    const giveAmount = requireStorageBigInt(
      row['giveAmount'],
      `${code}_OFFER_GIVE`,
      FINANCIAL.MIN_PAYMENT_AMOUNT,
      UINT256_MAX,
    );
    const wantAmount = requireStorageBigInt(
      row['wantAmount'],
      `${code}_OFFER_WANT`,
      FINANCIAL.MIN_PAYMENT_AMOUNT,
      UINT256_MAX,
    );
    requireStorageBigInt(row['maxFee'], `${code}_OFFER_MAX_FEE`, 0n, wantAmount);
    requireStorageBigInt(row['minNetReceive'], `${code}_OFFER_MIN_NET`, 0n, wantAmount);
    requireStorageBigInt(row['priceTicks'], `${code}_OFFER_PRICE_TICKS`, 1n);
    requireStorageBigInt(row['quantizedGive'], `${code}_OFFER_QUANTIZED_GIVE`, 1n, giveAmount);
    requireStorageBigInt(row['quantizedWant'], `${code}_OFFER_QUANTIZED_WANT`, 1n, wantAmount);
    requireStorageBoolean(row['makerIsLeft'], `${code}_OFFER_MAKER_SIDE`);
    requireBoundaryInteger(row['createdHeight'], `${code}_OFFER_CREATED_HEIGHT`);
    if (row['timeInForce'] !== undefined) {
      const timeInForce = requireBoundaryInteger(row['timeInForce'], `${code}_OFFER_TIME_IN_FORCE`);
      if (timeInForce > 2) throw new Error(`${code}_OFFER_TIME_IN_FORCE`);
    }
  }
  if (state.subcontracts !== undefined) {
    for (const subcontract of requireStorageMap(state.subcontracts, `${code}_SUBCONTRACTS`).values()) {
      const row = requireBoundaryRecord(subcontract, `${code}_SUBCONTRACT`);
      if ('kind' in row) {
        assertLendingCovenant(row);
        continue;
      }
      requireExactBoundaryKeys(row, ['transformerAddress', 'encodedBatch', 'allowances'],
        ['leftArgumentsHash', 'rightArgumentsHash'], `${code}_SUBCONTRACT`);
      const address = requireStorageString(row['transformerAddress'], `${code}_TRANSFORMER`);
      if (!/^0x[0-9a-f]{40}$/.test(address)) throw new Error(`${code}_TRANSFORMER`);
      for (const allowance of requireStorageArray(row['allowances'], `${code}_ALLOWANCES`))
        for (const side of ['leftAllowance', 'rightAllowance'])
          requireStorageBigInt(
            requireBoundaryRecord(allowance, `${code}_ALLOWANCE`)[side],
            `${code}_ALLOWANCE_${side}`,
            0n,
            UINT256_MAX,
          );
    }
  }
  if (state.settlementWorkspace !== undefined) {
    const workspace = requireBoundaryRecord(state.settlementWorkspace, `${code}_WORKSPACE`);
    requireBoundaryInteger(workspace['revision'], `${code}_WORKSPACE_REVISION`, 1);
    assertCanonicalSettlementWorkspace(state, state.settlementWorkspace);
    assertSettlementWorkspacePhase(state.settlementWorkspace, `${code}_WORKSPACE`);
  }
};
const validateStorageAccountReplicaCore = (doc: Record<string, unknown>, code: string): void => {
  const currentHeight = requireBoundaryInteger(doc['currentHeight'], `${code}_CURRENT_HEIGHT`);
  const frames = [doc['currentFrame'], doc['pendingFrame']].filter(
    (frame): frame is AccountFrame => frame !== undefined,
  );
  for (const frame of frames) {
    if (frame.height > 0) assertAccountFrameHash(frame, `${code}_FRAME_HASH`);
  }
  const [current] = frames;
  if (!current || current.height !== currentHeight) throw new Error(`${code}_FRAME_HEIGHT`);
  const expectedPendingPrevHash = currentHeight === 0 ? 'genesis' : current.stateHash;
  if (frames[1] && (frames[1].height !== currentHeight + 1 || frames[1].prevFrameHash !== expectedPendingPrevHash)) {
    throw new Error(`${code}_PENDING_FRAME_LINK`);
  }
  const header = requireBoundaryRecord(doc['proofHeader'], `${code}_PROOF_HEADER`);
  requireExactBoundaryKeys(header, ['fromEntity', 'toEntity', 'nextProofNonce'], [], `${code}_PROOF_HEADER_FIELDS`);
  requireBoundaryInteger(header['nextProofNonce'], `${code}_PROOF_NONCE`);
  if (doc['publicPinned'] !== undefined) {
    requireStorageBoolean(doc['publicPinned'], `${code}_PUBLIC_PINNED`);
  }
};

// profile-update commits entityKind and a canonical sector list (also fields of
// the Rust EntityProfile); storage accepts exactly what that admission accepts.
const validateStorageEntityProfile = (value: unknown, code: string): void => {
  const profile = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(
    profile,
    ['name', 'isHub', 'avatar', 'bio', 'website'],
    ['entityKind', 'sectors'],
    `${code}_FIELDS`,
  );
  for (const key of ['name', 'avatar', 'bio', 'website']) {
    if (typeof profile[key] !== 'string') throw new Error(`${code}_${key}`);
  }
  if (typeof profile['isHub'] !== 'boolean') throw new Error(`${code}_IS_HUB`);
  if (profile['entityKind'] !== undefined && !isProfileEntityKind(profile['entityKind'])) {
    throw new Error(`${code}_ENTITY_KIND`);
  }
  if (profile['sectors'] === undefined) return;
  const sectors = requireStorageArray(profile['sectors'], `${code}_SECTORS`);
  const canonical = sectors.length > 0 && sectors.length <= 4 && sectors.every((sector, index) =>
    isProfileEntitySector(sector) && (index === 0 || compareStableText(String(sectors[index - 1]), sector) < 0));
  if (!canonical) throw new Error(`${code}_SECTORS`);
};

export const validateStorageEntityCoreDocValue = (value: unknown): StorageEntityCoreDoc => {
  const code = 'STORAGE_ENTITY_DOC_INVALID';
  const doc = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(doc, ENTITY_REQUIRED, ENTITY_OPTIONAL, `${code}_FIELDS`);
  requireStorageString(doc['entityId'], `${code}_ENTITY_ID`);
  requireBoundaryInteger(doc['height'], `${code}_HEIGHT`);
  requireBoundaryInteger(doc['timestamp'], `${code}_TIMESTAMP`);
  requireStorageMap(doc['nonces'], `${code}_NONCES`);
  requireStorageMap(doc['proposals'], `${code}_PROPOSALS`);
  requireStorageMap(doc['reserves'], `${code}_RESERVES`);
  requireBoundaryInteger(doc['lastFinalizedJHeight'], `${code}_FINALIZED_J_HEIGHT`);
  validateStorageEntityProfile(doc['profile'], `${code}_PROFILE`);
  const paybook = requireBoundaryRecord(doc['paybook'], `${code}_PAYBOOK`);
  requireExactBoundaryKeys(paybook, ['entries', 'feesEarned'], [], `${code}_PAYBOOK_FIELDS`);
  requireStorageMap(paybook['entries'], `${code}_PAYBOOK_ENTRIES`);
  requireStorageBigInt(paybook['feesEarned'], `${code}_PAYBOOK_FEES`);
  validateStorageHubRebalanceConfig(doc['hubRebalanceConfig'], `${code}_HUB_REBALANCE_CONFIG`);
  validateStorageAccountCreditPolicies(doc['accountCreditPolicies'], `${code}_ACCOUNT_CREDIT_POLICIES`);
  validateStorageOrderQuotePlacedAt(doc['orderQuotePlacedAt'], `${code}_ORDER_QUOTE_PLACED_AT`);
  validateStorageObservedQuoteBooks(doc['observedQuoteBooks'], `${code}_OBSERVED_QUOTE_BOOKS`);
  validateStorageOrderbookHubProfile(
    doc['orderbookHubProfile'],
    String(doc['entityId']),
    `${code}_ORDERBOOK_HUB_PROFILE`,
  );
  if (doc['orderbookHubProfile'] !== undefined) {
    validateStorageOrderbookPairDimensions(doc['orderbookPairDimensions'], `${code}_ORDERBOOK_PAIR_DIMENSIONS`);
  } else if (doc['orderbookPairDimensions'] !== undefined) {
    throw new Error(`${code}_ORDERBOOK_PAIR_DIMENSIONS_WITHOUT_PROFILE`);
  }
  validateDeferredAccountProposals(doc['deferredAccountProposals'], code);
  validateSettlementContinuations(doc['settlementContinuations'], code, String(doc['entityId']));
  const {
    deferredAccountProposals: _splitAccountRefs,
    settlementContinuations: _splitSettlementContinuations,
    ...sharedCore
  } = doc;
  validateEntityState({ ...sharedCore, accounts: new Map() }, code);
  return doc as StorageEntityCoreDoc;
};

const validateStorageAccountCreditPolicies = (value: unknown, code: string): void => {
  if (value === undefined) return;
  const policies = requireBoundaryRecord(value, code);
  for (const [counterpartyId, rawPolicy] of Object.entries(policies)) {
    if (!/^0x[0-9a-f]{64}$/.test(counterpartyId)) throw new Error(`${code}_COUNTERPARTY_ID`);
    const policy = requireBoundaryRecord(rawPolicy, `${code}_ENTRY`);
    requireExactBoundaryKeys(
      policy,
      ['usdCreditLimitMinor', 'updatedAt'],
      ['tokenHardLimits', 'maxQuoteAgeMs', 'maxRebalanceFeeBps', 'observedQuotes'],
      `${code}_FIELDS`,
    );
    const usdLimit = policy['usdCreditLimitMinor'];
    if (usdLimit !== null && (typeof usdLimit !== 'string' || !/^(?:0|[1-9]\d*)$/.test(usdLimit))) {
      throw new Error(`${code}_USD_LIMIT`);
    }
    requireBoundaryInteger(policy['updatedAt'], `${code}_UPDATED_AT`);
    if (policy['maxQuoteAgeMs'] !== undefined) {
      const age = requireBoundaryInteger(policy['maxQuoteAgeMs'], `${code}_MAX_QUOTE_AGE_MS`);
      if (age <= 0) throw new Error(`${code}_MAX_QUOTE_AGE_MS`);
    }
    if (policy['maxRebalanceFeeBps'] !== undefined) {
      const bps = requireBoundaryInteger(policy['maxRebalanceFeeBps'], `${code}_MAX_REBALANCE_FEE_BPS`);
      if (bps < 0 || bps > 10_000) throw new Error(`${code}_MAX_REBALANCE_FEE_BPS`);
    }
    if (policy['tokenHardLimits'] !== undefined) {
      const caps = requireBoundaryRecord(policy['tokenHardLimits'], `${code}_TOKEN_HARD_LIMITS`);
      for (const [tokenKey, rawCap] of Object.entries(caps)) {
        if (!/^[1-9]\d*$/.test(tokenKey)) throw new Error(`${code}_TOKEN_ID`);
        if (typeof rawCap !== 'string' || !/^(?:0|[1-9]\d*)$/.test(rawCap)) {
          throw new Error(`${code}_TOKEN_CAP`);
        }
      }
    }
    validateStorageObservedQuoteBooks(policy['observedQuotes'], `${code}_OBSERVED_QUOTE_BOOKS`);
  }
};

const validateStorageOrderQuotePlacedAt = (value: unknown, code: string): void => {
  if (value === undefined) return;
  const pairs = requireBoundaryRecord(value, code);
  for (const [pairId, rawOrders] of Object.entries(pairs)) {
    requireStorageString(pairId, `${code}_PAIR_ID`);
    const orders = requireBoundaryRecord(rawOrders, `${code}_ORDERS`);
    for (const [orderId, timestamp] of Object.entries(orders)) {
      requireStorageString(orderId, `${code}_ORDER_ID`);
      const ts = requireBoundaryInteger(timestamp, `${code}_TIMESTAMP`);
      if (ts <= 0) throw new Error(`${code}_TIMESTAMP`);
    }
  }
};

const validateStorageObservedQuoteOrders = (value: unknown, code: string): void => {
  if (!Array.isArray(value) || value.length > 64) throw new Error(`${code}_LIST`);
  for (const rawOrder of value) {
    const order = requireBoundaryRecord(rawOrder, `${code}_ENTRY`);
    requireExactBoundaryKeys(order, ['orderId', 'ownerId', 'priceTicks', 'qtyLots', 'placedAt'], [], `${code}_FIELDS`);
    requireStorageString(order['orderId'], `${code}_ORDER_ID`);
    requireStorageString(order['ownerId'], `${code}_OWNER_ID`);
    for (const field of ['priceTicks', 'qtyLots'] as const) {
      const raw = order[field];
      if (typeof raw !== 'string' || !/^(?:0|[1-9]\d*)$/.test(raw) || BigInt(raw) <= 0n) {
        throw new Error(`${code}_${field.toUpperCase()}`);
      }
    }
    const ts = requireBoundaryInteger(order['placedAt'], `${code}_PLACED_AT`);
    if (ts <= 0) throw new Error(`${code}_PLACED_AT`);
  }
};

const validateStorageObservedQuoteBooks = (value: unknown, code: string): void => {
  if (value === undefined) return;
  const books = requireBoundaryRecord(value, code);
  for (const [pairId, rawBook] of Object.entries(books)) {
    requireStorageString(pairId, `${code}_PAIR_ID`);
    const book = requireBoundaryRecord(rawBook, `${code}_ENTRY`);
    requireExactBoundaryKeys(book, ['pairId', 'baseTokenDecimals', 'quoteTokenDecimals', 'bids', 'asks'], [], `${code}_FIELDS`);
    if (book['pairId'] !== pairId) throw new Error(`${code}_PAIR_ID_MISMATCH`);
    for (const field of ['baseTokenDecimals', 'quoteTokenDecimals'] as const) {
      const decimals = requireBoundaryInteger(book[field], `${code}_${field.toUpperCase()}`);
      if (decimals < 0 || decimals > 255) throw new Error(`${code}_${field.toUpperCase()}`);
    }
    validateStorageObservedQuoteOrders(book['bids'], `${code}_BIDS`);
    validateStorageObservedQuoteOrders(book['asks'], `${code}_ASKS`);
  }
};

const validateSettlementContinuations = (value: unknown, code: string, executor: string): void => {
  if (value === undefined) return;
  const continuations = requireStorageMap(value, `${code}_SETTLEMENT_CONTINUATIONS`);
  for (const [accountId, continuation] of continuations) {
    if (!/^0x[0-9a-f]{64}$/.test(String(accountId))) {
      throw new Error(`${code}_SETTLEMENT_CONTINUATION_ACCOUNT_ID`);
    }
    validateSettlementContinuationValue(continuation, `${code}_SETTLEMENT_CONTINUATION`, executor);
  }
};
const validateDeferredAccountProposals = (value: unknown, code: string): void => {
  if (value === undefined) return;
  const proposals = requireStorageMap(value, `${code}_DEFERRED_ACCOUNTS`);
  for (const [accountId, workspaceHash] of proposals) {
    if (!/^0x[0-9a-f]{64}$/.test(String(accountId))) throw new Error(`${code}_DEFERRED_ACCOUNT_ID`);
    if (!/^0x[0-9a-f]{64}$/.test(String(workspaceHash))) throw new Error(`${code}_DEFERRED_WORKSPACE_HASH`);
  }
};

export const validateStorageAccountDocValue = (value: unknown): StorageAccountDoc => {
  const code = 'STORAGE_ACCOUNT_DOC_INVALID';
  const doc = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(doc, ACCOUNT_REPLICA_REQUIRED, ACCOUNT_REPLICA_OPTIONAL, `${code}_FIELDS`);
  const state = requireBoundaryRecord(doc['state'], `${code}_STATE`);
  requireExactBoundaryKeys(state, ACCOUNT_STATE_REQUIRED, ACCOUNT_STATE_OPTIONAL, `${code}_STATE_FIELDS`);
  validateStorageAccountStateCore(state, `${code}_STATE`);
  validateStorageAccountReplicaCore(doc, code);
  const account = validateAccountReplica(doc, code);
  validateStorageAccountStateMaps(account.state, `${code}_STATE`);
  return account;
};

export const assertStorageEntityDocBinding = (
  doc: StorageEntityCoreDoc,
  expectedEntityId: string,
  scope: string,
): StorageEntityCoreDoc => {
  if (toEntityId(doc.entityId) !== toEntityId(expectedEntityId)) {
    throw new Error(`STORAGE_ENTITY_DOC_KEY_MISMATCH:scope=${scope}`);
  }
  return doc;
};
export const assertStorageAccountDocBinding = (
  doc: StorageAccountDoc,
  entityId: string,
  counterpartyId: string,
  scope: string,
): StorageAccountDoc => {
  const owner = toEntityId(entityId);
  const counterparty = toEntityId(counterpartyId);
  const endpoints = new Set([toEntityId(doc.state.leftEntity), toEntityId(doc.state.rightEntity)]);
  if (owner === counterparty || endpoints.size !== 2 || !endpoints.has(owner) || !endpoints.has(counterparty)) {
    throw new Error(`STORAGE_ACCOUNT_DOC_KEY_MISMATCH:scope=${scope}`);
  }
  // The storage key owns proof orientation; endpoint swaps cannot reinterpret one document.
  if (
    toEntityId(doc.proofHeader.fromEntity) !== owner ||
    toEntityId(doc.proofHeader.toEntity) !== counterparty
  )
    throw new Error(`STORAGE_ACCOUNT_DOC_OWNER_MISMATCH:scope=${scope}`);
  return doc;
};
