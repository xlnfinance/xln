import { createServer } from 'node:net';
import { createJReplica, ensureJAdapter, stopManagedScenarioAnvil } from '../../../scenarios/harness/boot';
import { createJAdapter } from '../../../jurisdiction/adapter';
import { PersistentAccountStateMap } from '../../../account/state/persistent-state-map';
import { accountTransitionView, beginAccountTransition, publishAccountTransition, discardAccountTransition } from '../../../account/state/candidate-overlay';
import { forkAccountReplicaShell } from '../../../account/state/account-replica-shell';
import { PersistentEntityAccountMap } from '../../../entity/state/persistent-account-map';
import { createEntityFrameCandidateState } from '../../../entity/state-clone';
import { describe, expect, spyOn, test } from 'bun:test';



import { computeAccountStateRoot } from '../../../account/commitment/state-root';


import { createEmptyAccountJClaimAccumulator } from '../../../account/j-claims/j-claim-accumulator';

import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey, signAccountFrame } from '../../../account/crypto';

import { deriveAccountWatchSeed } from '../../../protocol/identity/account-watch-seed';

import { applyAccountTx } from '../../../account/tx/apply';








import { checkAutoRebalance, handleRequestCollateral } from '../../../account/tx/handlers/rebalance/request-collateral';



import { resolveAutoRebalanceFeePolicy, runPostFrameAutoRebalanceCheck } from '../../../account/consensus/helpers';

import { LIMITS } from '../../../config/constants';

import { initCrontab } from '../../../entity/scheduler';

import { encodeBoard, generateLazyEntityId, hashBoard } from '../../../entity/factory';

import { isLeftEntity } from '../../../entity/id';

import {
  applyEntityInput,
} from '../../../entity/consensus/index';
import { applyEntityFrameWithMaterializedTestInfraContext } from '../../helpers/entity-frame';
import { provisionTestEntityEncryptionKey } from '../../../qa/entity-creation-fixture';

import { createEntityFrameHash } from '../../../entity/consensus/frame';

import { buildSignedEntityCommand } from '../../../entity/command';

import { signedEntityCommandTx } from '../../../entity/command/command-codec';

import { buildCollectiveEntityProposalTx } from '../../../entity/auth/authorization';

import { generateProposalId } from '../../../entity/tx/processing/proposals';

import { buildEntityHashesToSign } from '../../../entity/consensus/input/hanko-witness';

import {
  buildEntityFrameAuthority,
  computeEntityAccountValueHash,
  computeCanonicalEntityConsensusStateHash,
  computeEntityFrameAuthorityRoot,
  computeCanonicalEntityConsensusStateHashCold,
} from '../../../entity/consensus/state-root';











import { handleJAbortSentBatch } from '../../../entity/tx/handlers/j-batch/j-abort-sent-batch';


import { handleSetHubConfigEntityTx, handleSetRebalancePolicyEntityTx } from '../../../entity/tx/handlers/account/lifecycle/admin';



import { catalogUsdReferenceTokens, createTestJReplica } from '../../helpers/j-replica';
import { buildJEventRangeData } from '../../helpers/j-history';



import {
  canonicalDisputeFinalizationEvidenceHash,
  canonicalJurisdictionEventsHash,
  getJEventJurisdictionRef,
} from '../../../jurisdiction/machine/event-observation';


import { recordValidatorJHistory } from '../../../jurisdiction/machine/local-history';

import { buildLocalJPrefixAttestation } from '../../../jurisdiction/machine/history/j-prefix-consensus';

import { createEmptyBatch, encodeJBatch, computeBatchHankoHash } from '../../../jurisdiction/machine/batch';

import {
  getCertifiedBoardNodeStore,
  resolveObserverCertifiedBoardRecord,
} from '../../../jurisdiction/machine/board-registry';


import { createEmptyEnv } from '../../../runtime';


import { applyMergedEntityInputs } from '../../../runtime/mempool/entity-inputs';



import { submitRuntimeJOutbox } from '../../../runtime/j-submit/j-submit';


import { buildJSubmitAttemptId, registerPendingCommittedJOutbox } from '../../../runtime/j-submit/j-submit-state';



import { hydrateAccountDocFromStorage, projectPortableAccountDoc } from '../../../node/storage/read/projections';

import { validateStorageAccountDocValue } from '../../../node/storage/schema/authoritative-schema';

import { decodeValidatedBuffer, encodeBuffer } from '../../../node/storage/codec/codec';

import { createDefaultDelta } from '../../../account/state/delta';


import {
  buildAccountProofBody,
  hashProofBodyStruct,
} from '../../../protocol/dispute/proof-builder';


import { resolveHankoBoardDelays } from '../../../hanko/claims';










import type { AccountReplica, AccountState, AccountTx } from '../../../types/account';
import type { EntityInput, EntityReplica, EntityState } from '../../../entity/types';
import type { RuntimeReplica, RuntimeTx } from '../../../runtime/types';
import type { JAdapter } from '../../../jurisdiction/adapter/types';
import { attachLiveJAdapter, detachLiveJAdapter } from '../../../runtime/j-submit/live-jadapters';
import type { JInput } from '../../../jurisdiction/machine/input';
import type { DisputeFinalizationEvidence, JurisdictionEvent } from '../../../types/jurisdiction-events';
import type { EntityTx } from '../../../types/entity-tx';

import { installCanonicalRegisteredBoardAuthority } from '../../helpers/registration-evidence';

import { ethers } from 'ethers';

const makeSingleSignerConfig = (): EntityState['config'] => ({
  mode: 'proposer-based',
  threshold: 1n,
  validators: ['1'],
  shares: { '1': 1n },
  jurisdiction: {
    name: 'AuditTestnet',
    chainId: 31337,
    depositoryAddress: `0x${'dd'.repeat(20)}`,
    entityRegistryAddress: `0x${'ee'.repeat(20)}`,
  },
});

const makeSingleSignerConfigFor = (signerId: string): EntityState['config'] => ({
  mode: 'proposer-based',
  threshold: 1n,
  validators: [signerId],
  shares: { [signerId]: 1n },
  jurisdiction: {
    name: 'AuditTestnet',
    chainId: 31337,
    depositoryAddress: `0x${'dd'.repeat(20)}`,
    entityRegistryAddress: `0x${'ee'.repeat(20)}`,
  },
});

const HANKO_DELAYS = resolveHankoBoardDelays();

const makeEmptyProofBody = () => ({
  watchSeed: `0x${'f1'.repeat(32)}`,
  leftResponseSeconds: 10,
  rightResponseSeconds: 10,
  offdeltas: [],
  tokenIds: [],
  transformers: [],
});

const makeProposalAccount = (mempool: AccountTx[], leftEntity: string, rightEntity: string): AccountReplica => {
  return {
    state: {
      leftEntity,
      rightEntity,
      domain: { chainId: 31337, depositoryAddress: `0x${'dd'.repeat(20)}` },
      watchSeed: deriveAccountWatchSeed({
        runtimeSeed: 'audit-failfast-test-helper',
        entityId: leftEntity,
        counterpartyId: rightEntity,
      }),
      deltas: PersistentAccountStateMap.empty('deltas'),
      locks: PersistentAccountStateMap.empty('locks'),
      swapOffers: PersistentAccountStateMap.empty('swapOffers'),
      leftPendingJClaims: createEmptyAccountJClaimAccumulator(),
      rightPendingJClaims: createEmptyAccountJClaimAccumulator(),
      lastFinalizedJHeight: 0,
      disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
      jNonce: 0,
      requestedRebalance: PersistentAccountStateMap.empty('requestedRebalance'),
      requestedRebalanceFeeState: PersistentAccountStateMap.empty('requestedRebalanceFeeState'),
    },
    status: 'active',
    mempool: [...mempool],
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
    proofHeader: { fromEntity: leftEntity, toEntity: rightEntity, nextProofNonce: 0 },
    pendingWithdrawals: PersistentAccountStateMap.empty('pendingWithdrawals'),
    shadow: { rebalance: { policy: PersistentAccountStateMap.empty('rebalanceShadowPolicy'), submittedAtByToken: PersistentAccountStateMap.empty('rebalanceShadowSubmitted') } },
  };
};

const registerLazySigner = (seed: string, signerSlot: string): { signerId: string; entityId: string } => {
  const signerId = deriveSignerAddressSync(seed, signerSlot);
  const privateKey = deriveSignerKeySync(seed, signerSlot);
  registerSignerKey(seed, signerId, privateKey);
  return {
    signerId,
    entityId: generateLazyEntityId([signerId], 1n).toLowerCase(),
  };
};

const ensureCanonicalCommandBoardAuthority = async (env: RuntimeReplica, state: EntityState): Promise<void> => {
  const boardHash = hashBoard(encodeBoard(state.config, env)).toLowerCase();
  if (state.entityId.toLowerCase() === boardHash) return;
  const jurisdiction = state.config.jurisdiction;
  if (!jurisdiction) throw new Error(`TEST_ENTITY_JURISDICTION_REQUIRED:${state.entityId}`);
  const existing = resolveObserverCertifiedBoardRecord(state, getCertifiedBoardNodeStore(env), state.entityId);
  if (existing) {
    if (existing.boardHash !== boardHash) {
      throw new Error(`TEST_ENTITY_BOARD_AUTHORITY_CONFLICT:${existing.boardHash}:${boardHash}`);
    }
    return;
  }
  let replica = Array.from(env.state.jReplicas.values()).find(
    candidate =>
      candidate.chainId === jurisdiction.chainId &&
      candidate.depositoryAddress?.toLowerCase() === jurisdiction.depositoryAddress.toLowerCase() &&
      candidate.entityRegistryAddress?.toLowerCase() === jurisdiction.entityRegistryAddress.toLowerCase(),
  );
  if (!replica) {
    replica = createJReplica(env, jurisdiction.name, jurisdiction.depositoryAddress);
    replica.chainId = jurisdiction.chainId;
    replica.contracts = { ...replica.contracts, depository: jurisdiction.depositoryAddress };
    replica.contracts = { ...replica.contracts, entityRegistry: jurisdiction.entityRegistryAddress };
  }
  replica.watcherConfirmationDepth = 0;
  await installCanonicalRegisteredBoardAuthority(env, jurisdiction, state, boardHash);
};

const buildQuorumAuthorizedFrameTxs = async (
  env: RuntimeReplica,
  state: EntityState,
  collectiveTxs: EntityTx[],
  frameTimestamp: number = env.state.timestamp,
): Promise<EntityTx[]> => {
  await ensureCanonicalCommandBoardAuthority(env, state);
  const [proposer, ...otherValidators] = state.config.validators;
  if (!proposer) throw new Error('TEST_ENTITY_PROPOSER_REQUIRED');
  const proposalTx = buildCollectiveEntityProposalTx(proposer, collectiveTxs);
  if (proposalTx.type !== 'propose') throw new Error('TEST_ENTITY_PROPOSAL_TX_INVALID');
  const proposalId = generateProposalId(env, proposalTx.data.action, proposer.toLowerCase(), {
    ...state,
    timestamp: frameTimestamp,
  });
  const frameTxs = [signedEntityCommandTx(buildSignedEntityCommand(env, state, proposer, [proposalTx]))];
  let approvedPower = state.config.shares[proposer] ?? 0n;
  for (const validator of otherValidators) {
    if (approvedPower >= state.config.threshold) break;
    const voteTx: EntityTx = {
      type: 'vote',
      data: { proposalId, voter: validator, choice: 'yes' },
    };
    frameTxs.push(signedEntityCommandTx(buildSignedEntityCommand(env, state, validator, [voteTx])));
    approvedPower += state.config.shares[validator] ?? 0n;
  }
  if (approvedPower < state.config.threshold) {
    throw new Error(`TEST_ENTITY_PROPOSAL_QUORUM_UNAVAILABLE:${approvedPower}:${state.config.threshold}`);
  }
  return frameTxs;
};

const prepareJEventInput = (
  env: ReturnType<typeof createEmptyEnv>,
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
  const eventsHash = canonicalJurisdictionEventsHash(input.events);
  const jurisdictionRef = input.jurisdictionRef ?? getJEventJurisdictionRef(undefined);
  const disputeFinalizationEvidenceHash = input.disputeFinalizationEvidence?.length
    ? canonicalDisputeFinalizationEvidenceHash(input.disputeFinalizationEvidence)
    : undefined;
  return {
    jurisdictionRef,
    eventsHash,
    ...(disputeFinalizationEvidenceHash ? { disputeFinalizationEvidenceHash } : {}),
  };
};

const makeReplicaMissingPrevFrameHash = (): EntityReplica => ({
  entityId: `0x${'11'.repeat(32)}`,
  signerId: '1',
  entityEncPubKey: '',
  mempool: [],
  isProposer: true,
  state: createEntityFrameCandidateState({
    entityId: `0x${'11'.repeat(32)}`,
    height: 1,
    timestamp: 0,
    nonces: new Map(),
    proposals: new Map(),
    config: makeSingleSignerConfig(),
    reserves: new Map(),
    accounts: PersistentEntityAccountMap.empty(`0x${'11'.repeat(32)}`, computeEntityAccountValueHash),
    deferredAccountProposals: new Map(),
    lastFinalizedJHeight: 0,
    profile: {
      name: 'Audit Entity',
      isHub: false,
      avatar: '',
      bio: '',
      website: '',
    },
    paybook: { entries: new Map(), feesEarned: 0n },
    swapTradingPairs: [],
    crontabState: initCrontab(),
  }),
});

const makeEntityState = (entityId: string): EntityState => createEntityFrameCandidateState({
  entityId,
  entityEncryptionPublicKey: `0x${'44'.repeat(32)}`,
  height: 0,
  timestamp: 1_000,
  nonces: new Map(),
  proposals: new Map(),
  config: makeSingleSignerConfig(),
  reserves: new Map(),
  accounts: PersistentEntityAccountMap.empty(entityId, computeEntityAccountValueHash),
  deferredAccountProposals: new Map(),
  lastFinalizedJHeight: 0,
  profile: {
    name: 'Audit Entity',
    isHub: false,
    avatar: '',
    bio: '',
    website: '',
  },
  paybook: { entries: new Map(), feesEarned: 0n },
  swapTradingPairs: [],
  crontabState: initCrontab(),
});

const sealAuditJSubmitAttempts = (env: RuntimeReplica, inputs: JInput[]): void => {
  for (const input of inputs) {
    for (const jTx of input.jTxs) {
      if (jTx.type !== 'batch' || !jTx.data.runtimeSubmitAttempt) continue;
      const signerId = String(jTx.data.signerId || '');
      const batchGeneration = 1;
      const attemptId = buildJSubmitAttemptId({
        jurisdictionName: input.jurisdictionName,
        entityId: jTx.entityId,
        signerId,
        entityNonce: Number(jTx.data.entityNonce),
        batchGeneration,
        batchHash: String(jTx.data.batchHash || ''),
        attemptNumber: jTx.data.runtimeSubmitAttempt.attemptNumber,
      });
      jTx.data.batchGeneration = batchGeneration;
      jTx.data.runtimeSubmitAttempt = {
        ...jTx.data.runtimeSubmitAttempt,
        attemptId,
        batchGeneration,
      };
      const existing = Array.from(env.state.eReplicas.values()).find(
        replica =>
          replica.entityId.toLowerCase() === jTx.entityId.toLowerCase() &&
          replica.signerId.toLowerCase() === signerId.toLowerCase(),
      );
      const state = existing?.state ?? makeEntityState(jTx.entityId);
      state.jBatchState = {
        batch: createEmptyBatch(),
        jurisdiction: null,
        lastBroadcast: jTx.timestamp,
        broadcastCount: batchGeneration,
        failedAttempts: 0,
        status: 'sent',
        sentBatch: {
          batch: structuredClone(jTx.data.batch),
          batchHash: String(jTx.data.batchHash || ''),
          encodedBatch: String(jTx.data.encodedBatch || '0x'),
          entityNonce: Number(jTx.data.entityNonce),
          firstSubmittedAt: jTx.data.runtimeSubmitAttempt.attemptedAt,
          lastSubmittedAt: jTx.data.runtimeSubmitAttempt.attemptedAt,
          submitAttempts: jTx.data.runtimeSubmitAttempt.attemptNumber,
        },
      };
      const replica =
        existing ??
        ({
          entityId: jTx.entityId,
          signerId,
          entityEncPubKey: '',
          mempool: [],
          isProposer: true,
          state,
        } as EntityReplica);
      replica.jSubmitState = {
        jurisdictionName: input.jurisdictionName,
        batchHash: String(jTx.data.batchHash || ''),
        entityNonce: Number(jTx.data.entityNonce),
        batchGeneration,
        submitAttempts: jTx.data.runtimeSubmitAttempt.attemptNumber,
        lastSubmittedAt: jTx.data.runtimeSubmitAttempt.attemptedAt,
      };
      env.state.eReplicas.set(`${jTx.entityId}:${signerId}`, replica);
    }
  }
  registerPendingCommittedJOutbox(env, inputs);
};

const submitAuditRuntimeJOutbox = async (
  env: RuntimeReplica,
  inputs: JInput[],
  deps: Parameters<typeof submitRuntimeJOutbox>[2],
): Promise<void> => {
  sealAuditJSubmitAttempts(env, inputs);
  await submitRuntimeJOutbox(env, inputs, deps);
};

const installAuditJAdapter = (env: RuntimeReplica, adapter: JAdapter): void => {
  env.state.jReplicas.set('Testnet', {
    name: 'Testnet',
    blockNumber: 0n,
    stateRoot: null,
    mempool: [],
    blockDelayMs: 0,
    lastBlockTimestamp: 0,
    chainId: 31337,
    position: { x: 0, y: 0, z: 0 },
  });
  attachLiveJAdapter(env, 'Testnet', adapter);
};

const realAuditSubmit = async (kind: 'success' | 'E3' | 'E5' | 'transient', localLabel = '1') => {
  const rpcUrl = kind === 'transient' ? await new Promise<string>((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') return reject(new Error('AUDIT_RPC_PORT_MISSING'));
      server.close(error => error ? reject(error) : resolve(`http://127.0.0.1:${address.port}`));
    });
  }) : null;
  const adapter = rpcUrl
    ? await ensureJAdapter(undefined, 'rpc', { rpcUrl, chainId: 31337 })
    : await createJAdapter({ mode: 'browservm', chainId: 31337 });
  const env = createEmptyEnv(`audit-real-submit-${kind}-${localLabel}`);
  env.state.timestamp = 1000;
  const key = deriveSignerKeySync(env.runtimeSeed!, localLabel);
  const wallet = new ethers.Wallet(ethers.hexlify(key));
  const signerId = wallet.address.toLowerCase();
  registerSignerKey(env, signerId, key);
  const entityId = generateLazyEntityId([signerId], 1n, env);
  env.runtimeId = localLabel === '1' ? signerId : `0x${'33'.repeat(20)}`;
  installAuditJAdapter(env, adapter);
  const batch = createEmptyBatch();
  if (kind === 'E5') batch.disputeFinalizations.push({
    counterentity: `0x${'bd'.repeat(32)}`, initialNonce: 0, finalNonce: 0,
    initialProofbodyHash: ethers.ZeroHash, finalProofbody: makeEmptyProofBody(),
    starterArguments: '0x', otherArguments: '0x', sig: '0x', startedByLeft: true,
    cooperative: false, proposerIsLeft: true,
  });
  else batch.reserveToExternalToken.push({ tokenId: 1, receivingEntity: ethers.zeroPadValue(wallet.address, 32), amount: 1n });
  if (kind === 'success') await adapter.debugFundReserves(entityId, 1, 2n);
  const encodedBatch = encodeJBatch(batch);
  const batchHash = computeBatchHankoHash(31337n, adapter.addresses.depository, entityId, encodedBatch, 1n);
  const inputs: JInput[] = [{ jurisdictionName: 'Testnet', jTxs: [{ type: 'batch', entityId,
    timestamp: env.state.timestamp, data: { batch, encodedBatch, batchHash, entityNonce: 1,
      signerId, hankoSignature: wallet.signingKey.sign(batchHash).serialized, batchSize: 1,
      runtimeSubmitAttempt: { attemptId: '', attemptNumber: 1, attemptedAt: env.state.timestamp } } }] }];
  sealAuditJSubmitAttempts(env, inputs);
  const replica = [...env.state.eReplicas.values()].find(row => row.entityId === entityId)!;
  const before = computeCanonicalEntityConsensusStateHash(replica.state);
  const queued: RuntimeTx[] = [];
  const reads = spyOn(adapter, 'getAccountInfo');
  const submit = spyOn(adapter, 'submitTx');
  try {
    if (rpcUrl) await stopManagedScenarioAnvil(3000, rpcUrl);
    await submitRuntimeJOutbox(env, inputs, {
      enqueueRuntimeInputs: (_env, entityInputs, runtimeTxs) => {
        expect(entityInputs ?? []).toHaveLength(0);
        queued.push(...(runtimeTxs ?? []));
      },
    });
    expect(reads).not.toHaveBeenCalled();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0]?.[1]?.signerId).toBe(signerId);
    expect(submit.mock.calls[0]?.[1]?.signerPrivateKey).toBeInstanceOf(Uint8Array);
    expect(computeCanonicalEntityConsensusStateHash(replica.state)).toBe(before);
    expect(replica.state.jBatchState?.status).toBe('sent');
    expect(replica.state.jBatchState?.sentBatch?.terminalFailure).toBeUndefined();
    expect(replica.state.jBatchState?.failedAttempts).toBe(0);
    return queued;
  } finally {
    reads.mockRestore();
    submit.mockRestore();
    detachLiveJAdapter(env, 'Testnet');
    await adapter.close();
    if (rpcUrl) {
      (adapter.provider as ethers.JsonRpcProvider).destroy();
      await stopManagedScenarioAnvil(3000, rpcUrl);
    }
  }
};

const applyDraftAccountTx = async (
  account: AccountReplica,
  ...args: [AccountTx, boolean, number, number]
) => {
  const transition = beginAccountTransition(account);
  const result = await applyAccountTx(accountTransitionView(transition), ...args);
  if (result.ok) publishAccountTransition(account, transition);
  else discardAccountTransition(transition);
  return result;
};

describe('audit fail-fast regressions', () => {
  test('finalized j-events mark mutated account docs dirty for storage replay', async () => {
    const seed = 'j-event-account-storage-mark seed alpha beta gamma';
    const env = createEmptyEnv(seed);
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    env.state.timestamp = 20_000;
    const { signerId, entityId } = registerLazySigner(seed, '1');
    const counterpartyId = `0x${'34'.repeat(32)}`;
    const state = makeEntityState(entityId);
    state.entityEncryptionPublicKey = provisionTestEntityEncryptionKey(env, entityId).publicKey;
    state.config = makeSingleSignerConfigFor(signerId);
    env.state.jReplicas.set('AuditTestnet', {
      name: 'AuditTestnet',
      blockNumber: 0n,
      stateRoot: null,
      mempool: [],
      blockDelayMs: 0,
      lastBlockTimestamp: 0,
      chainId: 31337,
      position: { x: 0, y: 0, z: 0 },
      contracts: {
        depository: `0x${'dd'.repeat(20)}`,
        entityRegistry: `0x${'ee'.repeat(20)}`,
        account: `0x${'aa'.repeat(20)}`,
        clauseEvaluator: `0x${'bb'.repeat(20)}`,
      },
    });
    const entityIsLeft = isLeftEntity(entityId, counterpartyId);
    const account = makeProposalAccount(
      [],
      entityIsLeft ? entityId : counterpartyId,
      entityIsLeft ? counterpartyId : entityId,
    );
    const finalProofbody = buildAccountProofBody(account, '').proofBodyStruct;
    const finalProofbodyHash = hashProofBodyStruct(finalProofbody);
    account.activeDispute = {
      startedByLeft: true,
      initialProofbodyHash: finalProofbodyHash,
      initialNonce: 7,
      disputeTimeout: 1700000100,
      disputeStartTimestamp: 1700000000,
      jNonce: 7,
      starterInitialArguments: '0x',
      starterCounterArguments: '0x',
      starterCounterProofCommitment: '0x0000000000000000000000000000000000000000000000000000000000000000',
      finalizeQueued: true,
    };
    state.accounts.set(counterpartyId, account);
    const replica = {
      entityId,
      signerId,
      entityEncPubKey: '',
      mempool: [],
      isProposer: true,
      state,
    } as EntityReplica;
    const disputeFinalizedEvent: JurisdictionEvent = {
      type: 'DisputeFinalized',
      data: {
        sender: entityId,
        counterentity: counterpartyId,
        initialNonce: 7,
        initialProofbodyHash: finalProofbodyHash,
        finalProofbodyHash,
        finalizationEvidenceHash: ethers.ZeroHash,
        finalProofbody,
      },
    };
    const signed = prepareJEventInput(env, entityId, signerId, {
      blockNumber: 22,
      blockHash: `0x${'99'.repeat(32)}`,
      transactionHash: `0x${'88'.repeat(32)}`,
      events: [disputeFinalizedEvent],
      jurisdictionRef: getJEventJurisdictionRef(state.config.jurisdiction),
    });

    const rangeData = buildJEventRangeData(
      state,
      {
        from: signerId,
        jurisdictionRef: getJEventJurisdictionRef(state.config.jurisdiction),
        observedAt: 22,
        blockNumber: 22,
        blockHash: `0x${'99'.repeat(32)}`,
        transactionHash: `0x${'88'.repeat(32)}`,
        event: disputeFinalizedEvent,
        ...signed,
      },
      env,
    );
    replica.jHistory = recordValidatorJHistory(undefined, {
      jurisdictionRef: rangeData.jurisdictionRef,
      scannedThroughHeight: rangeData.scannedThroughHeight,
      tipBlockHash: rangeData.tipBlockHash,
      headers: Array.from({ length: rangeData.scannedThroughHeight }, (_, index) => {
        const jHeight = index + 1;
        return {
          jHeight,
          jBlockHash: jHeight === 22 ? rangeData.tipBlockHash : `0x${jHeight.toString(16).padStart(64, '0')}`,
        };
      }),
      blocks: rangeData.blocks.map(block => ({
        jurisdictionRef: rangeData.jurisdictionRef,
        jHeight: block.blockNumber,
        jBlockHash: block.blockHash,
        eventsHash: block.eventsHash,
        events: block.events,
        ...(block.disputeFinalizationEvidence
          ? { disputeFinalizationEvidence: block.disputeFinalizationEvidence }
          : {}),
        ...(block.disputeFinalizationEvidenceHash
          ? { disputeFinalizationEvidenceHash: block.disputeFinalizationEvidenceHash }
          : {}),
      })),
    });
    const attestation = buildLocalJPrefixAttestation(env, replica);
    if (!attestation) throw new Error('TEST_J_PREFIX_ATTESTATION_MISSING');
    const applied = await applyEntityInput(env, replica, {
      entityId,
      signerId,
      jPrefixAttestations: new Map([[signerId, attestation]]),
    });
    expect(applied.outcome).toEqual({ kind: 'committed' });
    expect(applied.newState.lastFinalizedJHeight).toBe(rangeData.scannedThroughHeight);
    expect(env.infrastructure?.currentStorageOverlayMarks ?? new Map()).toEqual(new Map());
    expect(
      applied.storageChanges.some(
        record =>
          record.family === 'account' &&
          record.entityId === entityId &&
          record.counterpartyId === counterpartyId.toLowerCase(),
      ),
    ).toBe(true);
  });

  test('j_abort_sent_batch does not requeue dispute finalize after on-chain finalize already cleared activeDispute', async () => {
    const entityId = `0x${'aa'.repeat(32)}`;
    const counterpartyId = `0x${'bb'.repeat(32)}`;
    const state = makeEntityState(entityId);
    const account = makeProposalAccount([], entityId, counterpartyId);
    delete account.activeDispute;
    state.accounts.set(counterpartyId, account);
    state.jBatchState = {
      batch: createEmptyBatch(),
      jurisdiction: null,
      lastBroadcast: 0,
      broadcastCount: 0,
      failedAttempts: 0,
      status: 'sent',
      sentBatch: {
        batch: {
          ...createEmptyBatch(),
          disputeFinalizations: [
            {
              counterentity: counterpartyId,
              initialNonce: 3,
              finalNonce: 3,
              initialProofbodyHash: `0x${'11'.repeat(32)}`,
              finalProofbody: makeEmptyProofBody(),
              starterArguments: '0x',
              otherArguments: '0x',
              sig: '0x',
              startedByLeft: true,
              cooperative: false,
            },
          ],
        },
        batchHash: `0x${'22'.repeat(32)}`,
        encodedBatch: '0x',
        entityNonce: 1,
        firstSubmittedAt: 1000,
        lastSubmittedAt: 1000,
        submitAttempts: 1,
      },
      entityNonce: 1,
    };

    const result = await handleJAbortSentBatch(
      state,
      {
        type: 'j_abort_sent_batch',
        data: { reason: 'submit_failed:E5()', requeueToCurrent: true },
      },
      createEmptyEnv('abort-stale-finalize'),
    );

    expect(result.newState.jBatchState?.sentBatch).toBeUndefined();
    expect(result.newState.jBatchState?.batch.disputeFinalizations.length).toBe(0);
    expect(result.newState.jBatchState?.status).toBe('empty');
  });

  test('j_abort_sent_batch keeps the finalization of an open dispute to be signed again', async () => {
    const entityId = `0x${'cc'.repeat(32)}`;
    const counterpartyId = `0x${'dd'.repeat(32)}`;
    const state = makeEntityState(entityId);
    const account = makeProposalAccount([], entityId, counterpartyId);
    account.activeDispute = {
      startedByLeft: true,
      disputeTimeout: 1700000123,
      disputeStartTimestamp: 1700000000,
      initialProofbodyHash: `0x${'44'.repeat(32)}`,
      initialNonce: 5,
      finalizeQueued: true,
    } as AccountState['activeDispute'];
    state.accounts.set(counterpartyId, account);
    state.jBatchState = {
      batch: createEmptyBatch(),
      jurisdiction: null,
      lastBroadcast: 0,
      broadcastCount: 0,
      failedAttempts: 0,
      status: 'sent',
      sentBatch: {
        batch: {
          ...createEmptyBatch(),
          disputeFinalizations: [
            {
              counterentity: counterpartyId,
              initialNonce: 5,
              finalNonce: 5,
              initialProofbodyHash: `0x${'44'.repeat(32)}`,
              finalProofbody: makeEmptyProofBody(),
              starterArguments: '0x',
              otherArguments: '0x',
              sig: '0x',
              startedByLeft: true,
              cooperative: false,
            },
          ],
        },
        batchHash: `0x${'55'.repeat(32)}`,
        encodedBatch: '0x',
        entityNonce: 1,
        firstSubmittedAt: 1000,
        lastSubmittedAt: 1000,
      },
    };

    const result = await handleJAbortSentBatch(
      state,
      {
        type: 'j_abort_sent_batch',
        data: {
          reason: 'submit_failed',
          requeueToCurrent: true,
        },
      },
      createEmptyEnv('abort-finalize-regression'),
    );

    expect(result.newState.jBatchState?.sentBatch).toBeUndefined();
    expect(result.newState.jBatchState?.batch.disputeFinalizations).toHaveLength(1);
    expect(result.newState.accounts.get(counterpartyId)?.activeDispute?.finalizeQueued).toBe(true);
  });

  test('submitRuntimeJOutbox queues a durable transient result without poisoning Entity consensus', async () => {
    const results = await realAuditSubmit('transient');
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ type: 'recordJSubmitResult', data: { outcome: 'transientFailure' } });
    expect(results[0]?.type === 'recordJSubmitResult' && results[0].data.message).toMatch(/ECONNREFUSED|Unable to connect|fetch failed|AggregateError/);
    expect(results[0]).toMatchObject({ data: { adapterFailure: { category: 'transient' } } });
  }, 60000);

  test('submitRuntimeJOutbox never reads contract account state to reconcile a dispute batch', async () => {
    const results = await realAuditSubmit('E5', '1');
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ type: 'recordJSubmitResult', data: { outcome: 'terminalFailure' } });
    expect(results[0]?.type === 'recordJSubmitResult' && results[0].data.message).toContain('E5');
  });

  test('submitRuntimeJOutbox classifies submit results without reading contract finality', async () => {
    const results = await realAuditSubmit('E5', '1');
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ type: 'recordJSubmitResult', data: { outcome: 'terminalFailure' } });
    expect(results[0]?.type === 'recordJSubmitResult' && results[0].data.message).toContain('E5');
    const success = await realAuditSubmit('success');
    expect(success[0]).toMatchObject({ type: 'recordJSubmitResult', data: { outcome: 'submitted' } });
  });

  test('submitRuntimeJOutbox keeps E5 fatal without matching finalized-dispute evidence', async () => {
    const results = await realAuditSubmit('E5', '1');
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ type: 'recordJSubmitResult', data: { outcome: 'terminalFailure' } });
    expect(results[0]?.type === 'recordJSubmitResult' && results[0].data.message).toContain('E5');
  });

  test('submitRuntimeJOutbox queues terminal staticCall result without mutating Entity consensus', async () => {
    const results = await realAuditSubmit('E3', '1');
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ type: 'recordJSubmitResult', data: { outcome: 'terminalFailure' } });
    expect(results[0]?.type === 'recordJSubmitResult' && results[0].data.message).toContain('E3');
  });

  test('submitRuntimeJOutbox skips sealed batches owned by another runtime signer', async () => {
    const entityId = `0x${'ae'.repeat(32)}`;
    const localRuntimeId = `0x${'11'.repeat(20)}`;
    const remoteSignerId = `0x${'22'.repeat(20)}`;
    const env = createEmptyEnv('j-submit-non-local-signer-skip');
    env.runtimeId = localRuntimeId;
    env.state.timestamp = 125;
    const adapter = await createJAdapter({ mode: 'browservm', chainId: 31337 });
    const submit = spyOn(adapter, 'submitTx');
    installAuditJAdapter(env, adapter);
    try {
    const queuedRuntimeTxs: RuntimeTx[] = [];

    await submitAuditRuntimeJOutbox(
      env,
      [
        {
          jurisdictionName: 'Testnet',
          jTxs: [
            {
              type: 'batch',
              entityId,
              data: {
                batch: {
                  ...createEmptyBatch(),
                  reserveToReserve: [
                    {
                      receivingEntity: `0x${'ef'.repeat(32)}`,
                      tokenId: 1,
                      amount: 10n,
                    },
                  ],
                },
                batchHash: `0x${'13'.repeat(32)}`,
                encodedBatch: '0x1234',
                entityNonce: 1,
                hankoSignature: '0x1234',
                batchSize: 1,
                signerId: remoteSignerId,
                runtimeSubmitAttempt: { attemptId: 'non-local-1', attemptNumber: 1, attemptedAt: 125 },
              },
              timestamp: env.state.timestamp,
            } as any,
          ],
        },
      ],
      { enqueueRuntimeInputs: (_env, _inputs, runtimeTxs) => queuedRuntimeTxs.push(...(runtimeTxs ?? [])) },
    );

    expect(submit).not.toHaveBeenCalled();
    expect(queuedRuntimeTxs).toMatchObject([
      {
        type: 'recordJSubmitResult',
        data: { outcome: 'terminalFailure' },
      },
    ]);
    } finally {
      submit.mockRestore();
      detachLiveJAdapter(env, 'Testnet');
      await adapter.close();
    }
  });

  test('submitRuntimeJOutbox submits RuntimeReplica-local multi-signer batches even when runtimeId differs', async () => {
    const results = await realAuditSubmit('success', '97');
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ type: 'recordJSubmitResult', data: { outcome: 'submitted' } });
  });

  test('submitRuntimeJOutbox rejects non-empty consensus batch before adapter when hanko is missing', async () => {
    const env = createEmptyEnv('j-submit-unsealed-batch');
    env.state.timestamp = 123;
    const adapter = await createJAdapter({ mode: 'browservm', chainId: 31337 });
    const submit = spyOn(adapter, 'submitTx');
    installAuditJAdapter(env, adapter);
    try {
    const queuedRuntimeTxs: RuntimeTx[] = [];

    await submitAuditRuntimeJOutbox(
      env,
      [
        {
          jurisdictionName: 'Testnet',
          jTxs: [
            {
              type: 'batch',
              entityId: `0x${'ac'.repeat(32)}`,
              data: {
                batch: {
                  ...createEmptyBatch(),
                  reserveToReserve: [
                    {
                      receivingEntity: `0x${'ef'.repeat(32)}`,
                      tokenId: 1,
                      amount: 10n,
                    },
                  ],
                },
                batchSize: 1,
                signerId: `0x${'cd'.repeat(20)}`,
                batchHash: `0x${'15'.repeat(32)}`,
                entityNonce: 1,
                runtimeSubmitAttempt: { attemptId: 'missing-hanko-1', attemptNumber: 1, attemptedAt: 123 },
              },
              timestamp: env.state.timestamp,
            } as any,
          ],
        },
      ],
      {
        enqueueRuntimeInputs: (_env, _inputs, runtimeTxs) => queuedRuntimeTxs.push(...(runtimeTxs ?? [])),
      },
    );

    expect(submit).not.toHaveBeenCalled();
    expect(queuedRuntimeTxs).toMatchObject([
      {
        type: 'recordJSubmitResult',
        data: { outcome: 'terminalFailure' },
      },
    ]);
    } finally {
      submit.mockRestore();
      detachLiveJAdapter(env, 'Testnet');
      await adapter.close();
    }
  });

  test('request_collateral checks prepaid fee against derived outCapacity', () => {
    const feeDelta = {
      tokenId: 1,
      collateral: 0n,
      ondelta: 0n,
      offdelta: 100n,
      leftCreditLimit: 0n,
      rightCreditLimit: 1000n,
      leftAllowance: 0n,
      rightAllowance: 0n,
      leftHold: 95n,
      rightHold: 0n,
    };
    const accountMachine = {
      state: {
        deltas: new Map([[1, feeDelta]]),
        rebalanceFeePolicies: new Map([
          [1, { right: { policyVersion: 1, baseFee: 10n, gasFee: 0n, liquidityFeeBps: 0n, updatedAt: 1, noticePeriodSeconds: 2, effectiveAt: 1 } }],
        ]),
        requestedRebalance: new Map<number, bigint>(),
        requestedRebalanceFeeState: new Map(),
      },
    };

    const result = handleRequestCollateral(
      accountMachine as Parameters<typeof handleRequestCollateral>[0],
      {
        type: 'request_collateral',
        data: { tokenId: 1, amount: 50n, feeTokenId: 1, feeAmount: 10n, policyVersion: 1 },
      },
      true,
      0,
    );

    expect(result.ok).toBe(false);
    expect(result.ok ? undefined : result.rejection.message).toContain('insufficient fee capacity');
    expect(accountMachine.state.requestedRebalance.size).toBe(0);
    expect(feeDelta.offdelta).toBe(100n);
  });

  test('request_collateral keeps an existing pending request immutable', () => {
    const delta = {
      tokenId: 1,
      collateral: 0n,
      ondelta: 0n,
      offdelta: 1_000n,
      leftCreditLimit: 0n,
      rightCreditLimit: 2_000n,
      leftAllowance: 0n,
      rightAllowance: 0n,
      leftHold: 0n,
      rightHold: 0n,
    };
    const accountMachine = {
      state: {
        deltas: new Map([[1, delta]]),
        rebalanceFeePolicies: new Map([
          [1, { right: { policyVersion: 1, baseFee: 10n, gasFee: 0n, liquidityFeeBps: 0n, updatedAt: 1, noticePeriodSeconds: 2, effectiveAt: 1 } }],
        ]),
        requestedRebalance: new Map<number, bigint>([[1, 590n]]),
        requestedRebalanceFeeState: new Map([
          [
            1,
            {
              feeTokenId: 1,
              feePaidUpfront: 10n,
              requestedAmount: 590n,
              policyVersion: 1,
              requestedAt: 1,
              requestedByLeft: true,
            },
          ],
        ]),
      },
      shadow: { rebalance: { policy: new Map(), submittedAtByToken: new Map([[1, 123]]) } },
    };

    const result = handleRequestCollateral(
      accountMachine as Parameters<typeof handleRequestCollateral>[0],
      {
        type: 'request_collateral',
        data: { tokenId: 1, amount: 800n, feeTokenId: 1, feeAmount: 20n, policyVersion: 1 },
      },
      true,
      2,
    );

    expect(result.ok).toBe(true);
    expect(accountMachine.state.requestedRebalance.get(1)).toBe(590n);
    expect(accountMachine.state.requestedRebalanceFeeState.get(1)?.feePaidUpfront).toBe(10n);
    expect(accountMachine.shadow.rebalance.submittedAtByToken.get(1)).toBe(123);
    expect(delta.offdelta).toBe(1_000n);
  });

  test('auto-rebalance never tops up an existing pending request', () => {
    const usd = 10n ** 18n;
    const accountMachine = {
      state: {
        leftEntity: `0x${'11'.repeat(32)}`,
        rightEntity: `0x${'ff'.repeat(32)}`,
        settlementWorkspace: { status: 'sent' },
        requestedRebalance: new Map<number, bigint>([[1, 590n * usd]]),
        requestedRebalanceFeeState: new Map([
          [
            1,
            {
              feeTokenId: 1,
              feePaidUpfront: 10n * usd,
              requestedAmount: 590n * usd,
              policyVersion: 1,
              requestedAt: 1,
              requestedByLeft: true,
            },
          ],
        ]),
        deltas: new Map([
          [
            1,
            {
              tokenId: 1,
              collateral: 590n * usd,
              ondelta: 0n,
              offdelta: 1_390n * usd,
              leftCreditLimit: 0n,
              rightCreditLimit: 2_000n * usd,
              leftAllowance: 0n,
              rightAllowance: 0n,
              leftHold: 0n,
              rightHold: 0n,
            },
          ],
        ]),
        rebalanceFeePolicies: new Map([
          [
            1,
            {
              right: {
                policyVersion: 1,
                baseFee: 10n * usd,
                gasFee: 0n,
                liquidityFeeBps: 0n,
                updatedAt: 1, noticePeriodSeconds: 2, effectiveAt: 1,
              },
            },
          ],
        ]),
      },
      mempool: [],
      pendingFrame: undefined,
      shadow: {
        rebalance: {
          policy: new Map([
            [
              1,
              {
                r2cRequestSoftLimit: 500n * usd,
                hardLimit: 10_000n * usd,
                maxAcceptableFee: 100n * usd,
              },
            ],
          ]),
          submittedAtByToken: new Map([[1, 123]]),
        },
      },
    };

    const txs = checkAutoRebalance(
      accountMachine as Parameters<typeof checkAutoRebalance>[0],
      `0x${'11'.repeat(32)}`,
      `0x${'ff'.repeat(32)}`,
      2,
    );

    expect(txs).toHaveLength(0);

    const delta = accountMachine.state.deltas.get(1);
    if (!delta) throw new Error('TEST_REBALANCE_DELTA_MISSING');
    delta.offdelta = 2_590n * usd;
    expect(
      checkAutoRebalance(
        accountMachine as Parameters<typeof checkAutoRebalance>[0],
        `0x${'11'.repeat(32)}`,
        `0x${'ff'.repeat(32)}`,
        2,
      ),
    ).toHaveLength(0);
  });

  test('auto-rebalance fee policy ignores live sibling topology', () => {
    const env = createEmptyEnv('rebalance-policy-consensus-purity');
    const entityId = `0x${'13'.repeat(32)}`;
    const hubId = `0x${'14'.repeat(32)}`;
    const account = makeProposalAccount([], entityId, hubId);
    const hubState = makeEntityState(hubId);
    hubState.hubRebalanceConfig = {
      matchingStrategy: 'amount',
      policyVersion: 9,
      routingFeePPM: 0,
      baseFee: 999n,
      rebalanceLiquidityFeeBps: 88n,
    };
    env.state.eReplicas.set(`${hubId}:hub`, {
      entityId: hubId,
      signerId: 'hub',
      entityEncPubKey: '',
      state: hubState,
    } as never);

    expect(resolveAutoRebalanceFeePolicy(account, entityId, 1, account.currentFrame.timestamp)).toBeUndefined();

    account.state.rebalanceFeePolicies = PersistentAccountStateMap.fromEntries('rebalanceFeePolicies', [
      [
        1,
        {
          right: {
            policyVersion: 3,
            baseFee: 7n,
            liquidityFeeBps: 5n,
            gasFee: 11n,
            updatedAt: 1, noticePeriodSeconds: 2, effectiveAt: 1,
          },
        },
      ],
    ]);
    expect(resolveAutoRebalanceFeePolicy(account, entityId, 1, account.currentFrame.timestamp)).toEqual({
      policyVersion: 3,
      baseFee: 7n,
      liquidityFeeBps: 5n,
      gasFee: 11n,
    });
  });

  test('explicit rebalance policy AccountTx binds the snapshot to proposer side and token', async () => {
    const leftId = `0x${'15'.repeat(32)}`;
    const rightId = `0x${'f5'.repeat(32)}`;
    const account = makeProposalAccount([], leftId, rightId);
    account.state.deltas = account.state.deltas.updated(1, createDefaultDelta(1));
    const tx: AccountTx = {
      type: 'rebalance_policy',
      data: {
        tokenId: 1,
        policyVersion: 4,
        baseFee: 7n,
        liquidityFeeBps: 5n,
        gasFee: 11n,
      },
    };

    const result = await applyDraftAccountTx(account, tx, true, 123, 0);

    expect(result.ok).toBe(true);
    expect(account.state.rebalanceFeePolicies?.get(1)?.left).toEqual({
      policyVersion: 4,
      baseFee: 7n,
      liquidityFeeBps: 5n,
      gasFee: 11n,
      updatedAt: 123, noticePeriodSeconds: 2592000, effectiveAt: 123,
    });
    expect(account.state.rebalanceFeePolicies?.get(1)?.right).toBeUndefined();

    const retry = await applyDraftAccountTx(account, tx, true, 999, 0);
    expect(retry.ok).toBe(true);
    expect(account.state.rebalanceFeePolicies?.get(1)?.left?.updatedAt).toBe(123);

    const beforeConflict = computeAccountStateRoot(account.state);
    const conflict = await applyDraftAccountTx(
      account,
      {
        ...tx,
        data: { ...tx.data, baseFee: 8n },
      },
      true,
      999,
      0,
    );
    expect(conflict).toMatchObject({ ok: false, rejection: { message: expect.stringContaining('REBALANCE_POLICY_EQUIVOCATION') } });
    expect(computeAccountStateRoot(account.state)).toBe(beforeConflict);

    const stale = await applyDraftAccountTx(
      account,
      {
        ...tx,
        data: { ...tx.data, policyVersion: 3 },
      },
      true,
      999,
      0,
    );
    expect(stale.ok).toBe(true);
    expect(computeAccountStateRoot(account.state)).toBe(beforeConflict);

    const right = await applyDraftAccountTx(
      account,
      {
        ...tx,
        data: { ...tx.data, policyVersion: 1, baseFee: 13n },
      },
      false,
      456,
      0,
    );
    expect(right.ok).toBe(true);
    expect(account.state.rebalanceFeePolicies?.get(1)?.right?.baseFee).toBe(13n);
    expect(account.state.rebalanceFeePolicies?.get(1)?.left?.baseFee).toBe(7n);
  });

  test('rebalance policy rejects non-bigint fee terms before mutating Account state', async () => {
    const leftId = `0x${'18'.repeat(32)}`;
    const rightId = `0x${'f8'.repeat(32)}`;
    const account = makeProposalAccount([], leftId, rightId);
    account.state.deltas = account.state.deltas.updated(1, createDefaultDelta(1));
    const before = computeAccountStateRoot(account.state);
    const malformed = {
      type: 'rebalance_policy',
      data: { tokenId: 1, policyVersion: 1, baseFee: 7, liquidityFeeBps: 5, gasFee: 11 },
    } as unknown as AccountTx;

    const result = await applyDraftAccountTx(account, malformed, true, 123, 0);

    expect(result).toMatchObject({ ok: false, rejection: { message: expect.stringContaining('invalid fee types') } });
    expect(computeAccountStateRoot(account.state)).toBe(before);
    expect(account.state.rebalanceFeePolicies).toBeUndefined();
  });

  test('auto-rebalance output order survives compact storage map canonicalization', () => {
    const entityId = `0x${'19'.repeat(32)}`;
    const hubId = `0x${'f9'.repeat(32)}`;
    const account = makeProposalAccount([], entityId, hubId);
    for (const tokenId of [3, 1, 2]) {
      const delta = createDefaultDelta(tokenId);
      delta.offdelta = 1_000n;
      delta.rightCreditLimit = 2_000n;
      account.state.deltas = account.state.deltas.updated(tokenId, delta);
      account.shadow.rebalance.policy = account.shadow.rebalance.policy.updated(tokenId, {
        r2cRequestSoftLimit: 100n,
        hardLimit: 2_000n,
        maxAcceptableFee: 100n,
      });
      const policies = new Map(account.state.rebalanceFeePolicies);
      policies.set(tokenId, {
        right: {
          policyVersion: 1,
          baseFee: 1n,
          liquidityFeeBps: 0n,
          gasFee: 0n,
          updatedAt: 1, noticePeriodSeconds: 2, effectiveAt: 1,
        },
      });
      account.state.rebalanceFeePolicies = PersistentAccountStateMap.fromEntries('rebalanceFeePolicies', policies);
    }
    const restored = hydrateAccountDocFromStorage(
      decodeValidatedBuffer(encodeBuffer(projectPortableAccountDoc(account)), validateStorageAccountDocValue),
    );

    const liveTxs = checkAutoRebalance(account, entityId, hubId, account.currentFrame.timestamp);
    const restoredTxs = checkAutoRebalance(restored, entityId, hubId, restored.currentFrame.timestamp);

    expect(liveTxs).toEqual(restoredTxs);
    expect(liveTxs.map(tx => tx.data.tokenId)).toEqual([1, 2, 3]);
  });

  // One hub with one Account holding token ids 1 and 2; `referenceTokens` is
  // what the hub's committed config pins (absent: nothing).
  const makeAnchoredHubState = (
    hubId: string,
    userId: string,
    referenceTokens: readonly { asset: 'USDC' | 'WETH' | 'USDT'; tokenId: number; address: string }[] | undefined,
  ): EntityState => {
    const state = makeEntityState(hubId);
    state.config = {
      ...state.config,
      jurisdiction: {
        name: 'Testnet',
        address: 'rpc://usd-anchor',
        chainId: 31337,
        depositoryAddress: ANCHOR_DEPOSITORY,
        entityRegistryAddress: `0x${'e1'.repeat(20)}`,
        ...(referenceTokens ? { usdReferenceTokens: referenceTokens } : {}),
      } as NonNullable<EntityState['config']['jurisdiction']>,
    };
    const account = makeProposalAccount([], hubId, userId);
    account.state.deltas = account.state.deltas.updated(1, createDefaultDelta(1));
    account.state.deltas = account.state.deltas.updated(2, createDefaultDelta(2));
    state.accounts.set(userId, account);
    return state;
  };
  const ANCHOR_DEPOSITORY = `0x${'d1'.repeat(20)}`;
  const USDT_CONTRACT = `0x${'a1'.repeat(20)}`;
  const STRANGER_CONTRACT = `0x${'5e'.repeat(20)}`;
  const listing = (tokenId: number, symbol: string, decimals: number, address: string) =>
    ({ tokenId, symbol, name: symbol, decimals, address, tokenType: 0 as const, externalTokenId: 0n });
  /** A validator Runtime whose watcher holds exactly this registry for the hub's stack. */
  const validatorEnv = (label: string, registry: ReturnType<typeof listing>[] | undefined) => {
    const env = createEmptyEnv(`usd-anchor-${label}`);
    if (registry) {
      env.state.jReplicas.set('Testnet', createTestJReplica({
        name: 'Testnet',
        chainId: 31337,
        contracts: { depository: ANCHOR_DEPOSITORY },
        tokenRegistry: registry,
      }));
    }
    return env;
  };
  const policyTokenIds = (env: ReturnType<typeof createEmptyEnv>, state: EntityState): number[] =>
    (handleSetHubConfigEntityTx(env, state, { type: 'setHubConfig', data: { policyVersion: 4, rebalanceLiquidityFeeBps: 5n } })
      .accountTxs ?? []).map(({ tx }) => (tx.type === 'rebalance_policy' ? tx.data.tokenId : -1));
  const PRODUCTION_ROWS = [{ asset: 'USDT' as const, tokenId: 1, address: USDT_CONTRACT }];
  const hubAndUser = (seed: string) => [`0x${seed.repeat(32)}`, `0x${'f6'.repeat(32)}`] as const;

  // Signer/authority: the stack deployer signs the reference rows; the token
  // issuer controls symbol, decimals and (by timing) the id. Counterexample: a
  // stranger lists a contract named WETH with 18 decimals and lands on id 2.
  test('a stranger token named WETH with 18 decimals at id 2 gets no hub policy', () => {
    const [hubId, userId] = hubAndUser('21');
    const env = validatorEnv('stranger', [listing(1, 'USDT', 6, USDT_CONTRACT), listing(2, 'WETH', 18, STRANGER_CONTRACT)]);
    expect(policyTokenIds(env, makeAnchoredHubState(hubId, userId, PRODUCTION_ROWS))).toEqual([1]);
  });

  test('a registry row whose symbol read failed prices the same token and yields the same account txs', () => {
    const [hubId, userId] = hubAndUser('22');
    const real = validatorEnv('symbol-real', [listing(1, 'USDT', 6, USDT_CONTRACT)]);
    // rpc-reads.ts readOptionalDisplayMetadata: symbol() reverted on this node.
    const placeholder = validatorEnv('symbol-placeholder', [listing(1, 'TKN-1', 6, USDT_CONTRACT)]);
    const txsOf = (env: ReturnType<typeof createEmptyEnv>) => handleSetHubConfigEntityTx(
      env, makeAnchoredHubState(hubId, userId, PRODUCTION_ROWS),
      { type: 'setHubConfig', data: { policyVersion: 4, rebalanceLiquidityFeeBps: 5n } },
    ).accountTxs;
    expect(txsOf(placeholder)).toEqual(txsOf(real));
    expect(txsOf(placeholder)?.map(({ tx }) => tx)).toEqual([{
      type: 'rebalance_policy',
      data: { tokenId: 1, policyVersion: 4, baseFee: 100_000n, liquidityFeeBps: 5n, gasFee: 0n, noticePeriodSeconds: 2592000 },
    }]);
  });

  test('a Runtime with no registry for the stack never prices a token id by the catalog', () => {
    const [hubId, userId] = hubAndUser('23');
    // No J replica and no committed rows: by catalog slot id 2 would be WETH at $2,500.
    expect(policyTokenIds(validatorEnv('no-registry', undefined), makeAnchoredHubState(hubId, userId, undefined))).toEqual([]);
    // With committed rows the answer is the rows, with or without a local registry.
    expect(policyTokenIds(validatorEnv('rows-only', undefined), makeAnchoredHubState(hubId, userId, PRODUCTION_ROWS))).toEqual([1]);
  });

  test('two validators that watched the chain to different heights build the same setHubConfig txs', () => {
    const [hubId, userId] = hubAndUser('24');
    const behind = validatorEnv('behind', [listing(1, 'USDT', 6, USDT_CONTRACT)]);
    const ahead = validatorEnv('ahead', [listing(1, 'USDT', 6, USDT_CONTRACT), listing(2, 'WETH', 18, STRANGER_CONTRACT)]);
    const run = (env: ReturnType<typeof createEmptyEnv>) => handleSetHubConfigEntityTx(
      env, makeAnchoredHubState(hubId, userId, PRODUCTION_ROWS),
      { type: 'setHubConfig', data: { policyVersion: 4, rebalanceLiquidityFeeBps: 5n } },
    );
    const [a, b] = [run(behind), run(ahead)];
    expect(a.accountTxs).toEqual(b.accountTxs);
    expect(a.newState.hubRebalanceConfig).toEqual(b.newState.hubRebalanceConfig);
    expect(a.accountTxs?.map(({ tx }) => tx.type === 'rebalance_policy' && tx.data.tokenId)).toEqual([1]);
  });

  test('reference rows are part of the Entity state root in one canonical form', () => {
    const [hubId, userId] = hubAndUser('25');
    const root = (rows: Parameters<typeof makeAnchoredHubState>[2]): string =>
      computeCanonicalEntityConsensusStateHashCold(makeAnchoredHubState(hubId, userId, rows));
    const two = [...PRODUCTION_ROWS, { asset: 'WETH' as const, tokenId: 2, address: STRANGER_CONTRACT }];
    expect(root(two)).not.toBe(root(PRODUCTION_ROWS));
    expect(root([...two].reverse())).toBe(root(two));
    expect(root(two.map(row => ({ ...row, address: `0x${row.address.slice(2).toUpperCase()}` })))).toBe(root(two));
    // No rows and an absent field are one state and keep the root every existing Entity has.
    expect(root([])).toBe(root(undefined));
    expect(root(PRODUCTION_ROWS)).not.toBe(root(undefined));
  });

  test('setHubConfig publishes an explicit fee policy into every established Account lane', () => {
    const env = createEmptyEnv('rebalance-policy-publish');
    const hubId = `0x${'16'.repeat(32)}`;
    const userId = `0x${'f6'.repeat(32)}`;
    const state = makeAnchoredHubState(hubId, userId, catalogUsdReferenceTokens);

    const result = handleSetHubConfigEntityTx(env, state, {
      type: 'setHubConfig',
      data: {
        policyVersion: 4,
        rebalanceLiquidityFeeBps: 5n,
      },
    });

    expect(result.accountTxs?.map(({ tx }) => tx)).toEqual([
      {
        type: 'rebalance_policy',
        data: { tokenId: 1, policyVersion: 4, baseFee: 100_000n, liquidityFeeBps: 5n, gasFee: 0n, noticePeriodSeconds: 2592000 },
      },
      {
        type: 'rebalance_policy',
        data: { tokenId: 2, policyVersion: 4, baseFee: 40_000_000_000_000n, liquidityFeeBps: 5n, gasFee: 0n, noticePeriodSeconds: 2592000 },
      },
    ]);
    expect(result.outputs).toHaveLength(1);
    expect(() =>
      handleSetHubConfigEntityTx(env, result.newState, {
        type: 'setHubConfig',
        data: { policyVersion: 4, rebalanceLiquidityFeeBps: 6n },
      }),
    ).toThrow('HUB_REBALANCE_POLICY_EQUIVOCATION:version=4');
    expect(() =>
      handleSetHubConfigEntityTx(env, result.newState, {
        type: 'setHubConfig',
        data: { policyVersion: 3, rebalanceLiquidityFeeBps: 5n },
      }),
    ).toThrow('HUB_REBALANCE_POLICY_VERSION_STALE:3<4');
  });

  test('bilateral rebalance policies survive compact storage decode with strict shape validation', () => {
    const leftId = `0x${'17'.repeat(32)}`;
    const rightId = `0x${'f7'.repeat(32)}`;
    const account = makeProposalAccount([], leftId, rightId);
    account.state.deltas = account.state.deltas.updated(1, createDefaultDelta(1));
    account.state.rebalanceFeePolicies = PersistentAccountStateMap.fromEntries('rebalanceFeePolicies', [
      [
        1,
        {
          left: { policyVersion: 2, baseFee: 3n, liquidityFeeBps: 4n, gasFee: 5n, updatedAt: 6, noticePeriodSeconds: 2, effectiveAt: 6 },
          right: { policyVersion: 7, baseFee: 8n, liquidityFeeBps: 9n, gasFee: 10n, updatedAt: 11, noticePeriodSeconds: 2, effectiveAt: 11 },
        },
      ],
    ]);
    const root = computeAccountStateRoot(account.state);

    const restored = hydrateAccountDocFromStorage(
      decodeValidatedBuffer(encodeBuffer(projectPortableAccountDoc(account)), validateStorageAccountDocValue),
    );

    expect(restored.state.rebalanceFeePolicies).toEqual(account.state.rebalanceFeePolicies);
    expect(computeAccountStateRoot(restored.state)).toBe(root);

    const corrupt = structuredClone(projectPortableAccountDoc(account));
    const left = corrupt.state.rebalanceFeePolicies?.get(1)?.left;
    if (!left) throw new Error('TEST_REBALANCE_POLICY_REQUIRED');
    (left as typeof left & { unexpected: boolean }).unexpected = true;
    expect(() => decodeValidatedBuffer(encodeBuffer(corrupt), validateStorageAccountDocValue)).toThrow(
      'contains unexpected fields',
    );
  });

  test('post-frame auto-rebalance uses explicit owner role and committed exact fees', async () => {
    const entityId = `0x${'15'.repeat(32)}`;
    const hubId = `0x${'f5'.repeat(32)}`;
    const account = makeProposalAccount([], entityId, hubId);
    account.state.rebalanceFeePolicies = PersistentAccountStateMap.fromEntries('rebalanceFeePolicies', [
      [
        1,
        {
          right: {
            policyVersion: 4,
            baseFee: 7n,
            liquidityFeeBps: 5n,
            gasFee: 11n,
            updatedAt: 1, noticePeriodSeconds: 2, effectiveAt: 1,
          },
        },
      ],
    ]);
    account.shadow.rebalance.policy = account.shadow.rebalance.policy.updated(1, {
      r2cRequestSoftLimit: 500n,
      hardLimit: 100_000n,
      maxAcceptableFee: 1_000n,
    });
    const delta = createDefaultDelta(1);
    delta.offdelta = 60_000n;
    delta.rightCreditLimit = 100_000n;
    account.state.deltas = account.state.deltas.updated(1, delta);
    const withSibling = createEmptyEnv('rebalance-explicit-role-with-sibling');
    const withoutSibling = createEmptyEnv('rebalance-explicit-role-without-sibling');
    const misleadingOwner = makeEntityState(entityId);
    misleadingOwner.hubRebalanceConfig = {
      matchingStrategy: 'amount',
      policyVersion: 99,
      routingFeePPM: 0,
      baseFee: 999n,
    };
    withSibling.state.eReplicas.set(`${entityId}:misleading`, {
      entityId,
      signerId: 'misleading',
      entityEncPubKey: '',
      state: misleadingOwner,
    } as never);

    const [withResult, withoutResult] = await Promise.all([
      runPostFrameAutoRebalanceCheck(forkAccountReplicaShell(account), entityId, hubId, 1, account.currentFrame.timestamp, false),
      runPostFrameAutoRebalanceCheck(forkAccountReplicaShell(account), entityId, hubId, 1, account.currentFrame.timestamp, false),
    ]);

    expect(withResult).toEqual(withoutResult);
    expect(withResult[0]?.data.feeAmount).toBe(48n);

    // A full mempool skips the request. Queueing it would throw inside the commit
    // of the peer's valid ACK and take the whole Runtime down.
    const full = forkAccountReplicaShell(account);
    full.mempool = Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE }, (_, index) => ({
      type: 'swap_cancel_request', data: { offerId: `offer-${index}` },
    }));
    expect(runPostFrameAutoRebalanceCheck(full, entityId, hubId, 1, account.currentFrame.timestamp, false)).toEqual([]);
  });

  test('private rebalance policy immediately queues collateral for existing exposure', () => {
    const env = createEmptyEnv('rebalance-policy-existing-exposure');
    const entityId = `0x${'11'.repeat(32)}`;
    const hubId = `0x${'ff'.repeat(32)}`;
    const usd = 10n ** 18n;
    const state = makeEntityState(entityId);
    const account = makeProposalAccount([], entityId, hubId);
    account.state.rebalanceFeePolicies = PersistentAccountStateMap.fromEntries('rebalanceFeePolicies', [
      [
        1,
        {
          right: {
            policyVersion: 1,
            baseFee: 1n * usd,
            liquidityFeeBps: 1n,
            gasFee: 0n,
            updatedAt: 1, noticePeriodSeconds: 2, effectiveAt: 1,
          },
        },
      ],
    ]);
    account.state.deltas = account.state.deltas.updated(1, {
      tokenId: 1,
      collateral: 0n,
      ondelta: 0n,
      offdelta: 550n * usd,
      leftCreditLimit: 0n,
      rightCreditLimit: 2_000n * usd,
      leftAllowance: 0n,
      rightAllowance: 0n,
      leftHold: 0n,
      rightHold: 0n,
    });
    state.accounts.set(hubId, account);

    const result = handleSetRebalancePolicyEntityTx(env, state, {
      type: 'setRebalancePolicy',
      data: {
        counterpartyEntityId: hubId,
        tokenId: 1,
        r2cRequestSoftLimit: 500n * usd,
        hardLimit: 10_000n * usd,
        maxAcceptableFee: 20n * usd,
      },
    });

    expect(result.newState.accounts.get(hubId)?.shadow.rebalance.policy.get(1)?.r2cRequestSoftLimit).toBe(500n * usd);
    expect(result.accountTxs).toHaveLength(1);
    expect(result.accountTxs?.[0]?.tx.type).toBe('request_collateral');
    expect(result.accountTxs?.[0]?.tx.data.feeAmount).toBe(1_055_000_000_000_000_000n);
    expect(result.outputs).toHaveLength(1);
    expect('rebalancePolicy' in result.newState.accounts.get(hubId)!).toBe(false);
  });

  test('auto-rebalance does not top up pending request fee when liquidity fee grows', () => {
    const usd = 10n ** 18n;
    const previousRequest = 590n * usd;
    const outPeerCredit = 1_100n * usd;
    const previousFee = 150_100_000_000_000_000n;
    const requiredFee = 210_000_000_000_000_000n;
    const delta = {
      tokenId: 1,
      collateral: previousRequest,
      ondelta: 0n,
      offdelta: previousRequest + outPeerCredit,
      leftCreditLimit: 2_000n * usd,
      rightCreditLimit: 2_000n * usd,
      leftAllowance: 0n,
      rightAllowance: 0n,
      leftHold: 0n,
      rightHold: 0n,
    };
    const accountMachine = {
      state: {
        leftEntity: `0x${'11'.repeat(32)}`,
        rightEntity: `0x${'ff'.repeat(32)}`,
        settlementWorkspace: { status: 'sent' },
        deltas: new Map([[1, delta]]),
        requestedRebalance: new Map<number, bigint>([[1, previousRequest]]),
        requestedRebalanceFeeState: new Map([
          [
            1,
            {
              feeTokenId: 1,
              feePaidUpfront: previousFee,
              requestedAmount: previousRequest,
              policyVersion: 1,
              requestedAt: 1,
              requestedByLeft: true,
            },
          ],
        ]),
        rebalanceFeePolicies: new Map([
          [
            1,
            {
              right: {
                policyVersion: 1,
                baseFee: usd / 10n,
                gasFee: 0n,
                liquidityFeeBps: 1n,
                updatedAt: 1, noticePeriodSeconds: 2, effectiveAt: 1,
              },
            },
          ],
        ]),
      },
      mempool: [],
      pendingFrame: undefined,
      shadow: {
        rebalance: {
          policy: new Map([
            [
              1,
              {
                r2cRequestSoftLimit: 500n * usd,
                hardLimit: 10_000n * usd,
                maxAcceptableFee: 300n * usd,
              },
            ],
          ]),
          submittedAtByToken: new Map([[1, 123]]),
        },
      },
    };

    const txs = checkAutoRebalance(
      accountMachine as Parameters<typeof checkAutoRebalance>[0],
      `0x${'11'.repeat(32)}`,
      `0x${'ff'.repeat(32)}`,
      2,
    );

    expect(txs).toHaveLength(0);

    const result = handleRequestCollateral(
      accountMachine as Parameters<typeof handleRequestCollateral>[0],
      {
        type: 'request_collateral',
        data: { tokenId: 1, amount: outPeerCredit, feeTokenId: 1, feeAmount: requiredFee, policyVersion: 1 },
      },
      true,
      2,
    );

    expect(result.ok).toBe(true);
    expect(accountMachine.state.requestedRebalance.get(1)).toBe(previousRequest);
    expect(accountMachine.state.requestedRebalanceFeeState.get(1)?.feePaidUpfront).toBe(previousFee);
    expect(accountMachine.state.requestedRebalanceFeeState.get(1)?.requestedAmount).toBe(previousRequest);
    expect(accountMachine.shadow.rebalance.submittedAtByToken.get(1)).toBe(123);
    expect(delta.offdelta).toBe(previousRequest + outPeerCredit);
  });

  test('entity proposal fails fast when prevFrameHash is missing above genesis', async () => {
    const seed = 'audit-entity-missing-parent-seed';
    const env = createEmptyEnv(seed);
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;

    const replica = makeReplicaMissingPrevFrameHash();
    const { signerId, entityId } = registerLazySigner(seed, '1');
    replica.entityId = entityId;
    replica.signerId = signerId;
    replica.state.entityId = entityId;
    replica.state.config = makeSingleSignerConfigFor(signerId);
    replica.state.entityEncryptionPublicKey = provisionTestEntityEncryptionKey(env, entityId).publicKey;
    const entityInput: EntityInput = {
      entityId: replica.entityId,
      entityTxs: [
        {
          type: 'chatMessage',
          data: { message: 'forces single-signer frame creation' },
        },
      ],
    };

    await expect(applyEntityInput(env, replica, entityInput)).rejects.toThrow('ENTITY_FRAME_CHAIN_CORRUPTED');
  });

  test('entity mempool admission rejects overflow before clone and push', async () => {
    const env = createEmptyEnv('entity-mempool-admission-overflow');
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    const replica = makeReplicaMissingPrevFrameHash();
    const queuedTx: EntityTx = {
      type: 'chatMessage',
      data: { message: 'already queued' },
    };
    replica.mempool = Array.from({ length: LIMITS.MEMPOOL_SIZE }, () => queuedTx);

    const result = await applyEntityInput(env, replica, {
      entityId: replica.entityId,
      entityTxs: [
        {
          type: 'chatMessage',
          data: { message: 'must not allocate into mempool' },
        },
      ],
    });

    expect(result.outcome).toEqual({ kind: 'rejected', code: 'ENTITY_MEMPOOL_ADMISSION_REJECTED' });
    expect(result.workingReplica).toBe(replica);
    expect(result.outputs).toEqual([]);
    expect(result.jOutputs).toEqual([]);
    expect(replica.mempool).toHaveLength(LIMITS.MEMPOOL_SIZE);
  });

  test('rejected remote entity input creates neither applied receipt nor route hint', async () => {
    const env = createEmptyEnv('entity-input-rejected-route-hint');
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    env.runtimeId = `0x${'51'.repeat(20)}`;
    env.infrastructure ??= {};
    env.infrastructure.entityRuntimeHints = new Map();
    const replica = makeReplicaMissingPrevFrameHash();
    const queuedTx: EntityTx = { type: 'chatMessage', data: { message: 'full' } };
    replica.mempool = Array.from({ length: LIMITS.MEMPOOL_SIZE }, () => queuedTx);
    env.state.eReplicas.set(`${replica.entityId}:${replica.signerId}`, replica);
    const remoteEntityId = `0x${'52'.repeat(32)}`;

    const result = await applyMergedEntityInputs(
      env,
      [
        {
          from: `0x${'53'.repeat(20)}`,
          entityId: replica.entityId,
          signerId: replica.signerId,
          entityTxs: [
            {
              type: 'accountInput',
              data: { fromEntityId: remoteEntityId, toEntityId: replica.entityId },
            } as never,
          ],
        },
      ],
      [],
      {
        isReplay: false,
        routingDeps: {
          ensureRuntimeInfrastructure: targetEnv => targetEnv.infrastructure!,
          enqueueRuntimeInputs: () => {},
          hasLocalSignerForEntity: () => true,
          hasLocalSignerForEntitySigner: () => true,
          resolveSoleLocalSignerForEntity: () => replica.signerId,
          getP2P: () => null,
        },
      },
    );

    expect(result.appliedEntityInputs).toEqual([]);
    expect(env.infrastructure.entityRuntimeHints.has(remoteEntityId)).toBe(false);
  });

  test('a peer atomic pair with two Account inputs per leg is rejected, not a Runtime halt', async () => {
    const env = createEmptyEnv('entity-input-atomic-pair-account-count');
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    env.runtimeId = `0x${'51'.repeat(20)}`;
    const legs = ['61', '62'].map(byte => {
      const replica = makeReplicaMissingPrevFrameHash();
      replica.entityId = `0x${byte.repeat(32)}`;
      replica.state.entityId = replica.entityId;
      replica.mempool = Array.from({ length: LIMITS.MEMPOOL_SIZE }, () => (
        { type: 'chatMessage', data: { message: 'full' } } as EntityTx
      ));
      env.state.eReplicas.set(`${replica.entityId}:${replica.signerId}`, replica);
      const accountInput = (sender: string): EntityTx => ({
        type: 'accountInput',
        data: { kind: 'ack', fromEntityId: `0x${sender.repeat(32)}`, toEntityId: replica.entityId },
      } as never);
      return {
        from: `0x${'53'.repeat(20)}`,
        entityId: replica.entityId,
        signerId: replica.signerId,
        sourceRuntimeFrame: { height: 1, timestamp: 1 },
        atomicCrossJurisdictionPair: { phase: 'ack' as const, pairKey: 'pair' },
        entityTxs: [accountInput('71'), accountInput('72')],
      };
    });

    const result = await applyMergedEntityInputs(env, legs, [], {
      isReplay: false,
      routingDeps: {
        ensureRuntimeInfrastructure: targetEnv => targetEnv.infrastructure!,
        enqueueRuntimeInputs: () => {},
        hasLocalSignerForEntity: () => true,
        hasLocalSignerForEntitySigner: () => true,
        resolveSoleLocalSignerForEntity: () => legs[0]!.signerId,
        getP2P: () => null,
      },
    });

    expect(result.rejectedAtomicPairs.map(rejection => rejection.code))
      .toEqual(['CROSS_J_ACCOUNT_PAIR_PROTOCOL_REJECTED']);
    expect(result.appliedEntityInputs).toEqual([]);
  });

  test('entity commit catch-up derives committed state only from local replay', async () => {
    const seed = 'entity-commit-catch-up-state-binding seed alpha beta gamma';
    const env = createEmptyEnv(seed);
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    env.state.timestamp = 42_000;
    const { signerId, entityId } = registerLazySigner(seed, '1');
    const collectiveTxs: EntityTx[] = [
      {
        type: 'profile-update',
        data: {
          profile: {
            entityId,
            name: 'Signed Profile',
          },
        },
      } as any,
    ];

    const honestBaseState = makeEntityState(entityId);
    honestBaseState.entityEncryptionPublicKey = provisionTestEntityEncryptionKey(env, entityId).publicKey;
    honestBaseState.config = makeSingleSignerConfigFor(signerId);
    const frameTxs = await buildQuorumAuthorizedFrameTxs(env, honestBaseState, collectiveTxs);
    const { newState: honestFrameState, collectedHashes = [], entityContext } = await applyEntityFrameWithMaterializedTestInfraContext(
      env,
      honestBaseState,
      frameTxs,
      env.state.timestamp,
    );
    const honestNewState: EntityState = {
      ...honestFrameState,
      entityId,
      height: 1,
      timestamp: env.state.timestamp,
      leaderState: { activeValidatorId: signerId, view: 0, changedAtHeight: 0 },
    };
    const frameHash = await createEntityFrameHash('genesis', 1, env.state.timestamp, frameTxs, honestNewState, entityContext);
    const hashesToSign = buildEntityHashesToSign(entityId, 1, frameHash, collectedHashes);
    const stateRoot = computeCanonicalEntityConsensusStateHash(honestNewState);
    const authorityRoot = computeEntityFrameAuthorityRoot(buildEntityFrameAuthority(honestNewState));
    const frameSignatures = hashesToSign.map(({ hash }) => signAccountFrame(env, signerId, hash));
    const replica = {
      entityId,
      signerId,
      entityEncPubKey: '',
      mempool: [],
      isProposer: false,
      state: honestBaseState,
    } as EntityReplica;

    const result = await applyEntityInput(env, replica, {
      entityId,
      signerId,
      proposedFrame: {
        height: 1,
        parentFrameHash: 'genesis',
        stateRoot,
        authorityRoot,
        timestamp: env.state.timestamp,
        txs: frameTxs,
        entityContext,
        events: [],
        hash: frameHash,
        leader: { proposerSignerId: signerId, view: 0 },
        hashesToSign,
        collectedSigs: new Map([[signerId, frameSignatures]]),
      },
    });
    expect(result.workingReplica.state.height).toBe(1);
    expect(result.workingReplica.state.profile.name).toBe('Signed Profile');
  });
});
