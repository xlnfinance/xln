import { isAccountsMapLike } from '../core/account-list-view';
import type { AccountReadView, EntityReadView } from '#lib/components/Entity/core/entity-panel-types.ts';
import type { RuntimeReplica, Profile as GossipProfile, RuntimeInput, EntityTx } from '@xln/core/node/api/public/runtime-module';
import { DEFAULT_ACCOUNT_TOKEN_IDS } from '@xln/core/account/config/defaults';
import {
  DEFAULT_HUB_USD_CREDIT_LIMIT_MINOR,
  DEFAULT_MAX_REBALANCE_FEE_BPS,
  type ObservedMarketQuoteBookRecord,
} from '@xln/core/account/credit-policy/types';
import { asTokenId } from '@xln/core/protocol/units';
import { getHubOpeningCredit } from '#lib/utils/onboarding/onboardingPreferences.ts';
import { getJurisdictionStackId } from '@xln/core/jurisdiction/machine/jurisdiction-stack';
import {
  defaultAccountDisputeConfigForRoleEvidence,
  type AccountRoleEvidence,
  type AccountRoleEvidenceSource,
} from '@xln/core/account/config/dispute-config';
import {
  buildOpenAccountTx,
  type OpenAccountRebalancePolicy,
} from '../account/entity-action-txs';

import {
  hasUsableOpenAccountCounterpartyProfile,
  waitForCounterpartyRuntimeRoutes,
} from '../../../utils/runtime/p2pPrefetch';
import {
  isCommittedAccount,
  isOpeningAccount,
  normalizeEntityId,
} from '../../../utils/identity/entityReplica';
import type { Runtime } from '../../../stores/runtimeStore';
import type { HubDirectoryEntry } from '../../../utils/onboarding/hub-directory';

export type HubProfileSeedResult = {
  ready: boolean;
  error?: string;
};

export type HubOpenAccountProfile = {
  entityId: string;
  runtimeId?: string | null;
  metadata?: {
    isHub?: boolean;
    jurisdiction?: unknown;
  };
};

export type HubOpenAccountPermissionInput = {
  adapterMode?: string | null;
  authLevel?: string | null;
};

export type HubOpenAccountRebalancePolicy = {
  r2cRequestSoftLimit: bigint;
  hardLimit: bigint;
  maxAcceptableFee: bigint;
};

export type HubOpenAccountRuntimeInputRequest = {
  sourceEntityId: string;
  signerId: string;
  hubEntityId: string;
  sourceRoleEvidence: AccountRoleEvidence;
  hubRoleEvidence: AccountRoleEvidence;
  committedRoles: ReadonlyMap<string, boolean>;
  creditAmount: bigint;
  tokenId?: number;
  rebalancePolicy?: HubOpenAccountRebalancePolicy | null;
  autoCollateral?: boolean;
  extendMultiAssetDefaults?: boolean;
  observedQuotes?: Readonly<Record<string, ObservedMarketQuoteBookRecord>>;
};

export type DirectOpenAccountRuntimeInputRequest = {
  sourceEntityId: string;
  signerId: string;
  targetEntityId: string;
  sourceRoleEvidence: AccountRoleEvidence;
  targetRoleEvidence: AccountRoleEvidence;
  committedRoles: ReadonlyMap<string, boolean>;
  rebalancePolicy?: OpenAccountRebalancePolicy | null;
};

export type HubDiscoveryJurisdiction = {
  name?: string;
  chainId?: number | string;
  depositoryAddress?: string;
};

export type HubDiscoveryHub = {
  entityId: string;
  name: string;
  metadata: {
    description?: string;
    website?: string;
    jurisdiction?: HubDiscoveryJurisdiction;
    isHub: boolean;
    fee: number;
    peerCount: number;
  };
  runtimeId: string;
  wsUrl: string | null;
  lastSeen: number;
  raw: string;
  avatar: string;
  isConnected: boolean;
  isOpening: boolean;
  roleSource: AccountRoleEvidenceSource;
};

export type HubDiscoveryRemoteHub = {
  entityId: string;
  name: string;
  runtimeId: string;
  wsUrl: string | null;
  jurisdiction?: HubDiscoveryJurisdiction;
  height?: number;
  lastSeen?: number;
};

export function buildHubDiscoveryRemoteHubsFromRuntimes(
  runtimes: Iterable<Runtime>,
): HubDiscoveryRemoteHub[] {
  return Array.from(runtimes).flatMap((runtime): HubDiscoveryRemoteHub[] => {
    if (runtime.type !== 'remote') return [];
    const hubEntities = runtime.hubEntities ?? [];
    return hubEntities.map((hub) => ({
      entityId: hub.entityId,
      name: hub.label || runtime.label,
      runtimeId: runtime.id,
      wsUrl: runtime.wsUrl ?? null,
      ...(hub.jurisdiction ? { jurisdiction: hub.jurisdiction } : {}),
      height: hub.height,
      lastSeen: runtime.lastSynced ?? hub.height,
    }));
  });
}

export type HubDiscoveryConnectionState = {
  isConnected: boolean;
  isOpening: boolean;
};

export type HubDiscoveryProjection = {
  discoveryKey: string;
  entityJurisdictionKey: string;
  sourceSignerId: string;
  localHubs: HubDiscoveryHub[];
  connectionByHubId: Map<string, HubDiscoveryConnectionState>;
  committedRoles: ReadonlyMap<string, boolean>;
};

export const HUB_OPEN_ACCOUNT_REQUIRES_ADMIN =
  'Account opening requires admin runtime access.';

type RuntimeProfileSourceEnv = RuntimeReplica & {
  gossip?: {
    getProfiles?: () => unknown[];
  };
  infrastructure?: {
    p2p?: {
      ensureProfiles?: (entityIds: string[]) => Promise<boolean>;
    };
  };
};

export const normalizeHubEntityId = (value: unknown): string =>
  String(value || '').trim().toLowerCase();

export const isSameEntityId = (left: unknown, right: unknown): boolean => {
  const leftId = normalizeHubEntityId(left);
  const rightId = normalizeHubEntityId(right);
  return Boolean(leftId && rightId && leftId === rightId);
};

export function buildHubOpeningTxs(request: HubOpenAccountRuntimeInputRequest): EntityTx[] {
  const sourceEntityId = normalizeHubEntityId(request.sourceEntityId);
  const signerId = String(request.signerId || '').trim();
  const hubEntityId = normalizeHubEntityId(request.hubEntityId);
  const creditAmount = BigInt(request.creditAmount);
  const tokenId = Math.max(1, Math.floor(Number(request.tokenId ?? 1)));
  if (!sourceEntityId) throw new Error('Entity is required for hub account setup.');
  if (!signerId) throw new Error('Signer is required for hub account setup.');
  if (!hubEntityId) throw new Error('Hub entity is required for hub account setup.');
  if (sourceEntityId === hubEntityId) throw new Error('Cannot open an account with the same entity.');
  if (
    normalizeHubEntityId(request.sourceRoleEvidence?.entityId) !== sourceEntityId
    || normalizeHubEntityId(request.hubRoleEvidence?.entityId) !== hubEntityId
    || request.hubRoleEvidence?.isHub !== true
  ) {
    throw new Error(`ACCOUNT_DISPUTE_PARTY_ROLE_UNAVAILABLE:${sourceEntityId}:${hubEntityId}`);
  }
  if (request.committedRoles.get(hubEntityId) === false) {
    throw new Error(`ACCOUNT_DISPUTE_PARTY_ROLE_COMMITTED_CONFLICT:${hubEntityId}`);
  }
  if (creditAmount <= 0n) throw new Error('Hub account credit amount must be positive.');
  if (!Number.isFinite(tokenId) || tokenId <= 0) throw new Error('Hub account token id must be positive.');

  const entityTxs: EntityTx[] = [{
    type: 'openAccount',
    data: {
      targetEntityId: hubEntityId,
      disputeConfig: defaultAccountDisputeConfigForRoleEvidence(
        request.sourceRoleEvidence,
        request.hubRoleEvidence,
        request.committedRoles,
      ),
      creditAmount,
      tokenId,
      ...(request.autoCollateral !== false && request.rebalancePolicy ? { rebalancePolicy: request.rebalancePolicy } : {}),
    },
  }];
  const useDefaults = (
    request.extendMultiAssetDefaults === true
    || (request.extendMultiAssetDefaults !== false && request.hubRoleEvidence.source === 'operator-config')
  )
    && (DEFAULT_ACCOUNT_TOKEN_IDS as readonly number[]).includes(tokenId)
    && creditAmount === getHubOpeningCredit(asTokenId(tokenId));
  if (useDefaults) {
    for (const defaultTokenId of DEFAULT_ACCOUNT_TOKEN_IDS) {
      if (defaultTokenId === tokenId) continue;
      entityTxs.push({
        type: 'extendCredit',
        data: {
          counterpartyEntityId: hubEntityId,
          tokenId: defaultTokenId,
          amount: getHubOpeningCredit(asTokenId(defaultTokenId)),
        },
      });
    }
  }
  const usdCreditLimitMinor = useDefaults ? DEFAULT_HUB_USD_CREDIT_LIMIT_MINOR : null;
  const maxRebalanceFeeBps = request.autoCollateral ? DEFAULT_MAX_REBALANCE_FEE_BPS : 0;
  // Install the mandatory USD ceiling and fee cap first without untrusted relay
  // quotes so a quote-validation error (e.g. minor clock skew) can never leave
  // newly opened credit lines uncapped.
  entityTxs.push({
    type: 'setAccountCreditPolicy',
    data: {
      counterpartyEntityId: hubEntityId,
      usdCreditLimitMinor,
      maxRebalanceFeeBps,
    },
  });
  if (request.observedQuotes && Object.keys(request.observedQuotes).length > 0) {
    entityTxs.push({
      type: 'setAccountCreditPolicy',
      data: {
        counterpartyEntityId: hubEntityId,
        usdCreditLimitMinor,
        maxRebalanceFeeBps,
        observedQuotes: request.observedQuotes,
      },
    });
  }
  return entityTxs;
}

export function buildHubOpenAccountRuntimeInput(request: HubOpenAccountRuntimeInputRequest): RuntimeInput {
  return {
    runtimeTxs: [],
    entityInputs: [{
      entityId: normalizeHubEntityId(request.sourceEntityId),
      signerId: request.signerId.trim(),
      entityTxs: buildHubOpeningTxs(request),
    }],
  };
}

export function buildDirectOpenAccountRuntimeInput(request: DirectOpenAccountRuntimeInputRequest): RuntimeInput {
  const sourceEntityId = normalizeHubEntityId(request.sourceEntityId);
  const signerId = String(request.signerId || '').trim();
  const targetEntityId = normalizeHubEntityId(request.targetEntityId);
  if (!sourceEntityId) throw new Error('Entity is required for account setup.');
  if (!signerId) throw new Error('Signer is required for account setup.');
  if (!targetEntityId) throw new Error('Target entity is required for account setup.');
  if (sourceEntityId === targetEntityId) throw new Error('Cannot open an account with the same entity.');
  if (
    normalizeHubEntityId(request.sourceRoleEvidence?.entityId) !== sourceEntityId
    || normalizeHubEntityId(request.targetRoleEvidence?.entityId) !== targetEntityId
  ) {
    throw new Error(`ACCOUNT_DISPUTE_PARTY_ROLE_UNAVAILABLE:${sourceEntityId}:${targetEntityId}`);
  }

  if (request.targetRoleEvidence.isHub && request.committedRoles.get(targetEntityId) === false) {
    throw new Error(`ACCOUNT_DISPUTE_PARTY_ROLE_COMMITTED_CONFLICT:${targetEntityId}`);
  }

  return {
    runtimeTxs: [],
    entityInputs: [{
      entityId: sourceEntityId,
      signerId,
      entityTxs: [
        buildOpenAccountTx(
          targetEntityId,
          defaultAccountDisputeConfigForRoleEvidence(
            request.sourceRoleEvidence,
            request.targetRoleEvidence,
            request.committedRoles,
          ),
          request.rebalancePolicy ?? null,
        ),
        ...(request.targetRoleEvidence.isHub ? [{
          type: 'setAccountCreditPolicy' as const,
          data: { counterpartyEntityId: targetEntityId, usdCreditLimitMinor: null, maxRebalanceFeeBps: 0 },
        }] : []),
      ],
    }],
  };
}

export const emptyHubDiscoveryProjection = (): HubDiscoveryProjection => ({
  discoveryKey: '',
  entityJurisdictionKey: '',
  sourceSignerId: '',
  localHubs: [],
  connectionByHubId: new Map(),
  committedRoles: new Map(),
});

export const hubDiscoveryJurisdictionKey = (value: unknown): string => {
  if (value && typeof value === 'object') {
    const jurisdiction = value as HubDiscoveryJurisdiction;
    const chainId = Number(jurisdiction.chainId);
    const depositoryAddress = String(jurisdiction.depositoryAddress ?? '').trim().toLowerCase();
    if (!Number.isFinite(chainId) || chainId <= 0 || !depositoryAddress) return '';
    return getJurisdictionStackId({ chainId, depositoryAddress });
  }
  return '';
};

type HubChoice = HubDiscoveryConnectionState & {
  entityId: string;
  name: string;
  profile?: HubDiscoveryHub;
  directory?: HubDirectoryEntry;
};

// The relay supplies reachability hints, never evidence for an Account dispute clock.
export function hubDiscoveryChoices(
  projection: HubDiscoveryProjection, owner: string, directory: readonly HubDirectoryEntry[],
): HubChoice[] {
  const choices = new Map<string, HubChoice>();
  for (const profile of projection.localHubs) {
    const id = normalizeHubEntityId(profile.entityId);
    if (isSameEntityId(owner, id)) continue;
    const { isConnected, isOpening } = projection.connectionByHubId.get(id) ?? profile;
    choices.set(id, { entityId: id, name: profile.name, profile, isConnected, isOpening });
  }
  for (const entry of directory) {
    const id = normalizeHubEntityId(entry.entityId);
    if (!id || isSameEntityId(owner, id) || projection.committedRoles.get(id) === false) continue;
    if (!projection.entityJurisdictionKey || hubDiscoveryJurisdictionKey(entry) !== projection.entityJurisdictionKey) continue;
    const choice = choices.get(id);
    if (choice) choice.directory = entry;
    else choices.set(id, {
      entityId: id, name: entry.name, directory: entry,
      ...(projection.connectionByHubId.get(id) ?? { isConnected: false, isOpening: false }),
    });
  }
  return [...choices.values()];
}

function findReplicaForEntity(
  replicas: Map<string, EntityReadView> | null | undefined,
  entityId: string,
): EntityReadView | null {
  const target = normalizeHubEntityId(entityId);
  if (!target || !(replicas instanceof Map)) return null;
  for (const [key, replica] of replicas.entries()) {
    const [keyEntityId] = String(key || '').split(':');
    const stateEntityId = normalizeEntityId(replica?.entityId || replica?.state?.entityId);
    if (normalizeEntityId(keyEntityId) === target || stateEntityId === target) return replica;
  }
  return null;
}

function findReplicaSignerId(
  replicas: Map<string, EntityReadView> | null | undefined,
  entityId: string,
  replica: EntityReadView | null,
): string {
  const directSigner = String(replica?.signerId || '').trim();
  if (directSigner) return directSigner;
  const target = normalizeHubEntityId(entityId);
  if (!target || !(replicas instanceof Map)) return '';
  for (const [key, candidate] of replicas.entries()) {
    const [keyEntityId, keySignerId] = String(key || '').split(':');
    const stateEntityId = normalizeEntityId(candidate?.entityId || candidate?.state?.entityId);
    if ((normalizeEntityId(keyEntityId) === target || stateEntityId === target) && keySignerId) {
      return String(keySignerId).trim();
    }
  }
  return '';
}

export function resolveHubDiscoveryEntityJurisdictionKey(
  replicas: Map<string, EntityReadView> | null | undefined,
  entityId: string,
): string {
  const replica = findReplicaForEntity(replicas, entityId);
  return hubDiscoveryJurisdictionKey(replica?.state?.config?.jurisdiction)
    || hubDiscoveryJurisdictionKey(replica?.position?.jurisdiction);
}

function getAccountCounterpartyId(account: AccountReadView, ownerEntityId: string): string {
  const owner = normalizeHubEntityId(ownerEntityId);
  const left = normalizeHubEntityId(account.state.leftEntity);
  const right = normalizeHubEntityId(account.state.rightEntity);
  if (left === owner) return right;
  if (right === owner) return left;
  return '';
}

function findAccountForCounterparty(
  ownerReplica: EntityReadView | null,
  ownerEntityId: string,
  counterpartyEntityId: string,
): AccountReadView | null {
  const accounts = ownerReplica?.state?.accounts;
  const target = normalizeHubEntityId(counterpartyEntityId);
  if (!target || !isAccountsMapLike(accounts)) return null;
  const direct = accounts.get(target) ?? accounts.get(counterpartyEntityId);
  if (direct) return direct;
  for (const [key, account] of accounts.entries()) {
    if (normalizeHubEntityId(key) === target) return account;
    if (getAccountCounterpartyId(account, ownerEntityId) === target) {
      return account;
    }
  }
  return null;
}

function getHubConnectionState(
  ownerReplica: EntityReadView | null,
  ownerEntityId: string,
  hubEntityId: string,
): HubDiscoveryConnectionState {
  const account = findAccountForCounterparty(ownerReplica, ownerEntityId, hubEntityId);
  return {
    isConnected: isCommittedAccount(account),
    isOpening: isOpeningAccount(account),
  };
}

function buildAccountConnectionStates(
  ownerReplica: EntityReadView | null,
  ownerEntityId: string,
): Map<string, HubDiscoveryConnectionState> {
  const accounts = ownerReplica?.state?.accounts;
  if (!isAccountsMapLike(accounts)) return new Map();

  const owner = normalizeHubEntityId(ownerEntityId);
  const states = new Map<string, HubDiscoveryConnectionState>();
  for (const [key, account] of accounts.entries()) {
    const counterpartyId = getAccountCounterpartyId(account, ownerEntityId)
      || normalizeHubEntityId(key);
    if (!counterpartyId || counterpartyId === owner) continue;
    states.set(counterpartyId, {
      isConnected: isCommittedAccount(account),
      isOpening: isOpeningAccount(account),
    });
  }
  return states;
}

type BuildHubDiscoveryProjectionInput = {
  entityId: string;
  runtimeId?: string | null;
  replicas: Map<string, EntityReadView> | null | undefined;
  profiles?: readonly GossipProfile[] | null | undefined;
  remoteHubs?: readonly HubDiscoveryRemoteHub[] | null | undefined;
  formatRawProfile?: (profile: unknown) => string;
  avatarForEntity?: (entityId: string) => string;
};

export function buildHubDiscoveryProjection(input: BuildHubDiscoveryProjectionInput): HubDiscoveryProjection {
  const entityId = normalizeHubEntityId(input.entityId);
  const runtimeId = String(input.runtimeId || '');
  const entityJurisdictionKey = resolveHubDiscoveryEntityJurisdictionKey(input.replicas, entityId);
  if (!entityId || !entityJurisdictionKey || !(input.replicas instanceof Map)) {
    return emptyHubDiscoveryProjection();
  }

  const ownerReplica = findReplicaForEntity(input.replicas, entityId);
  const sourceSignerId = findReplicaSignerId(input.replicas, entityId, ownerReplica);
  const connectionByHubId = buildAccountConnectionStates(ownerReplica, entityId);
  const localHubById = new Map<string, HubDiscoveryHub>();
  const committedRoleByEntityId = new Map<string, boolean>();
  for (const replica of input.replicas.values()) {
    const replicaEntityId = normalizeHubEntityId(replica?.entityId || replica?.state?.entityId);
    const role = replica?.state?.profile?.isHub;
    if (replicaEntityId && typeof role === 'boolean') committedRoleByEntityId.set(replicaEntityId, role);
  }

  const addHub = (hub: HubDiscoveryHub): void => {
    const hubId = normalizeHubEntityId(hub.entityId);
    if (!hubId || hubId === entityId) return;
    // A loaded committed `false` vetoes profile and remote-runtime
    // advertisements. Otherwise a User could advertise itself as a Hub and
    // make Account opening sign a one-hour response clock instead of 24 hours.
    const committedRole = committedRoleByEntityId.get(hubId);
    if (committedRole === false) return;
    localHubById.set(hubId, {
      ...(localHubById.get(hubId) ?? {}),
      ...hub,
      // A local Entity state root is stronger than any remote advertisement.
      ...(committedRole === true ? { roleSource: 'committed-profile' as const } : {}),
    });
  };

  for (const replica of input.replicas.values()) {
    const state = replica?.state;
    const profile = state?.profile;
    const hubEntityId = normalizeHubEntityId(replica?.entityId || state?.entityId);
    if (!hubEntityId || profile?.isHub !== true) continue;

    const hubJurisdictionKey = hubDiscoveryJurisdictionKey(state?.config?.jurisdiction)
      || hubDiscoveryJurisdictionKey(replica?.position?.jurisdiction);
    if (!hubJurisdictionKey || hubJurisdictionKey !== entityJurisdictionKey) continue;

    const connection = connectionByHubId.get(hubEntityId)
      ?? getHubConnectionState(ownerReplica, entityId, hubEntityId);
    connectionByHubId.set(hubEntityId, connection);
    const fullEntityId = hubEntityId.startsWith('0x') ? hubEntityId : `0x${hubEntityId}`;
    addHub({
      entityId: replica.entityId || state?.entityId || hubEntityId,
      name: String(profile.name || replica.entityId || state?.entityId || hubEntityId),
      metadata: {
        isHub: true,
        description: String(profile.bio || 'Payment hub'),
        ...(profile.website ? { website: String(profile.website) } : {}),
        ...(state?.config?.jurisdiction ? { jurisdiction: state.config.jurisdiction } : {}),
        fee: Number((profile as { routingFeePPM?: number })?.routingFeePPM ?? 0),
        peerCount: state?.accounts instanceof Map ? state.accounts.size : 0,
      },
      runtimeId,
      wsUrl: null,
      lastSeen: Number(state?.timestamp || 0),
      raw: input.formatRawProfile ? input.formatRawProfile(profile) : '',
      avatar: input.avatarForEntity ? input.avatarForEntity(fullEntityId) : '',
      ...connection,
      roleSource: 'committed-profile',
    });
  }

  for (const profile of input.profiles ?? []) {
    const hubEntityId = normalizeHubEntityId(profile?.entityId);
    if (!hubEntityId || profile?.metadata?.isHub !== true) continue;

    const hubJurisdictionKey = hubDiscoveryJurisdictionKey(profile.metadata?.jurisdiction);
    if (!hubJurisdictionKey || hubJurisdictionKey !== entityJurisdictionKey) continue;

    const connection = connectionByHubId.get(hubEntityId)
      ?? getHubConnectionState(ownerReplica, entityId, hubEntityId);
    connectionByHubId.set(hubEntityId, connection);
    const fullEntityId = hubEntityId.startsWith('0x') ? hubEntityId : `0x${hubEntityId}`;
    addHub({
      entityId: profile.entityId || hubEntityId,
      name: String(profile.name || profile.metadata?.hubName || profile.entityId || hubEntityId),
      metadata: {
        isHub: true,
        description: String(profile.bio || 'Payment hub'),
        ...(profile.website ? { website: String(profile.website) } : {}),
        ...(profile.metadata?.jurisdiction ? { jurisdiction: profile.metadata.jurisdiction } : {}),
        fee: Number(profile.metadata?.routingFeePPM ?? 0),
        peerCount: Array.isArray(profile.publicAccounts)
          ? profile.publicAccounts.length
          : Array.isArray(profile.accounts)
            ? profile.accounts.length
            : 0,
      },
      runtimeId: String(profile.runtimeId || runtimeId),
      wsUrl: profile.wsUrl ?? null,
      lastSeen: Number(profile.lastUpdated || 0),
      raw: input.formatRawProfile ? input.formatRawProfile(profile) : '',
      avatar: profile.avatar || (input.avatarForEntity ? input.avatarForEntity(fullEntityId) : ''),
      ...connection,
      roleSource: 'verified-gossip-profile',
    });
  }

  for (const remoteHub of input.remoteHubs ?? []) {
    const hubEntityId = normalizeHubEntityId(remoteHub.entityId);
    if (!hubEntityId) continue;

    const hubJurisdictionKey = hubDiscoveryJurisdictionKey(remoteHub.jurisdiction);
    if (!hubJurisdictionKey || hubJurisdictionKey !== entityJurisdictionKey) continue;

    const connection = connectionByHubId.get(hubEntityId)
      ?? getHubConnectionState(ownerReplica, entityId, hubEntityId);
    connectionByHubId.set(hubEntityId, connection);
    const fullEntityId = hubEntityId.startsWith('0x') ? hubEntityId : `0x${hubEntityId}`;
    addHub({
      entityId: remoteHub.entityId,
      name: remoteHub.name || remoteHub.entityId,
      metadata: {
        isHub: true,
        description: 'Remote runtime hub',
        ...(remoteHub.jurisdiction ? { jurisdiction: remoteHub.jurisdiction } : {}),
        fee: 0,
        peerCount: 0,
      },
      runtimeId: remoteHub.runtimeId,
      wsUrl: remoteHub.wsUrl,
      lastSeen: Math.max(0, Math.floor(Number(remoteHub.lastSeen ?? remoteHub.height ?? 0))),
      raw: '',
      avatar: input.avatarForEntity ? input.avatarForEntity(fullEntityId) : '',
      ...connection,
      roleSource: 'operator-config',
    });
  }

  return {
    discoveryKey: `${runtimeId}:${entityId}:${entityJurisdictionKey}`,
    entityJurisdictionKey,
    sourceSignerId,
    localHubs: Array.from(localHubById.values()),
    connectionByHubId,
    committedRoles: committedRoleByEntityId,
  };
}

export function hubHasPublishedRuntimeRoute(hub: HubOpenAccountProfile): boolean {
  return Boolean(
    normalizeHubEntityId(hub.entityId)
      && hub.metadata?.isHub === true
      && String(hub.runtimeId || '').trim(),
  );
}

export function canSubmitHubOpenAccount(input: HubOpenAccountPermissionInput): boolean {
  return input.adapterMode !== 'remote' || input.authLevel === 'admin';
}

export function getHubOpenAccountPermissionError(input: HubOpenAccountPermissionInput): string | null {
  return canSubmitHubOpenAccount(input) ? null : HUB_OPEN_ACCOUNT_REQUIRES_ADMIN;
}

function hasLiveRuntimeProfileSource(env: RuntimeReplica | null | undefined): boolean {
  const runtimeEnv = env as RuntimeProfileSourceEnv | null | undefined;
  return Boolean(
    runtimeEnv?.infrastructure?.p2p?.ensureProfiles
      || runtimeEnv?.gossip?.getProfiles,
  );
}

export async function ensureHubOpenAccountProfileReady(input: {
  env: RuntimeReplica | null | undefined;
  sourceEntityId: string;
  hub: HubOpenAccountProfile;
  seedProfiles?: (hubId: string) => Promise<HubProfileSeedResult>;
  timeoutMs?: number;
}): Promise<void> {
  const hubId = normalizeHubEntityId(input.hub.entityId);
  const sourceId = normalizeHubEntityId(input.sourceEntityId);
  if (!sourceId) throw new Error('Entity is not ready for account opening.');
  if (!hubId) throw new Error('Hub entity ID is missing.');
  if (sourceId === hubId) throw new Error('Cannot open an account with the same entity.');

  if (hasUsableOpenAccountCounterpartyProfile(input.env, sourceId, hubId, { requireHub: true })) {
    return;
  }

  const seed = input.seedProfiles ? await input.seedProfiles(hubId) : { ready: false };
  if (hasUsableOpenAccountCounterpartyProfile(input.env, sourceId, hubId, { requireHub: true })) {
    return;
  }

  const hasLiveSource = hasLiveRuntimeProfileSource(input.env);
  if (!hasLiveSource && (seed.ready || hubHasPublishedRuntimeRoute(input.hub))) return;

  if (hasLiveSource) {
    const ready = await waitForCounterpartyRuntimeRoutes(
      input.env,
      [hubId],
      input.timeoutMs ?? 5_000,
    );
    if (ready) return;
  }

  const detail = seed.error ? ` Last profile fetch error: ${seed.error}` : '';
  throw new Error(`Hub routing profile is not ready. Refresh hubs and try again.${detail}`);
}
