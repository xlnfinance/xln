import { isRecord } from '../../../../support/boundary-guards';
import type {
  MarketMakerCrossHealthPayload,
  MarketMakerHealthPayload,
} from '../../orchestrator-types';

type MarketMakerCrossRouteHealthPayload = MarketMakerCrossHealthPayload['routes'][number];
type WrappedMarketMakerHealth = NonNullable<MarketMakerHealthPayload['marketMaker']>;
type HubEntry = WrappedMarketMakerHealth['hubs'][number];

const isOptionalString = (value: unknown): value is string | undefined =>
  value === undefined || typeof value === 'string';

const isOptionalNullableString = (value: unknown): value is string | null | undefined =>
  value === undefined || value === null || typeof value === 'string';

const isOptionalBoolean = (value: unknown): value is boolean | undefined =>
  value === undefined || typeof value === 'boolean';

const isOptionalFiniteNumber = (value: unknown): value is number | undefined =>
  value === undefined || (typeof value === 'number' && Number.isFinite(value));

const isHubEntry = (value: unknown): value is HubEntry =>
  isRecord(value) &&
  typeof value['hubEntityId'] === 'string' &&
  typeof value['offers'] === 'number' &&
  Number.isFinite(value['offers']) &&
  typeof value['ready'] === 'boolean' &&
  isOptionalBoolean(value['depthReady']) &&
  (value['blockers'] === undefined || Array.isArray(value['blockers'])) &&
  (value['pairs'] === undefined || Array.isArray(value['pairs']));

const isCrossRoute = (value: unknown): value is MarketMakerCrossRouteHealthPayload =>
  isRecord(value) &&
  typeof value['sourceJurisdiction'] === 'string' &&
  typeof value['targetJurisdiction'] === 'string' &&
  typeof value['sourceHubEntityId'] === 'string' &&
  typeof value['targetHubEntityId'] === 'string' &&
  typeof value['offers'] === 'number' &&
  Number.isFinite(value['offers']) &&
  typeof value['ready'] === 'boolean' &&
  isOptionalBoolean(value['depthReady']) &&
  (value['blockers'] === undefined || Array.isArray(value['blockers'])) &&
  (value['pairs'] === undefined || Array.isArray(value['pairs']));

const isCrossHealth = (value: unknown): value is MarketMakerCrossHealthPayload =>
  isRecord(value) &&
  typeof value['applicable'] === 'boolean' &&
  typeof value['ok'] === 'boolean' &&
  typeof value['expectedRoutes'] === 'number' &&
  Number.isFinite(value['expectedRoutes']) &&
  typeof value['expectedOffersPerRoute'] === 'number' &&
  Number.isFinite(value['expectedOffersPerRoute']) &&
  typeof value['expectedOffersPerPair'] === 'number' &&
  Number.isFinite(value['expectedOffersPerPair']) &&
  isOptionalFiniteNumber(value['routeCount']) &&
  Array.isArray(value['routes']) &&
  value['routes'].every(isCrossRoute);

const isWrappedMarketMaker = (value: unknown): value is WrappedMarketMakerHealth =>
  isRecord(value) &&
  typeof value['enabled'] === 'boolean' &&
  typeof value['ok'] === 'boolean' &&
  (value['entityId'] === null || typeof value['entityId'] === 'string') &&
  typeof value['expectedOffersPerHub'] === 'number' &&
  Number.isFinite(value['expectedOffersPerHub']) &&
  isOptionalFiniteNumber(value['expectedOffersPerPair']) &&
  Array.isArray(value['hubs']) &&
  value['hubs'].every(isHubEntry) &&
  (value['cross'] === undefined || isCrossHealth(value['cross']));

const hasValidCommonHealthFields = (value: Record<string, unknown>): boolean =>
  isOptionalBoolean(value['ok']) &&
  isOptionalString(value['name']) &&
  isOptionalFiniteNumber(value['height']) &&
  isOptionalNullableString(value['entityId']) &&
  isOptionalNullableString(value['runtimeId']) &&
  isOptionalString(value['relayUrl']) &&
  isOptionalString(value['apiUrl']) &&
  isOptionalString(value['directWsUrl']) &&
  isOptionalString(value['startupPhase']) &&
  (value['runtime'] === undefined || isRecord(value['runtime'])) &&
  (value['p2p'] === undefined || isRecord(value['p2p'])) &&
  (value['gossip'] === undefined || isRecord(value['gossip'])) &&
  (value['bootstrap'] === undefined || isRecord(value['bootstrap']));

const isValidWrappedPayload = (value: Record<string, unknown>): value is MarketMakerHealthPayload =>
  hasValidCommonHealthFields(value) &&
  (value['marketMaker'] === undefined || isWrappedMarketMaker(value['marketMaker']));

export const normalizeMarketMakerHealthPayload = (
  payload: unknown,
): MarketMakerHealthPayload | null => {
  if (!isRecord(payload) || !hasValidCommonHealthFields(payload)) return null;
  if (payload['marketMaker'] !== undefined) {
    return isValidWrappedPayload(payload) ? payload : null;
  }
  const rawHubs = payload['hubs'];
  const rawCross = payload['cross'];
  if (rawHubs === undefined && rawCross === undefined) {
    return isValidWrappedPayload(payload) ? payload : null;
  }
  if (!Array.isArray(rawHubs) || !rawHubs.every(isHubEntry) || !isCrossHealth(rawCross)) {
    return null;
  }
  const entityId = payload['entityId'];
  const expectedPerHub = typeof payload['expectedOffersPerHub'] === 'number' && Number.isFinite(payload['expectedOffersPerHub'])
    ? Math.max(0, Math.floor(payload['expectedOffersPerHub']))
    : 0;
  const expectedPerPair = typeof payload['expectedOffersPerPair'] === 'number' && Number.isFinite(payload['expectedOffersPerPair'])
    ? Math.max(0, Math.floor(payload['expectedOffersPerPair']))
    : 0;
  const wrapped: MarketMakerHealthPayload = {
    marketMaker: {
      enabled: payload['enabled'] === true,
      ok: payload['ok'] === true,
      entityId: typeof entityId === 'string' ? entityId : null,
      expectedOffersPerHub: expectedPerHub,
      expectedOffersPerPair: expectedPerPair,
      cross: rawCross,
      hubs: rawHubs,
    },
  };
  if (typeof payload['ok'] === 'boolean') wrapped.ok = payload['ok'];
  if (typeof payload['name'] === 'string') wrapped.name = payload['name'];
  if (typeof payload['height'] === 'number') wrapped.height = payload['height'];
  if (entityId === null || typeof entityId === 'string') wrapped.entityId = entityId;
  if (payload['runtimeId'] === null || typeof payload['runtimeId'] === 'string') wrapped.runtimeId = payload['runtimeId'];
  if (typeof payload['relayUrl'] === 'string') wrapped.relayUrl = payload['relayUrl'];
  if (typeof payload['apiUrl'] === 'string') wrapped.apiUrl = payload['apiUrl'];
  if (typeof payload['directWsUrl'] === 'string') wrapped.directWsUrl = payload['directWsUrl'];
  if (typeof payload['startupPhase'] === 'string') wrapped.startupPhase = payload['startupPhase'];
  return wrapped;
};
