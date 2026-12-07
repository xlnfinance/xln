import type { EntityReadView } from '#lib/components/Entity/core/entity-panel-types.ts';
import { formatEntityId } from '#lib/utils/format.ts';
import { runtimeHttpOriginFromWsUrl } from '#lib/utils/runtime/wsUrl.ts';
import type { VerifiedTokenMeta } from '../external-wallet-reader';
import { requireTokenDecimals } from '../token-metadata';
import type { PreparedSwapOrderLike } from './swap-order-math';
import { prepareSwapOrderForDimensions, type SwapTokenDimensions } from '@xln/core/books/swap/types';

import type {
  BookState,
  EntityState,
  RuntimeReplica,
  EnvSnapshot,
  Profile as GossipProfile,
} from '@xln/core/node/api/public/runtime-module';

export type TokenSymbolFormatter = (tokenIdValue: number) => string;
export type HubCandidatePredicate = (entityIdValue: string) => boolean;
export type CrossSwapSetupStepId = 'target-account' | 'target-credit';
export type SwapPanelReplicaView = {
  key: string;
  entityId: string;
  signerId: string;
  replica: EntityReadView;
};

export type SwapPanelProjectionSource = {
  profiles?: readonly GossipProfile[] | Map<string, GossipProfile> | null;
  networkProfiles?: readonly GossipProfile[] | Map<string, GossipProfile> | null;
  entityNames?: Map<string, string> | null;
  replicas?: Map<string, EntityReadView> | readonly EntityReadView[] | null;
};
export type SwapPanelFrame = RuntimeReplica | EnvSnapshot | EntityState | SwapPanelProjectionSource | null | undefined;

type SwapGossipSource = {
  gossip?: {
    getProfiles?: () => GossipProfile[];
    profiles?: GossipProfile[] | Map<string, GossipProfile>;
  };
};

export type SwapPanelRuntimeView = {
  profiles: GossipProfile[];
  entityNames: Map<string, string>;
  localReplicas: EntityReadView[];
  localReplicaEntries: SwapPanelReplicaView[];
  getHubProfile: (entityIdValue: string) => GossipProfile | null;
  committedRoles: ReadonlyMap<string, boolean>;
  isHubEntity: HubCandidatePredicate;
  getPairBook: (hubEntityId: string, pairIdValue: string) => BookState | null;
};

export type CrossSwapSetupStep = {
  id: CrossSwapSetupStepId;
  label: string;
  detail: string;
};

export function orderbookLotsDisplayScale(tokenDecimals: number): number {
  if (!Number.isInteger(tokenDecimals) || tokenDecimals < 0) {
    throw new Error(`SWAP_TOKEN_DECIMALS_INVALID:${tokenDecimals}`);
  }
  return 10 ** Math.min(tokenDecimals, 6);
}

export function normalizeEntityId(value: string): string {
  return String(value || '').trim().toLowerCase();
}

function readProfileCollection(
  profiles: readonly GossipProfile[] | Map<string, GossipProfile> | null | undefined,
): GossipProfile[] | null {
  if (profiles instanceof Map) return Array.from(profiles.values());
  if (Array.isArray(profiles)) return [...profiles];
  return null;
}

function readSwapGossipProfiles(frame: SwapPanelFrame): GossipProfile[] {
  const projection = frame as SwapPanelProjectionSource | null | undefined;
  const projectionProfiles = readProfileCollection(projection?.profiles);
  const networkProfiles = readProfileCollection(projection?.networkProfiles);
  if (projectionProfiles !== null || networkProfiles !== null) {
    const profilesByEntity = new Map<string, GossipProfile>();
    for (const profile of projectionProfiles ?? []) {
      const entityId = normalizeEntityId(profile.entityId);
      if (entityId) profilesByEntity.set(entityId, profile);
    }
    // Financial and consensus data remains the committed projection. Signed
    // gossip is live transport metadata, so it owns relay endpoints and may
    // change between Runtime frames without exposing an in-flight candidate.
    for (const profile of networkProfiles ?? []) {
      const entityId = normalizeEntityId(profile.entityId);
      if (entityId) profilesByEntity.set(entityId, profile);
    }
    return Array.from(profilesByEntity.values());
  }
  const source = frame as SwapGossipSource | null | undefined;
  if (!source?.gossip) return [];
  if (typeof source.gossip.getProfiles === 'function') return source.gossip.getProfiles();
  if (source.gossip.profiles instanceof Map) return Array.from(source.gossip.profiles.values());
  return Array.isArray(source.gossip.profiles) ? source.gossip.profiles : [];
}

function replicaMapFromArray(replicas: readonly EntityReadView[]): Map<string, EntityReadView> {
  const mapped = new Map<string, EntityReadView>();
  for (const replica of replicas) {
    const entityId = normalizeEntityId(replica?.entityId || replica?.state?.entityId || '');
    if (!entityId) continue;
    const signerId = normalizeEntityId(replica?.signerId || '');
    mapped.set(signerId ? `${entityId}:${signerId}` : entityId, replica);
  }
  return mapped;
}

function readSwapReplicaMap(frame: SwapPanelFrame): Map<string, EntityReadView> | null {
  if (!frame) return null;
  if ('replicas' in frame) {
    const projectionReplicas = frame.replicas;
    if (projectionReplicas instanceof Map) return projectionReplicas;
    if (projectionReplicas) return replicaMapFromArray(projectionReplicas);
  }
  return 'state' in frame ? frame.state.eReplicas : null;
}

function materializeSwapReplica(candidate: EntityReadView): EntityReadView {
  const replica: EntityReadView = { ...candidate };
  if (candidate.state) {
    replica.state = { ...candidate.state };
    const orderbookExt = candidate.state.orderbookExt;
    const books = orderbookExt?.books;
    if (orderbookExt && books instanceof Map) {
      replica.state.orderbookExt = {
        ...orderbookExt,
        books: new Map(books),
      };
    }
  }
  if (candidate.position) replica.position = { ...candidate.position };
  return replica;
}

function buildSwapReplicaViews(frame: SwapPanelFrame): SwapPanelReplicaView[] {
  const replicas = readSwapReplicaMap(frame);
  if (!replicas) return [];
  const seen = new Set<string>();
  const out: SwapPanelReplicaView[] = [];
  for (const [key, candidate] of replicas.entries()) {
    if (!candidate?.state) continue;
    const entityId = normalizeEntityId(candidate.entityId || String(key || '').split(':')[0] || candidate.state.entityId || '');
    if (!entityId || seen.has(entityId)) continue;
    seen.add(entityId);
    out.push({
      key: String(key || ''),
      entityId,
      signerId: normalizeEntityId(candidate.signerId || ''),
      replica: materializeSwapReplica(candidate),
    });
  }
  return out;
}

function buildSwapEntityNames(profiles: GossipProfile[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const profile of profiles) {
    const entityId = normalizeEntityId(profile?.entityId || '');
    const name = String(profile?.name || '').trim();
    if (entityId && name) names.set(entityId, name);
  }
  return names;
}

function buildSwapProjectionEntityNames(frame: SwapPanelFrame, profiles: GossipProfile[]): Map<string, string> {
  const names = buildSwapEntityNames(profiles);
  const sourceNames = (frame as SwapPanelProjectionSource | null | undefined)?.entityNames;
  if (!(sourceNames instanceof Map)) return names;

  for (const [key, value] of sourceNames.entries()) {
    const entityId = normalizeEntityId(key);
    const name = String(value || '').trim();
    if (entityId && name) names.set(entityId, name);
  }
  return names;
}

export function buildSwapPanelRuntimeView(frame: SwapPanelFrame): SwapPanelRuntimeView {
  const rawProfiles = readSwapGossipProfiles(frame);
  const localReplicaEntries = buildSwapReplicaViews(frame);
  const committedRoles = new Map<string, boolean>();
  for (const entry of localReplicaEntries) {
    const role = entry.replica.state?.profile?.isHub;
    // A signer-backed replica is committed local state. Remote gossip
    // summaries intentionally have no signer and therefore cannot masquerade
    // as committed authority for Account response clocks.
    if (entry.signerId && typeof role === 'boolean') committedRoles.set(entry.entityId, role);
  }
  const profiles = rawProfiles.map((profile) => {
    const entityId = normalizeEntityId(profile.entityId);
    const committedRole = committedRoles.get(entityId);
    if (committedRole === undefined) return profile;
    // Live signed gossip owns mutable transport endpoints, but the committed
    // Entity role owns financial clock selection. Preserve both authorities
    // without letting a stale advertisement override explicit `false`.
    return {
      ...profile,
      metadata: { ...profile.metadata, isHub: committedRole },
    };
  });
  const entityNames = buildSwapProjectionEntityNames(frame, profiles);
  const replicaMap = readSwapReplicaMap(frame);

  const getHubProfile = (entityIdValue: string): GossipProfile | null => {
    const normalized = normalizeEntityId(entityIdValue);
    if (!normalized) return null;
    return profiles.find((profile) =>
      profile?.metadata?.isHub === true
      && normalizeEntityId(profile?.entityId || '') === normalized
    ) || null;
  };

  const getPairBook = (hubEntityId: string, pairIdValue: string): BookState | null => {
    if (!replicaMap) return null;
    const normalizedHubId = normalizeEntityId(hubEntityId);
    const normalizedPairId = String(pairIdValue || '').trim();
    if (!normalizedHubId || !normalizedPairId) return null;
    for (const [key, replica] of replicaMap.entries()) {
      const entityId = normalizeEntityId(String(key || '').split(':')[0] || replica?.entityId || replica?.state?.entityId || '');
      if (entityId !== normalizedHubId) continue;
      return replica?.state?.orderbookExt?.books?.get?.(normalizedPairId) || null;
    }
    return null;
  };

  return {
    profiles,
    entityNames,
    localReplicas: localReplicaEntries.map((entry) => entry.replica),
    localReplicaEntries,
    getHubProfile,
    committedRoles,
    isHubEntity: (entityIdValue: string) => getHubProfile(entityIdValue) !== null,
    getPairBook,
  };
}

export function resolveHubIdCandidate(
  candidate: string,
  knownHubIds: string[],
  isHubCandidate: HubCandidatePredicate,
): string {
  const normalized = normalizeEntityId(candidate);
  if (!normalized) return '';

  const matchedAccount = knownHubIds.find((id) => normalizeEntityId(id) === normalized);
  if (matchedAccount) return matchedAccount;

  return isHubCandidate(normalized) ? normalized : '';
}

export function firstAvailableHubId(
  knownHubIds: string[],
  candidates: string[],
  isHubCandidate: HubCandidatePredicate,
): string {
  for (const candidate of candidates) {
    const resolved = resolveHubIdCandidate(candidate, knownHubIds, isHubCandidate);
    if (resolved) return resolved;
  }
  return knownHubIds[0] || '';
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function normalizeJurisdictionDisplayName(value: unknown): string {
  return String(value || '').trim();
}

export function stripJurisdictionSuffix(name: string, jurisdiction: string): string {
  const cleanName = String(name || '').trim();
  const cleanJurisdiction = normalizeJurisdictionDisplayName(jurisdiction);
  if (!cleanName || !cleanJurisdiction) return cleanName;

  return cleanName
    .replace(new RegExp(`\\s*\\(${escapeRegExp(cleanJurisdiction)}\\)\\s*$`, 'i'), '')
    .replace(new RegExp(`\\s+${escapeRegExp(cleanJurisdiction)}\\s*$`, 'i'), '')
    .trim() || cleanName;
}

export function formatEntityNetworkLabel(name: string, jurisdiction: string): string {
  const cleanName = stripJurisdictionSuffix(String(name || '').trim() || 'Unknown', jurisdiction);
  const cleanJurisdiction = normalizeJurisdictionDisplayName(jurisdiction);
  return cleanJurisdiction ? `${cleanName} (${cleanJurisdiction})` : cleanName;
}

export function parseCrossAssetKey(value: string): { jurisdictionRef: string; tokenId: number } | null {
  const match = String(value || '').trim().match(/^(.+):(\d+)$/);
  if (!match) return null;

  const tokenIdValue = Number(match[2]);
  if (!Number.isFinite(tokenIdValue) || tokenIdValue <= 0) return null;

  return {
    jurisdictionRef: String(match[1] || '').trim(),
    tokenId: Math.floor(tokenIdValue),
  };
}

export function tokenNetworkLabel(
  tokenIdValue: number,
  jurisdiction: string,
  tokenSymbol: TokenSymbolFormatter,
): string {
  const cleanJurisdiction = normalizeJurisdictionDisplayName(jurisdiction);
  return cleanJurisdiction ? `${tokenSymbol(tokenIdValue)} (${cleanJurisdiction})` : tokenSymbol(tokenIdValue);
}

export function sameOrderbookPairLabel(
  baseTokenIdValue: number,
  quoteTokenIdValue: number,
  jurisdiction: string,
  tokenSymbol: TokenSymbolFormatter,
): string {
  const cleanJurisdiction = normalizeJurisdictionDisplayName(jurisdiction);
  const pair = `${tokenSymbol(baseTokenIdValue)}-${tokenSymbol(quoteTokenIdValue)}`;
  return cleanJurisdiction ? `${pair} (${cleanJurisdiction})` : pair;
}

export function crossOrderbookPairLabel(
  baseTokenIdValue: number,
  baseJurisdiction: string,
  quoteTokenIdValue: number,
  quoteJurisdiction: string,
  tokenSymbol: TokenSymbolFormatter,
  quoteTokenSymbol: TokenSymbolFormatter = tokenSymbol,
): string {
  return `${tokenNetworkLabel(baseTokenIdValue, baseJurisdiction, tokenSymbol)} - ${tokenNetworkLabel(quoteTokenIdValue, quoteJurisdiction, quoteTokenSymbol)}`;
}

export function entityInitials(entityIdValue: string, suppliedLabel = ''): string {
  const label = String(suppliedLabel || '').trim();
  if (label) return label.slice(0, 2).toUpperCase();
  return formatEntityId(entityIdValue).slice(0, 2).toUpperCase();
}

export function jurisdictionBadgeText(jurisdiction: string): string {
  const clean = normalizeJurisdictionDisplayName(jurisdiction).replace(/[^a-zA-Z0-9\s._-]/g, ' ');
  if (!clean) return 'J';

  const words = clean
    .split(/[\s._-]+/)
    .map((word) => word.replace(/[^a-zA-Z0-9]/g, ''))
    .filter(Boolean);
  if (words.length >= 2) return `${words[0]?.[0] || ''}${words[1]?.[0] || ''}`.toUpperCase();
  return (words[0] || clean).slice(0, 2).toUpperCase();
}

export function buildCrossSwapSetupSteps(input: {
  routeMode: 'same' | 'cross';
  targetAccountReady: boolean;
  canOpenTargetAccount: boolean;
  needsCreditLimit: boolean;
  targetHubLabel: string;
  targetJurisdictionLabel: string;
  creditLimitLabel: string;
  creditIncreaseLabel: string;
  tokenSymbol: string;
}): CrossSwapSetupStep[] {
  if (input.routeMode !== 'cross') return [];

  const steps: CrossSwapSetupStep[] = [];
  const hubLabel = String(input.targetHubLabel || '').trim() || 'target hub';
  const jurisdictionLabel = String(input.targetJurisdictionLabel || '').trim() || 'target network';
  const tokenSymbol = String(input.tokenSymbol || '').trim() || 'token';

  if (!input.targetAccountReady && input.canOpenTargetAccount) {
    steps.push({
      id: 'target-account',
      label: 'Create target account',
      detail: `Open ${jurisdictionLabel} account with ${hubLabel}.`,
    });
  }

  if (input.needsCreditLimit && (input.targetAccountReady || input.canOpenTargetAccount)) {
    const limit = String(input.creditLimitLabel || '').trim();
    const increase = String(input.creditIncreaseLabel || '').trim();
    const detail = limit
      ? `Set inbound ${tokenSymbol} credit to ${limit}${increase ? ` (${increase})` : ''}.`
      : `Set enough inbound ${tokenSymbol} credit for this swap.`;
    steps.push({
      id: 'target-credit',
      label: 'Set inbound credit limit',
      detail,
    });
  }

  return steps;
}

export function resolveSwapCatalogApiBase(
  config: { mode?: string; wsUrl?: string } | null | undefined,
  resolveBase: (origin: string) => string,
): string {
  if (config?.mode === 'remote' && config.wsUrl) return runtimeHttpOriginFromWsUrl(config.wsUrl);
  return resolveBase(typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:8080');
}

export function findCatalogTokenDecimals(
  catalog: readonly VerifiedTokenMeta[] | null,
  tokenIdValue: number,
): number | null {
  const token = catalog?.find((entry) => entry.tokenId === tokenIdValue);
  return token ? requireTokenDecimals(token.decimals, `depository-token:${tokenIdValue}`) : null;
}

export function findCatalogTokenSymbol(
  catalog: readonly VerifiedTokenMeta[] | null,
  tokenIdValue: number,
): string | null {
  const symbol = catalog?.find((entry) => entry.tokenId === tokenIdValue)?.symbol.trim();
  return symbol || null;
}

export function resolveSwapPanelDecimals(input: {
  sourceCatalog: readonly VerifiedTokenMeta[] | null;
  targetCatalog: readonly VerifiedTokenMeta[] | null;
  sourceError: string;
  targetError: string;
  isLive: boolean;
  isCross: boolean;
  sourceIsBase: boolean | null;
  giveToken: number;
  wantToken: number;
  baseTokenId: number;
  quoteTokenId: number;
  previewDecimals: (tokenIdValue: number) => number;
}) {
  const verifiedGive = findCatalogTokenDecimals(input.sourceCatalog, input.giveToken);
  const verifiedWant = findCatalogTokenDecimals(input.isCross ? input.targetCatalog : input.sourceCatalog, input.wantToken);
  const catalogReady =
    !input.isLive ||
    (verifiedGive !== null && verifiedWant !== null && !input.sourceError && (!input.isCross || !input.targetError));
  const give = verifiedGive ?? input.previewDecimals(input.giveToken);
  const want = verifiedWant ?? input.previewDecimals(input.wantToken);
  const base =
    input.isCross && input.sourceIsBase !== null
      ? input.sourceIsBase
        ? give
        : want
      : (findCatalogTokenDecimals(input.sourceCatalog, input.baseTokenId) ?? input.previewDecimals(input.baseTokenId));
  const quote =
    input.isCross && input.sourceIsBase !== null
      ? input.sourceIsBase
        ? want
        : give
      : (findCatalogTokenDecimals(input.sourceCatalog, input.quoteTokenId) ?? input.previewDecimals(input.quoteTokenId));
  return { verifiedGive, verifiedWant, catalogReady, give, want, base, quote };
}

function catalogNeedsIdPrefix(catalog: readonly VerifiedTokenMeta[] | null): boolean {
  if (!catalog || catalog.length === 0) return false;
  const seen = new Set<string>();
  for (const entry of catalog) {
    const trimmed = entry.symbol.trim();
    const normalized = trimmed.toUpperCase();
    if (seen.has(normalized) || trimmed.startsWith('#') || /^token\s*#/i.test(trimmed)) return true;
    seen.add(normalized);
  }
  return false;
}

export function catalogTokenSymbol(
  catalog: readonly VerifiedTokenMeta[] | null,
  tokenIdValue: number,
  isLive: boolean,
  defaultSymbol: TokenSymbolFormatter,
): string {
  if (!Number.isFinite(tokenIdValue) || tokenIdValue <= 0) return defaultSymbol(tokenIdValue);
  if (!isLive) return defaultSymbol(tokenIdValue);
  const symbol = findCatalogTokenSymbol(catalog, tokenIdValue);
  if (!symbol) return `Token #${tokenIdValue}`;
  return catalogNeedsIdPrefix(catalog) ? `#${tokenIdValue} ${symbol}` : symbol;
}

export function catalogTokenAmount(
  catalog: readonly VerifiedTokenMeta[] | null,
  amount: bigint,
  tokenIdValue: number,
  isLive: boolean,
  defaultDecimals: (tokenIdValue: number) => number,
  formatFn: (amount: bigint, decimals: number) => string,
): string {
  if (isLive) {
    const verified = findCatalogTokenDecimals(catalog, tokenIdValue);
    return verified !== null ? formatFn(amount, verified) : `${amount.toString()} base units`;
  }
  const decimals = findCatalogTokenDecimals(catalog, tokenIdValue) ?? defaultDecimals(tokenIdValue);
  return formatFn(amount, decimals);
}

export function prepareSwapOrderFromSnapshot(input: {
  giveToken: number;
  wantToken: number;
  giveAmount: bigint;
  wantAmount: bigint;
  giveTokenDecimals: number;
  wantTokenDecimals: number;
  explicitPriceTicks: bigint | null;
  crossSide?: 0 | 1 | undefined;
  requantizeAtLimitPrice: (
    giveToken: number,
    wantToken: number,
    giveAmount: bigint,
    priceTicks: bigint,
    dimensions: SwapTokenDimensions,
  ) => PreparedSwapOrderLike | null;
}): PreparedSwapOrderLike | null {
  if (!Number.isFinite(input.giveToken) || !Number.isFinite(input.wantToken) || input.giveToken <= 0 || input.wantToken <= 0) return null;
  if (input.giveAmount <= 0n || input.wantAmount <= 0n) return null;
  const dimensions: SwapTokenDimensions = {
    giveTokenDecimals: input.giveTokenDecimals,
    wantTokenDecimals: input.wantTokenDecimals,
    ...(input.crossSide !== undefined ? { side: input.crossSide } : {}),
  };
  if (input.explicitPriceTicks && input.explicitPriceTicks > 0n) {
    const requantized = input.requantizeAtLimitPrice(
      input.giveToken,
      input.wantToken,
      input.giveAmount,
      input.explicitPriceTicks,
      dimensions,
    );
    if (requantized && requantized.effectiveGive > 0n && requantized.effectiveWant > 0n) return requantized;
  }
  return prepareSwapOrderForDimensions(input.giveToken, input.wantToken, input.giveAmount, input.wantAmount, dimensions);
}

type SetupInputLike = {
  entityInputs?: readonly { entityTxs?: readonly { type?: string; data?: unknown }[] | undefined }[] | undefined;
} | null | undefined;

export function assertPlannedCreditLimitWithinPreview(setupInput: SetupInputLike, previewedCreditLimit: bigint | null): void {
  let maxPlanned: bigint | null = null;
  for (const entry of setupInput?.entityInputs ?? []) {
    for (const tx of entry.entityTxs ?? []) {
      const data = (tx.data && typeof tx.data === 'object' ? tx.data : null) as { amount?: unknown; creditAmount?: unknown } | null;
      const limit = tx.type === 'extendCredit' ? data?.amount : tx.type === 'openAccount' ? data?.creditAmount : null;
      if (typeof limit === 'bigint' && (maxPlanned === null || limit > maxPlanned)) maxPlanned = limit;
    }
  }
  if (maxPlanned !== null && maxPlanned > 0n && (previewedCreditLimit === null || maxPlanned > previewedCreditLimit)) {
    throw new Error('Account capacity changed while preparing order. Review the updated credit limit before confirming.');
  }
}
