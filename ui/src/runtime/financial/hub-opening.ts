import { getSwapPairOrientation, getTokenInfo } from '@xln/core/account/utils';
import type { MarketSideLevel } from '@xln/core/node/network/relay/market/snapshot';
import { DEFAULT_ACCOUNT_TOKEN_IDS } from '@xln/core/account/config/defaults';
import type { AccountDisputeConfig } from '@xln/core/account/config/dispute-config';
import {
  DEFAULT_HUB_USD_CREDIT_LIMIT_MINOR,
  DEFAULT_MAX_REBALANCE_FEE_BPS,
  type ObservedMarketQuoteBookRecord,
  type ObservedMarketQuoteOrderRecord,
} from '@xln/core/account/credit-policy/types';
import { decodeMarketWireResponse, encodeMarketWireMessage } from '@xln/core/node/network/relay/market/wire';
import type { EntityTx } from '@xln/core/node/api/public/runtime-module';
import { asTokenId, type TokenId } from '@xln/core/protocol/units';
import { resolveOrderbookRelayWsUrl } from '@xln/frontend/lib/components/Trading/orderbook-relay-url';
import { getHubOpeningCredit } from '@xln/frontend/lib/utils/onboarding/onboardingPreferences';

export type VerifiedHubOpeningParams = Readonly<{
  hubEntityId: string;
  primaryTokenId: TokenId;
  primaryCreditAmount: bigint;
  extendMultiAssetDefaults: boolean;
  disputeConfig: AccountDisputeConfig;
  rebalancePolicy?: {
    r2cRequestSoftLimit: bigint;
    hardLimit: bigint;
    maxAcceptableFee: bigint;
  } | null;
  usdCreditLimitMinor?: bigint;
  maxRebalanceFeeBps?: number;
  observedQuotes?: Record<string, ObservedMarketQuoteBookRecord>;
}>;

/**
 * Atomic onboarding batch for a user-selected or operator Hub.
 * Grants the opening credit on every default asset (including WETH) while
 * enforcing the shared USD creditor ceiling and `< 0.5%` rebalance fee cap.
 */
export function buildVerifiedHubOpeningTxs(params: VerifiedHubOpeningParams): EntityTx[] {
  const hubEntityId = params.hubEntityId.trim().toLowerCase();
  const usdCreditLimitMinor = params.usdCreditLimitMinor ?? DEFAULT_HUB_USD_CREDIT_LIMIT_MINOR;
  const maxRebalanceFeeBps = params.maxRebalanceFeeBps ?? DEFAULT_MAX_REBALANCE_FEE_BPS;
  const txs: EntityTx[] = [
    {
      type: 'openAccount',
      data: {
        targetEntityId: hubEntityId,
        creditAmount: params.primaryCreditAmount,
        ...(params.rebalancePolicy ? { rebalancePolicy: params.rebalancePolicy } : {}),
        tokenId: params.primaryTokenId,
        disputeConfig: params.disputeConfig,
      },
    },
  ];
  if (params.extendMultiAssetDefaults) {
    for (const tokenId of DEFAULT_ACCOUNT_TOKEN_IDS) {
      if (tokenId === params.primaryTokenId) continue;
      txs.push({
        type: 'extendCredit',
        data: {
          counterpartyEntityId: hubEntityId,
          tokenId,
          amount: getHubOpeningCredit(asTokenId(tokenId)),
        },
      });
    }
  }
  txs.push({
    type: 'setAccountCreditPolicy',
    data: {
      counterpartyEntityId: hubEntityId,
      usdCreditLimitMinor,
      maxRebalanceFeeBps,
      ...(params.observedQuotes && Object.keys(params.observedQuotes).length > 0
        ? { observedQuotes: params.observedQuotes }
        : {}),
    },
  });
  return txs;
}

const toObservedOrders = (levels: readonly MarketSideLevel[], debtorLower: string): ObservedMarketQuoteOrderRecord[] => {
  const out: ObservedMarketQuoteOrderRecord[] = [];
  const seen = new Set<string>();
  for (const level of levels) {
    // Aggregated size can include the debtor or expired orders at the same price.
    for (const quote of level.quotes ?? []) {
      const owner = quote.ownerId.trim().toLowerCase();
      const id = quote.orderId.trim().toLowerCase();
      if (!/^0x[0-9a-f]{64}$/.test(owner) || owner === debtorLower || !id || id.startsWith(debtorLower + ':')) continue;
      if (seen.has(id)) return [];
      seen.add(id);
      out.push({ ...quote, ownerId: owner, priceTicks: level.price });
      if (out.length === 64) return out;
    }
  }
  return out;
};

/**
 * Fetches fresh non-debtor resting orderbook quotes from the stack relay with a
 * tight deadline. Returns undefined cleanly when offline or unsupported.
 */
export async function fetchRelayObservedQuoteBooks(
  relayUrl: string | null | undefined,
  hubEntityId: string,
  pairIds: readonly string[] = ['1/2'],
  timeoutMs = 1_200,
): Promise<Record<string, ObservedMarketQuoteBookRecord> | undefined> {
  if (!relayUrl || typeof WebSocket === 'undefined' || pairIds.length === 0) return undefined;
  const resolution = resolveOrderbookRelayWsUrl(
    relayUrl,
    typeof window === 'undefined' ? null : window.location,
  );
  if (!resolution.url) return undefined;
  const debtorLower = hubEntityId.trim().toLowerCase();
  const wanted = new Set(pairIds);
  const collected: Record<string, ObservedMarketQuoteBookRecord> = {};

  return new Promise(resolve => {
    let done = false;
    let socket: WebSocket | null = null;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        socket?.close();
      } catch {
        // Closing an already-failed socket is harmless.
      }
      resolve(Object.keys(collected).length > 0 ? collected : undefined);
    };
    const timer = setTimeout(finish, timeoutMs);
    try {
      socket = new WebSocket(resolution.url!);
    } catch {
      finish();
      return;
    }
    socket.onopen = () => {
      if (done || !socket) return;
      socket.send(
        encodeMarketWireMessage({
          type: 'market_subscribe',
          id: `credit_quotes_${Date.now()}`,
          replace: true,
          hubEntityIds: [debtorLower],
          pairs: [...pairIds],
          depth: 20,
        }),
      );
    };
    socket.onmessage = event => {
      if (done) return;
      try {
        const msg = decodeMarketWireResponse(typeof event.data === 'string' ? event.data : String(event.data));
        if (msg.type !== 'market_snapshot' || !wanted.has(msg.payload.pairId)) return;
        const [source] = msg.payload.sources;
        if (!source || msg.payload.sources.length !== 1 || source.hubEntityId.toLowerCase() !== debtorLower) return;
        const bids = toObservedOrders(msg.payload.bids, debtorLower);
        const asks = toObservedOrders(msg.payload.asks, debtorLower);
        if (bids.length === 0 && asks.length === 0) return;
        const [a, b] = msg.payload.pairId.split('/').map(Number);
        if (!a || !b || !Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return;
        const { baseTokenId, quoteTokenId } = getSwapPairOrientation(a, b);
        collected[msg.payload.pairId] = {
          pairId: msg.payload.pairId,
          baseTokenDecimals: getTokenInfo(baseTokenId).decimals,
          quoteTokenDecimals: getTokenInfo(quoteTokenId).decimals,
          bids,
          asks,
        };
        if (Object.keys(collected).length >= wanted.size) finish();
      } catch {
        // Ignore unrelated frames while waiting for matching snapshots.
      }
    };
    socket.onerror = finish;
    socket.onclose = finish;
  });
}
