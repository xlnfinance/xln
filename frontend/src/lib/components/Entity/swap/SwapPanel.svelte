<script lang="ts">
import type { EntityReadView } from '#lib/components/Entity/core/entity-panel-types.ts';

import { tick } from 'svelte';
import { explainWalletError } from '#lib/utils/ui/walletError.ts';
import type { Tab } from '#lib/types/ui.ts';
import type { BookState, CrossJurisdictionSwapRoute, Profile, RuntimeReplica, SwapBookEntry } from '@xln/core/node/api/public/runtime-module';
import {
  deriveCanonicalCrossJurisdictionBookOwnerForLegs,
  deriveCanonicalCrossJurisdictionMarketForLegs,
  getJurisdictionStackId,
  getBestAsk,
  getBestBid,
} from '@xln/core/node/api/public/runtime-module';
import type { AccountRoleEvidence } from '@xln/core/account/config/dispute-config';
import { resolveConfiguredApiBase, submitActiveCrossJurisdictionIntent, submitEntityInputs, submitRuntimeInput, xlnFunctions, xlnInstance } from '../../../stores/xlnStore';
import { getRuntimeControllerAdapter, getRuntimeControllerConfig, runtimeControllerHandle } from '../../../stores/runtimeControllerStore';
import { loadEntityTokenCatalog, type VerifiedTokenMeta } from '../external-wallet-reader';
import { readRuntimeEntityProjectionFrame, readRuntimeSwapHistory } from '../../../stores/runtimeViewStore';
import { toasts } from '../../../stores/ui/toastStore';
import { errorLog } from '../../../stores/errorLogStore';
import { requireSignerIdForEntity } from '#lib/utils/identity/entityReplica.ts';
import { isMapLike, unwrapLiveRuntimeEnv } from '#lib/utils/runtime/liveRuntimeEnv.ts';
import { prewarmCounterpartyProfiles } from '#lib/utils/runtime/p2pPrefetch.ts';
import { requireTokenDecimals } from '../token-metadata';
import { buildEntityPanelView } from '../core/entity-panel-model';
import { formatEntityId } from '#lib/utils/format.ts';
import {
  assertPlannedCreditLimitWithinPreview,
  buildSwapPanelRuntimeView,
  buildCrossSwapSetupSteps,
  catalogTokenAmount,
  catalogTokenSymbol,
  crossOrderbookPairLabel,
  findCatalogTokenDecimals,
  findCatalogTokenSymbol,
  firstAvailableHubId,
  formatEntityNetworkLabel,
  normalizeJurisdictionDisplayName,
  orderbookLotsDisplayScale,
  parseCrossAssetKey,
  prepareSwapOrderFromSnapshot,
  resolveHubIdCandidate,
  resolveSwapCatalogApiBase,
  resolveSwapPanelDecimals,
  sameOrderbookPairLabel,
  tokenNetworkLabel,
  type CrossSwapSetupStep,
  type SwapPanelRuntimeView,
} from './swap-panel-helpers';
import { compareStableText, normalizeDecimalInput, normalizeDisplayPriceForInput, parseDecimalAmountToBigInt, toBigIntSafe } from '../swap-formatting';
import {
  AGGREGATED_ORDERBOOK_DEPTH,
  FILLED_DISPLAY_PPM_THRESHOLD,
  MAX_PRICE_DEVIATION_BPS,
  MIN_ORDER_NOTIONAL_USD,
  ORDERBOOK_PRICE_DECIMALS,
  ORDERBOOK_PRICE_SCALE,
  ORDERBOOK_SNAPSHOT_FRESH_MS,
  SELECTED_ORDERBOOK_DEPTH,
  computePriceDeviationBps,
  formatSwapTokenAmount,
  formatSwapTokenAmountForInput,
  parseSwapDisplayPriceTicks,
  type PreparedSwapOrderLike,
  type SwapFormValidationInput,
  validateSwapForm,
} from './swap-order-math';
import {
  buildRoutedRouteCandidates,
  estimateRoutedHopOutput,
  orderbookSnapshotCacheKey,
  orderbookSnapshotSignature,
  type OrderbookSnapshot,
  type RouteQuote,
  type RoutedSwapHop,
  type RoutedSwapRouteCandidate,
} from '../routed-swap-planner';
import {
  buildClosedOrderViews,
  observeSwapCompletion,
  hasCompleteSwapCompletion,
  type LiveSwapCompletion,
  buildOfferPriceImprovementByKey,
  buildTotalPriceImprovementSummary,
  closedOrderStatusLabel,
  closedOrderStatusTone,
  decodeSwapHistoryPage,
  extractStpBlockingOrderId,
  formatCloseComment,
  formatOrderTime,
  historyPageToOfferLifecycles,
  isDustOpenOffer,
  offerLifecycleKey,
  offerPriceTicks,
  offerSideLabel,
  remainingOfferUsd,
  type ClosedOrderStatus,
  type ClosedOrderView,
  type OfferLifecycle,
  type OfferLike,
  type SwapCompletionModal,
} from './swap-order-history';
import SwapOrderList from './SwapOrderList.svelte';
import SwapCompletionDialog from './SwapCompletionDialog.svelte';
import SwapOrderbookSection from './SwapOrderbookSection.svelte';
import SwapTicket from './SwapTicket.svelte';
import type { SwapOrderbookLevelClickDetail, SwapOrderbookPairOption } from '../swap-orderbook-view';
import './SwapPanel.css';
import {
  createSwapPanelCore,
  type BookSide,
  type ClickedOrderLevel,
  type CrossTargetOption,
  type SourceEntityOption,
  type SwapRouteOption,
  type PairOption,
} from '../swap-panel-core';
import { planSameJSwapCommand, resolveSameJSwapPartyRoles } from './commands/same-j-swap-command';
export let replica: EntityReadView | null;
export let tab: Tab;
export let env: RuntimeReplica | null = null;
export let isLive: boolean;
export let runtimeView: SwapPanelRuntimeView | null = null;
export let runtimeHeight = 0;
export let counterpartyId: string = '';
let orderbookScopeMode: 'aggregated' | 'selected' = 'selected';
let createOrderAccountId = '';
let selectedBookAccountId = '';
let activeOrderAccountId = '';
let showOrderbook = true;
const {
  readAccountCapacityForReplica,
  hasTokenInReplicaAccount,
  readInCapacityForReplica,
  defaultTradingPairOrientations,
  resolvePairOrientation,
  isLiquidToken,
  tokenIdsForJurisdiction,
  buildPairOptions,
  planInboundCapacityForReplica,
  computeOrderNotionalUsd,
  computeSwapPriceTicksSafe,
  requantizeAtLimitPrice,
} = createSwapPanelCore({
  getRuntime: () => activeXlnFunctions,
  getCurrentReplica: () => currentReplica,
  tokenSymbol,
  getTokenDecimals,
});
type SwapOfferLike = SwapBookEntry;
let selectedOrderLevel: ClickedOrderLevel | null = null;
let orderbookSnapshot: OrderbookSnapshot = {
  pairId: '1/2',
  hubIds: [],
  bids: [],
  asks: [],
  spread: null,
  spreadPercent: '-',
  sourceCount: 0,
  sourceStatus: 'syncing',
  updatedAt: 0,
};
const orderbookSnapshotCache = new Map<string, OrderbookSnapshot>();
const orderbookSnapshotCacheSignatures = new Map<string, string>();
const orderbookSnapshotCacheBumpedAt = new Map<string, number>();
let orderbookQuoteNonce = 0;
let orderbookPairId = '1/2';
let orderbookRefreshNonce = 0;
let amountEditedByUser = false;
let lastAutoAmountContextSignature = '';
let lastAutoAmountCapacity = -1n;
let submitError = '';
let pendingSwapFeedbackOfferId = '';
let pendingSwapFeedback: { entityId: string; lifecycle: LiveSwapCompletion } | null = null;
let swapCompletionModal: SwapCompletionModal | null = null;
let tradeSide: 'buy-base' | 'sell-base' = 'buy-base';
let hasAutoSuggestedInitialPrice = false;
let hasUserEditedPriceInput = false;
let selectedPair: PairOption | null = null;
let giveTokenId = '1';
let wantTokenId = '2';
let orderAmountInput = '';
let priceRatioInput = '';
let giveAmount: bigint = 0n;
let wantAmount: bigint = 0n;
let preparedOrder: PreparedSwapOrderLike | null = null;
let parsedOrderbookPair: { baseTokenId: number; quoteTokenId: number } | null = null;
let orderbookPairDisplayLabel = '';
let orderbookPairOptions: SwapOrderbookPairOption[] = [];
let orderbookPairSelectValue = '';
let lastOrderbookPairSelectValue = '';
let lastOrderbookPairSelectMode = '';
let lastOrderbookPairSelectRoute = '';
let lastOrderbookPairSelectCommit = '';
let orderMode: 'buy-base' | 'sell-base' | 'none' = 'none';
let limitPriceTicks: bigint | null = null;
let marketPriceTicks: bigint | null = null;
let orderListTab: 'open' | 'closed' = 'open';
let closedOrderStatusFilter: 'all' | ClosedOrderStatus = 'all';
let activeOffers: SwapOfferLike[] = [];
let routeFilteredOpenOffers: SwapOfferLike[] = [];
let openOrders: SwapOfferLike[] = [];
let crossOrders: CrossJurisdictionSwapRoute[] = [];
let offerLifecycles: OfferLifecycle[] = [];
let closedOfferLifecycles: OfferLifecycle[] = [];
let closedOrderViews: ClosedOrderView[] = [];
let filteredClosedOrderViews: ClosedOrderView[] = [];
let availableGiveCapacity = 0n;
let availableWantInCapacity = 0n;
let autoInboundCreditTarget: bigint | null = null;
let currentPeerCreditLimit = 0n;
let formattedAvailableGiveAmount = '0';
let formattedAvailableGive = '0';
let targetCapacityAmount = 0n;
let formattedTargetCapacityAmount = '0';
let targetCapacityLabel = '0';
let autoInboundCreditIncrease = 0n;
let canAutoPrepareInboundCapacity = false;
let swapRouteMode: 'same' | 'cross' = 'same';
let selectedRouteValue = 'same';
let liveSelectedRouteValue = 'same';
let committedRouteSelectionValue = 'same';
let routeSelectionCommitNonce = 0;
let routeSelectElement: HTMLSelectElement | null = null;
let lastRouteSelectNativeSyncKey = '';
let routeSelectNativeSyncVersion = 0;
let selectedCrossTargetValue = '';
let crossTargetOptions: CrossTargetOption[] = [];
let routeOptions: SwapRouteOption[] = [];
let visibleRouteOptions: SwapRouteOption[] = [];
let selectedRouteOption: SwapRouteOption | null = null;
let selectedRouteOptionOverride: SwapRouteOption | null = null;
let selectedCrossTarget: CrossTargetOption | null = null;
let selectedCrossTargetOverride: CrossTargetOption | null = null;
let routedRouteRecommendations: RoutedSwapRouteCandidate[] = [];
let showManualRouteRecommendation = false;
let lastPriceContextSignature = '';
let preservePriceOnNextContextChange = false;
let preserveAmountOnNextContextChange = false;
let selectedSourceEntityValue = '';
let routeDetailsOpen = false;
let crossTargetInCapacity = 0n;
let selectedCrossTargetReplica: EntityReadView | null = null;
let crossTargetHasAccount = false;
let needsCrossTargetAccountSetup = false;
let canAutoOpenCrossTargetAccount = false;
let needsCrossTargetCreditSetup = false;
let crossDesiredInboundAmount = 0n;
let crossAutoInboundCreditTarget: bigint | null = null;
let crossCurrentPeerCreditLimit = 0n;
let canAutoPrepareCrossInboundCapacity = false;
let crossSetupCreditLimitLabel = '';
let crossSetupCreditIncreaseLabel = '';
let crossSwapSetupSteps: CrossSwapSetupStep[] = [];
let placingSwapOffer = false;
let swapRuntimeView: SwapPanelRuntimeView = buildSwapPanelRuntimeView(null);
let detailedSourceReplica: EntityReadView | null = null;
let detailedTargetReplica: EntityReadView | null = null;
let swapHistoryItems: OfferLifecycle[] = [];
let swapHistoryNextCursor: string | null = null;
let swapHistoryLoading = false;
let cachedSourceReplica: EntityReadView | null = null;
const detailedReplicaByEntityId = new Map<
  string,
  { runtimeHeight: number; replica: EntityReadView }
>();
let sourceProjectionKey = '';
let sourceProjectionRequestId = 0;
let targetProjectionKey = '';
let targetProjectionRequestId = 0;
let orderAccountProjectionKey = '';
let orderAccountProjectionRequestId = 0;
let sourceTokenCatalog: VerifiedTokenMeta[] | null = null;
let sourceCatalogKey = '';
let sourceCatalogError = '';
let targetTokenCatalog: VerifiedTokenMeta[] | null = null;
let targetCatalogKey = '';
let targetCatalogError = '';
let catalogByJurisdiction = new Map<string, VerifiedTokenMeta[]>();
const pendingJurisdictionCatalogs = new Set<string>();
const failedJurisdictionCatalogUntil = new Map<string, number>();
function cacheJurisdictionCatalog(jurisdictionRef: string, tokens: VerifiedTokenMeta[]) {
  if (!jurisdictionRef) return;
  catalogByJurisdiction = new Map(catalogByJurisdiction).set(jurisdictionRef, tokens);
}
function loadSwapCatalog(targetEntityId: string, signerIdValue?: string | null): Promise<VerifiedTokenMeta[]> {
  return loadEntityTokenCatalog({ env: runtimeEnv, xln: $xlnInstance, entityId: targetEntityId, signerId: signerIdValue ?? null, apiBase: () => resolveSwapCatalogApiBase(getRuntimeControllerConfig(), resolveConfiguredApiBase) });
}
function syncSwapCatalog(isTarget: boolean, nextKey: string, entityIdValue: string, signerIdValue: string, jurisdictionRef: string) {
  if (isTarget) { targetCatalogKey = nextKey; targetTokenCatalog = null; targetCatalogError = ''; }
  else { sourceCatalogKey = nextKey; sourceTokenCatalog = null; sourceCatalogError = ''; }
  if (!nextKey) return;
  void loadSwapCatalog(entityIdValue, signerIdValue).then(
    (tokens) => {
      cacheJurisdictionCatalog(jurisdictionRef, tokens);
      if (isTarget && nextKey === targetCatalogKey) { targetTokenCatalog = tokens; targetCatalogError = ''; }
      else if (!isTarget && nextKey === sourceCatalogKey) { sourceTokenCatalog = tokens; sourceCatalogError = ''; }
    },
    (cause) => {
      const msg = cause instanceof Error ? cause.message : String(cause);
      if (isTarget && nextKey === targetCatalogKey) { targetTokenCatalog = null; targetCatalogError = msg; }
      else if (!isTarget && nextKey === sourceCatalogKey) { sourceTokenCatalog = null; sourceCatalogError = msg; }
    },
  );
}
$: activeXlnFunctions = $xlnFunctions;
$: activeFrame = env;
$: runtimeEnv = unwrapLiveRuntimeEnv(activeFrame);
$: swapRuntimeView = runtimeView ?? buildSwapPanelRuntimeView(activeFrame);
$: activeIsLive = isLive;
$: sourceEntityOptions = buildSourceEntityOptions(swapRuntimeView, tab.entityId);
$: if (!sourceEntityOptions.some((option) => option.value === selectedSourceEntityValue)) {
  const tabEntityId = String(tab.entityId || '')
    .trim()
    .toLowerCase();
  selectedSourceEntityValue = sourceEntityOptions.find((option) => option.value === tabEntityId)?.value || sourceEntityOptions[0]?.value || '';
}
$: selectedSourceEntity = sourceEntityOptions.find((option) => option.value === selectedSourceEntityValue) || null;
$: {
  const nextKey = `${runtimeHeight}:${selectedSourceEntityValue}`;
  if (nextKey !== sourceProjectionKey) {
    sourceProjectionKey = nextKey;
    detailedSourceReplica = null;
    if (activeIsLive && selectedSourceEntityValue) {
      void refreshDetailedSourceReplica(nextKey, selectedSourceEntityValue);
    }
  }
}
$: {
  const cached = detailedReplicaByEntityId.get(selectedSourceEntityValue);
  cachedSourceReplica = cached?.runtimeHeight === runtimeHeight ? cached.replica : null;
}
$: currentReplica =
  detailedSourceReplica?.entityId === selectedSourceEntityValue
    ? detailedSourceReplica
    : cachedSourceReplica || selectedSourceEntity?.replica || replica;
$: sourceEntityIdValue = String(currentReplica?.entityId || currentReplica?.state?.entityId || tab.entityId || '')
  .trim()
  .toLowerCase();
$: sourceSignerIdValue = String(currentReplica?.signerId || tab.signerId || '')
  .trim()
  .toLowerCase();
$: nextSourceCatalogKey = activeIsLive && sourceEntityIdValue && (!runtimeEnv || Boolean($xlnInstance)) ? `${sourceEntityIdValue}|${sourceSignerIdValue}|${runtimeEnv ? 'local' : 'remote'}` : '';
$: if (nextSourceCatalogKey !== sourceCatalogKey) syncSwapCatalog(false, nextSourceCatalogKey, sourceEntityIdValue, sourceSignerIdValue, getReplicaJurisdictionRef(currentReplica));
$: nextTargetCatalogKey = activeIsLive && swapRouteMode === 'cross' && selectedCrossTarget?.targetEntityId && (!runtimeEnv || Boolean($xlnInstance)) ? `${selectedCrossTarget.targetEntityId}|${selectedCrossTarget.targetSignerId}|${runtimeEnv ? 'local' : 'remote'}` : '';
$: if (nextTargetCatalogKey !== targetCatalogKey) syncSwapCatalog(true, nextTargetCatalogKey, selectedCrossTarget?.targetEntityId || '', selectedCrossTarget?.targetSignerId || '', selectedCrossTarget?.targetJurisdictionRef || '');

async function refreshDetailedSourceReplica(key: string, entityId: string): Promise<void> {
  const requestId = ++sourceProjectionRequestId;
  try {
    const projected = await readCommittedEntityReplica(entityId);
    if (requestId !== sourceProjectionRequestId || key !== sourceProjectionKey) return;
    detailedSourceReplica = projected;
  } catch (error) {
    if (requestId !== sourceProjectionRequestId || key !== sourceProjectionKey) return;
    detailedSourceReplica = null;
    submitError = `Source projection unavailable: ${toErrorMessage(error)}`;
    errorLog.log(submitError, 'Swap Panel', { entityId, error });
  }
}

async function readCommittedEntityReplica(entityId: string): Promise<EntityReadView> {
  const frame = await readRuntimeEntityProjectionFrame(entityId);
  const projected = buildEntityPanelView(null, entityId, '', '', frame).replica;
  if (!projected) throw new Error(`SWAP_SOURCE_PROJECTION_MISSING:${entityId}`);
  detailedReplicaByEntityId.set(entityId, {
    runtimeHeight: frame.height,
    replica: projected,
  });
  return projected;
}

async function refreshDetailedTargetReplica(key: string, entityId: string): Promise<void> {
  const requestId = ++targetProjectionRequestId;
  try {
    const projected = await readCommittedEntityReplica(entityId);
    if (requestId !== targetProjectionRequestId || key !== targetProjectionKey) return;
    detailedTargetReplica = projected;
  } catch (error) {
    if (requestId !== targetProjectionRequestId || key !== targetProjectionKey) return;
    detailedTargetReplica = null;
    submitError = `Target projection unavailable: ${toErrorMessage(error)}`;
    errorLog.log(submitError, 'Swap Panel', { entityId, error });
  }
}

async function refreshDetailedOrderAccount(
  key: string,
  entityId: string,
  accountId: string,
): Promise<void> {
  const requestId = ++orderAccountProjectionRequestId;
  swapHistoryLoading = true;
  try {
    const rawPage = await readRuntimeSwapHistory(entityId, accountId, null);
    const page = decodeSwapHistoryPage(rawPage);
    if (
      requestId !== orderAccountProjectionRequestId ||
      key !== orderAccountProjectionKey
    ) return;
    swapHistoryItems = historyPageToOfferLifecycles(page);
    swapHistoryNextCursor = page.nextCursor;
  } catch (error) {
    if (
      requestId !== orderAccountProjectionRequestId ||
      key !== orderAccountProjectionKey
    ) return;
    swapHistoryItems = [];
    swapHistoryNextCursor = null;
    submitError = `Account projection unavailable: ${toErrorMessage(error)}`;
    errorLog.log(submitError, 'Swap Panel', { entityId, accountId, error });
  } finally {
    if (requestId === orderAccountProjectionRequestId && key === orderAccountProjectionKey) swapHistoryLoading = false;
  }
}

function requestClosedSwapHistory(): void {
  const entityId = sourceEntityIdValue;
  const accountId = activeOrderAccountId;
  const key = orderAccountProjectionKey;
  if (!activeIsLive || !entityId || !accountId || !key || swapHistoryLoading) return;
  void refreshDetailedOrderAccount(key, entityId, accountId);
}

async function loadOlderSwapHistory(): Promise<void> {
  const cursor = swapHistoryNextCursor;
  const entityId = sourceEntityIdValue;
  const accountId = activeOrderAccountId;
  const key = orderAccountProjectionKey;
  if (!cursor || !entityId || !accountId || swapHistoryLoading) return;
  const requestId = ++orderAccountProjectionRequestId;
  swapHistoryLoading = true;
  try {
    const page = decodeSwapHistoryPage(await readRuntimeSwapHistory(entityId, accountId, cursor));
    if (requestId !== orderAccountProjectionRequestId || key !== orderAccountProjectionKey) return;
    if (page.entityId !== entityId || page.accountId !== accountId) {
      throw new Error(`SWAP_HISTORY_PAGE_ID_MISMATCH:${page.entityId}:${page.accountId}`);
    }
    const known = new Set(swapHistoryItems.map((item) => item.key));
    const next = historyPageToOfferLifecycles(page).filter((item) => !known.has(item.key));
    swapHistoryItems = [...swapHistoryItems, ...next];
    swapHistoryNextCursor = page.nextCursor;
  } catch (error) {
    submitError = `Swap history unavailable: ${toErrorMessage(error)}`;
    errorLog.log(submitError, 'Swap Panel', { entityId, accountId, error });
  } finally {
    if (requestId === orderAccountProjectionRequestId && key === orderAccountProjectionKey) swapHistoryLoading = false;
  }
}
$: accounts = currentReplica?.state?.accounts ? Array.from(currentReplica.state.accounts.keys()) : [];
$: baseAccountIds = accounts.map((id) => String(id)).sort();
$: accountIds = (() => {
  const selected = String(counterpartyId || '');
  if (!selected || !baseAccountIds.includes(selected)) return baseAccountIds;
  return [selected, ...baseAccountIds.filter((id) => id !== selected)];
})();
function isHubAccount(accountIdValue: string): boolean {
  const normalized = String(accountIdValue || '')
    .trim()
    .toLowerCase();
  if (!normalized) return false;
  return swapRuntimeView.isHubEntity(normalized);
}
$: hubAccountIds = accountIds.filter((id) => isHubAccount(id)).slice(0, 10);
$: defaultHubAccountId = firstAvailableHubId(hubAccountIds, [counterpartyId], isHubAccount);
$: if (!resolveHubIdCandidate(selectedBookAccountId, hubAccountIds, isHubAccount) && defaultHubAccountId) {
  selectedBookAccountId = defaultHubAccountId;
}
$: if (!resolveHubIdCandidate(createOrderAccountId, hubAccountIds, isHubAccount) && defaultHubAccountId) {
  createOrderAccountId = defaultHubAccountId;
}
$: if (orderbookScopeMode === 'selected' && selectedBookAccountId) {
  createOrderAccountId = selectedBookAccountId;
}
$: activeOrderAccountId =
  orderbookScopeMode === 'aggregated'
    ? resolveHubIdCandidate(createOrderAccountId, hubAccountIds, isHubAccount) || defaultHubAccountId
    : resolveHubIdCandidate(selectedBookAccountId, hubAccountIds, isHubAccount) ||
      resolveHubIdCandidate(createOrderAccountId, hubAccountIds, isHubAccount) ||
      defaultHubAccountId;
$: {
  const nextKey = `${sourceEntityIdValue}:${activeOrderAccountId}`;
  if (nextKey !== orderAccountProjectionKey) {
    orderAccountProjectionRequestId += 1;
    orderAccountProjectionKey = nextKey;
    swapHistoryItems = [];
    swapHistoryNextCursor = null;
    swapHistoryLoading = false;
    orderListTab = 'open';
  }
}
$: activeBookHubId = (() => {
  const sourceHubId = String(
    activeOrderAccountId || selectedRouteOption?.sourceHubEntityId || defaultHubAccountId || selectedBookAccountId || createOrderAccountId || '',
  )
    .trim()
    .toLowerCase();
  if (swapRouteMode !== 'cross' || !selectedCrossTarget || !sourceHubId) return sourceHubId;
  const sourceJurisdictionRef = getReplicaJurisdictionRef(currentReplica);
  if (!sourceJurisdictionRef || !selectedCrossTarget.targetJurisdictionRef) return sourceHubId;
  return deriveCanonicalCrossJurisdictionBookOwnerForLegs(
    sourceJurisdictionRef,
    sourceHubId,
    selectedCrossTarget.targetJurisdictionRef,
    selectedCrossTarget.targetHubEntityId,
  );
})();
$: orderbookHubIds =
  swapRouteMode === 'cross'
    ? activeBookHubId
      ? [activeBookHubId]
      : []
    : orderbookScopeMode === 'aggregated'
      ? hubAccountIds
      : selectedBookAccountId
        ? [selectedBookAccountId]
        : [];
$: visibleOrderbookHubIds = swapRouteMode !== 'cross' && orderbookScopeMode === 'aggregated' ? orderbookHubIds : [];
$: activeOrderbookRelayUrl = activeBookHubId ? orderbookRelayUrlForHub(activeBookHubId) : '';
$: orderbookDepth = orderbookScopeMode === 'aggregated' ? AGGREGATED_ORDERBOOK_DEPTH : SELECTED_ORDERBOOK_DEPTH;
function resolveCounterpartyId(input: string): string {
  const normalized = String(input || '')
    .trim()
    .toLowerCase();
  if (!normalized) return '';
  const match = accountIds.find((id) => String(id || '').toLowerCase() === normalized);
  return match || String(input || '').trim();
}
function accountLabel(accountIdValue: string): string {
  const normalized = String(accountIdValue || '')
    .trim()
    .toLowerCase();
  const resolved = swapRuntimeView.entityNames.get(normalized) || '';
  return resolved || formatEntityId(accountIdValue);
}
function toErrorMessage(error: unknown, defaultMessage = 'Unknown error'): string {
  return explainWalletError(error instanceof Error && error.message ? error.message : defaultMessage);
}
function logSwapDiagnostic(message: string, error: unknown, details: Record<string, unknown> = {}): void {
  errorLog.log(message, 'Swap Panel', {
    entityId: sourceEntityIdValue,
    signerId: sourceSignerIdValue,
    accountId: activeOrderAccountId,
    counterpartyId,
    routeMode: swapRouteMode,
    giveTokenId,
    wantTokenId,
    ...details,
    error,
  });
}
function jurisdictionLabelForAssetKey(assetKey: string): string {
  const parsed = parseCrossAssetKey(assetKey);
  if (!parsed) return sourceJurisdictionLabel;
  const sourceRef = String(getReplicaJurisdictionRef(currentReplica) || '')
    .trim()
    .toLowerCase();
  const targetRef = String(selectedCrossTarget?.targetJurisdictionRef || '')
    .trim()
    .toLowerCase();
  const ref = parsed.jurisdictionRef.toLowerCase();
  if (sourceRef && ref === sourceRef) return sourceJurisdictionLabel;
  if (targetRef && ref === targetRef) return targetJurisdictionLabel;
  return normalizeJurisdictionDisplayName(parsed.jurisdictionRef);
}
function hubJurisdictionLabel(entityIdValue: string): string {
  const profileJurisdiction = getProfileJurisdictionName(getHubProfile(entityIdValue));
  return profileJurisdiction || sourceJurisdictionLabel;
}
$: selectedHubOptions = hubAccountIds.map((id) => ({ value: id, label: accountLabel(id) }));
$: crossTargetOptions = buildCrossTargetOptions(swapRuntimeView, sourceEntityIdValue, currentReplica);
$: routeOptions = buildRouteOptions(sourceEntityIdValue, currentReplica, activeOrderAccountId, crossTargetOptions);
$: visibleRouteOptions =
  selectedRouteOptionOverride &&
  routeMatchesCurrentSource(selectedRouteOptionOverride) &&
  !routeOptions.some((option) => option.value === selectedRouteOptionOverride?.value)
    ? [...routeOptions, selectedRouteOptionOverride]
    : routeOptions;
$: liveSelectedRouteValue = selectedRouteValue || committedRouteSelectionValue || 'same';
$: {
  const selectedRouteIsVisible = visibleRouteOptions.some((option) => option.value === liveSelectedRouteValue);
  const syncKey = `${liveSelectedRouteValue}|${routeSelectionCommitNonce}|${visibleRouteOptions.map((option) => option.value).join('|')}`;
  if (routeSelectElement && selectedRouteIsVisible && syncKey !== lastRouteSelectNativeSyncKey) {
    lastRouteSelectNativeSyncKey = syncKey;
    const expectedValue = liveSelectedRouteValue;
    routeSelectElement.value = expectedValue;
    const syncVersion = ++routeSelectNativeSyncVersion;
    void tick().then(() => {
      if (syncVersion !== routeSelectNativeSyncVersion || !routeSelectElement) return;
      const stillVisible = Array.from(routeSelectElement.options).some((option) => option.value === expectedValue);
      if (stillVisible && routeSelectElement.value !== expectedValue) {
        routeSelectElement.value = expectedValue;
      }
    });
  }
}
$: selectedRouteOption =
  visibleRouteOptions.find((option) => option.value === liveSelectedRouteValue) ||
  (selectedRouteOptionOverride?.value === liveSelectedRouteValue && routeMatchesCurrentSource(selectedRouteOptionOverride)
    ? selectedRouteOptionOverride
    : null) ||
  visibleRouteOptions[0] ||
  null;
$: swapRouteMode = selectedRouteOption?.mode === 'cross' ? 'cross' : 'same';
$: selectedCrossTargetValue = swapRouteMode === 'cross' && selectedRouteOption ? selectedRouteOption.value : '';
$: selectedCrossTarget =
  crossTargetOptions.find((option) => option.value === selectedCrossTargetValue) ||
  (selectedCrossTargetOverride?.value === selectedCrossTargetValue ? selectedCrossTargetOverride : null) ||
  null;
$: {
  const targetEntityId = String(selectedCrossTarget?.targetEntityId || '')
    .trim()
    .toLowerCase();
  const nextKey = `${runtimeHeight}:${targetEntityId}`;
  if (nextKey !== targetProjectionKey) {
    targetProjectionKey = nextKey;
    detailedTargetReplica = null;
    if (activeIsLive && targetEntityId) {
      void refreshDetailedTargetReplica(nextKey, targetEntityId);
    }
  }
}
$: routedRouteRecommendations = (
  sourceTokenCatalog,
  targetTokenCatalog,
  buildPanelRoutedRouteCandidates(
    swapRouteMode,
    selectedCrossTarget,
    activeOrderAccountId,
    currentReplica,
    sourceJurisdictionLabel,
    giveToken,
    wantToken,
    giveAmount,
    orderbookQuoteNonce,
  )
)
  .filter((candidate) => candidate.hops.length > 1 && candidate.id !== 'direct-cross')
  .slice(0, 3);
$: showManualRouteRecommendation =
  swapRouteMode === 'cross' &&
  routedRouteRecommendations.length > 0 &&
  String(orderbookSnapshot?.pairId || '').trim() === String(orderbookPairId || '').trim() &&
  (orderbookSnapshot.sourceStatus === 'no-market' || orderbookSnapshot.sourceStatus === 'empty' || orderbookSnapshot.sourceStatus === 'error');
$: sourceJurisdictionLabel = getReplicaJurisdictionName(currentReplica) || 'Current';
$: targetJurisdictionLabel = swapRouteMode === 'cross' && selectedCrossTarget ? selectedCrossTarget.targetJurisdiction : sourceJurisdictionLabel;
$: sourceRouteEntityLabel = `${accountLabel(sourceEntityIdValue)} -> ${accountLabel(String(activeOrderAccountId || ''))}`;
$: targetRouteEntityLabel =
  swapRouteMode === 'cross' && selectedCrossTarget
    ? `${accountLabel(selectedCrossTarget.targetHubEntityId)} -> ${accountLabel(selectedCrossTarget.targetEntityId)}`
    : `${accountLabel(String(activeOrderAccountId || ''))} -> ${accountLabel(sourceEntityIdValue)}`;
$: selectedRouteUnavailableReason = selectedRouteOption?.disabledReason || '';
$: routeVenueLabel = activeOrderAccountId ? accountLabel(activeOrderAccountId) : 'Select venue';
$: selectedRouteLabel = selectedRouteOption?.label || '';
$: routePathSourceLabel = sourceJurisdictionLabel || selectedRouteOption?.sourceJurisdiction || 'Current';
$: routePathTargetLabel =
  swapRouteMode === 'cross'
    ? targetJurisdictionLabel || selectedRouteOption?.targetJurisdiction || selectedCrossTarget?.targetJurisdiction || 'Target'
    : routePathSourceLabel;
$: routePathLabel = swapRouteMode === 'cross' ? `${routePathSourceLabel} -> ${routePathTargetLabel}` : routePathSourceLabel;
$: routeVenueDisplayLabel = activeOrderAccountId
  ? formatEntityNetworkLabel(routeVenueLabel, hubJurisdictionLabel(activeOrderAccountId) || sourceJurisdictionLabel)
  : routeVenueLabel || accountLabel(selectedRouteOption?.sourceHubEntityId || '') || 'Select venue';
$: routeSummaryLabel = swapRouteMode === 'cross' ? 'Direct route' : 'Same account';
$: routeSummaryAssetsLabel =
  swapRouteMode === 'cross'
    ? `${tokenNetworkLabel(giveToken, sourceJurisdictionLabel, liveTokenSymbol)} -> ${tokenNetworkLabel(wantToken, targetJurisdictionLabel, liveTargetTokenSymbol)}`
    : `${giveTokenSymbol} -> ${wantTokenSymbol}`;
$: selectedCrossTargetReplica =
  selectedCrossTarget
    ? detailedTargetReplica?.entityId === selectedCrossTarget.targetEntityId
      ? detailedTargetReplica
      : findReplicaByEntityId(selectedCrossTarget.targetEntityId)
    : null;
$: crossTargetHasAccount = Boolean(
  swapRouteMode === 'cross' &&
  selectedCrossTarget &&
  selectedCrossTarget.targetHubEntityId &&
  hasReplicaAccount(selectedCrossTargetReplica, selectedCrossTarget.targetHubEntityId),
);
$: targetAccountReady = swapRouteMode !== 'cross' || crossTargetHasAccount;
$: needsCrossTargetAccountSetup = Boolean(swapRouteMode === 'cross' && selectedCrossTarget && !crossTargetHasAccount);
$: canAutoOpenCrossTargetAccount = Boolean(
  needsCrossTargetAccountSetup && selectedCrossTarget?.targetHubEntityId && activeIsLive,
);
$: orderbookSourceLabels = Object.fromEntries(orderbookHubIds.map((id) => [id, accountLabel(id)]));
$: orderbookSourceAvatars = Object.fromEntries(
  orderbookHubIds.map((id) => [id, activeXlnFunctions?.isReady ? activeXlnFunctions.generateEntityAvatar?.(id) || '' : '']),
);
type CrossMarketView = {
  venueId: string;
  sourceIsBase: boolean;
  sourceKey: string;
  targetKey: string;
  baseKey: string;
  quoteKey: string;
};
function getReplicaJurisdictionName(candidate: EntityReadView | null | undefined): string {
  const state = candidate?.state as { config?: { jurisdiction?: { name?: unknown } } } | undefined;
  const byConfig = String(state?.config?.jurisdiction?.name || '').trim();
  if (byConfig) return normalizeJurisdictionDisplayName(byConfig);
  const byPosition = String(candidate?.position?.jurisdiction || '').trim();
  if (byPosition) return normalizeJurisdictionDisplayName(byPosition);
  return '';
}
function getReplicaJurisdictionRef(candidate: EntityReadView | null | undefined): string {
  const state = candidate?.state as
    | {
        config?: { jurisdiction?: { chainId?: unknown; depositoryAddress?: unknown; name?: unknown } };
      }
    | undefined;
  const stackId = getJurisdictionStackId(state?.config?.jurisdiction);
  if (stackId) return stackId;
  return '';
}
function buildSourceEntityOptions(
  view: SwapPanelRuntimeView = swapRuntimeView,
  currentEntityId = String(tab.entityId || '')
    .trim()
    .toLowerCase(),
): SourceEntityOption[] {
  const options = view.localReplicas
    .map((candidate) => {
      const entityId = String(candidate.entityId || candidate.state?.entityId || '')
        .trim()
        .toLowerCase();
      const signerId = String(candidate.signerId || '')
        .trim()
        .toLowerCase();
      const jurisdiction = getReplicaJurisdictionName(candidate);
      if (!entityId || !signerId || !jurisdiction) return null;
      const name = accountLabel(entityId);
      return {
        value: entityId,
        label: formatEntityNetworkLabel(name, jurisdiction),
        name,
        entityId,
        signerId,
        jurisdiction,
        replica: candidate,
      } satisfies SourceEntityOption;
    })
    .filter((option): option is SourceEntityOption => option !== null);
  return options.sort((a, b) => {
    const current = String(currentEntityId || '')
      .trim()
      .toLowerCase();
    if (a.entityId === current && b.entityId !== current) return -1;
    if (b.entityId === current && a.entityId !== current) return 1;
    return compareStableText(a.label, b.label);
  });
}
function getProfileJurisdictionName(profile: Profile | undefined | null): string {
  return normalizeJurisdictionDisplayName(profile?.metadata?.jurisdiction?.name);
}
function getHubProfile(entityIdValue: string): Profile | null {
  return swapRuntimeView.getHubProfile(entityIdValue);
}
function requireSwapPartyRoles(
  candidate: EntityReadView | null | undefined,
  hubEntityId: string,
  label: 'SOURCE' | 'TARGET',
): {
  entityRoleEvidence: AccountRoleEvidence;
  hubRoleEvidence: AccountRoleEvidence;
  committedRoles: ReadonlyMap<string, boolean>;
} {
  const entityId = String(candidate?.entityId || candidate?.state?.entityId || '').trim().toLowerCase();
  const normalizedHubEntityId = String(hubEntityId || '').trim().toLowerCase();
  return {
    ...resolveSameJSwapPartyRoles({
      sourceEntityId: entityId,
      hubEntityId: normalizedHubEntityId,
      hubProfile: getHubProfile(normalizedHubEntityId),
      committedRoles: swapRuntimeView.committedRoles,
      label,
    }),
    committedRoles: swapRuntimeView.committedRoles,
  };
}
function orderbookRelayUrlForHub(entityIdValue: string): string {
  const profile = getHubProfile(entityIdValue);
  const relays = Array.isArray(profile?.relays) ? profile.relays : [];
  return String(relays.find((value) => String(value || '').trim()) || '').trim();
}
function hubRouteCompatible(sourceHubEntityId: string, targetHubEntityId: string): boolean {
  const sourceHub = getHubProfile(sourceHubEntityId);
  const targetHub = getHubProfile(targetHubEntityId);
  if (!sourceHub || !targetHub) return false;
  const sourceRuntime = String(sourceHub.runtimeId || '')
    .trim()
    .toLowerCase();
  const targetRuntime = String(targetHub.runtimeId || '')
    .trim()
    .toLowerCase();
  return Boolean(sourceRuntime && sourceRuntime === targetRuntime);
}
function findHubProfileForJurisdiction(jurisdictionName: string): Profile | null {
  const normalized = String(jurisdictionName || '')
    .trim()
    .toLowerCase();
  if (!normalized) return null;
  const profiles = swapRuntimeView.profiles
    .filter((profile) => profile?.metadata?.isHub === true)
    .filter((profile) => getProfileJurisdictionName(profile).toLowerCase() === normalized);
  return profiles.sort((a, b) => compareStableText(String(a.name || a.entityId), String(b.name || b.entityId)))[0] || null;
}
function findHubProfilesForJurisdiction(jurisdictionName: string): Profile[] {
  const normalized = String(jurisdictionName || '')
    .trim()
    .toLowerCase();
  if (!normalized) return [];
  return swapRuntimeView.profiles
    .filter((profile) => profile?.metadata?.isHub === true)
    .filter((profile) => getProfileJurisdictionName(profile).toLowerCase() === normalized)
    .sort((a, b) => compareStableText(String(a.name || a.entityId), String(b.name || b.entityId)));
}
function buildCrossTargetOptions(
  view: SwapPanelRuntimeView = swapRuntimeView,
  sourceEntityId = sourceEntityIdValue,
  sourceReplica: EntityReadView | null | undefined = currentReplica,
): CrossTargetOption[] {
  const sourceJurisdiction = getReplicaJurisdictionName(sourceReplica);
  const sourceJurisdictionRef = getReplicaJurisdictionRef(sourceReplica);
  if (!sourceEntityId || !sourceJurisdiction || !sourceJurisdictionRef) return [];
  const options: CrossTargetOption[] = [];
  for (const candidate of view.localReplicas) {
    const targetEntityId = String(candidate.entityId || candidate.state?.entityId || '')
      .trim()
      .toLowerCase();
    if (!targetEntityId || targetEntityId === sourceEntityId) continue;
    const targetIsHub = candidate.state?.profile?.isHub;
    // Account response clocks are signed state. A partial replica without its
    // committed role cannot be offered as a cross-j recipient.
    if (typeof targetIsHub !== 'boolean') continue;
    const targetJurisdiction = getReplicaJurisdictionName(candidate);
    const targetJurisdictionRef = getReplicaJurisdictionRef(candidate);
    if (!targetJurisdiction || !targetJurisdictionRef || targetJurisdictionRef === sourceJurisdictionRef) continue;
    const targetSignerId = String(candidate.signerId || '').trim();
    if (!targetSignerId) continue;
    const accountHubIds = Array.from(candidate.state?.accounts?.keys?.() || [])
      .map((id) => String(id || '').trim())
      .filter((id) => id && isHubAccount(id))
      .sort(compareStableText);
    const defaultHub = findHubProfileForJurisdiction(targetJurisdiction)?.entityId || '';
    const targetHubIds = Array.from(
      new Set(
        [
          ...accountHubIds,
          ...findHubProfilesForJurisdiction(targetJurisdiction)
            .map((profile) => String(profile.entityId || '').trim())
            .filter(Boolean),
          ...(defaultHub ? [defaultHub] : []),
        ]
          .map((id) => id.toLowerCase())
          .filter(Boolean),
      ),
    ).sort(compareStableText);
    for (const targetHubEntityId of targetHubIds) {
      const account = candidate.state.accounts.get(targetHubEntityId);
      if (account && (account.status !== 'active' || account.activeDispute)) continue;
      const targetHubProfile = getHubProfile(targetHubEntityId);
      if (targetHubProfile?.metadata?.isHub !== true) continue;
      const hasTargetAccount = accountHubIds.some((id) => id.toLowerCase() === targetHubEntityId.toLowerCase());
      options.push({
        value: `${targetEntityId}:${targetHubEntityId}`,
        label: `${targetJurisdiction} · ${accountLabel(targetHubEntityId)}${hasTargetAccount ? '' : ' · setup required'}`,
        targetEntityId,
        targetSignerId,
        targetHubEntityId,
        targetIsHub,
        targetHubIsHub: true,
        targetJurisdiction,
        targetJurisdictionRef,
        hasTargetAccount,
      });
    }
  }
  return options.sort((a, b) => compareStableText(a.label, b.label));
}
function buildRouteOptions(
  sourceEntityId = sourceEntityIdValue,
  sourceReplica: EntityReadView | null | undefined = currentReplica,
  selectedHubEntityId = activeOrderAccountId,
  targets: CrossTargetOption[] = crossTargetOptions,
): SwapRouteOption[] {
  const sourceJurisdiction = getReplicaJurisdictionName(sourceReplica) || 'Current';
  const sourceJurisdictionRef = getReplicaJurisdictionRef(sourceReplica) || sourceJurisdiction;
  const sourceHubEntityId = String(selectedHubEntityId || '')
    .trim()
    .toLowerCase();
  const options: SwapRouteOption[] = [
    {
      value: 'same',
      label: 'Same account',
      mode: 'same',
      sourceJurisdiction,
      targetJurisdiction: sourceJurisdiction,
      sourceEntityId,
      sourceHubEntityId,
      targetEntityId: sourceEntityId,
      targetHubEntityId: sourceHubEntityId,
      sourceJurisdictionRef,
      targetJurisdictionRef: sourceJurisdictionRef,
      targetLabel: accountLabel(sourceEntityId),
    },
  ];
  const groupedTargets = new Map<string, CrossTargetOption[]>();
  for (const target of targets) {
    const key = `${target.targetJurisdictionRef}:${target.targetEntityId}`;
    groupedTargets.set(key, [...(groupedTargets.get(key) || []), target]);
  }
  for (const group of groupedTargets.values()) {
    const sortedGroup = [...group].sort((a, b) => {
      const aCompatible = sourceHubEntityId && hubRouteCompatible(sourceHubEntityId, a.targetHubEntityId);
      const bCompatible = sourceHubEntityId && hubRouteCompatible(sourceHubEntityId, b.targetHubEntityId);
      if (aCompatible !== bCompatible) return aCompatible ? -1 : 1;
      if (a.hasTargetAccount !== b.hasTargetAccount) return a.hasTargetAccount ? -1 : 1;
      return compareStableText(accountLabel(a.targetHubEntityId), accountLabel(b.targetHubEntityId));
    });
    const target = sortedGroup[0];
    if (!target) continue;
    // User chooses the recipient entity, not the internal target hub leg. The
    // matching sibling hub is selected here from the active source hub.
    const compatible = Boolean(sourceHubEntityId && hubRouteCompatible(sourceHubEntityId, target.targetHubEntityId));
    const recipientLabel = formatEntityNetworkLabel(accountLabel(target.targetEntityId), target.targetJurisdiction);
    const disabledReason = compatible ? '' : `Try another hub: ${accountLabel(sourceHubEntityId)} has no sibling on ${target.targetJurisdiction}.`;
    options.push({
      value: target.value,
      label: recipientLabel,
      mode: 'cross',
      sourceJurisdiction,
      targetJurisdiction: target.targetJurisdiction,
      sourceJurisdictionRef,
      targetJurisdictionRef: target.targetJurisdictionRef,
      sourceEntityId,
      sourceHubEntityId,
      targetEntityId: target.targetEntityId,
      targetHubEntityId: target.targetHubEntityId,
      targetLabel: target.label,
      disabledReason,
    });
  }
  return options;
}
function routeMatchesCurrentSource(route: SwapRouteOption | null | undefined): boolean {
  if (!route) return false;
  const currentSourceEntityId = String(sourceEntityIdValue || '')
    .trim()
    .toLowerCase();
  const routeSourceEntityId = String(route.sourceEntityId || '')
    .trim()
    .toLowerCase();
  if (currentSourceEntityId && routeSourceEntityId && currentSourceEntityId !== routeSourceEntityId) return false;
  const currentSourceRef = String(getReplicaJurisdictionRef(currentReplica) || '')
    .trim()
    .toLowerCase();
  const routeSourceRef = String(route.sourceJurisdictionRef || '')
    .trim()
    .toLowerCase();
  if (currentSourceRef && routeSourceRef && currentSourceRef !== routeSourceRef) return false;
  if (route.mode === 'cross') {
    const routeTargetEntityId = String(route.targetEntityId || '')
      .trim()
      .toLowerCase();
    const routeTargetRef = String(route.targetJurisdictionRef || '')
      .trim()
      .toLowerCase();
    if (currentSourceEntityId && routeTargetEntityId && currentSourceEntityId === routeTargetEntityId) return false;
    if (currentSourceRef && routeTargetRef && currentSourceRef === routeTargetRef) return false;
  }
  return true;
}
function buildCommittedRouteSelectionFromDom(
  node: HTMLSelectElement | null,
  value: string,
): {
  route: SwapRouteOption;
  target: CrossTargetOption | null;
} | null {
  const cleanValue = String(value || '').trim();
  if (!cleanValue) return null;
  const existingRoute = visibleRouteOptions.find((option) => option.value === cleanValue);
  const existingTarget = crossTargetOptions.find((option) => option.value === cleanValue) || null;
  if (existingRoute) {
    return { route: existingRoute, target: existingTarget };
  }
  if (cleanValue === 'same') return visibleRouteOptions[0] ? { route: visibleRouteOptions[0], target: null } : null;
  const [targetEntityIdRaw, targetHubEntityIdRaw] = cleanValue.split(':');
  const targetEntityId = String(targetEntityIdRaw || '')
    .trim()
    .toLowerCase();
  const targetHubEntityId = String(targetHubEntityIdRaw || '')
    .trim()
    .toLowerCase();
  if (!targetEntityId || !targetHubEntityId) return null;
  const targetReplica = findReplicaByEntityId(targetEntityId);
  const sourceHubEntityId = String(activeOrderAccountId || selectedBookAccountId || createOrderAccountId || '')
    .trim()
    .toLowerCase();
  const sourceJurisdiction = String(sourceJurisdictionLabel || getReplicaJurisdictionName(currentReplica) || '').trim() || 'Current';
  const sourceJurisdictionRef = String(getReplicaJurisdictionRef(currentReplica) || sourceJurisdiction).trim() || sourceJurisdiction;
  const targetJurisdiction = String(existingTarget?.targetJurisdiction || getReplicaJurisdictionName(targetReplica) || '').trim() || 'Target';
  const targetJurisdictionRef =
    String(existingTarget?.targetJurisdictionRef || getReplicaJurisdictionRef(targetReplica) || targetJurisdiction).trim() || targetJurisdiction;
  const label = String(
    Array.from(node?.options || []).find((option) => option.value === cleanValue)?.textContent ||
      existingTarget?.label ||
      formatEntityNetworkLabel(accountLabel(targetEntityId), targetJurisdiction),
  ).trim();
  const hasTargetAccount = existingTarget?.hasTargetAccount ?? hasReplicaAccount(targetReplica, targetHubEntityId);
  const targetIsHub = targetReplica?.state?.profile?.isHub;
  const targetHubIsHub = getHubProfile(targetHubEntityId)?.metadata?.isHub;
  // A DOM selection is only presentation state. Never turn missing committed
  // party roles into `false`: those roles choose signed dispute clocks.
  let target = existingTarget;
  if (!target) {
    if (typeof targetIsHub !== 'boolean' || targetHubIsHub !== true) return null;
    target = {
      value: cleanValue,
      label,
      targetEntityId,
      targetSignerId: String(targetReplica?.signerId || '').trim(),
      targetHubEntityId,
      targetIsHub,
      targetHubIsHub: true,
      targetJurisdiction,
      targetJurisdictionRef,
      hasTargetAccount,
    };
  }
  const route: SwapRouteOption = {
    value: cleanValue,
    label: formatEntityNetworkLabel(accountLabel(targetEntityId), targetJurisdiction),
    mode: 'cross',
    sourceJurisdiction,
    targetJurisdiction,
    sourceJurisdictionRef,
    targetJurisdictionRef,
    sourceEntityId: sourceEntityIdValue,
    sourceHubEntityId,
    targetEntityId,
    targetHubEntityId,
    targetLabel: label,
    disabledReason: '',
  };
  return { route, target };
}
function tradingPairsForHub(hubId: string): Array<{ baseTokenId: number; quoteTokenId: number; pairId: string }> {
  const normalizedHubId = String(hubId || '')
    .trim()
    .toLowerCase();
  const hubReplica = normalizedHubId ? findReplicaByEntityId(normalizedHubId) : null;
  const configuredPairs = Array.isArray(hubReplica?.state?.swapTradingPairs) ? hubReplica.state.swapTradingPairs : [];
  const rawPairs = [...configuredPairs, ...defaultTradingPairOrientations()];
  const out: Array<{ baseTokenId: number; quoteTokenId: number; pairId: string }> = [];
  const seen = new Set<string>();
  for (const pair of rawPairs) {
    const rawBase = Number(pair?.baseTokenId);
    const rawQuote = Number(pair?.quoteTokenId);
    if (!Number.isFinite(rawBase) || !Number.isFinite(rawQuote) || rawBase <= 0 || rawQuote <= 0 || rawBase === rawQuote) {
      continue;
    }
    const oriented = resolvePairOrientation(rawBase, rawQuote);
    const key = `${oriented.baseTokenId}/${oriented.quoteTokenId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(oriented);
  }
  return out;
}
function cacheOrderbookSnapshot(snapshot: OrderbookSnapshot): void {
  const pairIdValue = String(snapshot?.pairId || '').trim();
  if (!pairIdValue) return;
  if (snapshot.sourceStatus === 'syncing' || snapshot.sourceStatus === 'error') return;
  const hubIds = (snapshot?.hubIds || [])
    .map((id) =>
      String(id || '')
        .trim()
        .toLowerCase(),
    )
    .filter(Boolean);
  if (hubIds.length !== 1) return;
  const cacheKey = orderbookSnapshotCacheKey(hubIds[0]!, pairIdValue);
  orderbookSnapshotCache.set(cacheKey, {
    ...snapshot,
    hubIds,
  });
  const nextSignature = orderbookSnapshotSignature(snapshot);
  const now = Date.now();
  const lastBumpedAt = orderbookSnapshotCacheBumpedAt.get(cacheKey) || 0;
  if (orderbookSnapshotCacheSignatures.get(cacheKey) !== nextSignature || now - lastBumpedAt >= 1_000) {
    orderbookSnapshotCacheSignatures.set(cacheKey, nextSignature);
    orderbookSnapshotCacheBumpedAt.set(cacheKey, now);
    orderbookQuoteNonce += 1;
  }
}
function readCachedOrderbookSnapshot(hubEntityId: string, pairIdValue: string): OrderbookSnapshot | null {
  const snapshot = orderbookSnapshotCache.get(orderbookSnapshotCacheKey(hubEntityId, pairIdValue));
  if (!snapshot) return null;
  const status = snapshot.sourceStatus;
  if (status === 'syncing' || status === 'error') return null;
  const updatedAt = Number(snapshot.updatedAt || 0);
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) return null;
  if (Date.now() - updatedAt > ORDERBOOK_SNAPSHOT_FRESH_MS) return null;
  return snapshot;
}
function resolveHopTokenDecimals(tokenIdValue: number, jurisdictionRef?: string): number | null {
  if (!activeIsLive) return getTokenDecimals(tokenIdValue);
  const ref = String(jurisdictionRef || '').trim().toLowerCase();
  const sourceRef = getReplicaJurisdictionRef(currentReplica).trim().toLowerCase();
  const targetRef = String(selectedCrossTarget?.targetJurisdictionRef || '').trim().toLowerCase();
  if (!ref || ref === sourceRef) return findCatalogTokenDecimals(sourceTokenCatalog, tokenIdValue);
  if (targetRef && ref === targetRef) return findCatalogTokenDecimals(targetTokenCatalog, tokenIdValue);
  for (const [key, cat] of catalogByJurisdiction.entries()) {
    if (key.trim().toLowerCase() === ref) return findCatalogTokenDecimals(cat, tokenIdValue);
  }
  return null;
}
function estimateHopOutput(hop: RoutedSwapHop, inputAmount: bigint): RouteQuote {
  return estimateRoutedHopOutput({
    hop,
    inputAmount,
    readCachedOrderbookSnapshot,
    readPairBook,
    getBestBid,
    getBestAsk,
    quoteFromBase,
    baseFromQuote,
    getTokenDecimals: resolveHopTokenDecimals,
    tokenSymbol: liveTokenSymbol,
    accountLabel,
  });
}
function buildPanelRoutedRouteCandidates(
  mode = swapRouteMode,
  target = selectedCrossTarget,
  sourceHubInput = activeOrderAccountId,
  sourceReplica: EntityReadView | null | undefined = currentReplica,
  sourceJurisdiction = sourceJurisdictionLabel,
  sourceToken = giveToken,
  targetToken = wantToken,
  quoteInputAmount = 0n,
  _quoteNonce = orderbookQuoteNonce,
): RoutedSwapRouteCandidate[] {
  void _quoteNonce;
  return buildRoutedRouteCandidates({
    mode,
    target,
    sourceHubId: String(sourceHubInput || '')
      .trim()
      .toLowerCase(),
    sourceJurisdictionRef: getReplicaJurisdictionRef(sourceReplica),
    sourceJurisdiction,
    sourceToken,
    targetToken,
    quoteInputAmount,
    allowedSwapTokenIds,
    resolvePairOrientation,
    tradingPairsForHub,
    isLiquidToken,
    tokenSymbol: liveTokenSymbol,
    targetTokenSymbol: liveTargetTokenSymbol,
    compareStableText,
    formatAmount: formatTargetAmount,
    estimateHopOutput,
  });
}
function manualRouteEstimateLabel(route: RoutedSwapRouteCandidate): string {
  if (route.estimatedOutAmount !== null) return `Approx. ${route.estimatedOutLabel}`;
  if (giveAmount > 0n) return 'Quote each hop manually';
  return 'Enter amount for an estimate';
}
function crossAssetLabelForRoute(assetKey: string, route: SwapRouteOption): string {
  const parsed = parseCrossAssetKey(assetKey);
  if (!parsed) return sourceJurisdictionLabel;
  const ref = parsed.jurisdictionRef.toLowerCase();
  if (ref === String(route.sourceJurisdictionRef || '').toLowerCase()) return route.sourceJurisdiction;
  if (ref === String(route.targetJurisdictionRef || '').toLowerCase()) return route.targetJurisdiction;
  return normalizeJurisdictionDisplayName(parsed.jurisdictionRef);
}
function buildSameOrderbookPairOptions(hubId: string): SwapOrderbookPairOption[] {
  const hub = String(hubId || '')
    .trim()
    .toLowerCase();
  if (!hub) return [];
  const jurisdictionRef = getReplicaJurisdictionRef(currentReplica) || sourceJurisdictionLabel;
  return tradingPairsForHub(hub).map((pair) => ({
    value: `same:${pair.pairId}`,
    label: sameOrderbookPairLabel(pair.baseTokenId, pair.quoteTokenId, sourceJurisdictionLabel, liveTokenSymbol),
    mode: 'same',
    pairId: pair.pairId,
    baseTokenId: pair.baseTokenId,
    quoteTokenId: pair.quoteTokenId,
    sourceTokenId: pair.baseTokenId,
    targetTokenId: pair.quoteTokenId,
    routeValue: 'same',
    sourceJurisdiction: sourceJurisdictionLabel,
    targetJurisdiction: sourceJurisdictionLabel,
    sourceJurisdictionRef: jurisdictionRef,
    targetJurisdictionRef: jurisdictionRef,
  }));
}
function buildCrossOrderbookPairOptions(): SwapOrderbookPairOption[] {
  const sourceTokens = tokenIdsForJurisdiction(sourceJurisdictionLabel);
  const options: SwapOrderbookPairOption[] = [];
  const routes = swapRouteMode === 'cross' && selectedRouteOption?.mode === 'cross' ? [selectedRouteOption] : [];
  for (const route of routes) {
    if (route.mode !== 'cross' || route.disabled) continue;
    const targetTokens = tokenIdsForJurisdiction(route.targetJurisdiction);
    for (const sourceTokenId of sourceTokens) {
      for (const targetTokenId of targetTokens) {
        const market = deriveCanonicalCrossJurisdictionMarketForLegs(
          route.sourceJurisdictionRef,
          sourceTokenId,
          route.targetJurisdictionRef,
          targetTokenId,
        ) as CrossMarketView;
        if (!market.sourceKey || !market.targetKey || market.sourceKey === market.targetKey) continue;
        const baseJurisdiction = crossAssetLabelForRoute(market.baseKey, route);
        const quoteJurisdiction = crossAssetLabelForRoute(market.quoteKey, route);
        const baseSymbol = market.sourceIsBase ? liveTokenSymbol : liveTargetTokenSymbol;
        const quoteSymbol = market.sourceIsBase ? liveTargetTokenSymbol : liveTokenSymbol;
        const value = `cross:${route.value}:${route.sourceJurisdictionRef}:${sourceTokenId}:${route.targetJurisdictionRef}:${targetTokenId}`;
        options.push({
          value,
          label: crossOrderbookPairLabel(market.sourceIsBase ? sourceTokenId : targetTokenId, baseJurisdiction, market.sourceIsBase ? targetTokenId : sourceTokenId, quoteJurisdiction, baseSymbol, quoteSymbol),
          mode: 'cross',
          pairId: market.venueId,
          baseTokenId: market.sourceIsBase ? sourceTokenId : targetTokenId,
          quoteTokenId: market.sourceIsBase ? targetTokenId : sourceTokenId,
          sourceTokenId,
          targetTokenId,
          routeValue: route.value,
          sourceJurisdiction: route.sourceJurisdiction,
          targetJurisdiction: route.targetJurisdiction,
          sourceJurisdictionRef: route.sourceJurisdictionRef,
          targetJurisdictionRef: route.targetJurisdictionRef,
        });
      }
    }
  }
  const seen = new Set<string>();
  return options
    .filter((option) => {
      const key = `${option.label}:${option.pairId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => compareStableText(a.label, b.label));
}
function buildOrderbookPairOptions(): SwapOrderbookPairOption[] {
  const sameOptions = buildSameOrderbookPairOptions(activeOrderAccountId || selectedBookAccountId || createOrderAccountId);
  const crossOptions = buildCrossOrderbookPairOptions();
  return [...sameOptions, ...crossOptions];
}
$: pairOptions = buildPairOptions(sourceJurisdictionLabel);
$: allowedSwapTokenIds = (() => {
  const tokenIds = new Set<number>();
  for (const pair of pairOptions) {
    tokenIds.add(pair.baseTokenId);
    tokenIds.add(pair.quoteTokenId);
  }
  for (const tokenId of tokenIdsForJurisdiction(sourceJurisdictionLabel)) tokenIds.add(tokenId);
  for (const tokenId of tokenIdsForJurisdiction(targetJurisdictionLabel)) tokenIds.add(tokenId);
  return tokenIds;
})();
$: sourceSelectableSwapTokenIds = new Set(tokenIdsForJurisdiction(sourceJurisdictionLabel));
$: targetSelectableSwapTokenIds = new Set(tokenIdsForJurisdiction(targetJurisdictionLabel));
$: giveTokenOptions = Array.from(sourceSelectableSwapTokenIds).sort((a, b) => compareStableText(liveTokenSymbol(a), liveTokenSymbol(b))).map((tokenId) => ({ tokenId, symbol: liveTokenSymbol(tokenId), label: tokenNetworkLabel(tokenId, sourceJurisdictionLabel, liveTokenSymbol) }));
$: wantTokenOptions = Array.from(targetSelectableSwapTokenIds).sort((a, b) => compareStableText(liveTargetTokenSymbol(a), liveTargetTokenSymbol(b))).map((tokenId) => ({ tokenId, symbol: liveTargetTokenSymbol(tokenId), label: tokenNetworkLabel(tokenId, targetJurisdictionLabel, liveTargetTokenSymbol) }));
$: swapTokenOptions = Array.from(new Set([...sourceSelectableSwapTokenIds, ...targetSelectableSwapTokenIds])).sort((a, b) => compareStableText(sourceSelectableSwapTokenIds.has(a) ? liveTokenSymbol(a) : liveTargetTokenSymbol(a), sourceSelectableSwapTokenIds.has(b) ? liveTokenSymbol(b) : liveTargetTokenSymbol(b))).map((tokenId) => ({ tokenId, symbol: sourceSelectableSwapTokenIds.has(tokenId) ? liveTokenSymbol(tokenId) : liveTargetTokenSymbol(tokenId) }));
$: giveToken = Number.parseInt(giveTokenId, 10);
$: wantToken = Number.parseInt(wantTokenId, 10);
$: if (giveTokenOptions.length > 0 && !giveTokenOptions.some((token) => String(token.tokenId) === String(giveTokenId))) {
  giveTokenId = String(giveTokenOptions[0]?.tokenId || '');
  selectedOrderLevel = null;
}
$: if (wantTokenOptions.length > 0 && !wantTokenOptions.some((token) => String(token.tokenId) === String(wantTokenId))) {
  const defaultWant = wantTokenOptions.find((token) => String(token.tokenId) !== String(giveTokenId)) || wantTokenOptions[0];
  wantTokenId = String(defaultWant?.tokenId || '');
  selectedOrderLevel = null;
}
$: derivedTokenPairValue = (() => {
  if (!Number.isFinite(giveToken) || !Number.isFinite(wantToken) || giveToken <= 0 || wantToken <= 0) return '';
  if (giveToken === wantToken && swapRouteMode === 'same') return '';
  const oriented = resolvePairOrientation(giveToken, wantToken);
  return `${oriented.baseTokenId}/${oriented.quoteTokenId}`;
})();
$: selectedPair = derivedTokenPairValue ? pairOptions.find((option) => option.value === derivedTokenPairValue) || null : null;
function alternateCounterToken(tokenIdValue: number): number | null {
  if (!Number.isFinite(tokenIdValue) || tokenIdValue <= 0) return null;
  const pair = selectedPair;
  if (pair) {
    if (tokenIdValue === pair.baseTokenId) return pair.quoteTokenId;
    if (tokenIdValue === pair.quoteTokenId) return pair.baseTokenId;
  }
  const alternate = wantTokenOptions.find((token) => token.tokenId !== tokenIdValue) || swapTokenOptions.find((token) => token.tokenId !== tokenIdValue);
  return alternate?.tokenId ?? null;
}
function setSwapTokens(nextGiveToken: number, nextWantToken: number, allowSameToken = false): void {
  if (!Number.isFinite(nextGiveToken) || !Number.isFinite(nextWantToken)) return;
  const previousGiveTokenId = String(giveTokenId);
  const previousWantTokenId = String(wantTokenId);
  if (nextGiveToken <= 0 || nextWantToken <= 0) {
    giveTokenId = String(nextGiveToken || '');
    wantTokenId = String(nextWantToken || '');
    selectedOrderLevel = null;
    submitError = '';
    return;
  }
  if (nextGiveToken === nextWantToken && !allowSameToken && liveSelectedRouteValue === 'same') {
    const alternateWantToken = alternateCounterToken(nextGiveToken);
    if (!alternateWantToken || alternateWantToken === nextGiveToken) {
      submitError = 'Sell token and Buy token must be different.';
      return;
    }
    nextWantToken = alternateWantToken;
  }
  const oriented = resolvePairOrientation(nextGiveToken, nextWantToken);
  tradeSide = nextGiveToken === oriented.baseTokenId ? 'sell-base' : 'buy-base';
  const nextGiveTokenId = String(nextGiveToken);
  const nextWantTokenId = String(nextWantToken);
  const tokensChanged = previousGiveTokenId !== nextGiveTokenId || previousWantTokenId !== nextWantTokenId;
  giveTokenId = nextGiveTokenId;
  wantTokenId = nextWantTokenId;
  if (tokensChanged) selectedOrderLevel = null;
  submitError = '';
}
function buildReverseCrossRouteSelection(): {
  route: SwapRouteOption;
  target: CrossTargetOption;
  sourceEntityId: string;
  sourceHubEntityId: string;
} | null {
  const route = selectedRouteOption;
  const target = selectedCrossTarget;
  if (swapRouteMode !== 'cross' || !route || route.mode !== 'cross' || !target) return null;
  const sourceEntityId = String(target.targetEntityId || '')
    .trim()
    .toLowerCase();
  const sourceHubEntityId = String(target.targetHubEntityId || '')
    .trim()
    .toLowerCase();
  const targetEntityId = String(route.sourceEntityId || sourceEntityIdValue || '')
    .trim()
    .toLowerCase();
  const targetHubEntityId = String(route.sourceHubEntityId || activeOrderAccountId || '')
    .trim()
    .toLowerCase();
  if (!sourceEntityId || !sourceHubEntityId || !targetEntityId || !targetHubEntityId) {
    submitError = 'Cannot reverse cross route: source or target hub is missing.';
    return null;
  }
  const sourceReplica = findReplicaByEntityId(sourceEntityId);
  const targetReplica = findReplicaByEntityId(targetEntityId);
  if (!sourceReplica || !targetReplica) {
    submitError = 'Cannot reverse cross route: both jurisdiction replicas must be loaded.';
    return null;
  }
  if (!hasReplicaAccount(sourceReplica, sourceHubEntityId)) {
    submitError = `Cannot reverse cross route: open a ${target.targetJurisdiction} hub account first.`;
    return null;
  }
  if (!hubRouteCompatible(sourceHubEntityId, targetHubEntityId)) {
    submitError = 'Cannot reverse cross route: selected hubs are not connected across jurisdictions.';
    return null;
  }
  const sourceJurisdiction = getReplicaJurisdictionName(sourceReplica);
  const targetJurisdiction = getReplicaJurisdictionName(targetReplica);
  const sourceJurisdictionRef = getReplicaJurisdictionRef(sourceReplica);
  const targetJurisdictionRef = getReplicaJurisdictionRef(targetReplica);
  const targetSignerId = String(targetReplica.signerId || '')
    .trim()
    .toLowerCase();
  if (!sourceJurisdiction || !targetJurisdiction || !sourceJurisdictionRef || !targetJurisdictionRef || !targetSignerId) {
    submitError = 'Cannot reverse cross route: jurisdiction metadata is incomplete.';
    return null;
  }
  const hasTargetAccount = hasReplicaAccount(targetReplica, targetHubEntityId);
  const targetIsHub = targetReplica.state.profile.isHub;
  const targetHubIsHub = getHubProfile(targetHubEntityId)?.metadata?.isHub;
  if (typeof targetIsHub !== 'boolean' || targetHubIsHub !== true) {
    submitError = 'Cannot reverse cross route: committed party roles are unavailable.';
    return null;
  }
  const reverseTarget: CrossTargetOption = {
    value: `${targetEntityId}:${targetHubEntityId}`,
    label: `${targetJurisdiction} · ${accountLabel(targetHubEntityId)}${hasTargetAccount ? '' : ' · setup required'}`,
    targetEntityId,
    targetSignerId,
    targetHubEntityId,
    targetIsHub,
    targetHubIsHub,
    targetJurisdiction,
    targetJurisdictionRef,
    hasTargetAccount,
  };
  return {
    sourceEntityId,
    sourceHubEntityId,
    target: reverseTarget,
    route: {
      value: reverseTarget.value,
      label: formatEntityNetworkLabel(accountLabel(targetEntityId), targetJurisdiction),
      mode: 'cross',
      sourceJurisdiction,
      targetJurisdiction,
      sourceEntityId,
      sourceHubEntityId,
      targetEntityId,
      targetHubEntityId,
      sourceJurisdictionRef,
      targetJurisdictionRef,
      targetLabel: reverseTarget.label,
      disabledReason: '',
    },
  };
}
function computeCurrentReceiveAmountForFlip(): bigint {
  const defaultAmount = canonicalWantAmount > 0n ? canonicalWantAmount : wantAmount;
  if (!parsedOrderbookPair) return defaultAmount;
  const currentGiveAmount = parseDecimalAmountToBigInt(orderAmountInput, giveTokenDecimals);
  const explicitPriceTicks =
    selectedOrderLevel?.inputPriceTicks && selectedOrderLevel.inputPriceTicks > 0n
      ? selectedOrderLevel.inputPriceTicks
      : selectedOrderLevel?.priceTicks && selectedOrderLevel.priceTicks > 0n
        ? selectedOrderLevel.priceTicks
        : limitPriceTicks;
  if (currentGiveAmount <= 0n || !explicitPriceTicks || explicitPriceTicks <= 0n) return defaultAmount;
  const activeMode = orderMode !== 'none' ? orderMode : tradeSide;
  const currentWantAmount =
    activeMode === 'sell-base'
      ? quoteFromBase(currentGiveAmount, explicitPriceTicks, baseTokenDecimals, quoteTokenDecimals)
      : baseFromQuote(currentGiveAmount, explicitPriceTicks, baseTokenDecimals, quoteTokenDecimals);
  if (currentWantAmount <= 0n) return defaultAmount;
  return prepareCanonicalOrder(currentGiveAmount, currentWantAmount)?.effectiveWant ?? currentWantAmount;
}
function flipSwapTokens(): void {
  if (activeIsLive && !swapCatalogReady) return;
  const nextGiveToken = wantToken;
  const nextWantToken = giveToken;
  const nextGiveAmount = computeCurrentReceiveAmountForFlip();
  const nextAmountInput = nextGiveAmount > 0n ? formatSwapTokenAmountForInput(nextGiveAmount, wantTokenDecimals) : '';
  const isCrossReverse = swapRouteMode === 'cross';
  const currentPriceTicks =
    selectedOrderLevel?.inputPriceTicks && selectedOrderLevel.inputPriceTicks > 0n
      ? selectedOrderLevel.inputPriceTicks
      : selectedOrderLevel?.priceTicks && selectedOrderLevel.priceTicks > 0n
        ? selectedOrderLevel.priceTicks
        : limitPriceTicks;
  const nextPriceInput = currentPriceTicks && currentPriceTicks > 0n ? formatPriceTicks(currentPriceTicks) : priceRatioInput;
  if (isCrossReverse) {
    const reverseSelection = buildReverseCrossRouteSelection();
    if (!reverseSelection) return;
    selectedSourceEntityValue = reverseSelection.sourceEntityId;
    selectedBookAccountId = reverseSelection.sourceHubEntityId;
    createOrderAccountId = reverseSelection.sourceHubEntityId;
    commitRouteSelection({ route: reverseSelection.route, target: reverseSelection.target });
    preservePriceOnNextContextChange = false;
    preserveAmountOnNextContextChange = true;
    setSwapTokens(nextGiveToken, nextWantToken, true);
    priceRatioInput = '';
    hasUserEditedPriceInput = false;
    hasAutoSuggestedInitialPrice = false;
  } else {
    preservePriceOnNextContextChange = true;
    preserveAmountOnNextContextChange = true;
    setSwapTokens(nextGiveToken, nextWantToken);
  }
  if (!isCrossReverse && nextPriceInput) {
    priceRatioInput = nextPriceInput;
    hasUserEditedPriceInput = true;
    hasAutoSuggestedInitialPrice = true;
  }
  setOrderAmountInputValue(nextAmountInput);
}
function handleSourceEntityChange(event: Event): void {
  selectSourceEntityOption(String((event.currentTarget as HTMLSelectElement | null)?.value || ''));
}
function selectSourceEntityOption(value: string): void {
  const option = sourceEntityOptions.find((candidate) => candidate.value === value);
  if (!option) return;
  selectedSourceEntityValue = option.value;
  selectedRouteValue = 'same';
  committedRouteSelectionValue = 'same';
  selectedRouteOptionOverride = null;
  selectedCrossTargetOverride = null;
  routeSelectionCommitNonce += 1;
  selectedOrderLevel = null;
  submitError = '';
}
function handleGiveTokenChange(event: Event): void {
  const nextGive = Number.parseInt(String((event.currentTarget as HTMLSelectElement | null)?.value || ''), 10);
  setSwapTokens(nextGive, wantToken);
}
function handleWantTokenChange(event: Event): void {
  const nextWant = Number.parseInt(String((event.currentTarget as HTMLSelectElement | null)?.value || ''), 10);
  setSwapTokens(giveToken, nextWant);
}
function setOrderAmountInputValue(value: string): void {
  orderAmountInput = String(value || '');
}
function handleOrderAmountInput(value: string): void {
  amountEditedByUser = true;
  setOrderAmountInputValue(value);
}
function tokenIconText(symbol: string): string {
  const text = String(symbol || '').trim();
  return text.slice(0, 1).toUpperCase() || '?';
}
function tokenClass(symbol: string): string {
  return (
    String(symbol || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '') || 'token'
  );
}

function handleRouteSelectChange(event: Event): void {
  const nextValue = String((event.currentTarget as HTMLSelectElement | null)?.value || '');
  selectRouteOption(nextValue);
}
function commitRouteSelection(selection: { route: SwapRouteOption; target: CrossTargetOption | null }): void {
  selectedRouteOptionOverride = selection.route.mode === 'cross' ? selection.route : null;
  selectedCrossTargetOverride = selection.target;
  selectedRouteValue = selection.route.value;
  committedRouteSelectionValue = selection.route.value;
  routeSelectionCommitNonce += 1;
}
function selectRouteOption(value: string): void {
  const selection = buildCommittedRouteSelectionFromDom(routeSelectElement, value);
  if (!selection || selection.route.disabled) return;
  commitRouteSelection(selection);
  submitError = '';
}
function formatPriceTicks(ticks: bigint): string {
  const whole = ticks / ORDERBOOK_PRICE_SCALE;
  if (ORDERBOOK_PRICE_DECIMALS <= 0) return whole.toString();
  const frac = (ticks % ORDERBOOK_PRICE_SCALE).toString().padStart(ORDERBOOK_PRICE_DECIMALS, '0');
  return `${whole.toString()}.${frac}`;
}
function tokenSymbol(tokenIdValue: number): string {
  if (!Number.isFinite(tokenIdValue) || tokenIdValue <= 0) return 'Token';
  const info = activeXlnFunctions?.getTokenInfo?.(tokenIdValue);
  const symbol = String(info?.symbol || '').trim();
  return symbol || `Token #${tokenIdValue}`;
}
function selectedTokenSymbol(tokenIdValue: number, tokenIdRaw: string, options: Array<{ tokenId: number; symbol: string }>): string {
  const raw = String(tokenIdRaw || '').trim();
  const rawTokenId = Number.parseInt(raw, 10);
  const selectedOption =
    options.find((token) => String(token.tokenId) === raw) ||
    (Number.isFinite(tokenIdValue) ? options.find((token) => token.tokenId === tokenIdValue) : null) ||
    (Number.isFinite(rawTokenId) ? options.find((token) => token.tokenId === rawTokenId) : null) ||
    options[0] ||
    null;
  const optionSymbol = String(selectedOption?.symbol || '').trim();
  if (optionSymbol) return optionSymbol;
  if (Number.isFinite(tokenIdValue) && tokenIdValue > 0) return tokenSymbol(tokenIdValue);
  if (Number.isFinite(rawTokenId) && rawTokenId > 0) return tokenSymbol(rawTokenId);
  return '';
}
function handlePriceRatioInput(event: Event): void {
  const target = event.currentTarget as HTMLInputElement | null;
  hasUserEditedPriceInput = true;
  const normalized = normalizeDecimalInput(target?.value || '', ORDERBOOK_PRICE_DECIMALS);
  if (selectedOrderLevel) {
    const pinnedPrice = selectedOrderLevel.displayPrice
      ? normalizeDisplayPriceForInput(selectedOrderLevel.displayPrice)
      : formatPriceTicks(selectedOrderLevel.inputPriceTicks > 0n ? selectedOrderLevel.inputPriceTicks : selectedOrderLevel.priceTicks);
    if (normalizeDisplayPriceForInput(normalized) !== pinnedPrice) {
      selectedOrderLevel = null;
    }
  }
  priceRatioInput = normalized;
}
$: {
  // This is a financial projection, not optional UI decoration. Corrupt
  // Account state must reach the global browser-health guard instead of being
  // rendered as a false empty orderbook.
  const nextOffers = currentReplica && activeXlnFunctions?.listOpenSwapOffers
    ? activeXlnFunctions.listOpenSwapOffers(currentReplica.state)
    : [];
  activeOffers = Array.isArray(nextOffers) ? nextOffers : [];
}
function readOutCapacity(counterpartyEntityId: string, tokenIdValue: number): bigint {
  return readAccountCapacityForReplica(currentReplica, sourceEntityIdValue, resolveCounterpartyId(counterpartyEntityId), tokenIdValue)?.outCapacity ?? 0n;
}
function hasTokenInAccount(counterpartyEntityId: string, tokenIdValue: number): boolean {
  return readAccountCapacityForReplica(currentReplica, sourceEntityIdValue, resolveCounterpartyId(counterpartyEntityId), tokenIdValue)?.tokenActive ?? false;
}
function readInCapacity(counterpartyEntityId: string, tokenIdValue: number): bigint {
  return readAccountCapacityForReplica(currentReplica, sourceEntityIdValue, resolveCounterpartyId(counterpartyEntityId), tokenIdValue)?.inCapacity ?? 0n;
}
function findReplicaByEntityId(entityId: string, view: SwapPanelRuntimeView = swapRuntimeView): EntityReadView | null {
  const normalized = String(entityId || '')
    .trim()
    .toLowerCase();
  if (!normalized) return null;
  const detailed = detailedReplicaByEntityId.get(normalized);
  if (detailed?.runtimeHeight === runtimeHeight) return detailed.replica;
  return (
    view.localReplicas.find(
      (candidate) =>
        String(candidate.entityId || candidate.state?.entityId || '')
          .trim()
          .toLowerCase() === normalized,
    ) || null
  );
}
function hasReplicaAccount(candidate: EntityReadView | null | undefined, counterpartyEntityId: string): boolean {
  const counterparty = String(counterpartyEntityId || '').trim();
  if (!candidate || !counterparty) return false;
  return isMapLike(candidate.state?.accounts) && candidate.state.accounts.has(counterparty);
}
function isInboundCapacityValidationError(reason: string): boolean {
  if (!reason) return false;
  return reason.startsWith('Inbound token is not active in this account.') || reason.startsWith('Insufficient inbound capacity');
}
$: liveTokenSymbol = (tokenIdValue: number): string =>
  catalogTokenSymbol(sourceTokenCatalog, tokenIdValue, activeIsLive, tokenSymbol);
$: liveTargetTokenSymbol = (tokenIdValue: number): string =>
  catalogTokenSymbol(swapRouteMode === 'cross' ? targetTokenCatalog : sourceTokenCatalog, tokenIdValue, activeIsLive, tokenSymbol);
$: giveTokenSymbol = activeIsLive
  ? liveTokenSymbol(giveToken)
  : selectedTokenSymbol(giveToken, giveTokenId, giveTokenOptions);
$: wantTokenSymbol = activeIsLive
  ? liveTargetTokenSymbol(wantToken)
  : selectedTokenSymbol(wantToken, wantTokenId, wantTokenOptions);
$: {
  currentReplica;
  availableGiveCapacity = readOutCapacity(activeOrderAccountId, giveToken);
  availableWantInCapacity = readInCapacity(activeOrderAccountId, wantToken);
}
$: {
  const sameInboundPlan = planInboundCapacityForReplica(
    currentReplica,
    sourceEntityIdValue,
    resolveCounterpartyId(activeOrderAccountId),
    wantToken,
    canonicalWantAmount,
    false,
  );
  autoInboundCreditTarget = sameInboundPlan?.requiredPeerCreditLimit ?? null;
  currentPeerCreditLimit = sameInboundPlan?.currentPeerCreditLimit ?? 0n;
}
$: {
  crossDesiredInboundAmount = canonicalWantAmount;
  const targetPartyRoles = selectedCrossTarget
    ? requireSwapPartyRoles(selectedCrossTargetReplica, selectedCrossTarget.targetHubEntityId, 'TARGET')
    : null;
  const crossInboundPlan =
    selectedCrossTarget && crossDesiredInboundAmount > 0n && (crossTargetHasAccount || canAutoOpenCrossTargetAccount)
      ? planInboundCapacityForReplica(
          selectedCrossTargetReplica,
          selectedCrossTarget.targetEntityId,
          selectedCrossTarget.targetHubEntityId,
          wantToken,
          crossDesiredInboundAmount,
          canAutoOpenCrossTargetAccount,
          targetPartyRoles?.entityRoleEvidence,
          targetPartyRoles?.hubRoleEvidence,
          targetPartyRoles?.committedRoles,
        )
      : null;
  crossTargetInCapacity = crossInboundPlan?.currentInboundCapacity ?? 0n;
  crossAutoInboundCreditTarget = crossInboundPlan?.requiredPeerCreditLimit ?? null;
  crossCurrentPeerCreditLimit = crossInboundPlan?.currentPeerCreditLimit ?? 0n;
  needsCrossTargetCreditSetup = Boolean(
    swapRouteMode === 'cross' &&
    selectedCrossTarget &&
    (crossTargetHasAccount || canAutoOpenCrossTargetAccount) &&
    crossAutoInboundCreditTarget !== null &&
    crossAutoInboundCreditTarget > crossCurrentPeerCreditLimit,
  );
  canAutoPrepareCrossInboundCapacity = Boolean(swapRouteMode === 'cross' && selectedCrossTarget && needsCrossTargetCreditSetup);
}
$: formattedAvailableGiveAmount =
  Number.isFinite(giveToken) && giveToken > 0
    ? (activeIsLive && swapDecimals.verifiedGive === null ? `${availableGiveCapacity.toString()} base units` : formatSwapTokenAmount(availableGiveCapacity, giveTokenDecimals))
    : availableGiveCapacity.toString();
$: formattedAvailableGive = Number.isFinite(giveToken) && giveToken > 0 ? `${formattedAvailableGiveAmount} ${giveTokenSymbol}` : formattedAvailableGiveAmount;
$: {
  const nextAutoAmountContextSignature = [sourceEntityIdValue, activeOrderAccountId, giveToken, giveTokenDecimals, swapDecimals.verifiedGive, swapCatalogReady].join('::');
  if (nextAutoAmountContextSignature !== lastAutoAmountContextSignature) {
    lastAutoAmountContextSignature = nextAutoAmountContextSignature;
    lastAutoAmountCapacity = -1n;
    if (preserveAmountOnNextContextChange) {
      preserveAmountOnNextContextChange = false;
      amountEditedByUser = true;
    }
    // A late reactive venue/capacity update must never take ownership back
    // from a value the user already typed. Context changes still re-validate
    // that value against the new tokens and capacity; they merely cannot
    // replace it with a derived 100% amount. This also prevents an async auto
    // value from landing between the clear and insert events of one edit.
  }
  if (!amountEditedByUser && (!activeIsLive || swapCatalogReady) && activeOrderAccountId && Number.isFinite(giveToken) && giveToken > 0 && availableGiveCapacity !== lastAutoAmountCapacity) {
    lastAutoAmountCapacity = availableGiveCapacity;
    const autoSelection = computeOrderAmountSelection(100);
    orderAmountInput = autoSelection.amountInput;
    if (autoSelection.priceInput !== null) priceRatioInput = autoSelection.priceInput;
  }
}
$: targetCapacityAmount = swapRouteMode === 'cross' ? crossTargetInCapacity : availableWantInCapacity;
$: formattedTargetCapacityAmount =
  Number.isFinite(wantToken) && wantToken > 0 ? formatTargetAmount(targetCapacityAmount, wantToken) : targetCapacityAmount.toString();
$: targetCapacityLabel = targetAccountReady ? formattedTargetCapacityAmount : 'Account setup required';
$: crossSetupCreditLimitLabel =
  crossAutoInboundCreditTarget !== null && Number.isFinite(wantToken) && wantToken > 0
    ? `${formatTargetAmount(crossAutoInboundCreditTarget, wantToken)} ${wantTokenSymbol}`
    : '';
$: crossSetupCreditIncreaseLabel =
  crossAutoInboundCreditTarget !== null && crossAutoInboundCreditTarget > crossCurrentPeerCreditLimit
    ? `+${formatTargetAmount(crossAutoInboundCreditTarget - crossCurrentPeerCreditLimit, wantToken)} ${wantTokenSymbol}`
    : '';
$: crossSwapSetupSteps = buildCrossSwapSetupSteps({
  routeMode: swapRouteMode,
  targetAccountReady,
  canOpenTargetAccount: canAutoOpenCrossTargetAccount,
  needsCreditLimit: needsCrossTargetCreditSetup,
  targetHubLabel: selectedCrossTarget ? accountLabel(selectedCrossTarget.targetHubEntityId) : '',
  targetJurisdictionLabel,
  creditLimitLabel: crossSetupCreditLimitLabel,
  creditIncreaseLabel: crossSetupCreditIncreaseLabel,
  tokenSymbol: wantTokenSymbol,
});
// Enumerate function-boundary dependencies so a fresh book snapshot updates the visible price.
$: {
  orderMode;
  tradeSide;
  orderbookSnapshot;
  orderbookPairId;
  activeBookHubId;
  activeOrderAccountId;
  marketPriceTicks = resolveReferencePriceTicks();
}
$: marketPriceLabel = marketPriceTicks && marketPriceTicks > 0n ? `${formatPriceTicks(marketPriceTicks)} ${quoteTokenSymbol}` : 'No market';
$: autoInboundCreditIncrease =
  autoInboundCreditTarget && autoInboundCreditTarget > currentPeerCreditLimit ? autoInboundCreditTarget - currentPeerCreditLimit : 0n;
$: canAutoPrepareInboundCapacity = autoInboundCreditTarget !== null && autoInboundCreditIncrease > 0n;
$: formatPriceImprovement = (amount: bigint, tokenIdValue: number | null): string =>
  !tokenIdValue || amount <= 0n ? '—' : `${formatSourceAmount(amount, tokenIdValue)} ${liveTokenSymbol(tokenIdValue)}`;

function resolveReferencePriceTicks(): bigint | null {
  const activeMode = orderMode !== 'none' ? orderMode : tradeSide;
  if (String(orderbookSnapshot?.pairId || '').trim() === String(orderbookPairId || '').trim()) {
    const level = activeMode === 'buy-base' ? orderbookSnapshot.asks?.[0] : orderbookSnapshot.bids?.[0];
    const price = level?.price ?? 0n;
    if (price > 0n) return price;
  }
  const bookSide: BookSide = activeMode === 'buy-base' ? 'ask' : 'bid';
  return readCurrentHubBestPriceTicks(bookSide, activeBookHubId || activeOrderAccountId);
}
function readCurrentHubPairBook(hubEntityId: string): BookState | null {
  return readPairBook(hubEntityId, orderbookPairId);
}
function readPairBook(hubEntityId: string, pairIdValue: string): BookState | null {
  return swapRuntimeView.getPairBook(hubEntityId, pairIdValue);
}
function validateCrossSwapForm(
  input: SwapFormValidationInput,
  target: CrossTargetOption | null,
  allowAutoPrepareTargetInbound: boolean,
  allowAutoOpenTargetAccount: boolean,
  unavailableReason = selectedRouteUnavailableReason,
): string {
  if (!target) return 'Select target jurisdiction account.';
  if (unavailableReason) return unavailableReason;
  if (!input.isLive) return 'Switch to LIVE mode to place swap orders.';
  if (!input.entityId) return 'Entity is not selected.';
  if (!input.counterpartyId) return 'Select source account (hub) first.';
  const hasSourceAccount = input.accountIds.some((id) => String(id || '').toLowerCase() === String(input.counterpartyId || '').toLowerCase());
  if (!hasSourceAccount) return 'Selected source account is not active.';
  if (!Number.isFinite(input.giveToken) || !Number.isFinite(input.wantToken) || input.giveToken <= 0 || input.wantToken <= 0) {
    return 'Select valid Sell and Buy tokens.';
  }
  if (input.giveAmount <= 0n) return 'Enter amount to sell.';
  if (!input.limitPriceTicks || input.limitPriceTicks <= 0n) return 'Price is too small.';
  if (input.referencePriceTicks && input.referencePriceTicks > 0n) {
    const deviationBps = computePriceDeviationBps(input.limitPriceTicks, input.referencePriceTicks);
    if (deviationBps > MAX_PRICE_DEVIATION_BPS) {
      return 'Price must stay within 30% of the current orderbook.';
    }
  }
  if (input.wantAmount <= 0n) return 'Amount to receive is too small for selected price.';
  if (input.notionalUsd !== null && input.notionalUsd < MIN_ORDER_NOTIONAL_USD) {
    return `Order value after rounding is $${input.notionalUsd.toFixed(6)}; minimum is $${MIN_ORDER_NOTIONAL_USD}. Increase the amount slightly.`;
  }
  if (input.giveAmount > input.availableGiveCapacity) {
    return `Insufficient source capacity: ${input.formattedAvailableGive} available.`;
  }
  const targetReplica = findReplicaByEntityId(target.targetEntityId);
  if (!hasReplicaAccount(targetReplica, target.targetHubEntityId)) {
    return allowAutoOpenTargetAccount ? '' : 'Target account setup is required.';
  }
  const targetHasToken = hasTokenInReplicaAccount(targetReplica, target.targetEntityId, target.targetHubEntityId, input.wantToken);
  if (!targetHasToken && !allowAutoPrepareTargetInbound) return 'Target inbound token is not active. Enable auto-extend.';
  const targetInCapacity = readInCapacityForReplica(targetReplica, target.targetEntityId, target.targetHubEntityId, input.wantToken);
  if (input.wantAmount > targetInCapacity) {
    if (allowAutoPrepareTargetInbound) return '';
    const formattedTargetIn =
      Number.isFinite(input.wantToken) && input.wantToken > 0
        ? `${formatTargetAmount(targetInCapacity, input.wantToken)} ${liveTargetTokenSymbol(input.wantToken)}`
        : targetInCapacity.toString();
    return `Insufficient target inbound capacity (${formattedTargetIn}).`;
  }
  return '';
}
type SwapValidationOverrides = {
  giveDecimals?: number; wantDecimals?: number; giveSymbol?: string; wantSymbol?: string;
  sourceCatalog?: readonly VerifiedTokenMeta[] | null; targetCatalog?: readonly VerifiedTokenMeta[] | null; routeMode?: 'same' | 'cross';
};
function buildSwapValidationInput(
  candidateCounterpartyId: string, candidateGiveToken: number, candidateWantToken: number,
  candidateGiveAmount: bigint, candidateWantAmount: bigint, candidateLimitPriceTicks: bigint | null,
  overrides?: SwapValidationOverrides,
): SwapFormValidationInput {
  const activeRouteMode = overrides?.routeMode ?? swapRouteMode;
  const activeSourceCatalog = overrides?.sourceCatalog ?? sourceTokenCatalog;
  const activeTargetCatalog = overrides?.targetCatalog ?? (activeRouteMode === 'cross' ? targetTokenCatalog : activeSourceCatalog);
  const liveWantTokenPresentInAccount = hasTokenInAccount(candidateCounterpartyId, candidateWantToken);
  const liveAvailableGiveCapacity = readOutCapacity(candidateCounterpartyId, candidateGiveToken);
  const liveAvailableWantInCapacity = readInCapacity(candidateCounterpartyId, candidateWantToken);
  const liveFormattedAvailableGive = Number.isFinite(candidateGiveToken) && candidateGiveToken > 0
    ? `${catalogTokenAmount(activeSourceCatalog, liveAvailableGiveCapacity, candidateGiveToken, activeIsLive, getTokenDecimals, formatSwapTokenAmount)} ${overrides?.giveSymbol ?? catalogTokenSymbol(activeSourceCatalog, candidateGiveToken, activeIsLive, tokenSymbol)}`
    : liveAvailableGiveCapacity.toString();
  const liveFormattedAvailableWantIn = Number.isFinite(candidateWantToken) && candidateWantToken > 0
    ? `${catalogTokenAmount(activeTargetCatalog, liveAvailableWantInCapacity, candidateWantToken, activeIsLive, getTokenDecimals, formatSwapTokenAmount)} ${overrides?.wantSymbol ?? catalogTokenSymbol(activeTargetCatalog, candidateWantToken, activeIsLive, tokenSymbol)}`
    : liveAvailableWantInCapacity.toString();
  const usdGiveSymbol = findCatalogTokenSymbol(activeSourceCatalog, candidateGiveToken) ?? (activeIsLive ? '' : tokenSymbol(candidateGiveToken));
  const usdWantSymbol = findCatalogTokenSymbol(activeTargetCatalog, candidateWantToken) ?? (activeIsLive ? '' : tokenSymbol(candidateWantToken));
  return {
    isLive: activeIsLive, entityId: sourceEntityIdValue, counterpartyId: String(candidateCounterpartyId || ''), accountIds,
    giveToken: candidateGiveToken, wantToken: candidateWantToken, giveAmount: candidateGiveAmount, limitPriceTicks: candidateLimitPriceTicks, wantAmount: candidateWantAmount,
    wantTokenPresentInAccount: liveWantTokenPresentInAccount, availableGiveCapacity: liveAvailableGiveCapacity, availableWantInCapacity: liveAvailableWantInCapacity,
    formattedAvailableGive: liveFormattedAvailableGive, formattedAvailableWantIn: liveFormattedAvailableWantIn,
    notionalUsd: computeOrderNotionalUsd(orderMode, candidateGiveToken, candidateWantToken, candidateGiveAmount, candidateWantAmount, {
      giveDecimals: overrides?.giveDecimals ?? giveTokenDecimals, wantDecimals: overrides?.wantDecimals ?? wantTokenDecimals,
      giveSymbol: usdGiveSymbol, wantSymbol: usdWantSymbol,
    }),
    referencePriceTicks: resolveReferencePriceTicks(),
  };
}
$: swapPreparationError =
  giveAmount > 0n && limitPriceTicks !== null && limitPriceTicks > 0n && parsedOrderbookPair && !preparedOrder
    ? 'Order does not fit canonical lot/tick constraints.'
    : '';
$: swapDisabledReason = (() => {
  if (swapPreparationError) return swapPreparationError;
  if (activeIsLive && !swapCatalogReady) {
    return sourceCatalogError || targetCatalogError
      ? `Depository token metadata unavailable: ${sourceCatalogError || targetCatalogError}`
      : 'Loading active Depository token metadata…';
  }
  // These can arrive after the amount was typed. Svelte cannot see reads
  // inside buildSwapValidationInput or validateCrossSwapForm.
  currentReplica;
  accountIds;
  marketPriceTicks;
  sourceTokenCatalog;
  targetTokenCatalog;
  const input = buildSwapValidationInput(
    activeOrderAccountId, giveToken, wantToken, canonicalGiveAmount, canonicalWantAmount, canonicalPriceTicks,
  );
  if (swapRouteMode === 'same') return validateSwapForm(input);
  selectedCrossTargetReplica;
  return validateCrossSwapForm(input, selectedCrossTarget, canAutoPrepareCrossInboundCapacity,
    canAutoOpenCrossTargetAccount, selectedRouteUnavailableReason);
})();
$: swapActionDisabledReason =
  swapRouteMode === 'same' && isInboundCapacityValidationError(swapDisabledReason) && canAutoPrepareInboundCapacity ? '' : swapDisabledReason;
$: autoCapacityNote = (() => {
  if (swapRouteMode !== 'same') return '';
  if (!canAutoPrepareInboundCapacity) return '';
  if (activeIsLive && swapDecimals.verifiedWant === null) return '';
  const targetLabel = formatSwapTokenAmount(autoInboundCreditTarget ?? 0n, wantTokenDecimals);
  const increaseLabel = formatSwapTokenAmount(autoInboundCreditIncrease, wantTokenDecimals);
  return `Placing this swap will auto-activate ${wantTokenSymbol} and set inbound capacity to ${targetLabel} ${wantTokenSymbol} (+${increaseLabel}).`;
})();
$: capacityWarning = (() => {
  if (!activeOrderAccountId || !Number.isFinite(giveToken) || giveToken <= 0) return '';
  if (availableGiveCapacity <= 0n) return `No ${giveTokenSymbol} outbound capacity on ${sourceRouteEntityLabel}.`;
  if (giveAmount > 0n && giveAmount > availableGiveCapacity) {
    return `Only ${formattedAvailableGive} available on ${sourceRouteEntityLabel}.`;
  }
  return '';
})();
$: swapSubmitLabel = placingSwapOffer ? 'Submitting swap...' : `Swap ${giveTokenSymbol} to ${wantTokenSymbol}`;
$: if (swapRouteMode !== 'cross' && selectedOrderLevel && orderbookScopeMode !== 'aggregated' && selectedOrderLevel.accountId !== selectedBookAccountId) {
  selectedOrderLevel = null;
}
function computeOrderAmountSelection(percent: number): {
  amountInput: string;
  priceInput: string | null;
} {
  if (activeIsLive && !swapCatalogReady) return { amountInput: '', priceInput: null };
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  const currentGiveCapacity = readOutCapacity(activeOrderAccountId, giveToken);
  if (!selectedOrderLevel) {
    const rawGive = (currentGiveCapacity * BigInt(clamped)) / 100n;
    if (!limitPriceTicks || limitPriceTicks <= 0n) {
      return {
        amountInput: formatAmountForInput(rawGive, giveToken),
        priceInput: null,
      };
    }
    const rawWant =
      orderMode === 'sell-base'
        ? quoteFromBase(rawGive, limitPriceTicks ?? 0n, baseTokenDecimals, quoteTokenDecimals)
        : baseFromQuote(rawGive, limitPriceTicks ?? 0n, baseTokenDecimals, quoteTokenDecimals);
    const fillGive = prepareCanonicalOrder(rawGive, rawWant)?.effectiveGive ?? rawGive;
    return {
      amountInput: formatAmountForInput(fillGive, giveToken),
      priceInput: null,
    };
  }
  const levelGiveTokenId = selectedOrderLevel.side === 'ask' ? selectedOrderLevel.quoteTokenId : selectedOrderLevel.baseTokenId;
  const selectedLevelAccountId =
    swapRouteMode === 'cross' ? activeOrderAccountId : createOrderAccountId || selectedBookAccountId || selectedOrderLevel.accountIds[0] || '';
  const levelGiveCapacity = readOutCapacity(selectedLevelAccountId, levelGiveTokenId);
  // A clicked level is the limit price; matching sweeps to it and GTC keeps any remainder.
  const rawGive = (levelGiveCapacity * BigInt(clamped)) / 100n;
  const explicitPriceTicks = selectedOrderLevel.inputPriceTicks > 0n ? selectedOrderLevel.inputPriceTicks : selectedOrderLevel.priceTicks;
  const levelWantTokenId = selectedOrderLevel.side === 'ask' ? selectedOrderLevel.baseTokenId : selectedOrderLevel.quoteTokenId;
  const crossSide =
    swapRouteMode === 'cross' && activeCrossMarket ? ((activeCrossMarket.sourceIsBase ? 1 : 0) as 0 | 1) : undefined;
  const requantized = requantizeAtLimitPrice(levelGiveTokenId, levelWantTokenId, rawGive, explicitPriceTicks, {
    giveTokenDecimals: levelGiveTokenId === giveToken ? giveTokenDecimals : wantTokenDecimals,
    wantTokenDecimals: levelWantTokenId === wantToken ? wantTokenDecimals : giveTokenDecimals,
    ...(crossSide !== undefined ? { side: crossSide } : {}),
  });
  const fillGive = requantized?.effectiveGive ?? 0n;
  return {
    amountInput: formatAmountForInput(fillGive, levelGiveTokenId),
    priceInput: selectedOrderLevel.displayPrice
      ? normalizeDisplayPriceForInput(selectedOrderLevel.displayPrice)
      : formatPriceTicks(selectedOrderLevel.priceTicks),
  };
}
function applyOrderPercent(percent: number, markUserEdit = true) {
  if (activeIsLive && !swapCatalogReady) return;
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  const selection = computeOrderAmountSelection(clamped);
  amountEditedByUser = markUserEdit;
  setOrderAmountInputValue(selection.amountInput);
  if (selection.priceInput !== null) priceRatioInput = selection.priceInput;
}
function readLogicalNumber(value: unknown): number {
  const numeric = Number(value ?? 0);
  return Number.isFinite(numeric) ? Math.max(0, Math.floor(numeric)) : 0;
}
function resolveProjectedSignerId(entityId: string): string {
  const normalized = String(entityId || '')
    .trim()
    .toLowerCase();
  if (!normalized) return '';
  if (normalized === sourceEntityIdValue && sourceSignerIdValue) return sourceSignerIdValue;
  for (const entry of swapRuntimeView.localReplicaEntries) {
    if (entry.entityId === normalized && entry.signerId) return entry.signerId;
  }
  return '';
}
function resolveSwapLogicalClock(sourceReplica: EntityReadView | null | undefined = currentReplica): {
  logicalTimestamp: number;
  logicalHeight: number;
} {
  const logicalTimestamp = readLogicalNumber(sourceReplica?.state?.timestamp ?? runtimeEnv?.state.timestamp);
  const logicalHeight = readLogicalNumber(sourceReplica?.state?.height ?? runtimeEnv?.state.height);
  if (logicalTimestamp <= 0 || logicalHeight <= 0) {
    throw new Error('Swap runtime clock is unavailable');
  }
  return { logicalTimestamp, logicalHeight };
}
function handleOrderbookSnapshot(event: CustomEvent<OrderbookSnapshot>) {
  orderbookSnapshot = event.detail;
  cacheOrderbookSnapshot(event.detail);
}
function readCurrentHubBestPriceTicks(side: BookSide, hubEntityId: string): bigint | null {
  const book = readCurrentHubPairBook(hubEntityId);
  if (!book) return null;
  return side === 'ask' ? getBestAsk(book) : getBestBid(book);
}
function toggleOrderbookScope(): void {
  orderbookScopeMode = orderbookScopeMode === 'aggregated' ? 'selected' : 'aggregated';
  selectedOrderLevel = null;
}
function resetOrderbookSelectionContext(): void {
  selectedOrderLevel = null;
  submitError = '';
  priceRatioInput = '';
  hasAutoSuggestedInitialPrice = false;
  hasUserEditedPriceInput = false;
}
function commitOrderbookCrossRoute(option: SwapOrderbookPairOption): boolean {
  const route =
    visibleRouteOptions.find((candidate) => candidate.value === option.routeValue) ||
    (selectedRouteOption?.value === option.routeValue && routeMatchesCurrentSource(selectedRouteOption) ? selectedRouteOption : null);
  const routeIsCurrentSelected = selectedRouteOption?.value === option.routeValue && swapRouteMode === 'cross';
  const target =
    crossTargetOptions.find((candidate) => candidate.value === option.routeValue) ||
    (selectedCrossTargetOverride?.value === option.routeValue ? selectedCrossTargetOverride : null);
  if (!route || route.mode !== 'cross' || route.disabled || (!routeIsCurrentSelected && !routeMatchesCurrentSource(route))) {
    submitError = 'Selected cross route is no longer available.';
    lastOrderbookPairSelectCommit = 'route-unavailable';
    return false;
  }
  if (
    String(option.sourceJurisdictionRef || '')
      .trim()
      .toLowerCase() !==
      String(route.sourceJurisdictionRef || '')
        .trim()
        .toLowerCase() ||
    String(option.targetJurisdictionRef || '')
      .trim()
      .toLowerCase() !==
      String(route.targetJurisdictionRef || '')
        .trim()
        .toLowerCase()
  ) {
    submitError = 'Selected cross pair belongs to a different jurisdiction route.';
    lastOrderbookPairSelectCommit = 'route-mismatch';
    return false;
  }
  commitRouteSelection({ route, target });
  lastOrderbookPairSelectCommit = 'cross-committed';
  return true;
}
function selectOrderbookPairOption(value: string): void {
  lastOrderbookPairSelectValue = value;
  const option = orderbookPairOptions.find((candidate) => candidate.value === value);
  if (!option) {
    lastOrderbookPairSelectMode = 'missing';
    lastOrderbookPairSelectRoute = '';
    lastOrderbookPairSelectCommit = 'missing-option';
    return;
  }
  lastOrderbookPairSelectMode = option.mode;
  lastOrderbookPairSelectRoute = option.routeValue;
  lastOrderbookPairSelectCommit = 'selected';
  resetOrderbookSelectionContext();
  if (option.mode === 'cross') {
    if (!commitOrderbookCrossRoute(option)) return;
    setSwapTokens(option.sourceTokenId, option.targetTokenId, true);
    return;
  }
  if (liveSelectedRouteValue !== 'same') selectRouteOption('same');
  lastOrderbookPairSelectCommit = 'same-committed';
  const activeSide = orderMode !== 'none' ? orderMode : tradeSide;
  const nextGiveToken = activeSide === 'sell-base' ? option.baseTokenId : option.quoteTokenId;
  const nextWantToken = activeSide === 'sell-base' ? option.quoteTokenId : option.baseTokenId;
  setSwapTokens(nextGiveToken, nextWantToken);
}
function handleOrderbookPairSelectChange(event: Event): void {
  selectOrderbookPairOption(String((event.currentTarget as HTMLSelectElement | null)?.value || ''));
}
function handleSelectedHubChange(nextValue: string): void {
  if (orderbookScopeMode === 'aggregated') {
    createOrderAccountId = nextValue;
  } else {
    selectedBookAccountId = nextValue;
    createOrderAccountId = nextValue;
  }
  selectedOrderLevel = null;
}
function handleOrderbookLevelClick(event: CustomEvent<SwapOrderbookLevelClickDetail>) {
  submitError = '';
  const pair = parsedOrderbookPair;
  if (!pair) {
    submitError = 'Select valid swap route first.';
    return;
  }
  const side = event.detail?.side;
  if (activeIsLive && !swapCatalogReady) return;
  const rawSize = toBigIntSafe(event.detail?.size);
  const parsedPriceTicks = toBigIntSafe(event.detail?.priceTicks);
  if ((side !== 'ask' && side !== 'bid') || parsedPriceTicks === null || parsedPriceTicks <= 0n || rawSize === null || rawSize <= 0n) {
    return;
  }
  const availableAccountIds = Array.isArray(event.detail?.accountIds)
    ? event.detail.accountIds
      .map((id) => String(id || '').trim())
      .filter(Boolean)
      .sort(compareStableText)
    : [];
  const clickedAccountId =
    swapRouteMode === 'cross'
      ? String(activeBookHubId || availableAccountIds[0] || '')
      : orderbookScopeMode === 'aggregated'
        ? String(availableAccountIds.find((id) => hubAccountIds.includes(id)) || '')
        : String(selectedBookAccountId || availableAccountIds.find((id) => hubAccountIds.includes(id)) || '');
  if (!clickedAccountId) {
    submitError = 'Pick a priced level from a connected account.';
    return;
  }
  if (swapRouteMode === 'cross') {
    const takeableSide: BookSide = activeCrossMarket?.sourceIsBase ? 'bid' : 'ask';
    if (side !== takeableSide) {
      return;
    }
    // Target hub may own the cross-j book; source capacity remains on activeOrderAccountId.
  } else if (orderbookScopeMode === 'aggregated') {
    createOrderAccountId = clickedAccountId;
  } else {
    selectedBookAccountId = clickedAccountId;
    createOrderAccountId = clickedAccountId;
  }
  const nextGiveToken = side === 'ask' ? pair.quoteTokenId : pair.baseTokenId;
  const nextWantToken = side === 'ask' ? pair.baseTokenId : pair.quoteTokenId;
  setSwapTokens(nextGiveToken, nextWantToken, swapRouteMode === 'cross');
  const priceTicks = parsedPriceTicks;
  selectedOrderLevel = {
    side,
    priceTicks,
    displayPrice: typeof event.detail.displayPrice === 'string' ? event.detail.displayPrice : '',
    inputPriceTicks: parseDisplayPriceTicks(typeof event.detail.displayPrice === 'string' ? event.detail.displayPrice : '', priceTicks),
    baseTokenId: pair.baseTokenId,
    quoteTokenId: pair.quoteTokenId,
    accountId: clickedAccountId,
    accountIds: availableAccountIds,
  };
  tradeSide = side === 'ask' ? 'buy-base' : 'sell-base';
  applyOrderPercent(100);
}
function resolveSuggestedInitialPriceTicks(): bigint | null {
  if (selectedOrderLevel) return null;
  if (String(orderbookSnapshot?.pairId || '').trim() !== String(orderbookPairId || '').trim()) return null;
  const activeMode = orderMode !== 'none' ? orderMode : tradeSide;
  if (activeMode === 'buy-base') {
    const ask = orderbookSnapshot.asks?.[0]?.price ?? 0n;
    return ask > 0n ? ask : null;
  }
  const bid = orderbookSnapshot.bids?.[0]?.price ?? 0n;
  return bid > 0n ? bid : null;
}
$: if (!hasAutoSuggestedInitialPrice && !hasUserEditedPriceInput && !priceRatioInput && orderbookSnapshot.updatedAt > 0) {
  const suggestedTicks = resolveSuggestedInitialPriceTicks();
  if (suggestedTicks && suggestedTicks > 0n) {
    priceRatioInput = formatPriceTicks(suggestedTicks);
    hasAutoSuggestedInitialPrice = true;
  }
}
function resolveSignerId(entityId: string): string {
  const projectedSignerId = resolveProjectedSignerId(entityId);
  if (projectedSignerId) return projectedSignerId;
  if (runtimeEnv && activeXlnFunctions?.resolveEntityProposerId) {
    const proposerId = activeXlnFunctions.resolveEntityProposerId(runtimeEnv, entityId, 'swap-panel');
    if (proposerId) return proposerId;
  }
  if (runtimeEnv) return requireSignerIdForEntity(runtimeEnv, entityId, 'swap-panel');
  const normalized =
    String(entityId || 'unknown')
      .trim()
      .toLowerCase() || 'unknown';
  throw new Error(`No signer available for entity ${normalized} (swap-panel)`);
}
function getTokenDecimals(tokenIdValue: number): number {
  if (!activeXlnFunctions) throw new Error(`TOKEN_METADATA_READER_UNAVAILABLE:token:${tokenIdValue}`);
  return requireTokenDecimals(activeXlnFunctions.getTokenInfo(tokenIdValue).decimals, `token:${tokenIdValue}`);
}
function quoteFromBase(baseAmount: bigint, priceTicks: bigint, baseDecimals: number, quoteDecimals: number): bigint {
  if (baseAmount <= 0n || priceTicks <= 0n) return 0n;
  const baseScale = 10n ** BigInt(Math.max(0, baseDecimals));
  const quoteScale = 10n ** BigInt(Math.max(0, quoteDecimals));
  return (baseAmount * priceTicks * quoteScale) / (ORDERBOOK_PRICE_SCALE * baseScale);
}
function baseFromQuote(quoteAmount: bigint, priceTicks: bigint, baseDecimals: number, quoteDecimals: number): bigint {
  if (quoteAmount <= 0n || priceTicks <= 0n) return 0n;
  const baseScale = 10n ** BigInt(Math.max(0, baseDecimals));
  const quoteScale = 10n ** BigInt(Math.max(0, quoteDecimals));
  return (quoteAmount * ORDERBOOK_PRICE_SCALE * baseScale) / (priceTicks * quoteScale);
}
function prepareCanonicalOrder(rawGiveAmount: bigint, rawWantAmount: bigint): PreparedSwapOrderLike | null {
  if ((activeIsLive && !swapCatalogReady) || !activeXlnFunctions?.isReady || !activeXlnFunctions?.prepareSwapOrder) return null;
  const explicitPriceTicks = selectedOrderLevel?.inputPriceTicks && selectedOrderLevel.inputPriceTicks > 0n ? selectedOrderLevel.inputPriceTicks : limitPriceTicks;
  const crossSide = swapRouteMode === 'cross' && activeCrossMarket ? ((activeCrossMarket.sourceIsBase ? 1 : 0) as 0 | 1) : undefined;
  return prepareSwapOrderFromSnapshot({ giveToken, wantToken, giveAmount: rawGiveAmount, wantAmount: rawWantAmount, giveTokenDecimals, wantTokenDecimals, explicitPriceTicks, crossSide, requantizeAtLimitPrice });
}
$: activeCrossMarket = (() => {
  if (swapRouteMode !== 'cross' || !selectedCrossTarget) return null;
  if (!Number.isFinite(giveToken) || !Number.isFinite(wantToken) || giveToken <= 0 || wantToken <= 0) return null;
  const market = deriveCanonicalCrossJurisdictionMarketForLegs(
    getReplicaJurisdictionRef(currentReplica),
    giveToken,
    selectedCrossTarget.targetJurisdictionRef,
    wantToken,
  ) as CrossMarketView;
  if (!market.sourceKey || !market.targetKey || market.sourceKey === market.targetKey) return null;
  return market;
})();
$: parsedOrderbookPair = (() => {
  if (swapRouteMode === 'cross' && activeCrossMarket) {
    return {
      baseTokenId: activeCrossMarket.sourceIsBase ? giveToken : wantToken,
      quoteTokenId: activeCrossMarket.sourceIsBase ? wantToken : giveToken,
    };
  }
  return selectedPair ? { baseTokenId: selectedPair.baseTokenId, quoteTokenId: selectedPair.quoteTokenId } : null;
})();
$: orderbookPairId = swapRouteMode === 'cross' && activeCrossMarket ? activeCrossMarket.venueId : selectedPair?.pairId || '1/2';
$: orderMode = parsedOrderbookPair
  ? swapRouteMode === 'cross' && activeCrossMarket
    ? activeCrossMarket.sourceIsBase
      ? 'sell-base'
      : 'buy-base'
    : tradeSide
  : 'none';
$: {
  const nextPriceContextSignature = [swapRouteMode, liveSelectedRouteValue, activeBookHubId, orderbookPairId, giveToken, wantToken, orderMode].join('::');
  if (nextPriceContextSignature !== lastPriceContextSignature) {
    lastPriceContextSignature = nextPriceContextSignature;
    if (preservePriceOnNextContextChange) {
      preservePriceOnNextContextChange = false;
    } else if (!selectedOrderLevel) {
      priceRatioInput = '';
      hasAutoSuggestedInitialPrice = false;
      hasUserEditedPriceInput = false;
    }
  }
}
$: baseTokenId = parsedOrderbookPair?.baseTokenId ?? giveToken;
$: quoteTokenId = parsedOrderbookPair?.quoteTokenId ?? wantToken;
$: quoteTokenSymbol =
  swapRouteMode === 'cross' && activeCrossMarket?.sourceIsBase ? liveTargetTokenSymbol(quoteTokenId) : liveTokenSymbol(quoteTokenId);
$: orderbookPairDisplayLabel =
  swapRouteMode === 'cross' && activeCrossMarket
    ? crossOrderbookPairLabel(
        baseTokenId,
        jurisdictionLabelForAssetKey(activeCrossMarket.baseKey),
        quoteTokenId,
        jurisdictionLabelForAssetKey(activeCrossMarket.quoteKey),
        activeCrossMarket.sourceIsBase ? liveTokenSymbol : liveTargetTokenSymbol,
        activeCrossMarket.sourceIsBase ? liveTargetTokenSymbol : liveTokenSymbol,
      )
    : sameOrderbookPairLabel(baseTokenId, quoteTokenId, sourceJurisdictionLabel, liveTokenSymbol);
$: orderbookPairOptions =
  (activeOrderAccountId, selectedBookAccountId, createOrderAccountId, sourceJurisdictionLabel, targetJurisdictionLabel,
  swapRouteMode, selectedRouteOption, selectedCrossTarget, liveSelectedRouteValue, giveToken, wantToken,
  sourceTokenCatalog, targetTokenCatalog, activeIsLive, buildOrderbookPairOptions());
$: orderbookPairSelectValue = (() => {
  if (swapRouteMode === 'cross') {
    const exactCrossValue = selectedRouteOption
      ? `cross:${liveSelectedRouteValue}:${selectedRouteOption.sourceJurisdictionRef}:${giveToken}:${selectedRouteOption.targetJurisdictionRef}:${wantToken}`
      : '';
    return (
      orderbookPairOptions.find((option) => option.value === exactCrossValue)?.value ||
      orderbookPairOptions.find((option) => option.mode === 'cross' && option.pairId === orderbookPairId)?.value ||
      ''
    );
  }
  const exactSameValue = selectedPair ? `same:${selectedPair.pairId}` : '';
  return (
    orderbookPairOptions.find((option) => option.value === exactSameValue)?.value ||
    orderbookPairOptions.find((option) => option.mode === 'same' && option.pairId === orderbookPairId)?.value ||
    ''
  );
})();
$: swapDecimals = resolveSwapPanelDecimals({
  sourceCatalog: sourceTokenCatalog, targetCatalog: targetTokenCatalog,
  sourceError: sourceCatalogError, targetError: targetCatalogError,
  isLive: activeIsLive, isCross: swapRouteMode === 'cross',
  sourceIsBase: activeCrossMarket ? activeCrossMarket.sourceIsBase : null,
  giveToken, wantToken, baseTokenId, quoteTokenId, previewDecimals: getTokenDecimals,
});
$: swapCatalogReady = swapDecimals.catalogReady;
$: giveTokenDecimals = swapDecimals.give;
$: wantTokenDecimals = swapDecimals.want;
$: baseTokenDecimals = swapDecimals.base;
$: quoteTokenDecimals = swapDecimals.quote;
$: formatSourceAmount = (amount: bigint, tokenIdValue: number): string =>
  catalogTokenAmount(sourceTokenCatalog, amount, tokenIdValue, activeIsLive, getTokenDecimals, formatSwapTokenAmount);
$: formatTargetAmount = (amount: bigint, tokenIdValue: number): string =>
  swapRouteMode === 'cross' && tokenIdValue === wantToken
    ? catalogTokenAmount(targetTokenCatalog, amount, tokenIdValue, activeIsLive, getTokenDecimals, formatSwapTokenAmount)
    : formatSourceAmount(amount, tokenIdValue);
$: orderbookSizeDisplayScale = orderbookLotsDisplayScale(baseTokenDecimals);
$: limitPriceTicks = parseDisplayPriceTicks(priceRatioInput, 0n);
$: giveAmount = activeIsLive && !swapCatalogReady ? 0n : parseDecimalAmountToBigInt(orderAmountInput, giveTokenDecimals);
$: wantAmount = (() => {
  if ((activeIsLive && !swapCatalogReady) || giveAmount <= 0n || !limitPriceTicks || limitPriceTicks <= 0n || !parsedOrderbookPair) return 0n;
  if (orderMode === 'sell-base') {
    return quoteFromBase(giveAmount, limitPriceTicks, baseTokenDecimals, quoteTokenDecimals);
  }
  if (orderMode === 'buy-base') {
    return baseFromQuote(giveAmount, limitPriceTicks, baseTokenDecimals, quoteTokenDecimals);
  }
  return 0n;
})();
// Svelte cannot infer dependencies read inside prepareCanonicalOrder().
// List every preparation input here so a token/venue/level transition cannot
// leave a stale null prepared order after the amount DOM value is already live.
$: preparedOrder =
  activeIsLive && !swapCatalogReady
    ? null
    : (activeXlnFunctions, swapCatalogReady, giveToken, wantToken, giveTokenDecimals, wantTokenDecimals, selectedOrderLevel, limitPriceTicks, prepareCanonicalOrder(giveAmount, wantAmount));
$: canonicalPriceTicks = preparedOrder?.priceTicks ?? limitPriceTicks;
$: canonicalGiveAmount = preparedOrder?.effectiveGive ?? 0n;
$: canonicalWantAmount = preparedOrder?.effectiveWant ?? 0n;
$: displayedSwapNetAuthorization = (() => {
  swapRuntimeView;
  if (canonicalWantAmount <= 0n) return null;
  if (swapRouteMode === 'cross') return { maxFee: 0n, minNetReceive: canonicalWantAmount };
  const profile = getHubProfile(activeOrderAccountId);
  const bps = profile?.metadata?.swapTakerFeeBps;
  if (!activeXlnFunctions?.deriveSwapNetAuthorization || !Number.isSafeInteger(bps)) return null;
  return activeXlnFunctions.deriveSwapNetAuthorization(canonicalWantAmount, Number(bps));
})();
$: historyTokenDecimals = (tokenIdValue: number): number | null =>
  activeIsLive ? findCatalogTokenDecimals(sourceTokenCatalog, tokenIdValue) : getTokenDecimals(tokenIdValue);
$: historyDeps = { resolvePairOrientation, getTokenDecimals: historyTokenDecimals, quoteFromBase };
$: liveTokenInfo = (tokenIdValue: number) =>
  activeIsLive ? sourceTokenCatalog?.find((entry) => entry.tokenId === tokenIdValue) : activeXlnFunctions?.getTokenInfo?.(tokenIdValue);
$: getRemainingOfferUsdForPanel = (offer: SwapOfferLike): number => remainingOfferUsd(offer, liveTokenInfo);
$: isDustOpenOfferForPanel = (offer: SwapOfferLike): boolean => isDustOpenOffer(offer, MIN_ORDER_NOTIONAL_USD, liveTokenInfo);
$: routeFilteredOpenOffers = (Array.isArray(activeOffers) ? activeOffers : []).filter((offer: SwapOfferLike) => {
  // Cross orders are Entity-owned routes; the committed route projection below owns their lifecycle display.
  return !offer.crossJurisdiction;
});
$: crossOrders = [...(currentReplica?.state.crossJurisdictionSwaps?.values() ?? [])].filter(route =>
  route.source.entityId.toLowerCase() === sourceEntityIdValue || route.target.counterpartyEntityId.toLowerCase() === sourceEntityIdValue,
);
$: if (activeIsLive && (!runtimeEnv || Boolean($xlnInstance))) {
  const nowMs = Date.now();
  for (const route of crossOrders) {
    for (const [jRef, entId] of [[route.source.jurisdiction, route.source.entityId], [route.target.jurisdiction, route.target.counterpartyEntityId || route.target.entityId]] as const) {
      if (!jRef || !entId || catalogByJurisdiction.has(jRef) || pendingJurisdictionCatalogs.has(jRef) || (failedJurisdictionCatalogUntil.get(jRef) ?? 0) > nowMs) continue;
      pendingJurisdictionCatalogs.add(jRef);
      void loadSwapCatalog(entId).then(tokens => { failedJurisdictionCatalogUntil.delete(jRef); cacheJurisdictionCatalog(jRef, tokens); }, () => { failedJurisdictionCatalogUntil.set(jRef, Date.now() + 10_000); }).finally(() => pendingJurisdictionCatalogs.delete(jRef));
    }
  }
}
$: formatCrossAmount = (amount: bigint, tokenIdValue: number, jurisdiction: string): string =>
  catalogTokenAmount(catalogByJurisdiction.get(jurisdiction) ?? null, amount, tokenIdValue, activeIsLive, getTokenDecimals, formatSwapTokenAmount);
$: crossTokenSymbol = (tokenIdValue: number, jurisdiction: string): string =>
  catalogTokenSymbol(catalogByJurisdiction.get(jurisdiction) ?? null, tokenIdValue, activeIsLive, tokenSymbol);
function crossNetworkLabel(stackId: string): string {
  const candidate = swapRuntimeView.localReplicas.find(entry => getReplicaJurisdictionRef(entry).toLowerCase() === stackId.toLowerCase());
  return candidate ? getReplicaJurisdictionName(candidate) : normalizeJurisdictionDisplayName(stackId);
}
$: openOrders = [...(Array.isArray(routeFilteredOpenOffers) ? routeFilteredOpenOffers : [])].sort((a: SwapOfferLike, b: SwapOfferLike) => {
  const aDust = isDustOpenOfferForPanel(a);
  const bDust = isDustOpenOfferForPanel(b);
  if (aDust !== bDust) return aDust ? 1 : -1;
  const aCreated = BigInt(a.createdHeight);
  const bCreated = BigInt(b.createdHeight);
  if (aCreated === bCreated) return compareStableText(String(a.offerId), String(b.offerId));
  return aCreated > bCreated ? -1 : 1;
});
$: ownOrderbookEntityIds = Array.from(
  new Set(
    [sourceEntityIdValue, ...(selectedCrossTarget?.targetEntityId ? [selectedCrossTarget.targetEntityId] : [])]
      .map((id) =>
        String(id || '')
          .trim()
          .toLowerCase(),
      )
      .filter(Boolean),
  ),
);
$: {
  currentReplica;
  activeXlnFunctions;
  swapHistoryItems;
  offerLifecycles = swapHistoryItems;
  closedOfferLifecycles = offerLifecycles.filter((lifecycle) => lifecycle.closed);
}
function getOfferSideLabelForPanel(offer: OfferLike): 'Ask' | 'Bid' {
  return offerSideLabel(offer, resolvePairOrientation);
}
function getOfferPriceTicksForPanel(offer: OfferLike): bigint {
  return offerPriceTicks(offer, computeSwapPriceTicksSafe);
}
$: closedOrderViews = buildClosedOrderViews(closedOfferLifecycles, {
  ...historyDeps,
  tokenSymbol: liveTokenSymbol,
  filledDisplayPpmThreshold: FILLED_DISPLAY_PPM_THRESHOLD,
});
$: filteredClosedOrderViews =
  closedOrderStatusFilter === 'all'
    ? Array.isArray(closedOrderViews)
      ? closedOrderViews
      : []
    : (Array.isArray(closedOrderViews) ? closedOrderViews : []).filter((order) => order.status === closedOrderStatusFilter);
$: offerPriceImprovementByKey = buildOfferPriceImprovementByKey(offerLifecycles, historyDeps);
$: totalPriceImprovementSummary = buildTotalPriceImprovementSummary(offerLifecycles, {
  ...historyDeps,
  formatAmount: formatSourceAmount,
  tokenSymbol: liveTokenSymbol,
});
$: if (pendingSwapFeedbackOfferId) {
  if (pendingSwapFeedback && pendingSwapFeedback.entityId === sourceEntityIdValue) {
    const account = currentReplica?.state.accounts.get(pendingSwapFeedback.lifecycle.accountId);
    if (account) pendingSwapFeedback = {
      ...pendingSwapFeedback,
      lifecycle: observeSwapCompletion(
        pendingSwapFeedback.lifecycle, account.currentFrame,
        !account.state.swapOffers.has(pendingSwapFeedbackOfferId),
      ),
    };
  }
  const observedClosed = pendingSwapFeedback?.lifecycle.closed && hasCompleteSwapCompletion(pendingSwapFeedback.lifecycle)
    ? buildClosedOrderViews([pendingSwapFeedback.lifecycle], {
        ...historyDeps, tokenSymbol: liveTokenSymbol, filledDisplayPpmThreshold: FILLED_DISPLAY_PPM_THRESHOLD,
      })
    : [];
  const closed = [...closedOrderViews, ...observedClosed].find((order) => order.offerId === pendingSwapFeedbackOfferId);
  if (closed) {
    const stpBlockingOrderId = extractStpBlockingOrderId(closed.closeComment);
    if (closed.status === 'filled' && closed.filledPercent >= 99.99) {
      swapCompletionModal = {
        offerId: closed.offerId,
        side: closed.side,
        pairLabel: closed.pairLabel,
        filledGiveAmount: closed.filledGiveAmount,
        filledWantAmount: closed.filledWantAmount,
        giveTokenId: closed.giveTokenId,
        wantTokenId: closed.wantTokenId,
        priceImprovementAmount: closed.priceImprovementAmount,
        priceImprovementTokenId: closed.priceImprovementTokenId,
        feeAmount: closed.feeAmount,
        feeTokenId: closed.feeTokenId,
      };
      const improvementNote =
        closed.priceImprovementAmount > 0n
          ? ` with ${formatPriceImprovement(closed.priceImprovementAmount, closed.priceImprovementTokenId)} price improvement`
          : '';
      const feeNote = closed.feeAmount > 0n ? `. Fee: ${formatPriceImprovement(closed.feeAmount, closed.feeTokenId)}` : '';
      toasts.success(`Order placed and fully filled${improvementNote}${feeNote}`);
    } else if (closed.status === 'partial') {
      if (stpBlockingOrderId) {
        const feeNote = closed.feeAmount > 0n ? ` Fee: ${formatPriceImprovement(closed.feeAmount, closed.feeTokenId)}.` : '';
        toasts.info(
          `Swap partially filled (${closed.filledPercent.toFixed(2)}%). Remaining quantity was canceled to avoid matching your own order ${stpBlockingOrderId.slice(-8)}.${feeNote}`,
        );
      } else {
        const improvementNote =
          closed.priceImprovementAmount > 0n
            ? ` Price improvement: ${formatPriceImprovement(closed.priceImprovementAmount, closed.priceImprovementTokenId)}.`
            : '';
        const feeNote = closed.feeAmount > 0n ? ` Fee: ${formatPriceImprovement(closed.feeAmount, closed.feeTokenId)}.` : '';
        toasts.info(`Swap partially filled (${closed.filledPercent.toFixed(2)}%) and closed the remainder.${improvementNote}${feeNote}`);
      }
    } else if (closed.status === 'canceled') {
      if (stpBlockingOrderId) {
        toasts.info(`Swap was canceled to avoid matching your own order ${stpBlockingOrderId.slice(-8)}.`);
      } else {
        toasts.info('Swap was canceled without a fill.');
      }
    }
    pendingSwapFeedbackOfferId = '';
    pendingSwapFeedback = null;
  } else if (pendingSwapFeedback?.lifecycle.closed && !pendingSwapFeedback.lifecycle.complete) {
    toasts.info('Order closed. Open Closed orders for exact execution and fees.');
    pendingSwapFeedbackOfferId = '';
    pendingSwapFeedback = null;
  }
}
async function placeSwapOffer() {
  if (placingSwapOffer) return;
  const placementStartedAt = performance.now();
  placingSwapOffer = true;
  submitError = '';
  try {
    if (!activeIsLive) throw new Error('Swap actions are only available in LIVE mode');
    const sourceEntityId = sourceEntityIdValue;
    if (!sourceEntityId) throw new Error('No source entity selected');
    const signerId = sourceSignerIdValue || resolveSignerId(sourceEntityId);
    if (!signerId) throw new Error('No signer available for selected entity');
    const resolvedCounterparty = resolveCounterpartyId(activeOrderAccountId);
    if (!resolvedCounterparty) {
      throw new Error('Select counterparty from your account list');
    }
    const capturedAdapter = getRuntimeControllerAdapter();
    const capturedRuntimeId = String(capturedAdapter?.runtimeId || $runtimeControllerHandle.runtimeId || $runtimeControllerHandle.id || '').trim().toLowerCase();
    const submitted = {
      sourceEntityId, signerId, resolvedCounterparty, activeOrderAccountId, placementMode: swapRouteMode, liveSelectedRouteValue,
      targetRoute: selectedCrossTarget, sourceJurisdictionRef: getReplicaJurisdictionRef(currentReplica),
      capturedAdapter, capturedRuntimeId,
      orderAmountInput, priceRatioInput, giveAmount, wantAmount, selectedOrderLevel, activeCrossMarket, giveTokenId, wantTokenId,
      previewedCreditLimit: swapRouteMode === 'cross' ? crossAutoInboundCreditTarget : autoInboundCreditTarget,
      displayedNetAuth: displayedSwapNetAuthorization,
      sourceHubFeeBps: swapRouteMode === 'same' ? (getHubProfile(resolvedCounterparty)?.metadata?.swapTakerFeeBps ?? null) : null,
      previewGiveDecimals: giveTokenDecimals, previewWantDecimals: wantTokenDecimals,
      previewGiveSymbol: giveTokenSymbol, previewWantSymbol: wantTokenSymbol, previewCatalogReady: swapCatalogReady,
      canAutoPrepareInboundCapacity, canAutoPrepareCrossInboundCapacity,
    } as const;
    if (submitted.placementMode === 'same' && (!submitted.displayedNetAuth || !Number.isSafeInteger(submitted.sourceHubFeeBps))) {
      throw new Error('Hub swap fee policy is not available. Review the quote before confirming.');
    }
    const assertSnapshotCurrent = () => {
      const liveAdapter = getRuntimeControllerAdapter();
      const liveRuntimeId = String(liveAdapter?.runtimeId || $runtimeControllerHandle.runtimeId || $runtimeControllerHandle.id || '').trim().toLowerCase();
      if (
        liveAdapter !== submitted.capturedAdapter ||
        (submitted.capturedRuntimeId && liveRuntimeId !== submitted.capturedRuntimeId)
      ) {
        throw new Error('Runtime session changed while preparing order. Review and confirm again.');
      }
      if (
        sourceEntityIdValue !== submitted.sourceEntityId || activeOrderAccountId !== submitted.activeOrderAccountId ||
        orderAmountInput !== submitted.orderAmountInput || priceRatioInput !== submitted.priceRatioInput ||
        giveTokenId !== submitted.giveTokenId || wantTokenId !== submitted.wantTokenId ||
        swapRouteMode !== submitted.placementMode || selectedCrossTarget?.value !== submitted.targetRoute?.value
      ) {
        throw new Error('Order parameters changed while verifying token metadata. Review and confirm again.');
      }
      if (
        submitted.placementMode === 'same' &&
        (getHubProfile(submitted.resolvedCounterparty)?.metadata?.swapTakerFeeBps ?? null) !== submitted.sourceHubFeeBps
      ) {
        throw new Error('Hub swap fee policy changed while preparing order. Review the updated fee and minimum receive before confirming.');
      }
    };
    const committedSourceReplicaPromise = readCommittedEntityReplica(submitted.sourceEntityId);
    const giveToken = Number.parseInt(submitted.giveTokenId, 10);
    const wantToken = Number.parseInt(submitted.wantTokenId, 10);
    if (!Number.isFinite(giveToken) || !allowedSwapTokenIds.has(giveToken)) throw new Error('Invalid give token');
    if (!Number.isFinite(wantToken) || !allowedSwapTokenIds.has(wantToken)) throw new Error('Invalid want token');
    if (giveToken === wantToken && submitted.placementMode === 'same') throw new Error('Give token and want token must be different');
    if (submitted.placementMode === 'cross' && !submitted.targetRoute) throw new Error('Select target jurisdiction account.');
    const [sourceCatalog, targetCatalog] = await Promise.all([
      loadSwapCatalog(submitted.sourceEntityId, submitted.signerId),
      submitted.placementMode === 'cross' && submitted.targetRoute
        ? loadSwapCatalog(submitted.targetRoute.targetEntityId, submitted.targetRoute.targetSignerId)
        : Promise.resolve(null),
    ]);
    assertSnapshotCurrent();
    const verifiedGiveDecimals = findCatalogTokenDecimals(sourceCatalog, giveToken);
    const resolvedTargetCatalog = submitted.placementMode === 'cross' ? targetCatalog : sourceCatalog;
    const verifiedWantDecimals = findCatalogTokenDecimals(resolvedTargetCatalog, wantToken);
    const verifiedGiveDisplay = catalogTokenSymbol(sourceCatalog, giveToken, true, tokenSymbol);
    const verifiedWantDisplay = catalogTokenSymbol(resolvedTargetCatalog, wantToken, true, tokenSymbol);
    if (verifiedGiveDecimals === null || verifiedWantDecimals === null) throw new Error(`TOKEN_METADATA_UNAVAILABLE:${giveToken}:${wantToken}`);
    if (
      !submitted.previewCatalogReady || verifiedGiveDecimals !== submitted.previewGiveDecimals || verifiedWantDecimals !== submitted.previewWantDecimals ||
      verifiedGiveDisplay !== submitted.previewGiveSymbol || verifiedWantDisplay !== submitted.previewWantSymbol
    ) {
      sourceTokenCatalog = sourceCatalog;
      cacheJurisdictionCatalog(submitted.sourceJurisdictionRef, sourceCatalog);
      if (submitted.placementMode === 'cross' && targetCatalog) {
        targetTokenCatalog = targetCatalog;
        if (submitted.targetRoute) cacheJurisdictionCatalog(submitted.targetRoute.targetJurisdictionRef, targetCatalog);
      }
      throw new Error('Depository token metadata updated. Review the quote and credit limit before confirming.');
    }
    if (submitted.giveAmount <= 0n || submitted.wantAmount <= 0n) throw new Error('Enter amount and limit price');
    if (!activeXlnFunctions?.isReady || !activeXlnFunctions?.prepareSwapOrder) throw new Error('SWAP_COMMAND_PLANNER_UNAVAILABLE');
    const crossSubmitSide = submitted.placementMode === 'cross' && submitted.activeCrossMarket ? ((submitted.activeCrossMarket.sourceIsBase ? 1 : 0) as 0 | 1) : undefined;
    const explicitSubmitTicks = submitted.selectedOrderLevel?.inputPriceTicks && submitted.selectedOrderLevel.inputPriceTicks > 0n ? submitted.selectedOrderLevel.inputPriceTicks : parseDisplayPriceTicks(submitted.priceRatioInput, 0n);
    const prepared = prepareSwapOrderFromSnapshot({
      giveToken, wantToken, giveAmount: submitted.giveAmount, wantAmount: submitted.wantAmount,
      giveTokenDecimals: verifiedGiveDecimals, wantTokenDecimals: verifiedWantDecimals,
      explicitPriceTicks: explicitSubmitTicks, crossSide: crossSubmitSide, requantizeAtLimitPrice,
    });
    if (!prepared) throw new Error('Order does not fit canonical lot/tick constraints');
    let effectiveGiveAmount = prepared.effectiveGive;
    let effectiveWantAmount = prepared.effectiveWant;
    let canonicalPriceTicks = parseDisplayPriceTicks(submitted.priceRatioInput, submitted.selectedOrderLevel?.inputPriceTicks || prepared.priceTicks);
    if (effectiveGiveAmount <= 0n || effectiveWantAmount <= 0n) throw new Error('Quantized order too small');
    const [committedSourceReplica, targetReplica] = await Promise.all([
      committedSourceReplicaPromise,
      submitted.targetRoute ? readCommittedEntityReplica(submitted.targetRoute.targetEntityId) : Promise.resolve(null),
    ]);
    assertSnapshotCurrent();
    const targetAccountExists = Boolean(submitted.targetRoute && hasReplicaAccount(targetReplica, submitted.targetRoute.targetHubEntityId));
    const liveValidation = {
      ...buildSwapValidationInput(submitted.resolvedCounterparty, giveToken, wantToken, effectiveGiveAmount, effectiveWantAmount, canonicalPriceTicks, {
        giveDecimals: verifiedGiveDecimals, wantDecimals: verifiedWantDecimals, giveSymbol: verifiedGiveDisplay, wantSymbol: verifiedWantDisplay,
        sourceCatalog, targetCatalog: resolvedTargetCatalog, routeMode: submitted.placementMode,
      }),
      entityId: submitted.sourceEntityId,
      accountIds: Array.from(committedSourceReplica?.state.accounts.keys() ?? []),
    };
    const liveValidationReason = submitted.placementMode === 'cross'
      ? validateCrossSwapForm(liveValidation, submitted.targetRoute, submitted.canAutoPrepareCrossInboundCapacity || !targetAccountExists, !targetAccountExists)
      : validateSwapForm(liveValidation);
    if (liveValidationReason && !(submitted.placementMode === 'same' && isInboundCapacityValidationError(liveValidationReason) && submitted.canAutoPrepareInboundCapacity)) {
      throw new Error(liveValidationReason);
    }
    if (!activeXlnFunctions?.planSwapCommand) throw new Error('SWAP_COMMAND_PLANNER_UNAVAILABLE');
    const { logicalTimestamp: logicalNow, logicalHeight } = resolveSwapLogicalClock(committedSourceReplica);
    // Setup is derived from the latest committed target Account, not the
    // asynchronously rendered workspace projection. Otherwise a second order
    // can enqueue openAccount after the first order already committed it,
    // turning harmless UI staleness into a fatal duplicate Entity command.
    const sourceJurisdictionRef = getReplicaJurisdictionRef(committedSourceReplica);
    if (!sourceJurisdictionRef) throw new Error('Source jurisdiction stack is not available.');
    if (submitted.placementMode === 'cross' && !submitted.targetRoute) throw new Error('Select target jurisdiction account.');
    const sourceHubSignerId = resolveSignerId(submitted.resolvedCounterparty);
    const sourcePartyRoles = requireSwapPartyRoles(committedSourceReplica, submitted.resolvedCounterparty, 'SOURCE');
    const targetCommandParty = submitted.targetRoute
      ? {
          entityId: submitted.targetRoute.targetEntityId, signerId: submitted.targetRoute.targetSignerId,
          hubEntityId: submitted.targetRoute.targetHubEntityId, hubSignerId: resolveSignerId(submitted.targetRoute.targetHubEntityId),
          jurisdiction: submitted.targetRoute.targetJurisdictionRef,
          ...requireSwapPartyRoles(targetReplica, submitted.targetRoute.targetHubEntityId, 'TARGET'),
          account: targetReplica?.state?.accounts?.get?.(submitted.targetRoute.targetHubEntityId)?.state ?? null,
        }
      : null;
    const commandPlan = submitted.placementMode === 'same'
      ? planSameJSwapCommand({
          committedSourceReplica, runtimeView: swapRuntimeView,
          source: { entityId: submitted.sourceEntityId, signerId: submitted.signerId, jurisdiction: sourceJurisdictionRef },
          hub: { entityId: submitted.resolvedCounterparty, signerId: sourceHubSignerId, profile: getHubProfile(submitted.resolvedCounterparty) },
          roles: { entityRoleEvidence: sourcePartyRoles.entityRoleEvidence, hubRoleEvidence: sourcePartyRoles.hubRoleEvidence },
          tokens: { giveTokenId: giveToken, giveTokenDecimals: verifiedGiveDecimals, wantTokenId: wantToken, wantTokenDecimals: verifiedWantDecimals },
          giveAmount: submitted.giveAmount, priceTicks: canonicalPriceTicks, routeValue: submitted.liveSelectedRouteValue,
          expectedWantAmount: effectiveWantAmount, logicalClock: { logicalTimestamp: logicalNow, logicalHeight },
          ...(submitted.displayedNetAuth ? { expectedNetAuthorization: submitted.displayedNetAuth } : {}),
          runtimeFunctions: activeXlnFunctions,
        })
      : activeXlnFunctions.planSwapCommand({
          mode: 'cross', logicalTimestamp: logicalNow, logicalHeight, routeValue: submitted.liveSelectedRouteValue,
          giveTokenId: giveToken, giveTokenDecimals: verifiedGiveDecimals, wantTokenId: wantToken, wantTokenDecimals: verifiedWantDecimals,
          giveAmount: submitted.giveAmount, priceTicks: canonicalPriceTicks, maxFee: 0n, minNetReceive: effectiveWantAmount,
          source: {
            entityId: submitted.sourceEntityId, signerId: submitted.signerId, hubEntityId: submitted.resolvedCounterparty, hubSignerId: sourceHubSignerId,
            jurisdiction: sourceJurisdictionRef, entityRoleEvidence: sourcePartyRoles.entityRoleEvidence, hubRoleEvidence: sourcePartyRoles.hubRoleEvidence,
            committedRoles: sourcePartyRoles.committedRoles, account: committedSourceReplica.state.accounts.get(submitted.resolvedCounterparty)?.state ?? null,
          },
          ...(targetCommandParty ? { target: targetCommandParty, allowOpenTargetAccount: !targetAccountExists } : {}),
          expiresInMs: 24 * 60 * 60 * 1_000,
        });
    const offerId = commandPlan.offerId;
    assertPlannedCreditLimitWithinPreview(commandPlan.mode === 'cross' ? commandPlan.targetSetupInput : commandPlan.runtimeInput, submitted.previewedCreditLimit);
    effectiveGiveAmount = commandPlan.preparedOrder.effectiveGive;
    effectiveWantAmount = commandPlan.preparedOrder.effectiveWant;
    canonicalPriceTicks = commandPlan.preparedOrder.priceTicks;
    const crossJurisdiction = commandPlan.crossJurisdictionIntent;
    pendingSwapFeedback = commandPlan.mode === 'same'
      ? { entityId: submitted.sourceEntityId, lifecycle: {
          key: offerLifecycleKey(submitted.resolvedCounterparty, offerId), offerId, accountId: submitted.resolvedCounterparty,
          giveTokenId: giveToken, wantTokenId: wantToken,
          giveAmount: effectiveGiveAmount, wantAmount: effectiveWantAmount, priceTicks: canonicalPriceTicks,
          createdAt: logicalNow, lastUpdatedAt: logicalNow,
          closed: false, resolves: [], cancelRequested: false,
          observedHeight: committedSourceReplica.state.accounts.get(submitted.resolvedCounterparty)!.currentHeight,
          complete: true, seenOpen: false,
        } }
      : null;
    pendingSwapFeedbackOfferId = offerId;
    if (commandPlan.mode === 'cross') {
      if (!submitted.targetRoute) throw new Error('SWAP_COMMAND_TARGET_REQUIRED');
      const crossSubmitStartedAt = performance.now();
      performance.measure('xln.cross_j.handler_to_plan', {
        start: placementStartedAt,
        end: crossSubmitStartedAt,
      });
      if (commandPlan.targetSetupInput) {
        const prewarmStartedAt = performance.now();
        await prewarmCounterpartyProfiles(runtimeEnv, [submitted.targetRoute.targetHubEntityId]);
        performance.measure('xln.cross_j.profile_prewarm', {
          start: prewarmStartedAt,
          end: performance.now(),
        });
        assertSnapshotCurrent();
      }
      const sessionOptions = {
        expectedAdapter: submitted.capturedAdapter,
        ...(submitted.capturedRuntimeId ? { expectedRuntimeId: submitted.capturedRuntimeId } : {}),
      };
      const runtimeSubmitStartedAt = performance.now();
      if (commandPlan.targetSetupInput) {
        // The command bus resolves only after the setup RuntimeInput reaches
        // WAL. The Runtime command API then re-checks the target Account from
        // authoritative committed state before it transports the intent.
        // Polling a UI projection here was both redundant and wrong: a focused
        // projection intentionally omits sibling Entity Account details.
        await submitRuntimeInput(commandPlan.targetSetupInput, sessionOptions);
      }
      await submitActiveCrossJurisdictionIntent(commandPlan.crossJurisdictionIntent, {
        waitForTargetReady: commandPlan.targetSetupInput !== null,
        ...sessionOptions,
      });
      performance.measure('xln.cross_j.runtime_submit', {
        start: runtimeSubmitStartedAt,
        end: performance.now(),
      });
      performance.measure('xln.cross_j.submit_total', {
        start: crossSubmitStartedAt,
        end: performance.now(),
      });
    } else {
      await submitRuntimeInput(commandPlan.runtimeInput, {
        expectedAdapter: submitted.capturedAdapter,
        ...(submitted.capturedRuntimeId ? { expectedRuntimeId: submitted.capturedRuntimeId } : {}),
      });
    }
    orderbookRefreshNonce += 1;
    if (crossJurisdiction) {
      toasts.success('Cross-j swap preparation submitted');
    }
    selectedOrderLevel = null;
    setOrderAmountInputValue('');
    priceRatioInput = '';
  } catch (error) {
    pendingSwapFeedbackOfferId = '';
    pendingSwapFeedback = null;
    logSwapDiagnostic('Swap offer placement failed', error);
    submitError = `Failed to place swap: ${toErrorMessage(error)}`;
  } finally {
    placingSwapOffer = false;
  }
}
async function cancelSwapOffer(offerId: string, accountId: string) {
  const sourceEntityId = sourceEntityIdValue;
  if (!sourceEntityId) return;
  try {
    if (!activeIsLive) throw new Error('Swap actions are only available in LIVE mode');
    const signerId = sourceSignerIdValue || resolveSignerId(sourceEntityId);
    if (!signerId) throw new Error('No signer available for selected entity');
    await submitEntityInputs([
      {
        entityId: sourceEntityId,
        signerId,
        entityTxs: [
          {
            type: 'proposeCancelSwap',
            data: {
              offerId,
              counterpartyEntityId: accountId,
            },
          },
        ],
      },
    ]);
    orderbookRefreshNonce += 1;
    toasts.info('Cancel request sent');
  } catch (error) {
    logSwapDiagnostic('Swap cancel request failed', error, { offerId, cancelAccountId: accountId });
    const message = toErrorMessage(error);
    submitError = `Failed to cancel: ${message}`;
    toasts.error(`Cancel failed: ${message}`);
  }
}
async function requestCrossClear(offerId: string, cancelRemainder = false) {
  const sourceEntityId = sourceEntityIdValue;
  if (!sourceEntityId) return;
  try {
    if (!activeIsLive) throw new Error('Swap actions are only available in LIVE mode');
    const signerId = sourceSignerIdValue || resolveSignerId(sourceEntityId);
    if (!signerId) throw new Error('No signer available for selected entity');
    await submitEntityInputs([
      {
        entityId: sourceEntityId,
        signerId,
        entityTxs: [
          {
            type: 'requestCrossJurisdictionClear',
            data: {
              orderId: offerId,
              cancelRemainder,
            },
          },
        ],
      },
    ]);
    orderbookRefreshNonce += 1;
    toasts.info(cancelRemainder ? 'Cross-j cancel + clear requested' : 'Cross-j clear requested');
  } catch (error) {
    logSwapDiagnostic('Cross-j swap clear request failed', error, { offerId, cancelRemainder });
    const message = toErrorMessage(error);
    submitError = `Failed to clear cross-j swap: ${message}`;
    toasts.error(`Clear failed: ${message}`);
  }
}
function formatAmountForInput(amount: bigint, tokenIdValue: number): string {
  return formatSwapTokenAmountForInput(amount, findCatalogTokenDecimals(sourceTokenCatalog, tokenIdValue) ?? getTokenDecimals(tokenIdValue));
}
function parseDisplayPriceTicks(displayPrice: string, defaultPriceTicks: bigint): bigint {
  return parseSwapDisplayPriceTicks(displayPrice, defaultPriceTicks);
}
function stepPrice(direction: 1 | -1): void {
  const current = parseDecimalAmountToBigInt(priceRatioInput || '0', ORDERBOOK_PRICE_DECIMALS);
  const step = 1n; // 1 tick = 0.0001
  const next = current + BigInt(direction) * step;
  if (next <= 0n) return;
  priceRatioInput = formatPriceTicks(next);
  hasUserEditedPriceInput = true;
  selectedOrderLevel = null;
}
function useMarketPrice(): void {
  const ticks = marketPriceTicks;
  if (!ticks || ticks <= 0n) return;
  priceRatioInput = formatPriceTicks(ticks);
  hasUserEditedPriceInput = true;
  selectedOrderLevel = null;
  submitError = '';
}
</script>
<svelte:window   />
<div
  class="swap-panel"
>
  <div class="trade-grid" class:book-open={showOrderbook}>
      <SwapTicket
        bind:showOrderbook
        bind:createOrderAccountId
        {selectedHubOptions}
        {handleSelectedHubChange}
        {hubJurisdictionLabel}
        {selectedSourceEntityValue}
        {sourceEntityOptions}
        {handleSourceEntityChange}
        {orderAmountInput}
        {handleOrderAmountInput}
        bind:giveTokenId
        {giveToken}
        {giveTokenOptions}
        {handleGiveTokenChange}
        {giveTokenSymbol}
        {formattedAvailableGiveAmount}
        {flipSwapTokens}
        bind:routeSelectElement
        bind:selectedRouteValue
        {visibleRouteOptions}
        {handleRouteSelectChange}
        bind:wantTokenId
        {wantTokenOptions}
        {handleWantTokenChange}
        {wantTokenSymbol}
        {wantAmount}
        {wantToken}
        formatAmount={formatTargetAmount}
        {targetCapacityLabel}
        maxFee={displayedSwapNetAuthorization?.maxFee ?? null}
        minNetReceive={displayedSwapNetAuthorization?.minNetReceive ?? null}
        {tokenClass}
        {tokenIconText}
        bind:priceRatioInput
        {quoteTokenSymbol}
        {handlePriceRatioInput}
        {stepPrice}
        {useMarketPrice}
        {marketPriceTicks}
        {marketPriceLabel}
        {giveTokenDecimals}
        {giveAmount}
        {canonicalGiveAmount}
        {routeSummaryLabel}
        {routePathLabel}
        {routeVenueDisplayLabel}
        {routeSummaryAssetsLabel}
        bind:routeDetailsOpen
        {swapRouteMode}
        {liveSelectedRouteValue}
        {routePathSourceLabel}
        {routePathTargetLabel}
        {selectedRouteLabel}
        {sourceRouteEntityLabel}
        {targetRouteEntityLabel}
        {showManualRouteRecommendation}
        {routedRouteRecommendations}
        {manualRouteEstimateLabel}
        {capacityWarning}
        {autoCapacityNote}
        {crossSwapSetupSteps}
        {placingSwapOffer}
        {swapActionDisabledReason}
        {placeSwapOffer}
        {swapSubmitLabel}
        {submitError}
      />
    {#if showOrderbook}
      <SwapOrderbookSection
        {activeBookHubId}
        {orderbookHubIds}
        {activeOrderAccountId}
        {selectedBookAccountId}
        {createOrderAccountId}
        selectedRouteSourceHub={selectedRouteOption?.sourceHubEntityId || ''}
        selectedRouteTargetHub={selectedRouteOption?.targetHubEntityId || ''}
        selectedCrossTargetHub={selectedCrossTarget?.targetHubEntityId || ''}
        {swapRouteMode}
        {orderbookPairSelectValue}
        {lastOrderbookPairSelectValue}
        {lastOrderbookPairSelectMode}
        {lastOrderbookPairSelectRoute}
        {lastOrderbookPairSelectCommit}
        {orderbookPairDisplayLabel}
        {orderbookPairOptions}
        {orderbookScopeMode}
        {visibleOrderbookHubIds}
        {activeOrderbookRelayUrl}
        {orderbookPairId}
        {orderbookDepth}
        {orderbookSourceLabels}
        {orderbookSourceAvatars}
        {ownOrderbookEntityIds}
        orderbookPriceScale={Number(ORDERBOOK_PRICE_SCALE)}
        {orderbookSizeDisplayScale}
        {orderMode}
        {orderbookRefreshNonce}
        {handleOrderbookPairSelectChange}
        {toggleOrderbookScope}
        {handleOrderbookLevelClick}
        {handleOrderbookSnapshot}
      />
    {/if}
  </div>
  <SwapOrderList
    bind:orderListTab
    bind:closedOrderStatusFilter
    {openOrders}
    {crossOrders}
    {sourceEntityIdValue}
    {crossNetworkLabel}
    {closedOrderViews}
    {filteredClosedOrderViews}
    {totalPriceImprovementSummary}
    closedHistoryLoading={swapHistoryLoading}
    closedHistoryHasMore={swapHistoryNextCursor !== null}
    onSelectClosedHistory={requestClosedSwapHistory}
    onLoadOlderClosedHistory={loadOlderSwapHistory}
    {offerPriceImprovementByKey}
    minOrderNotionalUsd={MIN_ORDER_NOTIONAL_USD}
    tokenSymbol={liveTokenSymbol}
    {resolvePairOrientation}
    {offerLifecycleKey}
    offerSideLabel={getOfferSideLabelForPanel}
    offerPriceTicks={getOfferPriceTicksForPanel}
    isDustOpenOffer={isDustOpenOfferForPanel}
    remainingOfferUsd={getRemainingOfferUsdForPanel}
    {formatPriceTicks}
    formatAmount={formatSourceAmount}
    {formatCrossAmount}
    {crossTokenSymbol}
    {formatPriceImprovement}
    {formatCloseComment}
    {formatOrderTime}
    {closedOrderStatusLabel}
    {closedOrderStatusTone}
    {cancelSwapOffer}
    {requestCrossClear}
  />
  {#if swapCompletionModal}
    <SwapCompletionDialog
      modal={swapCompletionModal}
      formatAmount={formatSourceAmount}
      tokenSymbol={liveTokenSymbol}
      {formatPriceImprovement}
      formatSwapFee={formatPriceImprovement}
      on:close={() => (swapCompletionModal = null)}
    />
  {/if}
</div>
