import { getJurisdictionStackId, sameJurisdictionIdentity } from '@xln/core/jurisdiction/machine/jurisdiction-runtime';
import type { ParsedXlnInvoice } from '#lib/utils/xlnInvoice.ts';
import type { EntityReadView } from '#lib/components/Entity/core/entity-panel-types.ts';
import type { Delta, PaymentRoute, Profile as GossipProfile, RuntimeAdapterEntitySummary, RuntimeAdapterViewFrame } from '@xln/core/node/api/public/runtime-module';

import type { LocalAccountLike, LocalReplicaLike } from './../payment-routing';
import { normalizeEntityId } from './../payment-routing';
import { accountPaymentsFrozen } from '../account/account-dispute-view';

export const FOREIGN_PAYMENT_LINK_ERROR =
  'This payment link is for a different network. Switch networks, or ask for a link on yours.';

export type PaymentLinkJurisdictionVerdict = 'accept' | 'hold' | 'reject';

export function evaluatePaymentLinkJurisdiction(
  invoice: Pick<ParsedXlnInvoice, 'jurisdictionId'>,
  view: Pick<PaymentPanelView, 'viewFrameLoaded' | 'activeJurisdictionKeys'>,
): PaymentLinkJurisdictionVerdict {
  const target = String(invoice.jurisdictionId || '').trim().toLowerCase();
  if (!target) return 'accept';
  if (!view.viewFrameLoaded) return 'hold';
  return view.activeJurisdictionKeys.some((key) => key.trim().toLowerCase() === target) ? 'accept' : 'reject';
}

function collectJurisdictionKeys(
  jurisdiction: {
    name?: string | null | undefined;
    chainId?: string | number | null | undefined;
    depositoryAddress?: string | null | undefined;
    entityRegistryAddress?: string | null | undefined;
  } | null | undefined,
): string[] {
  if (!jurisdiction) return [];
  const keys = new Set<string>();
  const name = String(jurisdiction.name || '').trim();
  if (name) keys.add(name.toLowerCase());
  const rawChainId = Number(jurisdiction.chainId);
  if (Number.isSafeInteger(rawChainId) && rawChainId > 0) {
    keys.add(String(rawChainId));
    const dep = String(jurisdiction.depositoryAddress || '').trim().toLowerCase();
    if (dep) {
      keys.add(`${rawChainId}:${dep}`);
      keys.add(getJurisdictionStackId({ chainId: rawChainId, depositoryAddress: dep }).toLowerCase());
    }
  }
  return [...keys];
}

/** Payment suggestions use the canonical chain + Depository identity, never the display name. */
export function paymentRecipientProfiles(profiles: readonly GossipProfile[], entityId: string): GossipProfile[] {
  const self = profiles.find(profile => normalizeEntityId(profile.entityId) === normalizeEntityId(entityId));
  return profiles.filter(profile => sameJurisdictionIdentity(self?.metadata.jurisdiction, profile.metadata.jurisdiction));
}

export type PaymentRuntimeGraph = {
  findPaths?: (
    fromEntityId: string,
    toEntityId: string,
    amount: bigint,
    tokenId: number,
  ) => Promise<PaymentRoute[]>;
};

export type PaymentReplicaView = LocalReplicaLike;

export type PaymentPanelView = {
  replicaMap: Map<string, PaymentReplicaView>;
  profiles: GossipProfile[];
  knownRecipientEntities: string[];
  blockedCounterpartyIds: Set<string>;
  networkGraph: PaymentRuntimeGraph | null;
  viewFrameLoaded: boolean;
  activeJurisdictionKeys: string[];
};

export const emptyPaymentPanelView = (): PaymentPanelView => ({
  replicaMap: new Map(),
  profiles: [],
  knownRecipientEntities: [],
  blockedCounterpartyIds: new Set(),
  networkGraph: null,
  viewFrameLoaded: false,
  activeJurisdictionKeys: [],
});

type PaymentAccountSource = Pick<
  NonNullable<RuntimeAdapterViewFrame['activeEntity']>['accounts']['items'][number],
  'activeDispute' | 'status' | 'disputePrepare'
> & {
  state: {
    leftEntity: string;
    rightEntity: string;
    deltas: ReadonlyMap<number, Delta>;
  };
};

function clonePaymentAccount(account: PaymentAccountSource): LocalAccountLike {
  return {
    leftEntity: account.state.leftEntity,
    rightEntity: account.state.rightEntity,
    deltas: new Map(account.state.deltas),
  };
}

function getCounterpartyForAccount(ownerEntityId: string, account: PaymentAccountSource): string {
  const owner = normalizeEntityId(ownerEntityId);
  const left = normalizeEntityId(account.state.leftEntity);
  const right = normalizeEntityId(account.state.rightEntity);
  if (left === owner) return right;
  if (right === owner) return left;
  return '';
}

function projectSummaryJurisdiction(summary: RuntimeAdapterEntitySummary): GossipProfile['metadata']['jurisdiction'] | undefined {
  const source = summary.jurisdiction;
  const name = String(source?.name || '').trim();
  if (!name) return undefined;
  const rawChainId = Number(source?.chainId);
  return {
    name,
    ...(Number.isFinite(rawChainId) ? { chainId: Math.floor(rawChainId) } : {}),
    ...(source?.entityRegistryAddress ? { entityRegistryAddress: source.entityRegistryAddress } : {}),
    ...(source?.depositoryAddress ? { depositoryAddress: source.depositoryAddress } : {}),
  };
}

function projectSummaryProfile(summary: RuntimeAdapterEntitySummary): GossipProfile | null {
  const entityId = normalizeEntityId(summary.entityId);
  if (!entityId) return null;
  const jurisdiction = projectSummaryJurisdiction(summary);
  return {
    entityId,
    entityEncryptionPublicKey: '',
    name: String(summary.label || entityId),
    avatar: '',
    bio: '',
    website: '',
    lastUpdated: Math.max(0, Math.floor(Number(summary.height || 0))),
    runtimeId: '',
    runtimeEncPubKey: '',
    publicAccounts: [],
    wsUrl: null,
    relays: [],
    metadata: {
      isHub: summary.isHub === true,
      routingFeePPM: 0,
      baseFee: 0n,
      ...(jurisdiction ? { jurisdiction } : {}),
    },
    accounts: [],
  };
}

export function buildPaymentPanelViewFromRuntimeView(input: {
  entityId: string;
  frame: RuntimeAdapterViewFrame | null | undefined;
  networkGraph?: PaymentRuntimeGraph | null;
}): PaymentPanelView {
  const frame = input.frame;
  if (!frame) return emptyPaymentPanelView();

  const requestedEntityId = normalizeEntityId(input.entityId);
  const active = frame.activeEntity;
  const activeEntityId = normalizeEntityId(active?.core?.entityId || active?.summary?.entityId || '');
  const self = requestedEntityId || activeEntityId;
  const profiles = (frame.entities || [])
    .map(projectSummaryProfile)
    .filter((profile): profile is GossipProfile => profile !== null);
  const knownRecipientEntities = profiles
    .map((profile) => normalizeEntityId(profile.entityId))
    .filter((option) => option && option !== self)
    .sort();

  const replicaMap = new Map<string, PaymentReplicaView>();
  const blockedCounterpartyIds = new Set<string>();
  if (active && activeEntityId && (!requestedEntityId || activeEntityId === requestedEntityId)) {
    const accounts = new Map<string, LocalAccountLike>();
    for (const account of active.accounts.items || []) {
      const counterpartyId = getCounterpartyForAccount(activeEntityId, account);
      if (!counterpartyId) continue;
      accounts.set(counterpartyId, clonePaymentAccount(account));
      if (accountPaymentsFrozen(account)) blockedCounterpartyIds.add(counterpartyId);
    }
    const signerId = String(active.core.signerId || active.summary.entityId || activeEntityId).trim().toLowerCase();
    replicaMap.set(`${activeEntityId}:${signerId}`, {
      state: { accounts },
    });
  }

  const activeJurisdictionKeys = collectJurisdictionKeys(
    active?.core?.config?.jurisdiction ?? active?.summary?.jurisdiction,
  );

  return {
    replicaMap,
    profiles,
    knownRecipientEntities,
    blockedCounterpartyIds,
    networkGraph: input.networkGraph ?? null,
    viewFrameLoaded: Boolean(active),
    activeJurisdictionKeys,
  };
}

function projectReplica(replica: EntityReadView): PaymentReplicaView {
  const accounts = new Map<string, LocalAccountLike>();
  for (const [counterpartyId, account] of replica.state.accounts.entries()) {
    accounts.set(String(counterpartyId), clonePaymentAccount(account));
  }
  return {
    state: { accounts },
  };
}

function buildBlockedCounterparties(
  entityId: string,
  replicas: Map<string, EntityReadView> | null | undefined,
): Set<string> {
  const blocked = new Set<string>();
  const self = normalizeEntityId(entityId);
  if (!self || !(replicas instanceof Map)) return blocked;
  for (const [replicaKey, replica] of replicas.entries()) {
    const [replicaEntityId] = String(replicaKey).split(':');
    if (normalizeEntityId(replicaEntityId) !== self) continue;
    for (const account of replica.state.accounts.values()) {
      if (!accountPaymentsFrozen(account)) continue;
      const counterpartyId = getCounterpartyForAccount(entityId, account);
      if (counterpartyId) blocked.add(counterpartyId);
    }
  }
  return blocked;
}

export function buildPaymentPanelView(input: {
  entityId: string;
  replicas: Map<string, EntityReadView> | null | undefined;
  profiles: GossipProfile[];
  networkGraph?: PaymentRuntimeGraph | null;
}): PaymentPanelView {
  const replicaMap = new Map<string, PaymentReplicaView>();
  if (input.replicas instanceof Map) {
    for (const [key, replica] of input.replicas.entries()) {
      replicaMap.set(String(key), projectReplica(replica));
    }
  }

  const self = normalizeEntityId(input.entityId);
  const profiles = Array.isArray(input.profiles) ? [...input.profiles] : [];
  const knownRecipientEntities = profiles
    .map((profile) => normalizeEntityId(profile.entityId))
    .filter((option) => option && option !== self)
    .sort();

  const activeJurisdictionKeys: string[] = [];
  if (input.replicas instanceof Map) {
    for (const [key, replica] of input.replicas.entries()) {
      const [replicaEntityId] = String(key).split(':');
      if (normalizeEntityId(replicaEntityId) !== self) continue;
      for (const candidate of collectJurisdictionKeys(replica.state?.config?.jurisdiction)) {
        if (!activeJurisdictionKeys.includes(candidate)) activeJurisdictionKeys.push(candidate);
      }
    }
  }

  return {
    replicaMap,
    profiles,
    knownRecipientEntities,
    blockedCounterpartyIds: buildBlockedCounterparties(input.entityId, input.replicas),
    networkGraph: input.networkGraph ?? null,
    viewFrameLoaded: replicaMap.size > 0,
    activeJurisdictionKeys,
  };
}
