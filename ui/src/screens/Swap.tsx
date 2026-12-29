import type { TokenDecimals } from '@xln/core/account/tx/units';
import { LIMITS } from '@xln/core/config/constants';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { explainWalletError } from '@xln/frontend/lib/utils/ui/walletError';
import { HOME, PageHead } from '../components/PageHead';
import type { AccountState, RuntimeAdapterEntitySummary } from '@xln/core/node/api/public/runtime-module';
import { getJurisdictionStackId } from '@xln/core/node/api/public/runtime-module';
import { prepareSwapOrderForDimensions, requantizeRemainingSwapAtPriceForDimensions } from '@xln/core/books/swap/types';
import { crossNetworkSwapSignerError } from '@xln/core/entity/consensus/config-validation';
import { cappedPosition, tokenPosition } from '../components/rcpan/position';
import { limitNotes, VisualValue } from '../components/value/VisualValue';
import { TokenMark } from '../components/Marks';
import { Orderbook } from '../components/Orderbook';
import {
  quoteAtBestLevel,
  smallestGiveAtPrice,
  swapMinimumError,
  swapPriceBandError,
  useOrderbook,
} from '../runtime/financial/orderbook';
import { formatSwapFeePreview } from '../runtime/financial/orderbook-quote';
import { crossBookMarket } from '../runtime/financial/cross-book';
import { passedLimit, receiveLane } from '../runtime/financial/receive-capacity';
import { promised, waitingOrders } from '../runtime/financial/waiting-orders';
import { useCancelRequests } from '../runtime/financial/cancel-requests';
import { ownOrders } from '../runtime/financial/own-orders';
import { useSwapTokenCatalog } from '../runtime/financial/swap-assets/catalog';
import { projectSwapTargetAccount } from '../runtime/financial/swap-assets/metadata';
import { gossipProfile, knownGossipHubIds } from '../runtime/financial/roles';
import { Icon } from '../components/Icons';
import { accountChoices, entityChoice, tokenChoices } from '../components/choices';
import { Picker } from '../components/Picker';
import { CrossSwapGas } from '../components/GasNotice';
import { ManualSwapRoutes } from '../components/ManualSwapRoutes';
import { OutsideUsdLimit } from '../components/OutsideUsdLimit';
import { CrossOrderRow } from '../components/CrossOrderRow';
import { CrossQuote } from '../components/CrossQuote';
import { OwnOrderRow } from '../components/OwnOrderRow';
import { WaitingOrderRow } from '../components/WaitingOrderRow';
import { useAnswer, useSending } from '../runtime/open-forms';
import { useApp } from '../runtime/store';
import { switchActiveEntity } from '../runtime/entities';
import { getXLN, peekXLN } from '../runtime/xln-loader';
import { sendEntityTxs } from '../runtime/tx';
import {
  compatibleSwapHubs,
  hubTakerFeeBps,
  jurisdictionRef,
  liveCrossOrders,
  planSwap,
  readSwapAccount,
  submitSwapPlan,
} from '../runtime/financial/swap';
import { noticeOrderWaits } from '../runtime/financial/order-notice';
import { orderNoticeKey } from '../runtime/financial/outcomes';
import { PRICE_DECIMALS, amountInputText, formatMoment, formatMoney, formatLimit, parseAmount, parseLimitPrice } from '../runtime/format';
import { getTokenMeta } from '../runtime/token-meta';
import { resolvePickedLevelHub } from '../runtime/financial/relay-book-snapshot';
import { useEntityCore, useWallet, type AccountView } from '../runtime/views';
import { counterpartyFeePolicy, disputeView } from '../runtime/financial/manage';
import { knownTokenIds } from '../runtime/token-meta';
import { normalizeId } from '../runtime/financial/movement-projection';
import { describeSameJurisdictionSettlement } from '../runtime/financial/swap-settlement';
import { useI18n } from '../i18n/useI18n';

type Mode = 'same' | 'cross';

const without = (total: bigint, taken: bigint): bigint => (total > taken ? total - taken : 0n);

export function Swap() {
  const { t } = useI18n();
  const giveId = useId();
  const wantId = useId();
  const [params, setParams] = useSearchParams();
  const entityId = useApp(s => s.activeEntityId);
  const toast = useApp(s => s.toast);
  const commandReady = useApp(s => s.commandReady);
  const proMode = useApp(s => s.proMode);
  const hiddenOrders = useApp(s => s.hiddenOrders);
  const cancelAskedAt = useCancelRequests(s => s.askedAt);
  const wallet = useWallet(entityId);
  const xln = peekXLN();

  const hubs = useMemo(() => wallet.accounts.filter(account => account.isHub && !account.disputed), [wallet.accounts]);
  const mode: Mode = params.get('mode') === 'cross' ? 'cross' : 'same';
  const [hubId, setHubId] = useAnswer('swap.hubId', params.get('hub')?.toLowerCase() ?? '');
  // An explicit choice may have become unavailable since the draft was prepared.
  const hub = (hubId ? hubs.find(account => account.counterpartyId === hubId) : hubs[0]) ?? null;

  // Until a person chooses, the first two tokens that the network lists.
  const listed = knownTokenIds(useApp(s => s.tokenCatalog));
  const [pickedGive, setGiveTokenId] = useAnswer<number | null>('swap.giveTokenId', Number(params.get('give')) || null);
  const [pickedWant, setWantTokenId] = useAnswer<number | null>('swap.wantTokenId', Number(params.get('want')) || null);
  const giveTokenId: number = pickedGive ?? listed[0] ?? 0;
  const wantTokenId: number = pickedWant ?? listed[1] ?? 0;
  const [giveText, setGiveText] = useAnswer('swap.giveText', params.get('amount') ?? '');
  const [typedWantText, setWantTextState] = useAnswer('swap.typedWantText', '');
  // A typed or tapped limit price decides what is received; typing the received amount decides the price.
  const [limitText, setLimitText] = useAnswer<string | null>('swap.limitText', null);
  const limit = useMemo(() => parseLimitPrice(limitText), [limitText]);
  const setWantText = (text: string): void => {
    setLimitText(null);
    setWantTextState(text);
  };
  const switchMode = (next: Mode) => {
    if (next === mode) return;
    // A Desk quote belongs to the original book. Keep the hub, but drop that quote.
    setWantText('');
    const search = new URLSearchParams();
    if (hubId) search.set('hub', hubId);
    if (next === 'cross') search.set('mode', 'cross');
    setParams(search, { replace: true });
  };
  const [submitting, setSubmitting] = useState(false);
  useSending(submitting);
  // State changes only with the next render, and a second click may come before it.
  const placing = useRef(false);
  // The hub's book stays open, as in the SvelteKit panel; a level fills the ticket.
  const [showBook, setShowBook] = useState(true);
  // Default to the selected hub so the header and pricing stay aligned; click "All hubs" for the merged relay view.
  const [orderbookScope, setOrderbookScope] = useState<'aggregated' | 'selected'>('selected');
  const [cancelingId, setCancelingId] = useState<string | null>(null);

  // Cross-network: our entity on the other network and a hub that lives there.
  const otherEntities = useMemo(
    () =>
      wallet.summaries.filter(
        summary =>
          summary.signerId &&
          normalizeId(summary.entityId) !== wallet.entityId &&
          (summary.jurisdiction?.name || '') !== wallet.jurisdiction,
      ),
    [wallet.summaries, wallet.entityId, wallet.jurisdiction],
  );
  const [targetEntityId, setTargetEntityId] = useAnswer('swap.targetEntityId', '');
  const targetEntity =
    otherEntities.find(summary => normalizeId(summary.entityId) === targetEntityId) ?? otherEntities[0] ?? null;
  const targetHubs = useMemo(
    () =>
      wallet.summaries.filter(
        summary =>
          summary.isHub &&
          targetEntity &&
          hub &&
          compatibleSwapHubs(hub.counterpartyId, summary.entityId, wallet.summaries) &&
          (summary.jurisdiction?.name || '') === (targetEntity.jurisdiction?.name || '') &&
          normalizeId(summary.entityId) !== normalizeId(targetEntity.entityId),
      ),
    [wallet.summaries, targetEntity, hub],
  );
  const [targetHubId, setTargetHubId] = useAnswer('swap.targetHubId', '');
  const targetHub = targetHubs.find(summary => normalizeId(summary.entityId) === targetHubId) ?? targetHubs[0] ?? null;
  const targetEntityKey = targetEntity?.entityId ?? '';
  const targetHubKey = targetHub?.entityId ?? '';
  const targetCore = useEntityCore(mode === 'cross' && targetEntityKey ? targetEntityKey : null);
  const targetHeight = targetCore?.height;
  const [targetDoc, setTargetDoc] = useState<Awaited<ReturnType<typeof readSwapAccount>>>();
  const targetAccount = projectSwapTargetAccount(targetDoc);
  const [targetAccountError, setTargetAccountError] = useState('');
  useEffect(() => {
    setTargetDoc(undefined);
    setTargetAccountError('');
  }, [mode, targetEntityKey, targetHubKey]);

  useEffect(() => {
    if (mode !== 'cross' || !targetEntityKey || !targetHubKey) {
      setTargetDoc(undefined);
      return;
    }
    let cancelled = false;
    setTargetAccountError('');
    readSwapAccount(targetEntityKey, targetHubKey)
      .then(doc => {
        if (!cancelled) setTargetDoc(doc);
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setTargetDoc(undefined);
          setTargetAccountError(error instanceof Error ? error.message : String(error));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [mode, targetEntityKey, targetHubKey, targetHeight]);

  const sourceStack = jurisdictionRef(wallet.frame);
  const targetStack = targetEntity?.jurisdiction ? getJurisdictionStackId(targetEntity.jurisdiction) : '';
  const sourceTokens = useSwapTokenCatalog(wallet.entityId, wallet.signerId, sourceStack);
  const targetTokens = useSwapTokenCatalog(
    mode === 'cross' ? (targetEntity?.entityId ?? '') : '',
    mode === 'cross' ? (targetEntity?.signerId ?? '') : '',
    targetStack,
  );
  const receiveTokens = mode === 'cross' ? targetTokens : sourceTokens;
  const giveMeta = getTokenMeta(giveTokenId, sourceTokens.catalog);
  const wantMeta = getTokenMeta(wantTokenId, receiveTokens.catalog);
  // One listed token leaves nothing to trade it for inside this network.
  const onlyToken = mode === 'same' && sourceTokens.ready && sourceTokens.catalog.length === 1 ? sourceTokens.catalog[0] : undefined;
  const assetsReady =
    sourceTokens.ready &&
    receiveTokens.ready &&
    sourceTokens.catalog.some(token => token.tokenId === giveTokenId) &&
    receiveTokens.catalog.some(token => token.tokenId === wantTokenId);
  const crossMarket = useMemo(() => {
    if (mode !== 'cross' || !hub || !targetHub || !sourceStack || !targetStack) return null;
    return crossBookMarket(
      { jurisdiction: sourceStack, tokenId: giveTokenId, hubId: hub.counterpartyId },
      { jurisdiction: targetStack, tokenId: wantTokenId, hubId: targetHub.entityId },
    );
  }, [mode, hub, targetHub, sourceStack, targetStack, giveTokenId, wantTokenId]);
  const bookBaseId =
    crossMarket?.baseTokenId ??
    xln?.getSwapPairOrientation?.(giveTokenId, wantTokenId).baseTokenId ??
    Math.max(giveTokenId, wantTokenId);
  const bookMetadata = crossMarket
    ? { base: crossMarket.sourceIsBase ? giveMeta : wantMeta, quote: crossMarket.sourceIsBase ? wantMeta : giveMeta }
    : {
        base: getTokenMeta(bookBaseId, sourceTokens.catalog),
        quote: getTokenMeta(bookBaseId === giveTokenId ? wantTokenId : giveTokenId, sourceTokens.catalog),
      };
  const bookHubId = crossMarket?.hubId ?? hub?.counterpartyId ?? '';
  const bookRelayUrl = gossipProfile(bookHubId)?.relays[0] ?? '';
  // Keep the pricing book strictly single-hub so implied quotes, minimums, and
  // price bands always match the exact hub that place() submits to.
  const book = useOrderbook({
    hubId: hub?.counterpartyId ?? '',
    tokenA: giveTokenId,
    tokenB: wantTokenId,
    ownEntityId: wallet.entityId,
    summaries: wallet.summaries,
    baseDecimals: bookMetadata.base.decimals,
    relayUrl: bookRelayUrl,
    ...(crossMarket ? { crossMarket } : sourceStack ? { expectedJurisdictionRef: sourceStack } : {}),
  });
  const knownRelayHubCount = useMemo(() => {
    const ids = new Set<string>(hubs.map(account => normalizeId(account.counterpartyId)));
    for (const summary of wallet.summaries) {
      if (!summary.isHub) continue;
      const stack = summary.jurisdiction ? getJurisdictionStackId(summary.jurisdiction) : '';
      if (!sourceStack || stack === sourceStack) ids.add(normalizeId(summary.entityId));
    }
    for (const gossipId of knownGossipHubIds(sourceStack || undefined)) {
      ids.add(gossipId);
    }
    return ids.size;
  }, [hubs, wallet.summaries, sourceStack]);
  const canMergeHubs = mode === 'same' && knownRelayHubCount > 1 && book.source === 'relay';
  const effectiveBookScope = canMergeHubs ? orderbookScope : 'selected';
  const mergedBook = useOrderbook({
    enabled: showBook && canMergeHubs && effectiveBookScope === 'aggregated',
    hubId: hub?.counterpartyId ?? '',
    tokenA: giveTokenId,
    tokenB: wantTokenId,
    ownEntityId: wallet.entityId,
    summaries: wallet.summaries,
    baseDecimals: bookMetadata.base.decimals,
    relayUrl: bookRelayUrl,
    mergeHubs: true,
    ...(sourceStack ? { expectedJurisdictionRef: sourceStack } : {}),
  });
  const displayBook = showBook && canMergeHubs && effectiveBookScope === 'aggregated' ? mergedBook : book;
  const bookHubLabel = effectiveBookScope === 'aggregated'
    ? 'All hubs'
    : (wallet.names.get(bookHubId) || bookHubId.slice(0, 10));
  const crossLabel = crossMarket
    ? crossMarket.sourceIsBase
      ? `${giveMeta.symbol} (${wallet.jurisdiction}) - ${wantMeta.symbol} (${targetEntity?.jurisdiction?.name})`
      : `${wantMeta.symbol} (${targetEntity?.jurisdiction?.name}) - ${giveMeta.symbol} (${wallet.jurisdiction})`
    : undefined;
  const pickPrice = (priceTicks: bigint): void => {
    if (assetsReady && (mode === 'same' || crossMarket)) setLimitText(amountInputText(priceTicks, PRICE_DECIMALS));
  };
  const pickLevel = (level: { priceTicks: bigint; sourceHubEntityIds: readonly string[] }): void => {
    if (!assetsReady || (mode !== 'same' && !crossMarket)) return;
    if (effectiveBookScope === 'aggregated') {
      const picked = resolvePickedLevelHub(
        level.sourceHubEntityIds,
        hubs.map(account => account.counterpartyId),
        hub?.counterpartyId ?? '',
      );
      if (!picked) {
        const hint = level.sourceHubEntityIds[0]?.slice(0, 10) ?? 'that hub';
        toast(`Open an account with ${hint} to trade at this price.`, 'danger');
        return;
      }
      if (picked.switched) {
        setHubId(picked.hubId);
        toast(`Switched to ${wallet.names.get(picked.hubId) || gossipProfile(picked.hubId)?.name || picked.hubId.slice(0, 10)} for this price.`);
      }
    }
    pickPrice(level.priceTicks);
  };

  // A level picked on the Desk arrives as query parameters, because the Desk
  // renders the book of a hub the Swap screen has not chosen yet. It is applied
  // once, so it can never fight what the person types afterwards.
  const deskPick = useRef(false);
  useEffect(() => {
    if (mode !== 'same' || deskPick.current || !hub || !assetsReady) return;
    const price = params.get('price');
    if (price === null) return;
    deskPick.current = true;
    // A shared Desk URL is untrusted input: refuse a malformed price before BigInt can crash the wallet.
    if (/^[1-9]\d*$/.test(price)) pickPrice(BigInt(price));
    else toast('Invalid swap link. Choose a price from the order book.', 'danger');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hub, params, assetsReady, mode]);

  const giveToken = hub?.tokens.find(token => token.tokenId === giveTokenId) ?? null;
  // A signed order holds no money until it opens, so the form keeps its part back.
  const waiting = waitingOrders(wallet.frame?.activeEntity?.core);
  const promisedAt = (hubId: string, tokenId: number): bigint => promised(waiting, 'give', { entityId: wallet.entityId, hubId, tokenId });
  const spendableAt = (account: AccountView | null, tokenId: number): bigint =>
    account ? without(account.tokens.find(token => token.tokenId === tokenId)?.derived.outCapacity ?? 0n, promisedAt(account.counterpartyId, tokenId)) : 0n;
  const givePromised = promisedAt(hub?.counterpartyId ?? '', giveTokenId);
  const giveSpendable = spendableAt(hub, giveTokenId);
  // Inside one network a token cannot be swapped for itself. Flip turns the two around.
  const sideOf = (tokenId: number, other: number, reason: string) => mode === 'same' && tokenId === other ? { refused: reason } : {};
  const giveTokens = tokenChoices(sourceTokens.catalog.map(token => token.tokenId), sourceTokens.catalog, (id, { decimals }) => ({
    fact: formatLimit(spendableAt(hub, id), decimals), ...sideOf(id, wantTokenId, 'You receive this one'),
  }));
  const wantTokens = tokenChoices(receiveTokens.catalog.map(token => token.tokenId), receiveTokens.catalog, id => sideOf(id, giveTokenId, 'You pay with this one'));
  const giveReserve = wallet.reserves.find(row => row.tokenId === giveTokenId)?.amount ?? 0n;

  const parsedGive = useMemo(() => {
    if (!assetsReady) return null;
    try {
      const value = parseAmount(giveText || '0', giveMeta.decimals);
      return value > 0n ? value : null;
    } catch {
      return null;
    }
  }, [giveText, giveMeta.decimals, assetsReady]);
  // Equal token ids on distinct jurisdictions identify different balances.
  const sameToken = mode === 'same' && giveTokenId === wantTokenId;
  const sellsBase = crossMarket ? crossMarket.sourceIsBase : bookBaseId === giveTokenId;
  const dimensions = useMemo(() => ({
    giveTokenDecimals: giveMeta.decimals,
    wantTokenDecimals: wantMeta.decimals,
    side: (sellsBase ? 1 : 0) as 0 | 1,
  }), [giveMeta.decimals, wantMeta.decimals, sellsBase]);
  const atLimit = useMemo(
    () => parsedGive && limit.kind === 'limit' && !sameToken
      ? requantizeRemainingSwapAtPriceForDimensions(giveTokenId, wantTokenId, parsedGive, limit.ticks, dimensions)
      : null,
    [parsedGive, limit, sameToken, giveTokenId, wantTokenId, dimensions],
  );
  const wantText = limit.kind === 'empty' ? typedWantText : atLimit ? amountInputText(atLimit.effectiveWant, wantMeta.decimals) : '';
  // Cross amounts require an explicit minimum or an explicit price.
  const impliedWantText = useMemo(() => {
    if (!assetsReady || mode === 'cross' || !book || limit.kind !== 'empty' || wantText.trim() || !giveText.trim()) return '';
    let give: bigint;
    try {
      give = parseAmount(giveText, giveMeta.decimals);
    } catch {
      return '';
    }
    if (give <= 0n) return '';
    const base = getTokenMeta(book.baseTokenId, sourceTokens.catalog);
    const quote = getTokenMeta(book.quoteTokenId, sourceTokens.catalog);
    const quoteAtLevel = quoteAtBestLevel(book, giveTokenId, wantTokenId, give, base.decimals, quote.decimals);
    return quoteAtLevel ? amountInputText(quoteAtLevel.want, wantMeta.decimals) : '';
  }, [
    mode,
    book,
    limit.kind,
    wantText,
    giveText,
    giveTokenId,
    wantTokenId,
    giveMeta.decimals,
    wantMeta.decimals,
    assetsReady,
    sourceTokens.catalog,
  ]);
  const crossQuoteHint = useMemo(() => {
    if (mode !== 'cross' || !assetsReady || !crossMarket || !book || !parsedGive || parsedGive <= 0n) return null;
    return quoteAtBestLevel(
      book,
      giveTokenId,
      wantTokenId,
      parsedGive,
      bookMetadata.base.decimals,
      bookMetadata.quote.decimals,
      crossMarket.sourceIsBase,
    );
  }, [mode, assetsReady, crossMarket, book, parsedGive, giveTokenId, wantTokenId, bookMetadata.base.decimals, bookMetadata.quote.decimals]);
  const parsedWant = useMemo(() => {
    if (!assetsReady) return null;
    try {
      const value = parseAmount(wantText || impliedWantText || '0', wantMeta.decimals);
      return value > 0n ? value : null;
    } catch {
      return null;
    }
  }, [wantText, impliedWantText, wantMeta.decimals, assetsReady]);

  // A typed amount the parser refuses must say why, not just disable Swap.
  const inputError = (text: string, decimals: TokenDecimals): string | null => {
    if (!text.trim()) return null;
    try {
      parseAmount(text, decimals);
      return null;
    } catch (error) {
      return (error as Error).message;
    }
  };
  const priceError = limit.kind === 'invalid'
    ? t('swap.invalidLimitPrice', { step: formatMoney(1n, PRICE_DECIMALS, 4), symbol: bookMetadata.quote.symbol })
    : null;
  const amountError = inputError(giveText, giveMeta.decimals) ?? inputError(wantText, wantMeta.decimals) ?? priceError;
  const prepared = useMemo(() => {
    if (!xln || !parsedGive || !parsedWant || sameToken) return null;
    try {
      // Dust in the paid amount would shift a price rebuilt from amounts; at a chosen price the amounts follow it.
      return prepareSwapOrderForDimensions(
        giveTokenId, wantTokenId, atLimit?.effectiveGive ?? parsedGive, atLimit?.effectiveWant ?? parsedWant, dimensions,
      );
    } catch {
      return null;
    }
  }, [xln, sameToken, giveTokenId, wantTokenId, parsedGive, parsedWant, atLimit, dimensions]);

  const computedPrice = prepared ? amountInputText(prepared.priceTicks, PRICE_DECIMALS) : '';
  // Clearing an explicit limit restores the entered receive amount and its implied price.
  const priceHint = mode === 'same' && !typedWantText.trim() ? 'Best price in the book' : 'Price you accept';

  const swapFee = useMemo(() => {
    if (!hub || !prepared || mode !== 'same') return null;
    try {
      const bps = hubTakerFeeBps(hub.counterpartyId, wallet.summaries);
      return formatSwapFeePreview(prepared.effectiveWant, bps, wantMeta.decimals);
    } catch {
      return null;
    }
  }, [hub, mode, prepared, wallet.summaries, wantMeta.decimals]);

  const overCapacity = Boolean(prepared && prepared.effectiveGive > giveSpendable);

  // Inbound room for what we want to receive, in our Account on this network or on the other one.
  const receivingToken = useMemo(() => {
    if (mode === 'same') return hub?.tokens.find(token => token.tokenId === wantTokenId);
    const delta = targetAccount?.deltas.get(wantTokenId);
    if (!xln || !delta || !targetEntity || !targetHub) return undefined;
    const derived = xln.deriveDelta(delta, xln.isLeftEntity(targetEntity.entityId, targetHub.entityId));
    return { tokenId: wantTokenId, delta, derived, signed: 0n };
  }, [mode, hub, xln, targetAccount, targetEntity, targetHub, wantTokenId]);
  const receivingDoc = mode === 'cross' ? targetDoc : hub?.doc;
  const receivingAccount = receivingDoc?.state;
  const receivingPolicy = mode === 'cross' ? targetDoc?.creditorPolicy : hub?.creditorPolicy;
  const receivingOwnerId = mode === 'cross' ? targetEntity?.entityId : wallet.entityId;
  const receivingHubId = mode === 'cross' ? targetHub?.entityId : hub?.counterpartyId;
  const receivingHubLabel = mode === 'cross' ? targetHub?.label : hub?.label;
  const receivePromised = promised(mode === 'cross' ? waitingOrders(targetCore) : waiting, 'receive', {
    entityId: normalizeId(receivingOwnerId),
    hubId: normalizeId(receivingHubId),
    tokenId: wantTokenId,
  });
  const receiveRequired = prepared?.effectiveWant ?? parsedWant ?? 0n;
  const receiveCapacity = without(
    receivingToken ? receiveLane(receivingToken, receivingPolicy).incoming : 0n,
    receivePromised,
  );
  const inboundReady = receiveRequired > 0n && receiveCapacity >= receiveRequired;
  const roomText = proMode ? ` · room ${formatLimit(receiveCapacity, wantMeta.decimals)}` : '';
  // Inside one Account a swap trades one debt of the hub for another. From another network it is new debt.
  const ownLimit =
    mode === 'cross'
      ? passedLimit(receivingPolicy, receivingToken, wantTokenId, receiveRequired, {
          referenceTokens: targetCore?.config.jurisdiction?.usdReferenceTokens,
          catalog: receiveTokens.catalog,
        })
      : null;
  const receiveReason = !receivingDoc
    ? null
    : receivePromised > 0n && receiveRequired > receiveCapacity
      ? `Your waiting orders bring ${formatLimit(receivePromised, wantMeta.decimals)} ${wantMeta.symbol} here. You can receive up to ${formatLimit(receiveCapacity, wantMeta.decimals)} ${wantMeta.symbol} more. Raise the limit or receive less.`
      : ownLimit
        ? `${receivingHubLabel} would owe you more than your limit of ${ownLimit}. Raise the limit or receive less.`
        : null;
  const inboundCreditPreview = useMemo(() => {
    if (!xln || !prepared || prepared.effectiveWant <= 0n || !receivingOwnerId || !receivingHubId) return null;
    if (!receivingAccount) {
      return mode === 'cross' ? { currentLimit: 0n, requiredLimit: prepared.effectiveWant } : null;
    }
    try {
      const plan = xln.planReceiveCapacity({
        account: receivingAccount,
        ownerEntityId: receivingOwnerId,
        counterpartyEntityId: receivingHubId,
        tokenId: wantTokenId,
        requiredInboundAmount: prepared.effectiveWant,
        collateralPercent: 0,
        creditBufferBps: 0,
        allowOpenAccount: false,
      });
      return plan.requiredPeerCreditLimit !== null && plan.requiredPeerCreditLimit > plan.currentPeerCreditLimit
        ? { currentLimit: plan.currentPeerCreditLimit, requiredLimit: plan.requiredPeerCreditLimit }
        : null;
    } catch {
      return null;
    }
  }, [xln, prepared, receivingOwnerId, receivingHubId, receivingAccount, mode, wantTokenId]);
  const receivingFeePolicy =
    receivingDoc && receivingOwnerId && receivingHubId && xln
      ? counterpartyFeePolicy(receivingDoc, xln.isLeftEntity(receivingOwnerId, receivingHubId), wantTokenId, Date.now())
      : null;

  // Asset pickers invalidate an explicit pair-specific limit; Flip intentionally preserves both swapped amounts.
  const flip = (): void => {
    if (!assetsReady) return;
    if (mode === 'cross') {
      if (!targetEntity || !targetHub || !hub) return;
      // A cross asset is (Depository, token id). Reverse both owners and hub
      // accounts, including when the two legs have the same local token id.
      setTargetEntityId(wallet.entityId);
      setTargetHubId(hub.counterpartyId);
      setHubId(normalizeId(targetHub.entityId));
      switchActiveEntity(targetEntity.entityId);
    }
    setGiveTokenId(wantTokenId);
    setWantTokenId(giveTokenId);
    setGiveText(wantText);
    setWantText(giveText);
  };

  const minimumAtPrice = (ticks: bigint): string => {
    const minimum = mode === 'same' ? book.minTradeSize : null;
    const amount = smallestGiveAtPrice(ticks, dimensions, minimum ?? 0n);
    return `${minimum === null ? 'One lot' : 'The smallest order'} at this price is ${amountInputText(amount, giveMeta.decimals)} ${giveMeta.symbol}.`;
  };
  const marketError = (): string | null => {
    if (mode !== 'same' || !prepared) return null;
    if ((hub?.doc.state.swapOffers?.size ?? 0) >= LIMITS.MAX_ACCOUNT_SAME_J_SWAP_OFFERS) {
      return `Your account with ${hub?.label} already holds ${LIMITS.MAX_ACCOUNT_SAME_J_SWAP_OFFERS} open orders, and no more fit. Cancel one of them first.`;
    }
    if (hub && !swapFee) return 'Waiting for the fee of the hub.';
    const error = swapMinimumError(book, giveTokenId, prepared, getTokenMeta(book.quoteTokenId, sourceTokens.catalog));
    if (!error) return swapPriceBandError(book, prepared.priceTicks);
    return book.minTradeSize === null ? error : `${error} ${minimumAtPrice(prepared.priceTicks)}`;
  };

  const place = async (): Promise<void> => {
    if (placing.current || !wallet.frame || !hub || !prepared || !wallet.signerId || amountError || marketError()) return;
    placing.current = true;
    setSubmitting(true);
    try {
      const source = {
        entityId: wallet.entityId,
        signerId: wallet.signerId,
        hubEntityId: hub.counterpartyId,
        jurisdiction: jurisdictionRef(wallet.frame),
        account:
          (wallet.frame.activeEntity?.accounts.items.find(doc => {
            const left = normalizeId(doc.state.leftEntity);
            const right = normalizeId(doc.state.rightEntity);
            return (left === wallet.entityId ? right : left) === hub.counterpartyId;
          })?.state as AccountState | undefined) ?? null,
      };
      const target =
        mode === 'cross' && targetEntity && targetHub
          ? {
              entityId: normalizeId(targetEntity.entityId),
              signerId: normalizeId(targetEntity.signerId),
              hubEntityId: normalizeId(targetHub.entityId),
              jurisdiction: getJurisdictionStackId(targetEntity.jurisdiction),
              account: targetAccount ?? null,
            }
          : undefined;
      const plan = await planSwap(await getXLN(), {
        mode,
        frame: wallet.frame,
        source,
        ...(target ? { target } : {}),
        giveTokenId,
        giveTokenDecimals: giveMeta.decimals,
        wantTokenId,
        wantTokenDecimals: wantMeta.decimals,
        giveAmount: prepared.effectiveGive,
        priceTicks: prepared.priceTicks,
        expectedWantAmount: prepared.effectiveWant,
        routeValue: target ? `cross:${hub.counterpartyId}>${target.hubEntityId}` : `same:${hub.counterpartyId}`,
      });
      await submitSwapPlan(plan);
      const deal = `${amountInputText(prepared.effectiveGive, giveMeta.decimals)} ${giveMeta.symbol} for ${amountInputText(prepared.effectiveWant, wantMeta.decimals)} ${wantMeta.symbol}`;
      noticeOrderWaits(
        plan.mode === 'cross' ? plan.crossJurisdictionIntent.orderId : plan.offerId,
        `${mode === 'cross' ? 'Cross-Jurisdiction swap submitted' : 'Order placed'}: ${deal}. It waits until it is filled.`,
      );
      setGiveText('');
      setWantText('');
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), 'danger');
    } finally {
      placing.current = false;
      setSubmitting(false);
    }
  };

  const cancel = async (offerCounterpartyId: string, offerId: string): Promise<void> => {
    if (!wallet.entityId || !wallet.signerId) return;
    setCancelingId(offerId);
    try {
      await sendEntityTxs(wallet.entityId, wallet.signerId, [
        { type: 'proposeCancelSwap', data: { counterpartyEntityId: offerCounterpartyId, offerId } },
      ]);
      useCancelRequests.getState().ask(offerId);
      toast('Cancellation requested', 'info', orderNoticeKey(offerId));
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), 'danger');
    } finally {
      setCancelingId(null);
    }
  };

  const { orders: mine, waitingHubs } = ownOrders(wallet.frame, wallet.entityId, cancelAskedAt);
  const crossOrders = liveCrossOrders(wallet.frame?.activeEntity?.core, wallet.entityId);
  const formEntities = mode === 'cross' && targetEntity ? [wallet.entityId, targetEntity.entityId].map(normalizeId) : [];
  const waitingRows = waiting.filter(order => !order.ended || !hiddenOrders.includes(order.orderId));
  const conduitStatus =
    mode === 'cross' && prepared
      ? `${wallet.jurisdiction || 'Source'} → ${targetEntity?.jurisdiction?.name || 'Target'} · atomic`
      : null;
  const networkLabel = (stack: string): string =>
    wallet.summaries.find(summary => summary.jurisdiction && getJurisdictionStackId(summary.jurisdiction) === stack)
      ?.jurisdiction?.name || stack;
  const ownBoard = wallet.frame?.activeEntity?.core?.config;
  const signerError =
    (ownBoard && wallet.signerId ? crossNetworkSwapSignerError(ownBoard, wallet.signerId) : null) ??
    (targetCore && targetEntity?.signerId ? crossNetworkSwapSignerError(targetCore.config, targetEntity.signerId) : null);
  const targetDispute =
    mode === 'cross' && targetDoc && targetEntityKey && targetHubKey && xln
      ? disputeView(targetDoc, xln.isLeftEntity(targetEntityKey, targetHubKey), targetCore?.jBatchState?.batch ?? null)
      : null;
  const targetDisputeError =
    targetDispute?.phase === 'closed'
      ? 'Your account with this hub on the other network is closed after a dispute'
      : targetDispute && targetDispute.phase !== 'none'
        ? 'Your account with this hub on the other network is frozen by a dispute'
        : null;
  const disabledReason =
    (!hub && hubs.length > 0 ? 'This hub is unavailable. Choose another hub to continue.' : null) ??
    (sourceTokens.error ||
      receiveTokens.error ||
      (!sourceTokens.ready || !receiveTokens.ready
        ? 'Loading the currencies of the Jurisdiction'
        : onlyToken
          ? `${wallet.jurisdiction || 'This Jurisdiction'} lists only ${onlyToken.symbol}, so a swap inside it is impossible.${otherEntities.length > 0 ? '' : ' Open an account on another Jurisdiction to swap across Jurisdictions.'}`
          : !assetsReady
            ? 'Choose a currency on each Jurisdiction'
            : null)) ??
    (mode === 'cross'
      ? signerError ||
        targetDisputeError ||
        (targetAccountError ? explainWalletError(targetAccountError) : null) ||
        (!targetEntity || !targetHub ? 'Choose your account and its hub on the other network' : null)
      : null) ??
    amountError ??
    marketError() ??
    (!hub
      ? 'Open an account with a hub first'
      : sameToken
        ? 'Choose two different currencies'
        : overCapacity
          ? givePromised > 0n
            ? `Your waiting orders need ${formatLimit(givePromised, giveMeta.decimals)} ${giveMeta.symbol} of this balance. You can pay up to ${formatLimit(giveSpendable, giveMeta.decimals)} ${giveMeta.symbol}.`
            : `You can send up to ${formatLimit(giveSpendable, giveMeta.decimals)} ${giveMeta.symbol}`
          : receiveReason);
  const sameSettlement = useMemo(() => {
    if (mode !== 'same' || !prepared) return null;
    return describeSameJurisdictionSettlement({
      bookStatus: book.status,
      sellsBase,
      priceTicks: prepared.priceTicks,
      bestOpposite: sellsBase ? book.bids[0] : book.asks[0],
      ownEntityId: wallet.entityId,
    });
  }, [mode, prepared, book.status, book.bids, book.asks, sellsBase, wallet.entityId]);

  // What is still missing, so a disabled button never stands without a reason.
  const missing = !wallet.signerId
    ? 'This wallet can only watch this account'
    : !commandReady
      ? 'Connecting to your wallet…'
      : prepared
        ? null
        : !parsedGive
          ? `Enter how much ${giveMeta.symbol} to pay`
          : limit.kind === 'limit' && !atLimit
            ? minimumAtPrice(limit.ticks)
            : !parsedWant
              ? mode === 'cross' ? 'Enter the minimum to receive, or a limit price' : 'This book has no price yet. Enter a limit price.'
              : 'This amount is below the smallest step of this market. Enter a larger amount.';

  return (
    <div
      className="screen fade-in"
      data-testid="swap-screen"
      data-route-mode={mode}
      data-source-jurisdiction={wallet.jurisdiction}
      data-target-jurisdiction={mode === 'cross' ? targetEntity?.jurisdiction?.name : wallet.jurisdiction}
    >
      <PageHead
        title={t('swap.title')}
        parent={HOME}
        actions={
          <span className="segc">
            <button
              type="button"
              className={mode === 'same' ? 'active' : ''}
              data-testid="swap-same-mode"
              aria-pressed={mode === 'same'}
              onClick={() => switchMode('same')}
            >
              {t('swap.sameJurisdiction')}
            </button>
            <button
              type="button"
              className={mode === 'cross' ? 'active' : ''}
              data-testid="swap-cross-mode"
              aria-pressed={mode === 'cross'}
              onClick={() => switchMode('cross')}
              disabled={otherEntities.length === 0}
            >
              {t('swap.acrossJurisdictions')}
            </button>
          </span>
        }
      />

      <div className={`form-page${!showBook ? ' swap-single-col' : ''}`}>
        <div className="card form">
          <div className="field">
            <div className="field-head">
              <label htmlFor={giveId}>{t('swap.youPay')}</label>
              <button
                type="button"
                className="btn quiet num"
                disabled={giveSpendable <= 0n}
                onClick={() => setGiveText(amountInputText(giveSpendable, giveMeta.decimals))}
              >
                Up to {formatLimit(giveSpendable, giveMeta.decimals)}
                {hub ? ` with ${hub.label}` : ''}
              </button>
            </div>
            <div className="field-row">
              <input
                id={giveId}
                className="input big"
                placeholder="0.00"
                inputMode="decimal"
                aria-invalid={overCapacity || undefined}
                value={giveText}
                onChange={event => setGiveText(event.target.value)}
                data-testid="swap-give"
              />
              <Picker
                compact
                label={t('swap.tokenYouPay')}
                testId="swap-give-token"
                value={giveTokenId}
                choices={giveTokens}
                onChange={tokenId => {
                  setWantText('');
                  setGiveTokenId(tokenId);
                }}
                chip={wallet.jurisdiction}
              />
            </div>
            {overCapacity && givePromised === 0n && giveSpendable > 0n ? (
              <div className="field-head" role="alert" data-testid="swap-over-balance" style={{ marginTop: 6 }}>
                <span className="note">
                  Not enough {giveMeta.symbol}. You have {formatLimit(giveSpendable, giveMeta.decimals)}.
                </span>
                <button
                  type="button"
                  className="btn quiet num"
                  onClick={() => setGiveText(amountInputText(giveSpendable, giveMeta.decimals))}
                >
                  Use {formatLimit(giveSpendable, giveMeta.decimals)}
                </button>
              </div>
            ) : null}
          </div>
          {mode === 'cross' ? (
            <div className="cross-conduit" data-testid="cross-j-conduit">
              <div className="cross-conduit-row">
                <span className="cross-node">
                  <span className="note">{wallet.jurisdiction || 'Source'}</span>
                  <span className="cross-sym">{giveMeta.symbol}</span>
                </span>
                <div className="cross-rail-wrap">
                  <div className="cross-rail-line" aria-hidden="true" />
                  <button
                    type="button"
                    className="cross-flip-btn"
                    onClick={flip}
                    aria-label="Flip"
                    data-testid="swap-flip"
                    disabled={!assetsReady || !crossMarket}
                  >
                    <Icon name="swap" size={16} />
                  </button>
                </div>
                <span className="cross-node right">
                  <span className="cross-sym">{wantMeta.symbol}</span>
                  <span className="note">{targetEntity?.jurisdiction?.name || 'Target'}</span>
                </span>
              </div>
              {conduitStatus ? (
                <div className="note" data-testid="cross-j-status">
                  {conduitStatus}
                </div>
              ) : null}
            </div>
          ) : (
            <div className="flip">
              <button
                type="button"
                onClick={flip}
                aria-label="Flip"
                data-testid="swap-flip"
                disabled={!assetsReady}
              >
                <Icon name="swap" size={16} />
              </button>
            </div>
          )}
          <div className="field">
            <div className="field-head">
              <label htmlFor={wantId}>{mode === 'cross' ? 'Minimum to receive' : 'You receive'}</label>
              <span className="num">
                {mode === 'cross' && targetEntity
                  ? `${targetEntity.jurisdiction?.name || 'other'}${roomText}`
                  : hub
                    ? `${hub.label}${roomText}`
                    : ''}
              </span>
            </div>
            <div className="field-row">
              <input
                id={wantId}
                className="input big"
                placeholder={
                  impliedWantText
                    ? amountInputText(parseAmount(impliedWantText, wantMeta.decimals), wantMeta.decimals).replace(
                        /(\.\d{6})\d+$/,
                        '$1',
                      )
                    : '0.00'
                }
                inputMode="decimal"
                value={wantText}
                onChange={event => setWantText(event.target.value)}
                data-testid="swap-want"
              />
              <Picker
                compact
                label="Token you receive"
                testId="swap-want-token"
                value={wantTokenId}
                choices={wantTokens}
                onChange={tokenId => {
                  setWantText('');
                  setWantTokenId(tokenId);
                }}
                chip={mode === 'cross' ? targetEntity?.jurisdiction?.name : undefined}
              />
            </div>
            {mode === 'cross' || (giveText.trim() && !wantText.trim()) ? (
              <div className="note" style={{ marginTop: 8 }} data-testid="swap-quote-note">
                {mode === 'cross'
                  ? <CrossQuote
                      best={crossQuoteHint?.want ?? null}
                      order={prepared?.effectiveWant ?? null}
                      sells={sellsBase}
                      want={wantMeta}
                      onUse={amount => setWantText(amountInputText(amount, wantMeta.decimals))}
                    />
                  : impliedWantText
                    ? sameSettlement?.kind === 'crossing'
                      ? 'Best price in the book. Fills now, up to the size in the book.'
                      : `Best price in the book. The order waits until ${hub?.label ?? 'the hub'} fills it.`
                    : `The order waits until ${hub?.label ?? 'the hub'} fills it.`}
              </div>
            ) : null}
          </div>

          {(hubs.length > 1 || (hubs.length === 1 && Boolean(hubId))) && (
            <div className="field">
              <span className="field-label">Account with the hub</span>
              <Picker
                label="Hub"
                testId="swap-hub"
                choices={accountChoices(hubs, account => giveMeta.verified
                  ? { fact: `${formatLimit(spendableAt(account, giveTokenId), giveMeta.decimals)} ${giveMeta.symbol}` } : {})}
                value={hub?.counterpartyId ?? null}
                onChange={setHubId}
              />
            </div>
          )}

          {mode === 'cross' && (
            <div className="card tight" style={{ display: 'grid', gap: 8 }}>
              <div className="field-head" data-testid="cross-swap-safety" style={{ gap: 8 }}>
                <span className="note" style={{ margin: 0 }}>
                  Stay online until the swap ends. No watchtower can settle it for you.
                </span>
                <details className="ux-help">
                  <summary>?</summary>
                  <p className="note">
                    An order stays open until it is filled or you close it. Clear takes what was traded so far, Cancel
                    rest gives up the rest. Either one closes the order: the hub pays the traded part and frees the
                    rest. Your wallet learns the traded part at the close. Keep it online until both networks settle.
                  </p>
                </details>
              </div>
              <CrossSwapGas wallet={wallet} entityIds={formEntities} />
            </div>
          )}
          {mode === 'cross' && (
            <div className="picker-pair">
              <div className="field">
                <span className="field-label">Your other account</span>
                <Picker
                  label="Your other account"
                  testId="swap-other-account"
                  choices={otherEntities.map(({ entityId, label, jurisdiction }) => entityChoice(
                    { entityId: normalizeId(entityId), label: label || entityId.slice(0, 10), jurisdiction: jurisdiction?.name },
                    { fact: jurisdiction?.name || 'Network unknown' },
                  ))}
                  value={targetEntity ? normalizeId(targetEntity.entityId) : null}
                  onChange={setTargetEntityId}
                  placeholder="No account there"
                />
              </div>
              <div className="field">
                <span className="field-label">Hub there</span>
                <Picker
                  label="Hub there"
                  testId="swap-target-hub"
                  choices={targetHubs.map(({ entityId, label }) => entityChoice(
                    { entityId: normalizeId(entityId), label: label || entityId.slice(0, 10), isHub: true },
                  ))}
                  value={targetHub ? normalizeId(targetHub.entityId) : null}
                  onChange={setTargetHubId}
                  placeholder="No hub there"
                />
              </div>
            </div>
          )}

          <div className="field">
            <div className="field-head">
              <span>{t('swap.limitPrice')}</span>
              <span>{bookMetadata.quote.symbol} per {bookMetadata.base.symbol}</span>
            </div>
            <input
              className="input"
              inputMode="decimal"
              aria-label={t('swap.limitPrice')}
              aria-invalid={limit.kind === 'invalid'}
              placeholder={limit.kind === 'empty' && typedWantText.trim() && computedPrice ? computedPrice : priceHint}
              value={limitText ?? computedPrice}
              onChange={event => setLimitText(event.target.value)}
              data-testid="swap-limit-price"
            />
          </div>

          {prepared && (
            <div className="card tight">
              {mode === 'same' && (
                <div className="kv">
                  <span className="k">{t('swap.hubFee')}</span>
                  <span className="v num" data-testid="swap-hub-fee" data-fee-bps={swapFee?.bps}>
                    {swapFee ? (
                      <>
                        {swapFee.bps / 100}% · up to <span data-testid="swap-max-fee">{swapFee.maxFee} {wantMeta.symbol}</span>
                      </>
                    ) : 'unavailable'}
                  </span>
                </div>
              )}
              {swapFee && (
                <div className="kv">
                  <span className="k">{t('swap.youGetAtLeast')}</span>
                  <span className="v num" data-testid="swap-min-net-receive">
                    {swapFee.minNetReceive} {wantMeta.symbol}
                  </span>
                </div>
              )}
              {mode === 'cross' && targetEntity ? (
                <div className="kv">
                  <span className="k">Route</span>
                  <span className="hops">
                    <span className="hop">{wallet.jurisdiction || 'here'}</span>
                    <Icon name="arrow" size={12} />
                    <span className="hop me">{hub?.label ?? 'hub'}</span>
                    <Icon name="arrow" size={12} />
                    <span className="hop">{targetEntity.jurisdiction?.name || 'there'}</span>
                  </span>
                </div>
              ) : null}
              <div className="kv">
                <span className="k">{t('swap.settlement')}</span>
                <span className="v" style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                  <Icon name="link" size={14} />
                  {mode === 'cross'
                    ? 'Both sides of the swap or neither'
                    : (sameSettlement?.settlementLabel ?? 'Signed by you and the hub')}
                </span>
              </div>
              {sameSettlement?.restingNote ? (
                <p className="note" data-testid="swap-resting-note">{sameSettlement.restingNote}</p>
              ) : null}
              {prepared.unspentGiveAmount > 0n && (
                <div className="kv">
                  <span className="k">Rounding</span>
                  <span className="v num muted" style={{ fontWeight: 400 }}>
                    {formatMoney(prepared.unspentGiveAmount, giveMeta.decimals, 6)} {giveMeta.symbol} stays with you
                  </span>
                </div>
              )}
            </div>
          )}

          {targetAccountError && mode === 'cross' ? (
            <p className="note" role="alert" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
              {explainWalletError(targetAccountError)}
            </p>
          ) : null}
          {!inboundReady && receiveRequired > 0n && !receiveReason ? (
            <p className="note">
              {inboundCreditPreview
                ? `To receive this, you let ${receivingHubLabel} owe you up to ${formatMoney(inboundCreditPreview.requiredLimit, wantMeta.decimals, 6)} ${wantMeta.symbol} (now ${formatMoney(inboundCreditPreview.currentLimit, wantMeta.decimals, 6)}) until collateral backs it. The limit stays after the swap.`
                : `${receivingHubLabel} may owe you the received amount until collateral backs it.`}
            </p>
          ) : null}
          {!inboundReady && inboundCreditPreview && !receiveReason && receivingOwnerId && receivingHubId ? (
            <OutsideUsdLimit entityId={receivingOwnerId} hubId={receivingHubId} tokenId={wantTokenId} />
          ) : null}
          {mode === 'cross' && targetAccount && !targetDisputeError && inboundReady && targetEntity && targetHub && (
            <div className="check">
              <span className="ck">
                <Icon name="check" size={11} />
              </span>
              <span>
                {targetEntity.jurisdiction?.name} account with {targetHub.label} is ready to receive {wantMeta.symbol}
              </span>
            </div>
          )}

          {prepared && receivingHubId && receivingOwnerId && (mode === 'cross' || proMode) ? (
            <section
              className="card tight"
              aria-label="Receiving fees"
              data-testid="swap-receive-fees"
              style={{ overflowWrap: 'anywhere' }}
            >
              <p className="note">
                <b>
                  You receive {amountInputText(prepared.effectiveWant, wantMeta.decimals)} {wantMeta.symbol}
                </b>{' '}
                before fees.
              </p>
              {receivingFeePolicy ? (
                <p
                  className="note"
                  data-testid="swap-rebalance-tariff"
                  data-policy-version={receivingFeePolicy.policyVersion}
                >
                  Collateral from {receivingHubLabel} costs{' '}
                  {amountInputText(receivingFeePolicy.baseFee, wantMeta.decimals)} {wantMeta.symbol} +{' '}
                  {amountInputText(receivingFeePolicy.gasFee, wantMeta.decimals)} {wantMeta.symbol} for the Jurisdiction +{' '}
                  {Number(receivingFeePolicy.liquidityFeeBps) / 100}% of the amount.
                </p>
              ) : (
                <p className="note">
                  What {receivingHubLabel} asks for collateral is not known. It may not be free.
                </p>
              )}
              <p className="note">
                If your account asks for collateral by itself after the swap, that fee is taken from your balance. How much
                it is depends on your limits and balance at that time.
              </p>
              {receivingAccount ? (
                <Link
                  className="btn quiet"
                  to={`/accounts/${receivingHubId}`}
                  onClick={() => {
                    // The receiving account belongs to our sibling entity on the other chain:
                    // the same switch the entity switcher performs, so nothing per-entity survives it.
                    switchActiveEntity(receivingOwnerId);
                    useApp.getState().setSelectedTokenId(wantTokenId);
                  }}
                >
                  Open the receiving account
                </Link>
              ) : null}
            </section>
          ) : null}
          {mode === 'cross' &&
          crossMarket &&
          hub &&
          targetHub &&
          targetEntity &&
          book.pairId === crossMarket.pairId &&
          (book.status === 'no-market' ||
            book.status === 'unavailable' ||
            (book.status === 'live' && book.asks.length === 0 && book.bids.length === 0)) ? (
            <ManualSwapRoutes
              sourceHubId={hub.counterpartyId}
              targetHubId={targetHub.entityId}
              sourceStack={sourceStack}
              targetStack={targetStack}
              sourceNetwork={wallet.jurisdiction}
              targetNetwork={targetEntity.jurisdiction?.name ?? ''}
              sourceToken={giveTokenId}
              targetToken={wantTokenId}
              sourceTokens={sourceTokens.catalog}
              targetTokens={receiveTokens.catalog}
            />
          ) : null}
          {disabledReason || missing ? (
            <p className="note" role="status" data-testid="swap-disabled-reason">
              {disabledReason ?? missing}
            </p>
          ) : null}

          {onlyToken && otherEntities.length > 0 ? (
            <button
              type="button"
              className="btn"
              data-testid="swap-only-cross"
              onClick={() => {
                setGiveTokenId(onlyToken.tokenId);
                switchMode('cross');
              }}
            >
              Swap {onlyToken.symbol} across Jurisdictions
            </button>
          ) : null}

          {mode === 'same' && hub && giveSpendable === 0n && giveReserve > 0n ? (
            <p className="note" data-testid="swap-from-reserve">
              {formatLimit(giveReserve, giveMeta.decimals)} {giveMeta.symbol} are in your reserve.{' '}
              <Link to={`/move?from=reserve&to=account&token=${giveTokenId}&account=${hub.counterpartyId}`}>
                Move them into the account with {hub.label}
              </Link>{' '}
              to sell them here.
            </p>
          ) : null}

          <button
            type="button"
            className="btn primary"
            data-testid="swap-submit"
            disabled={Boolean(disabledReason || missing) || submitting}
            onClick={() => void place()}
          >
            <Icon name="swap" size={15} />
            {submitting ? 'Placing…' : sameSettlement?.buttonAction === 'place' ? 'Place order' : prepared ? `Swap ${giveMeta.symbol} for ${wantMeta.symbol}` : 'Swap'}
          </button>

        </div>

        <div className="form-side">
          {hub && (mode === 'same' || crossMarket) ? (
            <section>
              <div className="sect">
                <h3>Order book</h3>
                <div style={{ display: 'flex', gap: 6 }}>
                  {canMergeHubs && showBook ? (
                    <button
                      type="button"
                      className="btn quiet"
                      onClick={() => setOrderbookScope(value => value === 'aggregated' ? 'selected' : 'aggregated')}
                      data-testid="swap-book-scope"
                    >
                      {effectiveBookScope === 'aggregated' ? 'All hubs' : 'Selected'}
                    </button>
                  ) : null}
                  <button type="button" className="btn" onClick={() => setShowBook(value => !value)} data-testid="swap-toggle-book">
                    {showBook ? 'Hide order book' : 'Show order book'}
                  </button>
                </div>
              </div>
              {showBook ? (
                <div className="card"><Orderbook
                  book={displayBook}
                  metadata={bookMetadata}
                  hubLabel={bookHubLabel}
                  hubId={bookHubId}
                  relayUrl={bookRelayUrl}
                  {...(crossLabel ? { marketLabel: crossLabel } : {})}
                  onPick={pickLevel}
                /></div>
              ) : null}
            </section>
          ) : null}
          {mode === 'cross' ? (
            <section>
              <div className="sect"><h3>What happens</h3></div>
              <div className="card tl">
                <div className="ev">
                  <div className="t">1 · {wallet.jurisdiction || 'here'}</div>
                  <div className="s">
                    You lock {prepared ? amountInputText(prepared.effectiveGive, giveMeta.decimals) : '…'} {giveMeta.symbol}{' '}
                    with {hub?.label ?? 'the hub'}
                  </div>
                </div>
                <div className="ev">
                  <div className="t">2 · {targetEntity?.jurisdiction?.name || 'there'}</div>
                  <div className="s">
                    {targetHub?.label ?? 'The hub'} pays{' '}
                    {prepared ? amountInputText(prepared.effectiveWant, wantMeta.decimals) : '…'} {wantMeta.symbol} into
                    your account there
                  </div>
                </div>
                <div className="ev">
                  <div className="t">Clear</div>
                  <div className="s">
                    When the order closes, the traded part is paid on both networks and the rest is free again.
                  </div>
                </div>
              </div>
            </section>
          ) : null}
          {crossOrders.length + waitingRows.length > 0 && (
            <section data-testid="cross-orders">
              <div className="sect">
                <h3>Cross-Jurisdiction orders</h3>
              </div>
              <div className="card orders">
              <CrossSwapGas
                wallet={wallet}
                entityIds={crossOrders
                  .flatMap(order => [order.give.entityId, order.receive.entityId])
                  .filter(entityId => entityId && !formEntities.includes(entityId))}
              />
              {waitingRows.map(order => (
                <WaitingOrderRow
                  key={order.orderId}
                  order={order}
                  wallet={wallet}
                  networkLabel={networkLabel}
                />
              ))}
              {crossOrders.map(order => (
                <CrossOrderRow
                  key={order.orderId}
                  order={order}
                  names={wallet.names}
                  networkLabel={networkLabel}
                />
              ))}
              </div>
            </section>
          )}

          {mine.length + waitingHubs.length > 0 && (
            <section data-testid="own-orders">
              <div className="sect">
                <h3>Your open orders</h3>
                <Link className="more" to="/activity">Filled orders</Link>
              </div>
              <div className="card orders">
              {mine.map(order => (
                <OwnOrderRow
                  key={`${order.counterpartyId}-${order.offerId}`}
                  order={order}
                  entityId={wallet.entityId}
                  hub={wallet.names.get(order.counterpartyId) || 'the hub'}
                  sending={cancelingId === order.offerId}
                  onCancel={() => void cancel(order.counterpartyId, order.offerId)}
                />
              ))}
              {waitingHubs.map(({ counterpartyId, since, queued }) => (
                <p key={counterpartyId} className="note" data-testid="hub-queue">
                  {queued === 1 ? 'One more command waits' : `${queued} more commands wait`} until{' '}
                  {wallet.names.get(counterpartyId) || 'the hub'} signs the last one, sent at {formatMoment(since)}.
                </p>
              ))}
              </div>
            </section>
          )}
          {hub && giveToken ? (
            <section>
              <div className="sect"><h3>Your account with {hub.label}</h3></div>
              <div className="card">
              <VisualValue
                name={giveMeta.symbol}
                value={formatMoney(giveToken.signed, giveMeta.decimals)}
                picture={<TokenMark tokenId={giveTokenId} size={22} catalog={sourceTokens.catalog} />}
                position={tokenPosition(giveToken, hub, sourceTokens.catalog)}
                native={{ position: cappedPosition(giveToken, hub.disputed, hub.creditorPolicy ?? null), format: value => formatLimit(value, giveMeta.decimals) }}
                dispute={{ wallet, accounts: [hub], catalog: sourceTokens.catalog }}
                notes={limitNotes(hub, cappedPosition(giveToken, hub.disputed, hub.creditorPolicy ?? null), value => `${formatLimit(value, giveMeta.decimals)} ${giveMeta.symbol}`)}
                testId="swap-account-balance"
              />
              </div>
            </section>
          ) : null}
          {hubs.length === 0 && (
            <div className="card">
              <p className="note">Open an account with a hub to swap. Hubs run the order books.</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export type { RuntimeAdapterEntitySummary };
