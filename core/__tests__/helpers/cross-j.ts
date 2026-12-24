import { catalogUsdReferenceTokens } from './j-replica';
import { deriveAccountWatchSeed } from '../../protocol/identity/account-watch-seed';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../account/crypto';
import {
  deriveEntityEncryptionPublicKey,
  provisionEntityEncryptionKey,
} from '../../entity/auth/crypto';
import { getJurisdictionStackId } from '../../jurisdiction/machine/jurisdiction-runtime';
import {
  canonicalDisputeFinalizationEvidenceHash,
  canonicalJurisdictionEventsHash,
  getJEventJurisdictionRef,
} from '../../jurisdiction/machine/event-observation';
import type { AccountReplica, Delta, PullCommitment, SwapOffer } from '../../types/account';
import type { ConsensusConfig, EntityReplica, EntityState, JurisdictionConfig } from '../../entity/types';
import type { RuntimeReplica } from '../../runtime/types';
import type { DisputeFinalizationEvidence, JurisdictionEvent } from '../../types/jurisdiction-events';
import { createDefaultDelta } from '../../account/state/delta';
import type { CrossJurisdictionPullLeg, CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';
import { buildCrossJurisdictionPullBinding } from '../../extensions/cross-j';
import { hexlify } from 'ethers';
import { computeEntityAccountValueHash } from '../../entity/consensus/state-root';
import {
  EntityAccountCandidateMap,
  PersistentEntityAccountMap,
} from '../../entity/state/persistent-account-map';
import { PersistentAccountStateMap } from '../../account/state/persistent-state-map';
import { PersistentEntityCollectionMap } from '../../entity/state/persistent-collection-map';
import { createEntityFrameCandidateState } from '../../entity/state-clone';
import { initCrontab } from '../../entity/scheduler';
import { ladderHashForPull, revealWitness } from '../../protocol/htlc/registry-slot';

export const addr = (byte: string): string => `0x${byte.repeat(20)}`;
export const entity = (byte: string): string => `0x${byte.repeat(32)}`;
export const secret = (byte: string): string => `0x${byte.repeat(32)}`;

/** What the registry emits when anyone, hub, user or stranger, writes this reveal for this Pull. */
export const registryRevealEvent = (
  pull: Pick<CrossJurisdictionPullLeg, 'fullHash' | 'partialRoot'>,
  reveal: Parameters<typeof revealWitness>[0],
  raisedAt = 1,
): JurisdictionEvent => ({
  type: 'HashLadderRevealRegistered',
  data: { ladderHash: ladderHashForPull(pull), raisedAt, ...revealWitness(reveal) },
});

export const makeJurisdiction = (name: string, chainId: number, depByte: string, epByte: string): JurisdictionConfig => ({
  name,
  address: `rpc://${name}`,
  chainId,
  blockTimeMs: 1_000,
  depositoryAddress: addr(depByte),
  entityRegistryAddress: addr(epByte),
});

/**
 * The same stack with the development catalog's reference rows. The recorded
 * TS/Rust vectors are built from `makeJurisdiction` and carry no rows; a test
 * that expects a USD-priced rule (hub rebalance policy) asks for them here.
 */
export const makeAnchoredJurisdiction = (
  name: string,
  chainId: number,
  depByte: string,
  epByte: string,
): JurisdictionConfig => ({
  ...makeJurisdiction(name, chainId, depByte, epByte),
  usdReferenceTokens: catalogUsdReferenceTokens,
});

export const jref = (jurisdiction: JurisdictionConfig): string => getJurisdictionStackId(jurisdiction);

export const registerTestSigner = (env: RuntimeReplica, seed: string, slot = '1'): string => {
  env.runtimeSeed = seed;
  const signerId = deriveSignerAddressSync(seed, slot);
  registerSignerKey(seed, signerId, deriveSignerKeySync(seed, slot));
  return signerId;
};

export const prepareJEventInput = (
  env: RuntimeReplica,
  entityId: string,
  signerId: string,
  input: {
    blockNumber: number;
    blockHash: string;
    transactionHash: string;
    events: JurisdictionEvent[];
    disputeFinalizationEvidence?: DisputeFinalizationEvidence[];
    jurisdictionRef?: string;
  },
): { jurisdictionRef: string; eventsHash: string; disputeFinalizationEvidenceHash?: string } => {
  const matchingReplica = Array.from(env.state.eReplicas.values()).find((replica) =>
    replica.entityId.toLowerCase() === entityId.toLowerCase() &&
    replica.signerId.toLowerCase() === signerId.toLowerCase());
  const jurisdictionRef = input.jurisdictionRef ?? getJEventJurisdictionRef(matchingReplica?.state.config.jurisdiction);
  const eventsHash = canonicalJurisdictionEventsHash(input.events);
  const disputeFinalizationEvidenceHash = input.disputeFinalizationEvidence?.length
    ? canonicalDisputeFinalizationEvidenceHash(input.disputeFinalizationEvidence)
    : undefined;
  return {
    jurisdictionRef,
    eventsHash,
    ...(disputeFinalizationEvidenceHash ? { disputeFinalizationEvidenceHash } : {}),
  };
};

const makeConfig = (signerId: string, jurisdiction: JurisdictionConfig): ConsensusConfig => ({
  mode: 'proposer-based',
  threshold: 1n,
  validators: [signerId],
  shares: { [signerId]: 1n },
  jurisdiction,
});

export const makeAccount = (
  selfId: string,
  counterpartyId: string,
  jurisdiction: { chainId: number; depositoryAddress: string } = {
    chainId: 31_337,
    depositoryAddress: addr('dd'),
  },
): AccountReplica => {
  const [leftEntity, rightEntity] = selfId.toLowerCase() < counterpartyId.toLowerCase()
    ? [selfId, counterpartyId]
    : [counterpartyId, selfId];
  const delta = createDefaultDelta(1);
  delta.leftCreditLimit = 10n ** 30n;
  delta.rightCreditLimit = 10n ** 30n;
  return {
    state: {
      leftEntity,
      rightEntity,
      domain: {
        chainId: jurisdiction.chainId,
        depositoryAddress: jurisdiction.depositoryAddress,
      },
      watchSeed: deriveAccountWatchSeed({
        runtimeSeed: 'cross-j-test-helper',
        entityId: leftEntity,
        counterpartyId: rightEntity,
      }),
      deltas: PersistentAccountStateMap.fromEntries('deltas', [[1, delta]]),
      locks: PersistentAccountStateMap.empty('locks'),
      swapOffers: PersistentAccountStateMap.empty('swapOffers'),
      pendingJClaims: PersistentAccountStateMap.empty('pendingJClaims'),
      lastFinalizedJHeight: 0,
      disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
      jNonce: 0,
      requestedRebalance: PersistentAccountStateMap.empty('requestedRebalance'),
      requestedRebalanceFeeState: PersistentAccountStateMap.empty('requestedRebalanceFeeState'),
    },
    status: 'active',
    mempool: [],
    currentFrame: {
      height: 0,
      timestamp: 0,
      jHeight: 0,
      accountTxs: [],
      prevFrameHash: '',
      accountStateRoot: `0x${'00'.repeat(32)}`,
      stateHash: '',
    },
    currentHeight: 0,
    rollbackCount: 0,
    proofHeader: { fromEntity: selfId, toEntity: counterpartyId, nextProofNonce: 0 },
    pendingWithdrawals: PersistentAccountStateMap.empty('pendingWithdrawals'),
    shadow: { rebalance: {
      policy: PersistentAccountStateMap.empty('rebalanceShadowPolicy'),
      submittedAtByToken: PersistentAccountStateMap.empty('rebalanceShadowSubmitted'),
    } },
  };
};

export const putTestAccountDelta = (account: AccountReplica, delta: Delta): void => {
  const deltas = account.state.deltas;
  if (!(deltas instanceof PersistentAccountStateMap)) throw new Error('TEST_ACCOUNT_DELTAS_NOT_PERSISTENT');
  account.state.deltas = deltas.updated(delta.tokenId, delta);
};

export const putTestAccountPull = (
  account: AccountReplica,
  pullId: string,
  pull: PullCommitment,
): void => {
  const pulls = account.state.pulls ?? PersistentAccountStateMap.empty<string, PullCommitment>('pulls');
  if (!(pulls instanceof PersistentAccountStateMap)) throw new Error('TEST_ACCOUNT_PULLS_NOT_PERSISTENT');
  account.state.pulls = pulls.updated(pullId, pull);
};

/** Commit one leg of a prepared cross-chain order: its live Pull is all an Account keeps of the order. */
export const putTestCrossPull = (
  account: AccountReplica,
  route: CrossJurisdictionSwapRoute,
  leg: 'source' | 'target' = 'source',
): void => {
  const pull = leg === 'source' ? route.sourcePull : route.targetPull;
  if (!pull) throw new Error(`TEST_CROSS_PULL_MISSING:${leg}:${route.orderId}`);
  putTestAccountPull(account, pull.pullId, {
    pullId: pull.pullId,
    tokenId: pull.tokenId,
    amount: pull.signedAmount,
    fullHash: pull.fullHash,
    partialRoot: pull.partialRoot,
    crossJurisdiction: buildCrossJurisdictionPullBinding(route, leg),
    createdHeight: 0,
    createdTimestamp: route.createdAt,
  });
};

export const putTestAccountSwapOffer = (account: AccountReplica, offer: SwapOffer): void => {
  const offers = account.state.swapOffers;
  if (!(offers instanceof PersistentAccountStateMap)) throw new Error('TEST_ACCOUNT_SWAP_OFFERS_NOT_PERSISTENT');
  account.state.swapOffers = offers.updated(offer.offerId, offer);
};

export const makeState = (
  entityId: string,
  signerId: string,
  jurisdiction: JurisdictionConfig,
  counterpartyId?: string,
): EntityState => {
  const entityEncryptionPrivateKey = hexlify(deriveSignerKeySync(entityId, 'entity-encryption'));
  let accounts = PersistentEntityAccountMap.empty(entityId, computeEntityAccountValueHash);
  if (counterpartyId) {
    const { chainId, depositoryAddress } = jurisdiction;
    if (!Number.isSafeInteger(chainId) || chainId === undefined || !depositoryAddress) {
      throw new Error(`CROSS_J_TEST_JURISDICTION_INCOMPLETE:${jurisdiction.name}`);
    }
    const account = makeAccount(entityId, counterpartyId, { chainId, depositoryAddress });
    accounts = accounts.updated(counterpartyId, account);
  }
  const committed: EntityState = {
    entityId,
    entityEncryptionPublicKey: deriveEntityEncryptionPublicKey(entityEncryptionPrivateKey, entityId),
    height: 0,
    prevFrameHash: 'genesis',
    timestamp: 1_000,
    nonces: new Map(),
    proposals: new Map(),
    config: makeConfig(signerId, jurisdiction),
    reserves: new Map(),
    accounts,
    lastFinalizedJHeight: 0,
    profile: { name: '', isHub: false, avatar: '', bio: '', website: '' },
    paybook: {
      entries: PersistentEntityCollectionMap.empty('paybookHashlock'),
      feesEarned: 0n,
    },
    crossJurisdictionSwaps: PersistentEntityCollectionMap.empty(),
    swapTradingPairs: [],
    crontabState: initCrontab(),
  };
  // Cross-j handler tests mutate the same ephemeral Entity-frame overlay that
  // production creates before apply; committed Patricia roots stay immutable.
  return createEntityFrameCandidateState(committed);
};

/** The peer has signed this Account, so a dispute may freeze it. The signed body is not kept: no start can leave yet. */
export const markPeerSigned = (account: AccountReplica): void => {
  account.counterpartyDisputeProofHanko = '0x1234';
  account.counterpartyDisputeProofProposerIsLeft = false;
};

/** Entity-frame write overlay. Committed Patricia maps reject `.set` and in-place status edits. */
export const openWritableEntityAccounts = (state: EntityState): EntityAccountCandidateMap => {
  if (state.accounts instanceof EntityAccountCandidateMap) return state.accounts;
  const committed = state.accounts instanceof PersistentEntityAccountMap
    ? state.accounts
    : PersistentEntityAccountMap.fromMap(state.accounts, state.entityId, computeEntityAccountValueHash);
  const overlay = new EntityAccountCandidateMap(committed);
  state.accounts = overlay;
  return overlay;
};

export const getTestAccountForWrite = (state: EntityState, counterpartyId: string): AccountReplica => {
  const account = openWritableEntityAccounts(state).getForWrite(counterpartyId);
  if (!account) throw new Error(`TEST_ACCOUNT_MISSING:${counterpartyId}`);
  return account;
};

export const addReplica = (env: RuntimeReplica, state: EntityState, signerId: string, isProposer = true): void => {
  provisionTestEntityEncryptionKey(env, state.entityId);
  env.state.eReplicas.set(`${state.entityId}:${signerId}`, {
    entityId: state.entityId,
    signerId,
    state,
    mempool: [],
    isProposer,
  } as EntityReplica);
};

export const provisionTestEntityEncryptionKey = (
  env: RuntimeReplica,
  entityId: string,
): string => provisionEntityEncryptionKey(
    env,
    entityId,
    hexlify(deriveSignerKeySync(entityId, 'entity-encryption')),
  );

export const installJurisdictions = (env: RuntimeReplica, ...jurisdictions: JurisdictionConfig[]): void => {
  for (const jurisdiction of jurisdictions) {
    env.state.jReplicas.set(jurisdiction.name, {
      name: jurisdiction.name,
      chainId: jurisdiction.chainId,
      rpcs: [jurisdiction.address],
      contracts: {
        depository: jurisdiction.depositoryAddress,
        entityRegistry: jurisdiction.entityRegistryAddress,
        account: addr('98'),
        clauseEvaluator: addr('99'),
      },
      blockTimeMs: jurisdiction.blockTimeMs,
      usdReferenceTokens: jurisdiction.usdReferenceTokens,
    } as any);
  }
};
