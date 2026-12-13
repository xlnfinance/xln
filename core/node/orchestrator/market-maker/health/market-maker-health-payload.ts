import type { MarketMakerCrossHealthPayload, MarketMakerHealthPayload } from '../../orchestrator-types';

type WrappedMarketMakerHealth = NonNullable<MarketMakerHealthPayload['marketMaker']>;

export type RawMarketMakerHealthPayload = {
  ok?: boolean;
  name?: string;
  height?: number;
  entityId?: string | null;
  runtimeId?: string | null;
  relayUrl?: string;
  apiUrl?: string;
  directWsUrl?: string;
  startupPhase?: string;
  runtime?: MarketMakerHealthPayload['runtime'];
  p2p?: MarketMakerHealthPayload['p2p'];
  gossip?: MarketMakerHealthPayload['gossip'];
  enabled?: boolean;
  expectedOffersPerHub?: number;
  expectedOffersPerPair?: number;
  cross?: MarketMakerCrossHealthPayload;
  hubs?: WrappedMarketMakerHealth['hubs'];
  bootstrap?: MarketMakerHealthPayload['bootstrap'];
};

const isRawMarketMakerHealth = (
  payload: MarketMakerHealthPayload | RawMarketMakerHealthPayload,
): payload is RawMarketMakerHealthPayload =>
  !('marketMaker' in payload && payload.marketMaker) &&
  Array.isArray((payload as RawMarketMakerHealthPayload).hubs) &&
  Boolean((payload as RawMarketMakerHealthPayload).cross);

export const normalizeMarketMakerHealthPayload = (
  payload: Record<string, unknown> | MarketMakerHealthPayload | RawMarketMakerHealthPayload | null | undefined,
): MarketMakerHealthPayload | null => {
  if (!payload) return null;
  const typedPayload = payload as MarketMakerHealthPayload | RawMarketMakerHealthPayload;
  if (!isRawMarketMakerHealth(typedPayload)) return typedPayload as MarketMakerHealthPayload;
  const cross = typedPayload.cross;
  if (!cross) return typedPayload as MarketMakerHealthPayload;

  const wrapped: MarketMakerHealthPayload = {
    marketMaker: {
      enabled: typedPayload.enabled === true,
      ok: typedPayload.ok === true,
      entityId: typedPayload.entityId ?? null,
      expectedOffersPerHub: Math.max(0, Math.floor(Number(typedPayload.expectedOffersPerHub || 0))),
      expectedOffersPerPair: Math.max(0, Math.floor(Number(typedPayload.expectedOffersPerPair || 0))),
      cross,
      hubs: typedPayload.hubs ?? [],
    },
  };
  if (typedPayload.ok !== undefined) wrapped.ok = typedPayload.ok;
  if (typedPayload.name !== undefined) wrapped.name = typedPayload.name;
  if (typedPayload.height !== undefined) wrapped.height = typedPayload.height;
  if (typedPayload.entityId !== undefined) wrapped.entityId = typedPayload.entityId;
  if (typedPayload.runtimeId !== undefined) wrapped.runtimeId = typedPayload.runtimeId;
  if (typedPayload.relayUrl !== undefined) wrapped.relayUrl = typedPayload.relayUrl;
  if (typedPayload.apiUrl !== undefined) wrapped.apiUrl = typedPayload.apiUrl;
  if (typedPayload.directWsUrl !== undefined) wrapped.directWsUrl = typedPayload.directWsUrl;
  if (typedPayload.startupPhase !== undefined) wrapped.startupPhase = typedPayload.startupPhase;
  if (typedPayload.runtime !== undefined) wrapped.runtime = typedPayload.runtime;
  if (typedPayload.p2p !== undefined) wrapped.p2p = typedPayload.p2p;
  if (typedPayload.gossip !== undefined) wrapped.gossip = typedPayload.gossip;
  if (typedPayload.bootstrap !== undefined) wrapped.bootstrap = typedPayload.bootstrap;
  return wrapped;
};
