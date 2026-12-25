import { ethers } from 'ethers';
import { collectAuthorityEvidence } from './rpc-watcher-canonical';
import { validateDisputeReferences } from '../../events/dispute/reference-state';
import type { EntityReplica } from '../../../../entity/types';
import type { JReplica } from '../../../../types/jurisdiction-runtime';
import { safeStringify } from '../../../../protocol/serialization';
import { CANONICAL_J_EVENTS } from '../../../machine/event-catalog';
import { getJEventJurisdictionRef } from '../../../machine/event-observation';
import {
  getEntityCertifiedJAnchor,
  getValidatorJContiguousThroughHeight,
  hasEmptyRpcCoverage,
} from '../../../machine/local-history';
import { isEntityReplicaRelevantToWatcher, findWatcherJurisdictionReplica } from '../../watcher';
import { buildTrackedExternalOwners, type WatchedErc20Token } from '../../rpc-watcher-inputs';
import type { RpcWatcherServices, RpcWatcherSession } from './rpc-watcher-types';

const consumers = ({ env }: RpcWatcherSession, watcher: JReplica) =>
  [...env.state.eReplicas].filter(([, replica]) => isEntityReplicaRelevantToWatcher(env, replica, watcher));

// A new counterparty pull can make the same old HashLadderRevealRegistered
// receipt relevant after restart. Bind all inputs to the ladder selector.
const pullSelectors = ({ state }: EntityReplica) =>
  [...(state.crossJurisdictionSwaps?.values() ?? [])].flatMap(route =>
    (['source', 'target'] as const).flatMap(side => {
      const leg = route[side];
      const pull = side === 'source' ? route.sourcePull : route.targetPull;
      if (!pull || leg.entityId.toLowerCase() !== state.entityId.toLowerCase()) return [];
      return [[side, leg.entityId, leg.counterpartyEntityId, pull.fullHash, pull.partialRoot]];
    }));

// Local EVM receipt authentication only. Change the domain if the decoder or
// relevance policy changes without changing the catalog or these selectors.
// Never derive this binding from a header, an individual receipt or a cache hit.
export const watcherScopeHash = (
  session: RpcWatcherSession,
  services: RpcWatcherServices,
  watcher: JReplica,
  tokens: readonly WatchedErc20Token[],
  owners = buildTrackedExternalOwners(session.env),
): string => ethers.id(safeStringify({
  source: 'xln.rpc.indexed-logs.empty.1',
  endpoints: watcher.watcherLogQuorum ? watcher.rpcs : [services.rpcUrl],
  ...(services.logSource ? { logSource: services.logSource } : {}),
  quorum: watcher.watcherLogQuorum ?? 1,
  mode: services.mode,
  chain: services.chainId,
  depository: services.depositoryAddress.toLowerCase(),
  provider: services.entityProviderAddress.toLowerCase(),
  deployment: watcher.entityProviderDeploymentBlock,
  depth: session.confirmationDepth,
  events: CANONICAL_J_EVENTS,
  tokens,
  owners,
  consumers: consumers(session, watcher).map(([key, replica]) => [
    key, replica.state.entityId, replica.signerId, replica.state.config.jurisdiction?.registrationBlock,
    replica.state.config.validators, replica.state.config.shares, pullSelectors(replica),
  ]),
}));

export const readWatcherFilters = async (
  session: RpcWatcherSession, services: RpcWatcherServices, setStep: (step: string) => void,
) => {
  setStep('resolveDepository');
  const depositoryAddress = (await services.getLiveDepositoryAddress()).toLowerCase();
  setStep('resolveEntityProvider');
  const entityProviderAddress = (await services.getLiveEntityProviderAddress()).toLowerCase();
  if (depositoryAddress !== services.depositoryAddress.toLowerCase() ||
      entityProviderAddress !== services.entityProviderAddress.toLowerCase()) {
    throw new Error('J_WATCHER_LIVE_STACK_MISMATCH');
  }
  setStep('resolveErc20Registry');
  const watchedTokens = await session.readWatchedErc20Tokens();
  return { depositoryAddress, entityProviderAddress, watchedTokens };
};

const savedFrontier = (replica: EntityReplica, jurisdiction: string, certified: number, height: number) => {
  const { state, jHistory: history } = replica;
  const anchor = getEntityCertifiedJAnchor(state);
  if (!anchor || anchor.height !== certified || !history || history.jurisdictionRef !== jurisdiction ||
      anchor.jurisdictionRef !== jurisdiction || !history.emptyRpcRanges || replica.jPrefixRound ||
      replica.candidate || replica.pendingLeaderCertificate || history.eventBlocks.size > 0) return null;
  for (const account of state.accounts.values()) if (account.activeDispute) return null;
  const end = getValidatorJContiguousThroughHeight(state, history);
  if (end < height || end !== history.scannedThroughHeight) return null;
  const hash = history.blockHashes.get(height);
  const scopeHash = history.emptyRpcRanges.find(range => range.from <= certified + 1 && range.to > certified)?.scopeHash;
  if (!hash || !scopeHash || !hasEmptyRpcCoverage(history, certified + 1, height, scopeHash)) return null;
  return { anchor: anchor.hash, hash, scopeHash, end, tip: history.tipBlockHash };
};

export type RestoredRpcRange = { height: number; hash: string; scopeHash: string; audit: string };

// The audit includes lastSyncedBlock and all local tips. Recreate this snapshot
// after I/O: an import at the safe head must not inherit another signer's scan.
export const restoredRpcRange = (
  session: RpcWatcherSession,
  services: RpcWatcherServices,
  watcher: JReplica,
  safeHead: number,
): RestoredRpcRange | null => {
  const height = session.lastSyncedBlock;
  const certified = Number(watcher.blockNumber);
  if (services.mode === 'tron' || height <= certified || height > safeHead ||
      session.pendingHistoryRange || session.pendingBlocks.size || session.pendingAnchor ||
      session.pendingRewindReplicaKeys.length ||
      findWatcherJurisdictionReplica(session.env, services.depositoryAddress, services.chainId) !== watcher) return null;
  if (watcher.contracts?.entityProvider?.toLowerCase() !== services.entityProviderAddress.toLowerCase()) return null;
  const jurisdiction = getJEventJurisdictionRef(watcher);
  const snapshots = consumers(session, watcher).map(([key, replica]) =>
    [key, savedFrontier(replica, jurisdiction, certified, height)] as const);
  const first = snapshots[0]?.[1];
  if (!first || snapshots.some(([, entry]) => !entry || entry.hash !== first.hash ||
      entry.anchor !== first.anchor || entry.scopeHash !== first.scopeHash)) return null;
  if (watcher.disputeReferences) validateDisputeReferences(watcher.disputeReferences, certified);
  const evidence = collectAuthorityEvidence(session.env, services).map(entry => [
    entry.entityId, entry.activationHeight, entry.blockHash, entry.observedThroughHeight, entry.observedTipBlockHash,
  ]);
  const audit = safeStringify([certified, height, snapshots, evidence]);
  return { height, hash: first.hash, scopeHash: first.scopeHash, audit };
};
