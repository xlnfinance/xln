import { defaultAccountDisputeConfigForRoleEvidence } from '../../../../account/config/dispute-config';
import { committedAccountRoleEvidence } from '../../../../account/config/role-evidence';
import type { EntityInput } from '../../../../entity/types';
import { VALUELESS_CHAIN_IDS } from '../../../../jurisdiction/adapter/chain-ids';
import { getJurisdictionIdentityRef } from '../../../../jurisdiction/machine/jurisdiction-runtime';
import type { RuntimeReplica } from '../../../../runtime/types';
import type { ConfiguredPeerIdentity, HubMeshPeer } from '../../mesh/hub-mesh-peers';
import {
  DEFAULT_ACCOUNT_TOKEN_IDS,
  getAccountReplica,
  getBootstrapCreditAmount,
  getCreditGrantedByEntity,
  getEntityReplicaById,
  HUB_MESH_TOKEN_ID,
  hasCommittedAccountState,
  hasPairMutualCredits,
  hasQueuedOpenAccount,
  isAccountWriteLaneIdle,
} from '../../mesh/mesh-common';
import type { VisibleHubProfile } from '../hub-visible-profiles';
import { roundTestnetOffdelta } from '../../mesh/testnet-links';
import type { HubBootstrapEntry, HubPairHealth } from './hub-node-types';
import { tokenIdsForHubJurisdiction } from './token-catalog';

const sameJurisdictionRef = (left: unknown, right: unknown): boolean => {
  const leftRef = getJurisdictionIdentityRef(left);
  const rightRef = getJurisdictionIdentityRef(right);
  return Boolean(leftRef && rightRef && leftRef === rightRef);
};

const configuredSupportPeers = (
  identities: ConfiguredPeerIdentity[],
  selfEntityId: string,
  jurisdiction: unknown,
): ConfiguredPeerIdentity[] => identities.filter(identity =>
  identity.entityId.toLowerCase() !== selfEntityId.toLowerCase() &&
  sameJurisdictionRef(identity, jurisdiction),
);

type HubMeshInputPlan = {
  openInputs: EntityInput[];
  creditInputs: EntityInput[];
};

const planSupportAccountSetupInputs = (
  env: RuntimeReplica,
  owner: Pick<
    HubBootstrapEntry,
    'entityId' | 'signerId' | 'jurisdictionName' | 'chainId' | 'depositoryAddress'
  >,
  supportPeerIdentities: ConfiguredPeerIdentity[],
): HubMeshInputPlan => {
  const creditInputs: EntityInput[] = [];
  const tokenIds = tokenIdsForHubJurisdiction(owner);
  // The configured identity selects the managed peer; the committed Account is
  // the financial authority. Gossip is discovery only and must not gate credit.
  const peers = configuredSupportPeers(
    supportPeerIdentities,
    owner.entityId,
    owner,
  );
  for (const peer of peers) {
    const account = getAccountReplica(env, owner.entityId, peer.entityId);
    const canWrite =
      !account?.pendingFrame && Number(account?.mempool?.length || 0) === 0;
    // Managed MM identities exclusively open their Accounts and therefore own
    // the genesis watchSeed. The Hub only grants reciprocal credit after the
    // allowlisted Account exists; this prevents two competing H=1 frames.
    if (!account || !canWrite) continue;
    const missingTokenIds = tokenIds.filter(
      tokenId =>
        getCreditGrantedByEntity(account, owner.entityId, tokenId) <
        getBootstrapCreditAmount(tokenId),
    );
    if (missingTokenIds.length === 0) continue;
    creditInputs.push({
      entityId: owner.entityId,
      signerId: owner.signerId,
      entityTxs: missingTokenIds.map(tokenId => ({
        type: 'extendCredit' as const,
        data: {
          counterpartyEntityId: peer.entityId,
          tokenId,
          amount: getBootstrapCreditAmount(tokenId),
        },
      })),
    });
  }
  return { openInputs: [], creditInputs };
};

const planHubAccountSetupInputs = (
  env: RuntimeReplica,
  bootstrap: Pick<HubBootstrapEntry, 'entityId' | 'signerId'>,
  ownerIndex: number,
  meshPeers: HubMeshPeer<VisibleHubProfile>[],
): HubMeshInputPlan => {
  const openInputs: EntityInput[] = [];
  const creditInputs: EntityInput[] = [];
  const ownerReplica = getEntityReplicaById(env, bootstrap.entityId);
  if (!ownerReplica) throw new Error(`HUB_PEER_OWNER_ROLE_COMMITTED_MISSING:${bootstrap.entityId}`);
  const ownerRole = committedAccountRoleEvidence(
    bootstrap.entityId,
    ownerReplica.state.profile.isHub === true,
  );
  for (const { identity, profile: peer, meshIndex } of meshPeers) {
    if (
      ownerIndex < 0 || !ownerRole.isHub || !peer.roleEvidence.isHub ||
      identity.entityId !== peer.entityId || identity.entityId === ownerRole.entityId ||
      !sameJurisdictionRef(identity, ownerReplica.state.config.jurisdiction) ||
      !sameJurisdictionRef(identity, peer)
    ) continue;
    const account = getAccountReplica(env, bootstrap.entityId, peer.entityId);
    if (
      // The configured mesh order owns every genesis: H2/H3 open toward H1 and H3
      // opens toward H2. H3 may propose both independent Accounts in one
      // Entity/Runtime frame; only reciprocal credit waits for their ACKs.
      ownerIndex > meshIndex &&
      !account &&
      !hasQueuedOpenAccount(env, bootstrap.entityId, peer.entityId)
    ) {
      openInputs.push({
        entityId: bootstrap.entityId,
        signerId: bootstrap.signerId,
        entityTxs: [
          {
            type: 'openAccount',
            data: {
              targetEntityId: peer.entityId,
              pinPublic: false,
              disputeConfig: defaultAccountDisputeConfigForRoleEvidence(
                ownerRole,
                peer.roleEvidence,
                new Map([[ownerRole.entityId, ownerRole.isHub]]),
              ),
              tokenId: HUB_MESH_TOKEN_ID,
              creditAmount: getBootstrapCreditAmount(HUB_MESH_TOKEN_ID),
            },
          },
          ...DEFAULT_ACCOUNT_TOKEN_IDS.slice(1).map(tokenId => ({
            type: 'extendCredit' as const,
            data: {
              counterpartyEntityId: peer.entityId,
              tokenId,
              amount: getBootstrapCreditAmount(tokenId),
            },
          })),
        ],
      });
    }
    if (!account || !isAccountWriteLaneIdle(account) || !sameJurisdictionRef(identity, account.state.domain)) continue;
    // Each operator signs its own consent after the first ACK, including on
    // recovery when credit is already funded. Support and user peers never enter here.
    const entityTxs: EntityInput['entityTxs'] = [];
    if (account.publicPinned !== true) {
      entityTxs.push({
        type: 'profile-update',
        data: { profile: { entityId: bootstrap.entityId }, pinPublicAccount: identity.entityId },
      });
    }
    const missingTokenIds = DEFAULT_ACCOUNT_TOKEN_IDS.filter(
      tokenId =>
        getCreditGrantedByEntity(account, bootstrap.entityId, tokenId) <
        getBootstrapCreditAmount(tokenId),
    );
    for (const tokenId of missingTokenIds) {
      entityTxs.push({
        type: 'extendCredit',
        data: {
          counterpartyEntityId: peer.entityId,
          tokenId,
          amount: getBootstrapCreditAmount(tokenId),
        },
      });
    }
    if (entityTxs.length) creditInputs.push({ entityId: bootstrap.entityId, signerId: bootstrap.signerId, entityTxs });
  }
  return { openInputs, creditInputs };
};

export const planMeshBootstrapInputs = (
  env: RuntimeReplica,
  bootstrap: Pick<HubBootstrapEntry, 'entityId' | 'signerId'>,
  hubBootstraps: HubBootstrapEntry[],
  ownerIndex: number,
  peers: HubMeshPeer<VisibleHubProfile>[],
  supportPeerIdentities: ConfiguredPeerIdentity[],
): HubMeshInputPlan => {
  const plans = [
    planHubAccountSetupInputs(env, bootstrap, ownerIndex, peers),
    ...hubBootstraps.map(owner =>
      planSupportAccountSetupInputs(
        env,
        owner,
        supportPeerIdentities,
      ),
    ),
  ];
  return {
    openInputs: plans.flatMap(plan => plan.openInputs),
    creditInputs: plans.flatMap(plan => plan.creditInputs),
  };
};

export const supportPeerProvisioningReady = (
  env: RuntimeReplica,
  hubBootstraps: HubBootstrapEntry[],
  identities: ConfiguredPeerIdentity[],
): boolean => hubBootstraps.every(owner => {
  const peers = configuredSupportPeers(identities, owner.entityId, owner);
  const tokenIds = tokenIdsForHubJurisdiction(owner);
  return peers.every(peer => {
    const account = getAccountReplica(env, owner.entityId, peer.entityId);
    if (!account || account.pendingFrame || account.mempool.length > 0) return false;
    return tokenIds.every(tokenId =>
      getCreditGrantedByEntity(account, owner.entityId, tokenId) >=
      getBootstrapCreditAmount(tokenId),
    );
  });
});

const testnetMeshToken = (env: RuntimeReplica, selfEntityId: string) => {
  const state = getEntityReplicaById(env, selfEntityId)?.state;
  const jurisdiction = state?.config.jurisdiction;
  if (state?.entityId !== selfEntityId || state.profile.isHub !== true ||
      !jurisdiction?.chainId || !VALUELESS_CHAIN_IDS.has(jurisdiction.chainId)) return;
  const stackId = getJurisdictionIdentityRef(jurisdiction);
  if (!stackId) return;
  const matches = [...env.state.jReplicas.values()].filter(replica => getJurisdictionIdentityRef(replica) === stackId);
  if (matches.length !== 1) return;
  const tokens = matches[0]?.tokenRegistry?.filter(token => token.tokenId === HUB_MESH_TOKEN_ID);
  const decimals = tokens?.[0]?.decimals;
  if (tokens?.length !== 1 || decimals === undefined || !Number.isSafeInteger(decimals) || decimals < 0 || decimals > 255) return;
  return { stackId, decimals, asOfMs: Date.now() };
};

export const buildPairHealth = (env: RuntimeReplica, selfEntityId: string, peers: ConfiguredPeerIdentity[]): HubPairHealth[] => {
  const token = testnetMeshToken(env, selfEntityId);
  return peers.map(peer => {
    const account = getAccountReplica(env, selfEntityId, peer.entityId);
    const grantedByMe = account ? getCreditGrantedByEntity(account, selfEntityId, HUB_MESH_TOKEN_ID) : 0n;
    const grantedByPeer = account ? getCreditGrantedByEntity(account, peer.entityId, HUB_MESH_TOKEN_ID) : 0n;
    const pair: HubPairHealth = {
      counterpartyId: peer.entityId,
      counterpartyName: peer.name,
      hasAccount: account !== null,
      currentHeight: Number(account?.currentHeight ?? 0),
      pendingFrameHeight: account?.pendingFrame ? Number(account.pendingFrame.height) : null,
      pendingFrameHash: account?.pendingFrame?.stateHash ?? null,
      grantedByMe: grantedByMe.toString(),
      grantedByPeer: grantedByPeer.toString(),
      ready: account?.publicPinned === true &&
        hasPairMutualCredits(env, selfEntityId, peer.entityId, DEFAULT_ACCOUNT_TOKEN_IDS, getBootstrapCreditAmount),
    };
    if (token && peer.jurisdictionRef === token.stackId && getJurisdictionIdentityRef(peer) === token.stackId &&
        hasCommittedAccountState(account) && account.state.leftEntity < account.state.rightEntity &&
        account.publicPinned === true && account.currentFrame.height === account.currentHeight &&
        getJurisdictionIdentityRef(account.state.domain) === token.stackId) {
      const delta = account.state.deltas.get(HUB_MESH_TOKEN_ID);
      if (delta?.tokenId === HUB_MESH_TOKEN_ID) pair.testnetLink = {
        ...token,
        frameHash: account.currentFrame.stateHash,
        collateral: delta.collateral.toString(),
        ondelta: delta.ondelta.toString(),
        offdelta: roundTestnetOffdelta(delta.offdelta, token.decimals).toString(),
      };
    }
    return pair;
  });
};
