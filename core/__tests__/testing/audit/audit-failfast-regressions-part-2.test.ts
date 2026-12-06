import { describe, expect, spyOn, test } from 'bun:test';
import { PersistentAccountStateMap } from '../../../account/state/persistent-state-map';
import { PersistentEntityAccountMap } from '../../../entity/state/persistent-account-map';
import { createEntityFrameCandidateState } from '../../../entity/state-clone';
import { scheduleHook } from '../../../entity/scheduler/hook-state';
import { createAccountConsensusContext } from '../../../entity/account/account-consensus-context';
import { readEntityFrameEventMessages } from '../../../entity/frame-events';

import { x25519 } from '@noble/curves/ed25519.js';

import {
  applyAccountInput,
  proposeAccountFrame,
} from '../../../account/consensus/index';
import { getIncomingAccountDeadlineViolation, isHtlcSecretEnforcementWindowClosed } from '../../../account/consensus/dispute/deadline-policy';
import { hashAccountFrameCertificate } from '../../../account/consensus/frame/certificate';
import {
  computeFrameHash,
  getAccountFrameStructuralError,
  MAX_ACCOUNT_FRAME_TXS,
} from '../../../account/consensus/frame/hash';

import { computeAccountStateRoot, computeAccountStateRootCold } from '../../../account/commitment/state-root';

import { resolveCertifiedAccountCounterpartyProposer } from '../../../runtime/delivery/topology/account-counterparty-route';

import { createEmptyAccountJClaimAccumulator } from '../../../account/j-claims/j-claim-accumulator';

import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey, signAccountFrame } from '../../../account/crypto';

import { deriveAccountWatchSeed } from '../../../protocol/identity/account-watch-seed';

import { applyAccountTx, applyAccountTxToMutableReplica } from '../../../account/tx/apply';


import { handleHtlcLock } from '../../../account/tx/handlers/htlc/lock';

import { handleHtlcResolve } from '../../../account/tx/handlers/htlc/resolve';

import { createSettlementWorkspaceHash } from '../../../account/tx/handlers/settlement/transition';

import { hashHtlcSecret } from '../../../protocol/htlc/utils';

import { buildHashLadderProof, revealHashLadder } from '../../../protocol/htlc/hash-ladder';


import { checkAutoRebalance, handleRequestCollateral } from '../../../account/tx/handlers/rebalance/request-collateral';

import { handleSwapOffer } from '../../../account/tx/handlers/swap/offer/index';

import {
  buildAccountProofBodyFromJurisdictions,
  resolveAutoRebalanceFeePolicy,
  runPostFrameAutoRebalanceCheck,
} from '../../../account/consensus/helpers';

import { HTLC_ENFORCEMENT_RESERVE_MS, HTLC, LIMITS } from '../../../config/constants';

import { executeCrontab, initCrontab } from '../../../entity/scheduler';
import { collectDerivedDeadlines } from '../../../entity/scheduler/derived-deadlines';
import { HTLC_SECRET_ACK_TIMEOUT_MS } from '../../../paybook/lifecycle';

import { encodeBoard, generateLazyEntityId, generateNumberedEntityId, hashBoard } from '../../../entity/factory';

import { isLeftEntity } from '../../../entity/id';

import {
  applyEntityFrame,
  applyEntityInput,
} from '../../../entity/consensus/index';
import { materializeEntityInfraContext } from '../../../entity/consensus/proposal/infra-context';
import { provisionTestEntityEncryptionKey } from '../../../qa/entity-creation-fixture';

import { createEntityFrameHash } from '../../../entity/consensus/frame';

import { buildSignedEntityCommand, prepareLocallyAuthoredEntityTxs } from '../../../entity/command';

import { signedEntityCommandTx } from '../../../entity/command/command-codec';

import { buildCollectiveEntityProposalTx } from '../../../entity/auth/authorization';

import { generateProposalId } from '../../../entity/tx/processing/proposals';

import { buildEntityHashesToSign } from '../../../entity/consensus/input/hanko-witness';

import {
  buildEntityFrameAuthority,
  computeCanonicalEntityConsensusStateHash,
  computeCanonicalEntityConsensusStateHashCold,
  computeEntityAccountValueHash,
  computeEntityFrameAuthorityRoot,
} from '../../../entity/consensus/state-root';

import {
  assertCrossJurisdictionOrderAdmissible,
  findCrossJurisdictionBookAdmissionForAck,
} from '../../../swapbook/cross-j/orderbook';

import {
  buildCrossJurisdictionMarketOffer,
  getCrossJurisdictionBookAdmissionError,
  mergeCrossJurisdictionBookAdmission,
} from '../../../extensions/cross-j/orderbook';

import {
  buildCrossJurisdictionPullBinding,
  buildCrossJurisdictionCloseProof,
  buildCrossJurisdictionPullReveal,
  buildPreparedCrossJurisdictionRoute,
  deriveCrossJurisdictionPrivateSeed,
  deriveCrossJurisdictionPullId,
  withCanonicalCrossJurisdictionRouteHash,
} from '../../../extensions/cross-j/index';

import { applyEntityTx } from '../../../entity/tx/apply';
import { applyBookIntentProgram, createBookIntentProgram } from '../../../entity/books/book-intents';

import { applyCommittedCrossJurisdictionAccountTxFollowup } from '../../../entity/tx/handlers/account-cross-j-followups';

import { buildCrossJurisdictionEntityOutput } from '../../../entity/tx/j-events-htlc/cross-j-outputs';


import {
  handleAdmitCrossJurisdictionBookOrderEntityTx,
} from '../../../entity/tx/handlers/cross-j/book-order';
import { handleCrossJurisdictionBookOrderRemovedEntityTx } from '../../../entity/tx/handlers/cross-j/book-removal-ack';

import type { SwapOfferEvent } from '../../../entity/tx/handlers/account/index';

import { handleDisputeFinalize, handleDisputeStart, handlePrepareDispute } from '../../../entity/tx/handlers/dispute/index';

import { handleJAbortSentBatch } from '../../../entity/tx/handlers/j-batch/j-abort-sent-batch';

import { handleJRebroadcast } from '../../../entity/tx/handlers/j-batch/j-rebroadcast';

import { handleSetHubConfigEntityTx, handleSetRebalancePolicyEntityTx } from '../../../entity/tx/handlers/account/lifecycle/admin';

import { buildSettlementHankoDraft, processCommittedSettlementTransitionFollowup } from '../../../entity/tx/handlers/payments/settle';

import { applyJEvent } from '../../../entity/tx/j-events';

import { applyJEventRange, buildJEventRangeData } from '../../helpers/j-history';
import {
  makeAccount as makePersistentAccount,
  makeState as makePersistentEntityState,
  putTestAccountDelta,
} from '../../helpers/cross-j';


import { queueCrossJurisdictionSalvageFromFinalizedArguments } from '../../../entity/tx/j-events-htlc';

import {
  canonicalDisputeFinalizationEvidenceHash,
  canonicalJurisdictionEventsHash,
  getJEventJurisdictionRef,
} from '../../../jurisdiction/machine/event-observation';


import { recordValidatorJHistory } from '../../../jurisdiction/machine/local-history';

import { buildLocalJPrefixAttestation } from '../../../jurisdiction/machine/history/j-prefix-consensus';

import { createEmptyBatch, encodeJBatch } from '../../../jurisdiction/machine/batch';

import {
  getCertifiedBoardNodeStore,
  resolveCertifiedRegisteredBoardHash,
  resolveObserverCertifiedBoardRecord,
} from '../../../jurisdiction/machine/board-registry';

import {
  applyCommand,
  createBook,
  getStaticSwapTokenDimensions,
  getBookOrder,
  getSwapLotScale,
  ORDERBOOK_PRICE_SCALE,
  SWAP_LOT_SCALE,
  type OrderbookExtState,
} from '../../../swapbook';

import {
  createEmptyEnv,
  closeRuntimeDb,
  closeInfraDb,
  readPersistedFrameJournal,
  replayRecoveryFrameJournals,
  restoreEnvFromCheckpointSnapshot,
  processRuntime,
  registerEntityRuntimeHint,
  sendEntityInput,
  validateRuntimeInputAdmission,
} from '../../../runtime';

import { createJReplica } from '../../../scenarios/harness/boot';

import { applyMergedEntityInputs, RuntimeEntityInputApplyError } from '../../../runtime/mempool/entity-inputs';

import { MalformedEntityFrameInputError } from '../../../entity/tx/processing/invariant-errors';

import { applyStorageChanges } from '../../../runtime/observability/env-events';

import { submitRuntimeJOutbox } from '../../../runtime/j-submit/j-submit';

import { registerStructuredLogSink } from '../../../support/logger';

import { buildJSubmitAttemptId, registerPendingCommittedJOutbox } from '../../../runtime/j-submit/j-submit-state';

import { buffersEqual, safeStringify } from '../../../protocol/serialization';

import type { ProofBodyStruct } from '../../../protocol/dispute/proof-body';

import { hydrateAccountDocFromStorage, projectAccountDoc } from '../../../storage/read/projections';

import { validateStorageAccountDocValue } from '../../../storage/schema/authoritative-schema';

import { decodeValidatedBuffer, encodeBuffer } from '../../../storage/codec/codec';

import { decodeAccountInput } from '../../../account/validation/input-validation';
import { buildRuntimeRecoveryCheckpointSnapshot } from '../../../storage/wal/snapshot';
import { createDefaultDelta } from '../../../account/state/delta';


import { buildDisputeArgumentsForCurrentState } from '../../../entity/dispute-arguments';
import {
  buildAccountProofBody,
  createDisputeProofHashWithNonce,
  hashProofBodyStruct,
} from '../../../protocol/dispute/proof-builder';

import { encodeSignedHanko } from '../../../hanko/codec';

import { resolveHankoBoardDelays } from '../../../hanko/claims';

import { signEntityHashes, verifyHankoForHash } from '../../../hanko/signing';
import { attachAccountDraftHankosAsEntity } from '../../../qa/account/draft';


import { handleMeshBootstrapLoopError } from '../../../orchestrator/mesh/mesh-bootstrap-fail-fast';

import { fitCrossAmountsToOrderbook } from '../../../orchestrator/mm-node';

import { forkAccountReplicaShell } from '../../../account/state/account-replica-shell';
import {
  clearReplayOutputSignerHints,
  installReplayOutputSignerHints,
  resolveEntityProposerId,
} from '../../../runtime/delivery/entity-output-signer';

import { QUOTE_EXPIRY_MS } from '../../../types/finance/rebalance';

import type { AccountFrame, AccountInput, AccountReplica, AccountState, AccountTx } from '../../../types/account';
import type { ConsensusConfig, EntityInput, EntityReplica, EntityState, JurisdictionConfig } from '../../../entity/types';
import type { RuntimeReplica, RuntimeTx } from '../../../runtime/types';
import type { JInput } from '../../../jurisdiction/machine/input';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import type { DisputeFinalizationEvidence, JurisdictionEvent } from '../../../types/jurisdiction-events';
import type { EntityTx } from '../../../types/entity-tx';

import { installCanonicalRegisteredBoardAuthority } from '../../helpers/registration-evidence';

import { ethers } from 'ethers';
import {
  accountInputFailureMessage,
  isProposedAccountFrame,
  proposeAccountFrameMessage,
} from '../../../account/consensus/result';

const makeSingleSignerConfig = (): EntityState['config'] => ({
  mode: 'proposer-based',
  threshold: 1n,
  validators: ['1'],
  shares: { '1': 1n },
  jurisdiction: {
    name: 'AuditTestnet',
    chainId: 31337,
    depositoryAddress: `0x${'dd'.repeat(20)}`,
    entityProviderAddress: `0x${'ee'.repeat(20)}`,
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
    entityProviderAddress: `0x${'ee'.repeat(20)}`,
  },
});

const hex20 = (byte: string): string => `0x${byte.repeat(byte.length === 2 ? 20 : 40)}`;

const HANKO_DELAYS = resolveHankoBoardDelays();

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
      deltas: [],
      stateHash: '',
      byLeft: true,
    },
    currentHeight: 0,
    rollbackCount: 0,
    proofHeader: { fromEntity: leftEntity, toEntity: rightEntity, nextProofNonce: 0 },
    pendingWithdrawals: PersistentAccountStateMap.empty('pendingWithdrawals'),
    shadow: { rebalance: {
      policy: PersistentAccountStateMap.empty('rebalanceShadowPolicy'),
      submittedAtByToken: PersistentAccountStateMap.empty('rebalanceShadowSubmitted'),
    } },
  };
};

/**
 * Canonical proposer side. LEFT is the lexicographically lower Entity id, and
 * `AccountFrame` no longer carries `byLeft`: the replayer must derive it from
 * the same bilateral identity the proposer used.
 */
const accountProposerIsLeft = (account: AccountReplica): boolean =>
  account.state.leftEntity.toLowerCase() === account.proofHeader.fromEntity.toLowerCase();

const makeIncomingAccountFrame = (
  account: AccountReplica,
  tx: AccountTx,
  byLeft: boolean,
  timestamp = 10_000,
  jHeight = 1,
): AccountFrame => ({
  ...account.currentFrame,
  height: account.currentHeight + 1,
  timestamp,
  jHeight,
  accountTxs: [tx],
  byLeft,
});

const attachSigningReplica = (env: ReturnType<typeof createEmptyEnv>, entityId: string, signerId: string): void => {
  const config = makeSingleSignerConfigFor(signerId);
  const jurisdiction = config.jurisdiction!;
  if (!env.state.jReplicas.has('__audit_test__')) {
    env.state.jReplicas.set('__audit_test__', {
      name: '__audit_test__',
      chainId: jurisdiction.chainId,
      rpcs: [],
      contracts: { depository: jurisdiction.depositoryAddress, entityProvider: jurisdiction.entityProviderAddress },
      contracts: {
        depository: jurisdiction.depositoryAddress,
        entityProvider: jurisdiction.entityProviderAddress,
        account: hex20('98'),
        deltaTransformer: hex20('99'),
      },
      blockNumber: 0n,
      stateRoot: null,
      mempool: [],
      blockDelayMs: 0,
      lastBlockTimestamp: 0,
      position: { x: 0, y: 0, z: 0 },
    });
  }
  const state = makeEntityState(entityId);
  state.entityEncryptionPublicKey = provisionTestEntityEncryptionKey(env, entityId).publicKey;
  env.state.eReplicas.set(`${entityId}:${signerId}`, {
    entityId,
    signerId,
    entityEncPubKey: '',
    mempool: [],
    isProposer: true,
    state: { ...state, config },
  } satisfies EntityReplica);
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

const makeEntityState = (entityId: string): EntityState => createEntityFrameCandidateState({
  entityId,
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

const provisionEntityState = (env: RuntimeReplica, state: EntityState): EntityState => {
  state.entityEncryptionPublicKey = provisionTestEntityEncryptionKey(env, state.entityId).publicKey;
  return state;
};

describe('audit fail-fast regressions', () => {
  test('signed non-deadline account frame remains valid after a ten-minute outage', async () => {
    const seed = 'account-frame-watcher-lag';
    const env = createEmptyEnv(seed);
    env.state.timestamp = 10_000;
    env.quietRuntimeLogs = true;
    const first = registerLazySigner(seed, '1');
    const second = registerLazySigner(seed, '2');
    const left = isLeftEntity(first.entityId, second.entityId) ? first : second;
    const right = left === first ? second : first;
    attachSigningReplica(env, left.entityId, left.signerId);
    attachSigningReplica(env, right.entityId, right.signerId);
    const proposer = makeProposalAccount(
      [{ type: 'set_credit_limit', data: { tokenId: 1, amount: 100n } }],
      left.entityId,
      right.entityId,
    );
    const receiver = forkAccountReplicaShell(proposer);
    receiver.mempool = [];
    receiver.proofHeader = { fromEntity: right.entityId, toEntity: left.entityId, nextProofNonce: 0 };

    const proposal = await proposeAccountFrame(createAccountConsensusContext(env), proposer, env.state.timestamp, 9);
    if (!isProposedAccountFrame(proposal)) throw new Error(proposeAccountFrameMessage(proposal) || 'proposal failed');
    const hankoAttachedProposal = await attachAccountDraftHankosAsEntity(env, left.entityId, left.signerId, proposal);
    const result = await applyAccountInput(createAccountConsensusContext(env), receiver, hankoAttachedProposal, {
      entityTimestamp: env.state.timestamp + 10 * 60_000,
      finalizedJHeight: 10,
    });

    expect(result.ok).toBe(true);
    expect(receiver.currentHeight).toBe(1);
  });

  test('Entity flush batches a committed peer J-claim ACK with the local claim', async () => {
    const seed = 'account-j-claim-overlay-batched-ack';
    const env = createEmptyEnv(seed);
    env.state.timestamp = 10_000;
    env.quietRuntimeLogs = true;
    const first = registerLazySigner(seed, '1');
    const second = registerLazySigner(seed, '2');
    const left = isLeftEntity(first.entityId, second.entityId) ? first : second;
    const right = left === first ? second : first;
    attachSigningReplica(env, left.entityId, left.signerId);
    attachSigningReplica(env, right.entityId, right.signerId);
    const claim: AccountTx = {
      type: 'j_event_claim',
      data: {
        jHeight: 7,
        jBlockHash: `0x${'73'.repeat(32)}`,
        events: [
          {
            type: 'AccountSettled',
            data: {
              leftEntity: left.entityId,
              rightEntity: right.entityId,
              tokenId: 1,
              leftReserve: '0',
              rightReserve: '0',
              collateral: '5',
              ondelta: '0',
              nonce: 1,
            },
          },
        ],
      },
    };
    const proposer = makeProposalAccount([structuredClone(claim)], left.entityId, right.entityId);
    const receiver = forkAccountReplicaShell(proposer);
    receiver.mempool = [structuredClone(claim)];
    receiver.proofHeader = { fromEntity: right.entityId, toEntity: left.entityId, nextProofNonce: 0 };

    const proposed = await proposeAccountFrame(createAccountConsensusContext(env), proposer, env.state.timestamp, 7);
    if (!isProposedAccountFrame(proposed)) throw new Error(proposeAccountFrameMessage(proposed) || 'proposal failed');
    const hankoAttachedProposal = await attachAccountDraftHankosAsEntity(env, left.entityId, left.signerId, proposed);
    const result = await applyAccountInput(createAccountConsensusContext(env), receiver, hankoAttachedProposal, {
      entityTimestamp: env.state.timestamp,
      finalizedJHeight: 7,
    });

    expect(result.ok).toBe(true);
    expect(result.response?.kind).toBe('ack');
    const newClaimNodes = new Map(
      result.accountJClaimNodeChanges?.newNodes.map(({ hash, node }) => [hash, node]) ?? [],
    );
    const flushed = await proposeAccountFrame(
      createAccountConsensusContext(env, { get: hash => newClaimNodes.get(hash) }),
      receiver,
      env.state.timestamp,
      7,
    );
    expect(isProposedAccountFrame(flushed)).toBe(true);
    expect(flushed.accountInput?.kind).toBe('ack_frame');
    if (flushed.accountInput?.kind !== 'ack_frame') throw new Error('expected Entity-flushed ack_frame');
    expect(receiver.pendingAccountInput?.kind).toBe('ack_frame');
    expect(receiver.pendingAccountInput).toEqual(flushed.accountInput);
    expect(flushed.accountInput.proposal.frame.accountTxs.map(tx => tx.type)).toEqual(['j_event_claim']);
    expect(receiver.currentHeight).toBe(1);
    expect(receiver.pendingFrame?.height).toBe(2);
    expect(receiver.state.leftPendingJClaims.count).toBe(1n);
    expect(receiver.state.rightPendingJClaims.count).toBe(0n);
    expect(result.accountJClaimNodeChanges?.newNodes.map(({ hash }) => hash)).toEqual([
      receiver.state.leftPendingJClaims.root,
    ]);
    expect(result.accountJClaimNodeChanges?.replacedNodeHashes).toEqual([]);
  });

  test('account frame structure rejects future skew but permits old and regressed signed frames', () => {
    const account = makeProposalAccount([], 'alice', 'hub');
    const oldFrame = makeIncomingAccountFrame(
      account,
      { type: 'set_credit_limit', data: { tokenId: 1, amount: 1n } },
      true,
      1_000,
    );
    const futureFrame = { ...oldFrame, timestamp: 130_001 };
    const regressedFrame = { ...oldFrame, timestamp: 999 };
    expect(getAccountFrameStructuralError(oldFrame, 100_000)).toBe('');
    expect(getAccountFrameStructuralError(futureFrame, 100_000)).not.toBe('');
    expect(getAccountFrameStructuralError(regressedFrame, 100_000)).toBe('');
  });

  test('HTLC secret enforcement reserve closes on either entity time or finalized J-height', () => {
    const lock = { timelock: 100_000n, revealBeforeHeight: 20 };
    expect(
      isHtlcSecretEnforcementWindowClosed(lock, {
        entityTimestamp: 69_999,
        finalizedJHeight: 20,
      }),
    ).toBe(false);
    expect(
      isHtlcSecretEnforcementWindowClosed(lock, {
        entityTimestamp: 70_000,
        finalizedJHeight: 20,
      }),
    ).toBe(true);
    expect(
      isHtlcSecretEnforcementWindowClosed(lock, {
        entityTimestamp: 1,
        finalizedJHeight: 21,
      }),
    ).toBe(true);
  });

  test('late invalid HTLC preimage never becomes dispute evidence', () => {
    const secret = `0x${'82'.repeat(32)}`;
    const account = makeProposalAccount([], 'alice', 'hub');
    account.state.locks = account.state.locks.updated('late-preimage-lock', {
      lockId: 'late-preimage-lock',
      hashlock: hashHtlcSecret(secret),
      timelock: 10n,
      revealBeforeHeight: 1,
      amount: 1n,
      tokenId: 1,
      senderIsLeft: true,
      createdHeight: 0,
      createdTimestamp: 0,
    });
    const context = { entityTimestamp: 100, finalizedJHeight: 2 };
    const frameFor = (candidate: string) =>
      makeIncomingAccountFrame(
        account,
        {
          type: 'htlc_resolve',
          data: { lockId: 'late-preimage-lock', outcome: 'secret', secret: candidate },
        },
        false,
      );

    expect(getIncomingAccountDeadlineViolation(account.state, frameFor(`0x${'83'.repeat(32)}`), false, context)).toBeUndefined();
    expect(getIncomingAccountDeadlineViolation(account.state, frameFor(secret), false, context)?.evidenceSecrets).toEqual([
      { hashlock: hashHtlcSecret(secret), secret },
    ]);
  });

  test('late signed HTLC secret is retained as evidence and prepares a dispute', async () => {
    const seed = 'late-htlc-secret-dispute';
    const env = createEmptyEnv(seed);
    env.state.timestamp = 10_000;
    env.quietRuntimeLogs = true;
    const first = registerLazySigner(seed, '1');
    const second = registerLazySigner(seed, '2');
    const left = isLeftEntity(first.entityId, second.entityId) ? first : second;
    const right = left === first ? second : first;
    attachSigningReplica(env, left.entityId, left.signerId);
    attachSigningReplica(env, right.entityId, right.signerId);
    const secret = `0x${'91'.repeat(32)}`;
    const hashlock = hashHtlcSecret(secret);
    // The paybook keys every hop of one payment by its canonical hashlock;
    // `lockId` must equal it on both the local and the upstream Account.
    const lockId = hashlock;
    const upstreamEntityId = `0x${'73'.repeat(32)}`;
    const upstreamLockId = hashlock;
    const amount = 7n;
    const timelock = BigInt(env.state.timestamp + HTLC_ENFORCEMENT_RESERVE_MS - 1);
    const resolveTx: AccountTx = {
      type: 'htlc_resolve',
      data: { lockId, outcome: 'secret', secret },
    };
    const proposer = makeProposalAccount([resolveTx], left.entityId, right.entityId);
    const receiver = forkAccountReplicaShell(proposer);
    receiver.mempool = [];
    receiver.proofHeader = { fromEntity: right.entityId, toEntity: left.entityId, nextProofNonce: 0 };
    for (const account of [proposer, receiver]) {
      const delta = createDefaultDelta(1);
      delta.rightHold = amount;
      account.state.deltas = account.state.deltas.updated(1, delta);
      account.state.locks = account.state.locks.updated(lockId, {
        lockId,
        hashlock,
        timelock,
        revealBeforeHeight: 100,
        amount,
        tokenId: 1,
        senderIsLeft: false,
        createdHeight: 0,
        createdTimestamp: 0,
      });
    }
    const proposal = await proposeAccountFrame(createAccountConsensusContext(env), proposer, env.state.timestamp, 1);
    if (!isProposedAccountFrame(proposal)) throw new Error(proposeAccountFrameMessage(proposal) || 'proposal failed');
    const hankoAttachedProposal = await attachAccountDraftHankosAsEntity(env, left.entityId, left.signerId, proposal);

    const receiverState = provisionEntityState(env, makeEntityState(right.entityId));
    receiverState.config = makeSingleSignerConfigFor(right.signerId);
    receiverState.timestamp = env.state.timestamp;
    receiverState.lastFinalizedJHeight = 1;
    receiverState.accounts.set(left.entityId, receiver);
    // A secret-ACK deadline needs an actionable upstream Account. Keep the
    // longer inbound lock live while the late downstream reveal enters dispute.
    const upstreamIsLeft = isLeftEntity(upstreamEntityId, right.entityId);
    const upstream = makeProposalAccount(
      [],
      upstreamIsLeft ? upstreamEntityId : right.entityId,
      upstreamIsLeft ? right.entityId : upstreamEntityId,
    );
    upstream.state.deltas = upstream.state.deltas.updated(1, {
      ...createDefaultDelta(1),
      leftHold: upstreamIsLeft ? amount + 1n : 0n,
      rightHold: upstreamIsLeft ? 0n : amount + 1n,
    });
    upstream.state.locks = upstream.state.locks.updated(upstreamLockId, {
      lockId: upstreamLockId,
      hashlock,
      timelock: BigInt(env.state.timestamp + HTLC_SECRET_ACK_TIMEOUT_MS + HTLC_ENFORCEMENT_RESERVE_MS),
      revealBeforeHeight: 200,
      amount: amount + 1n,
      tokenId: 1,
      senderIsLeft: upstreamIsLeft,
      createdHeight: 0,
      createdTimestamp: 0,
    });
    receiverState.accounts.set(upstreamEntityId, upstream);
    // A fee-charging forwarder: the entry keeps the inbound amount, the
    // outbound lock carries it minus the fee. Equal amounts hid a
    // PAYBOOK_AMOUNT_CONFLICT halt on every late downstream reveal.
    receiverState.paybook.entries.set(hashlock, {
      hashlock,
      tokenId: 1,
      amount: amount + 1n,
      pendingFee: 1n,
      inboundEntity: upstreamEntityId,
      outboundEntity: left.entityId,
      createdTimestamp: env.state.timestamp,
    });
    const bookIntents = createBookIntentProgram();
    const applied = await applyEntityTx(
      env,
      receiverState,
      { type: 'accountInput', data: hankoAttachedProposal },
      { bookIntentSlot: bookIntents.openSlot() },
    );
    // Books are a staged frame program; the Entity frame folds them in
    // canonical slot order after the transaction stage (application.ts:1641).
    applyBookIntentProgram(applied.newState, bookIntents);

    const rejectedAccount = applied.newState.accounts.get(left.entityId)!;
    expect(rejectedAccount.currentHeight).toBe(0);
    expect(rejectedAccount.status).toBe('dispute_preparing');
    expect(rejectedAccount.counterpartyFrameHanko).toBeUndefined();
    expect(applied.newState.paybook.entries.get(hashlock)).toMatchObject({
      secret,
      inboundEntity: upstreamEntityId,
      outboundEntity: left.entityId,
      secretAckPending: true,
      secretAckStartedAt: env.state.timestamp,
      secretAckDeadlineAt: env.state.timestamp + HTLC_SECRET_ACK_TIMEOUT_MS,
    });
    expect(
      collectDerivedDeadlines(applied.newState).find(deadline => deadline.id === `htlc-secret-ack:${hashlock}`),
    ).toEqual({
      id: `htlc-secret-ack:${hashlock}`,
      triggerAt: env.state.timestamp + HTLC_SECRET_ACK_TIMEOUT_MS,
      type: 'htlc_secret_ack_timeout',
      data: {
        hashlock,
        counterpartyEntityId: upstreamEntityId,
      },
    });
    expect(applied.accountTxs).toContainEqual({
      accountId: upstreamEntityId,
      tx: {
        type: 'htlc_resolve',
        data: { lockId: upstreamLockId, outcome: 'secret', secret },
      },
    });

    const proofbodyHash = buildAccountProofBodyFromJurisdictions(env.state, rejectedAccount).proofBodyHash;
    const { leftArguments } = buildDisputeArgumentsForCurrentState(
      rejectedAccount,
      applied.newState,
      env.state,
      left.entityId,
      proofbodyHash,
      { secretsSide: 'left' },
    );
    const [wrapped] = ethers.AbiCoder.defaultAbiCoder().decode(['bytes[]'], leftArguments);
    const [transformerArguments] = ethers.AbiCoder.defaultAbiCoder().decode(
      ['tuple(uint16[] fillRatios, bytes32[] secrets)'],
      wrapped[0],
    );
    expect(Array.from(transformerArguments.secrets)).toEqual([secret]);
  });

  test('bundled financial ACK preserves committed payment effects before disputing its signed successor', async () => {
    const seed = `bundled-financial-ack-invalid-successor-${crypto.randomUUID()}`;
    const env = createEmptyEnv(seed);
    env.state.timestamp = 10_000;
    env.quietRuntimeLogs = true;
    const first = registerLazySigner(seed, '1');
    const second = registerLazySigner(seed, '2');
    const left = isLeftEntity(first.entityId, second.entityId) ? first : second;
    const right = left === first ? second : first;
    attachSigningReplica(env, left.entityId, left.signerId);
    attachSigningReplica(env, right.entityId, right.signerId);
    const secret = `0x${'94'.repeat(32)}`;
    const hashlock = hashHtlcSecret(secret);
    const resolve: AccountTx = {
      type: 'htlc_resolve',
      data: { lockId: hashlock, outcome: 'secret', secret },
    };
    const proposer = makePersistentAccount(left.entityId, right.entityId);
    proposer.mempool = [resolve];
    proposer.state.deltas = proposer.state.deltas.updated(1, {
      ...createDefaultDelta(1),
      rightHold: 7n,
      rightCreditLimit: 100n,
    });
    proposer.state.locks = proposer.state.locks.updated(hashlock, {
      lockId: hashlock,
      hashlock,
      timelock: 100_000n,
      revealBeforeHeight: 100,
      amount: 7n,
      tokenId: 1,
      senderIsLeft: false,
      createdHeight: 0,
      createdTimestamp: 0,
    });
    const peer = forkAccountReplicaShell(proposer);
    peer.mempool = [];
    peer.proofHeader = { fromEntity: right.entityId, toEntity: left.entityId, nextProofNonce: 0 };
    const context = createAccountConsensusContext(env);
    const proposed = await proposeAccountFrame(context, proposer, env.state.timestamp, 0);
    if (!isProposedAccountFrame(proposed)) throw new Error(proposeAccountFrameMessage(proposed));
    const proposal = await attachAccountDraftHankosAsEntity(env, left.entityId, left.signerId, proposed);
    const accepted = await applyAccountInput(context, peer, proposal, {
      entityTimestamp: env.state.timestamp,
      finalizedJHeight: 0,
    });
    if (!accepted.ok || !accepted.response || !accepted.hashesToSign)
      throw new Error('FINANCIAL_PREFIX_PEER_ACK_REQUIRED');
    const ack = await attachAccountDraftHankosAsEntity(env, right.entityId, right.signerId, {
      accountInput: accepted.response,
      hashesToSign: accepted.hashesToSign,
    });
    if (ack.kind !== 'ack') throw new Error('FINANCIAL_PREFIX_PURE_ACK_REQUIRED');
    const invalidFrame: AccountFrame = {
      height: peer.currentHeight + 1,
      timestamp: env.state.timestamp,
      jHeight: 0,
      prevFrameHash: peer.currentFrame.stateHash,
      accountStateRoot: computeAccountStateRoot(peer.state),
      stateHash: '',
      accountTxs: [{ type: 'set_credit_limit', data: { tokenId: 1, amount: -1n } }],
    };
    invalidFrame.stateHash = computeFrameHash(invalidFrame);
    const digest = hashAccountFrameCertificate(
      peer.state.domain, right.entityId, left.entityId, invalidFrame.height, invalidFrame.stateHash,
    );
    const [frameHanko] = await signEntityHashes(env, right.entityId, right.signerId, [digest]);
    if (!frameHanko) throw new Error('SIGNED_SUCCESSOR_HANKO_REQUIRED');
    const input = decodeAccountInput(
      { ...ack, kind: 'ack_frame', proposal: { frame: invalidFrame, frameHanko } },
      'SIGNED_FINANCIAL_ACK_SUCCESSOR',
    );
    const state = provisionEntityState(env, makeEntityState(left.entityId));
    state.config = makeSingleSignerConfigFor(left.signerId);
    state.timestamp = env.state.timestamp;
    state.lastFinalizedJHeight = 0;
    state.accounts.set(right.entityId, proposer);
    state.paybook.entries.set(hashlock, {
      hashlock,
      tokenId: 1,
      amount: 7n,
      inboundEntity: right.entityId,
      createdTimestamp: env.state.timestamp,
    });
    const localReplica = env.state.eReplicas.get(`${left.entityId}:${left.signerId}`);
    if (!localReplica) throw new Error('LOCAL_REPLICA_REQUIRED');
    localReplica.state = state;
    env.runtimeConfig = {
      ...env.runtimeConfig,
      storage: {
        enabled: true,
        snapshotPeriodFrames: 256,
        retainSnapshots: 3,
        epochMaxBytes: 1_000_000,
        materializePeriodFrames: 1,
        accountMerkleRadix: 16,
      },
    };
    const checkpoint = buildRuntimeRecoveryCheckpointSnapshot(env);
    const program = createBookIntentProgram();
    const applied = await applyEntityTx(
      env,
      state,
      { type: 'accountInput', data: input },
      {
        bookIntentSlot: program.openSlot(),
      },
    );
    applyBookIntentProgram(applied.newState, program);
    const committed = applied.newState.accounts.get(right.entityId);
    if (!committed) throw new Error('COMMITTED_ACCOUNT_REQUIRED');
    expect(committed.currentHeight).toBe(1);
    expect(committed.state.deltas.get(1)?.offdelta).toBe(7n);
    expect(committed.state.deltas.get(1)?.rightHold).toBe(0n);
    expect(committed.state.locks.has(hashlock)).toBe(false);
    expect(committed.status).toBe('disputed');
    expect(applied.newState.jBatchState?.batch.disputeStarts).toHaveLength(1);
    expect(committed.shadow.rejectedFrameEvidence?.frame).toEqual(invalidFrame);
    // The same certified ACK cannot move money but leave its payment pending,
    // omit history publication, or lose the owner's receive notification.
    expect(applied.newState.paybook.entries.has(hashlock)).toBe(false);
    expect(applied.candidateEffects).toEqual([
      expect.objectContaining({ kind: 'accountFrameCommitted', entityId: left.entityId }),
      expect.objectContaining({
        kind: 'runtimeEvent',
        eventName: 'HtlcReceived',
        data: expect.objectContaining({ hashlock, amount: '7' }),
      }),
    ]);
    const committedBeforeRepeat = safeStringify(committed);
    const repeatedProgram = createBookIntentProgram();
    const repeated = await applyEntityTx(
      env,
      applied.newState,
      { type: 'accountInput', data: input },
      {
        bookIntentSlot: repeatedProgram.openSlot(),
      },
    );
    applyBookIntentProgram(repeated.newState, repeatedProgram);
    expect(safeStringify(repeated.newState.accounts.get(right.entityId))).toBe(committedBeforeRepeat);
    expect(repeated.newState.paybook.entries.has(hashlock)).toBe(false);
    expect(repeated.newState.jBatchState?.batch.disputeStarts).toHaveLength(1);
    expect(repeated.candidateEffects).toEqual([]);
    expect(repeated.outputs).toEqual([]);

    const live = await restoreEnvFromCheckpointSnapshot(checkpoint, { runtimeSeed: seed, readOnly: true });
    const replay = await restoreEnvFromCheckpointSnapshot(checkpoint, { runtimeSeed: seed, readOnly: true });
    try {
      live.scenarioMode = true;
      live.quietRuntimeLogs = true;
      await processRuntime(live, [
        {
          entityId: left.entityId,
          signerId: left.signerId,
          entityTxs: [{ type: 'accountInput', data: input }],
        },
      ]);
      expect(live.state.height).toBe(1);
      const journal = await readPersistedFrameJournal(live, live.state.height);
      if (!journal) throw new Error('FINANCIAL_ACK_WAL_FRAME_REQUIRED');
      await closeRuntimeDb(live);
      await closeInfraDb(live);
      let verifiedFrames = 0;
      await replayRecoveryFrameJournals(replay, [journal], {
        verify: true,
        onVerifiedFrame: async () => {
          verifiedFrames += 1;
        },
      });
      expect(verifiedFrames).toBe(1);
      const restored = replay.state.eReplicas.get(`${left.entityId}:${left.signerId}`);
      if (!restored) throw new Error('RESTORED_FINANCIAL_ACK_ENTITY_REQUIRED');
      expect(restored.state.accounts.get(right.entityId)?.state.deltas.get(1)?.offdelta).toBe(7n);
      expect(restored.state.accounts.get(right.entityId)?.state.locks.has(hashlock)).toBe(false);
      expect(restored.state.paybook.entries.has(hashlock)).toBe(false);
      expect(replay.pendingNetworkOutputs).toEqual(live.pendingNetworkOutputs);
    } finally {
      await closeRuntimeDb(live);
      await closeInfraDb(live);
      await closeRuntimeDb(replay);
      await closeInfraDb(replay);
    }
  });

  test('signed deterministic replay failure freezes only the account and retains evidence', async () => {
    const seed = 'signed-invalid-account-frame';
    const env = createEmptyEnv(seed);
    env.state.timestamp = 10_000;
    env.quietRuntimeLogs = true;
    const first = registerLazySigner(seed, '1');
    const second = registerLazySigner(seed, '2');
    const left = isLeftEntity(first.entityId, second.entityId) ? first : second;
    const right = left === first ? second : first;
    attachSigningReplica(env, left.entityId, left.signerId);
    attachSigningReplica(env, right.entityId, right.signerId);

    const receiver = makeProposalAccount([], left.entityId, right.entityId);
    receiver.proofHeader = { fromEntity: right.entityId, toEntity: left.entityId, nextProofNonce: 0 };
    const invalidFrame = makeIncomingAccountFrame(
      receiver,
      { type: 'set_credit_limit', data: { tokenId: 1, amount: -1n } },
      true,
      env.state.timestamp,
      0,
    );
    invalidFrame.prevFrameHash = 'genesis';
    invalidFrame.stateHash = computeFrameHash(invalidFrame);
    const digest = hashAccountFrameCertificate(
      receiver.state.domain, left.entityId, right.entityId, invalidFrame.height, invalidFrame.stateHash,
    );
    const [frameHanko] = await signEntityHashes(env, left.entityId, left.signerId, [digest]);
    if (!frameHanko) throw new Error('SIGNED_INVALID_FRAME_HANKO_MISSING');
    const accountInput: AccountInput = {
      kind: 'ack_frame',
      fromEntityId: left.entityId,
      toEntityId: right.entityId,
      domain: structuredClone(receiver.state.domain),
      disputeConfig: structuredClone(receiver.state.disputeConfig),
      proposal: { frame: invalidFrame, frameHanko },
    };

    const accountResult = await applyAccountInput(createAccountConsensusContext(env), forkAccountReplicaShell(receiver), accountInput, {
      entityTimestamp: env.state.timestamp,
      finalizedJHeight: 0,
    });
    expect(accountResult.ok).toBe(false);
    expect(accountResult.disputeRequired?.reason).toContain('Credit limit cannot be negative');
    expect(accountResult.disputeRequired?.signedFrame).toEqual({ frame: invalidFrame, frameHanko });

    const receiverState = provisionEntityState(env, makeEntityState(right.entityId));
    receiverState.config = makeSingleSignerConfigFor(right.signerId);
    receiverState.timestamp = env.state.timestamp;
    receiverState.accounts.set(left.entityId, receiver);
    const applied = await applyEntityTx(env, receiverState, {
      type: 'accountInput',
      data: accountInput,
    });
    const rejectedAccount = applied.newState.accounts.get(left.entityId)!;
    expect(rejectedAccount.currentHeight).toBe(0);
    expect(rejectedAccount.state.deltas.size).toBe(0);
    expect(rejectedAccount.status).toBe('dispute_preparing');
    expect(rejectedAccount).not.toHaveProperty('rejectedFrameEvidence');
    expect(rejectedAccount.shadow.rejectedFrameEvidence).toEqual({
      reason: expect.stringContaining('Credit limit cannot be negative'),
      frame: invalidFrame,
      frameHanko,
    });
  });

  test('signed stale settlement Hanko is rejected without mutating or disputing the account', async () => {
    const seed = 'signed-stale-settlement-hanko';
    const env = createEmptyEnv(seed);
    env.state.timestamp = 10_000;
    env.quietRuntimeLogs = true;
    const first = registerLazySigner(seed, '1');
    const second = registerLazySigner(seed, '2');
    const left = isLeftEntity(first.entityId, second.entityId) ? first : second;
    const right = left === first ? second : first;
    attachSigningReplica(env, left.entityId, left.signerId);
    attachSigningReplica(env, right.entityId, right.signerId);

    const receiver = makePersistentAccount(left.entityId, right.entityId);
    receiver.proofHeader = { fromEntity: right.entityId, toEntity: left.entityId, nextProofNonce: 0 };
    putTestAccountDelta(receiver, {
      ...createDefaultDelta(1),
      leftCreditLimit: 10n,
    });
    const workspaceResult = await applyAccountTx(
      receiver,
      {
        type: 'settle_transition',
        data: {
          kind: 'upsert',
          revision: 1,
          ops: [{ type: 'r2r', tokenId: 1, amount: 1n }],
          executorIsLeft: true,
        },
      },
      true,
      env.state.timestamp,
    );
    expect(workspaceResult.ok).toBe(true);
    receiver.proofHeader.nextProofNonce = 9;
    const workspaceHash = receiver.state.settlementWorkspace!.workspaceHash;
    const staleHankoTx: AccountTx = {
      type: 'settle_transition',
      data: {
        kind: 'hanko',
        revision: 1,
        workspaceHash,
        settlementNonce: 8,
        settlementHash: `0x${'81'.repeat(32)}`,
        postProof: {
          nonce: 9,
          proofBodyHash: `0x${'82'.repeat(32)}`,
          disputeHash: `0x${'83'.repeat(32)}`,
          hanko: '0x1234',
        },
        settlementHanko: '0x5678',
      },
    };
    const staleFrame = makeIncomingAccountFrame(receiver, staleHankoTx, true, env.state.timestamp, 0);
    staleFrame.prevFrameHash = 'genesis';
    staleFrame.stateHash = computeFrameHash(staleFrame);
    const digest = hashAccountFrameCertificate(
      receiver.state.domain, left.entityId, right.entityId, staleFrame.height, staleFrame.stateHash,
    );
    const [frameHanko] = await signEntityHashes(env, left.entityId, left.signerId, [digest]);
    if (!frameHanko) throw new Error('SIGNED_STALE_SETTLEMENT_FRAME_HANKO_MISSING');
    const accountInput: AccountInput = {
      kind: 'ack_frame',
      fromEntityId: left.entityId,
      toEntityId: right.entityId,
      domain: structuredClone(receiver.state.domain),
      disputeConfig: structuredClone(receiver.state.disputeConfig),
      proposal: { frame: staleFrame, frameHanko },
    };
    const before = safeStringify(receiver);

    const accountResult = await applyAccountInput(createAccountConsensusContext(env), receiver, accountInput, {
      entityTimestamp: env.state.timestamp,
      finalizedJHeight: 0,
    });
    expect(accountResult.ok).toBe(false);
    expect(accountInputFailureMessage(accountResult)).toContain('SETTLEMENT_HANKO_NONCE_MISMATCH:8:9');
    expect(accountResult.disputeRequired).toBeUndefined();
    expect(safeStringify(receiver)).toBe(before);

    const receiverState = makePersistentEntityState(
      right.entityId,
      right.signerId,
      makeSingleSignerConfigFor(right.signerId).jurisdiction!,
      left.entityId,
    );
    receiverState.timestamp = env.state.timestamp;
    receiverState.accounts.set(left.entityId, forkAccountReplicaShell(receiver));
    const applied = await applyEntityTx(env, receiverState, {
      type: 'accountInput',
      data: accountInput,
    });
    expect(applied.skippedError).toContain('ACCOUNT_INPUT_FRAME_STALE_SETTLEMENT_HANKO');
    const rejectedAccount = applied.newState.accounts.get(left.entityId)!;
    expect(rejectedAccount.status).toBe('active');
    expect(rejectedAccount.currentHeight).toBe(0);
    expect(rejectedAccount.shadow.rejectedFrameEvidence).toBeUndefined();
    expect(applied.newState.jBatchState?.batch.disputeStarts ?? []).toHaveLength(0);
  });

  test('receiver-local preflight rejects stale creation of unenforceable HTLC locks', () => {
    const account = makeProposalAccount([], 'alice', 'hub');
    const context = { entityTimestamp: 100_000, finalizedJHeight: 50 };
    const htlcTx: AccountTx = {
      type: 'htlc_lock',
      data: {
        lockId: 'stale-lock',
        hashlock: `0x${'31'.repeat(32)}`,
        timelock: 120_000n,
        revealBeforeHeight: 50,
        amount: 1n,
        tokenId: 1,
      },
    };

    expect(
      getIncomingAccountDeadlineViolation(account.state, makeIncomingAccountFrame(account, htlcTx, true), true, context)?.reason,
    ).toContain('HTLC_LOCK_ENFORCEMENT_WINDOW_TOO_SHORT');
  });

  test('receiver-local preflight does not wall-clock-gate cross-j pull close', () => {
    const account = makeProposalAccount([], 'alice', 'hub');
    const proof = buildHashLadderProof('stale-pull-resolve');
    const reveal = revealHashLadder(proof, 32_768);
    account.state.pulls = PersistentAccountStateMap.fromEntries('pulls', [
      [
        'pull-1',
        {
          pullId: 'pull-1',
          tokenId: 1,
          amount: -100n,
          claimedRatio: 0,
          deadline: 120,
          claimedAmount: 0n,
          fullHash: proof.fullHash,
          partialRoot: proof.partialRoot,
          crossJurisdiction: {
            orderId: 'order-1',
            routeHash: `0x${'51'.repeat(32)}`,
            leg: 'source',
            status: 'clearing',
            cumulativeFillRatio: reveal.fillRatio,
            filledSourceAmount: 50n,
            filledTargetAmount: 50n,
          },
          createdHeight: 0,
          createdTimestamp: 0,
        },
      ],
    ]);
    const closeFrame = makeIncomingAccountFrame(
      account,
      {
        type: 'cross_pull_close',
        data: {
          pullId: 'pull-1',
          binary: reveal.binary,
          proof: {
            orderId: 'order-1',
            routeHash: `0x${'51'.repeat(32)}`,
            sourcePullId: 'pull-1',
            targetPullId: 'pull-2',
            fillRatio: reveal.fillRatio,
            cumulativeSourceAmount: 50n,
            cumulativeTargetAmount: 50n,
            binaryHash: `0x${'52'.repeat(32)}`,
            closeMode: 'partial_cancel_remainder',
          },
        },
      },
      false,
    );

    // Settlement clock is dispute-relative on L1; no sealed pull reveal deadline.
    expect(
      getIncomingAccountDeadlineViolation(account.state, closeFrame, closeFrame.byLeft, { entityTimestamp: 21_000, finalizedJHeight: 1 }),
    ).toBeUndefined();
  });

  test('receiver-local preflight blocks payer HTLC timeout using future peer J-height', () => {
    const account = makeProposalAccount([], 'alice', 'hub');
    account.state.locks = account.state.locks.updated('lock-1', {
      lockId: 'lock-1',
      hashlock: `0x${'41'.repeat(32)}`,
      timelock: 120_000n,
      revealBeforeHeight: 10,
      amount: 100n,
      tokenId: 1,
      senderIsLeft: true,
      createdHeight: 0,
      createdTimestamp: 0,
    });

    expect(
      getIncomingAccountDeadlineViolation(
        account.state,
        makeIncomingAccountFrame(
          account,
          {
            type: 'htlc_resolve',
            data: { lockId: 'lock-1', outcome: 'error', reason: 'timeout' },
          },
          true,
          100_000,
          11,
        ),
        true,
        { entityTimestamp: 100_000, finalizedJHeight: 5 },
      ),
    ).toMatchObject({
      disposition: 'reject',
      reason: expect.stringContaining('HTLC_PAYER_CANCEL_BEFORE_LOCAL_EXPIRY'),
      evidenceSecrets: [],
    });

    expect(
      getIncomingAccountDeadlineViolation(
        account.state,
        makeIncomingAccountFrame(
          account,
          {
            type: 'htlc_resolve',
            data: { lockId: 'lock-1', outcome: 'error', reason: 'timeout' },
          },
          true,
          100_000,
          5,
        ),
        true,
        { entityTimestamp: 120_000, finalizedJHeight: 11 },
      ),
    ).toMatchObject({
      disposition: 'reject',
      reason: expect.stringContaining('HTLC_TIMEOUT_FRAME_CLOCK_NOT_EXPIRED'),
      evidenceSecrets: [],
    });

    expect(
      getIncomingAccountDeadlineViolation(
        account.state,
        makeIncomingAccountFrame(
          account,
          {
            type: 'htlc_resolve',
            data: { lockId: 'lock-1', outcome: 'error', reason: 'timeout' },
          },
          true,
          120_000,
          5,
        ),
        true,
        { entityTimestamp: 120_000, finalizedJHeight: 5 },
      ),
    ).toBeUndefined();
  });

  test('incoming HTLC mutation uses the same Entity enforcement clock as preflight', async () => {
    const installLock = (secret: string): AccountReplica => {
      const account = makeProposalAccount([], 'alice', 'hub');
      const delta = createDefaultDelta(1);
      delta.leftHold = 100n;
      account.state.deltas = account.state.deltas.updated(1, delta);
      account.state.locks = account.state.locks.updated('clock-bound-lock', {
        lockId: 'clock-bound-lock',
        hashlock: hashHtlcSecret(secret),
        timelock: 120_000n,
        revealBeforeHeight: 10,
        amount: 100n,
        tokenId: 1,
        senderIsLeft: true,
        createdHeight: 0,
        createdTimestamp: 0,
      });
      return account;
    };

    const timeoutAccount = installLock(`0x${'43'.repeat(32)}`);
    const timeout = await applyAccountTxToMutableReplica(
      timeoutAccount,
      { type: 'htlc_resolve', data: { lockId: 'clock-bound-lock', outcome: 'error', reason: 'timeout' } },
      true,
      100_000,
      5,
      true,
      undefined,
      undefined,
      undefined,
      { timestamp: 120_000, jHeight: 5 },
    );
    expect(timeout.ok).toBe(true);
    expect(timeoutAccount.state.locks.has('clock-bound-lock')).toBe(false);

    const secret = `0x${'44'.repeat(32)}`;
    const secretAccount = installLock(secret);
    const reveal = await applyAccountTxToMutableReplica(
      secretAccount,
      { type: 'htlc_resolve', data: { lockId: 'clock-bound-lock', outcome: 'secret', secret } },
      false,
      120_000,
      5,
      true,
      undefined,
      undefined,
      undefined,
      { timestamp: 119_999, jHeight: 5 },
    );
    expect(reveal.ok).toBe(true);
    expect(secretAccount.state.locks.has('clock-bound-lock')).toBe(false);
  });

  test('receiver-local preflight follows HTLC transitions before checking reused ids', () => {
    const account = makeProposalAccount([], 'alice', 'hub');
    const secret = `0x${'42'.repeat(32)}`;
    account.state.locks = account.state.locks.updated('reused-lock', {
      lockId: 'reused-lock',
      hashlock: hashHtlcSecret(secret),
      timelock: 300_000n,
      revealBeforeHeight: 100,
      amount: 100n,
      tokenId: 1,
      senderIsLeft: true,
      createdHeight: 0,
      createdTimestamp: 0,
    });
    const frame = makeIncomingAccountFrame(
      account,
      {
        type: 'htlc_resolve',
        data: { lockId: 'reused-lock', outcome: 'secret', secret },
      },
      false,
    );
    frame.accountTxs.push({
      type: 'htlc_lock',
      data: {
        lockId: 'reused-lock',
        hashlock: `0x${'43'.repeat(32)}`,
        timelock: 120_000n,
        revealBeforeHeight: 51,
        amount: 100n,
        tokenId: 1,
      },
    });

    expect(
      getIncomingAccountDeadlineViolation(account.state, frame, frame.byLeft, { entityTimestamp: 100_000, finalizedJHeight: 50 })?.reason,
    ).toContain('HTLC_LOCK_ENFORCEMENT_WINDOW_TOO_SHORT');
  });

  test('failed account tx mutations do not leak into later valid txs in the same proposal', async () => {
    const env = createEmptyEnv('account-tx-atomicity');
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    env.state.timestamp = 1_000;
    const { signerId, entityId: left } = registerLazySigner('account-tx-atomicity', '1');
    attachSigningReplica(env, left, signerId);
    const right = `0x${'ff'.repeat(32)}`;
    const account = makeProposalAccount(
      [
        {
          type: 'direct_payment',
          data: {
            tokenId: 1,
            amount: 100n,
            fromEntityId: right,
            toEntityId: left,
            route: [''],
          },
        },
        {
          type: 'set_credit_limit',
          data: {
            tokenId: 1,
            amount: 500n,
          },
        },
      ],
      left,
      right,
    );
    account.state.deltas = account.state.deltas.updated(1, {
      tokenId: 1,
      collateral: 0n,
      ondelta: 0n,
      offdelta: 0n,
      leftCreditLimit: 0n,
      rightCreditLimit: 1_000n,
      leftAllowance: 0n,
      rightAllowance: 0n,
      leftHold: 0n,
      rightHold: 0n,
    });

    // The frame commits `accountStateRoot`, not delta rows, so the leak check
    // rebuilds the exact state the surviving tx alone produces from the same
    // base and binds it to the committed root.
    const expected = forkAccountReplicaShell(account);
    expected.mempool = [];
    const result = await proposeAccountFrame(createAccountConsensusContext(env), account, env.state.timestamp);

    expect(isProposedAccountFrame(result)).toBe(true);
    const frame = result.accountInput!.proposal.frame;
    expect(frame.accountTxs.map(tx => tx.type)).toEqual(['set_credit_limit']);
    const applied = await applyAccountTxToMutableReplica(
      expected,
      { type: 'set_credit_limit', data: { tokenId: 1, amount: 500n } },
      accountProposerIsLeft(account),
      frame.timestamp,
      frame.jHeight,
    );
    expect(applied.ok).toBe(true);
    expect(computeAccountStateRoot(expected.state)).toBe(frame.accountStateRoot);
    const frameDelta = expected.state.deltas.get(1);
    expect(frameDelta?.offdelta).toBe(0n);
    expect(frameDelta?.rightCreditLimit).toBe(500n);
  });

  test('proposer and receiver use the exact Entity frame timestamp for pull state', async () => {
    const env = createEmptyEnv('account-frame-timestamp-parity');
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    env.state.timestamp = 1_000;
    const depositoryAddress = hex20('dd');
    const { signerId, entityId: left } = registerLazySigner('account-frame-timestamp-parity', '1');
    attachSigningReplica(env, left, signerId);
    const right = `0x${'ff'.repeat(32)}`;
    const route = withCanonicalCrossJurisdictionRouteHash({
      orderId: 'timestamp-parity-order',
      makerEntityId: left,
      sourceDisputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
      targetDisputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
      hubEntityId: right,
      source: {
        jurisdiction: `stack:31337:${depositoryAddress}`,
        entityId: left,
        counterpartyEntityId: right,
        tokenId: 1,
        amount: 100n,
      },
      target: {
        jurisdiction: `stack:31338:0x${'ee'.repeat(20)}`,
        entityId: `0x${'11'.repeat(32)}`,
        counterpartyEntityId: `0x${'22'.repeat(32)}`,
        tokenId: 2,
        amount: 100n,
      },
      sourcePull: {
        pullId: 'timestamp-parity-pull', deadline: 60,
        tokenId: 1,
        amount: 100n,
        signedAmount: -100n,
        fullHash: `0x${'a1'.repeat(32)}`,
        partialRoot: `0x${'b2'.repeat(32)}`,
      },
      targetPull: {
        pullId: 'timestamp-parity-target-pull', deadline: 293,
        tokenId: 2,
        amount: 100n,
        signedAmount: 100n,
        fullHash: `0x${'a1'.repeat(32)}`,
        partialRoot: `0x${'b2'.repeat(32)}`,
      },
      status: 'resting',
      createdAt: 1,
      updatedAt: 1,
      expiresAt: 60_000,
    });
    if (!route.sourcePull || !route.targetPull) throw new Error('TIMESTAMP_PARITY_PULLS_MISSING');
    route.sourcePull.pullId = deriveCrossJurisdictionPullId(route, 'source');
    route.targetPull.pullId = deriveCrossJurisdictionPullId(route, 'target');
    const pullLock: AccountTx = {
      type: 'cross_pull_lock',
      data: {
        pullId: route.sourcePull.pullId,
        deadline: 60,
        tokenId: 1,
        amount: -100n,
        fullHash: `0x${'a1'.repeat(32)}`,
        partialRoot: `0x${'b2'.repeat(32)}`,
        crossJurisdiction: buildCrossJurisdictionPullBinding(route, 'source'),
        crossJurisdictionRoute: route,
      },
    };
    const proposer = makeProposalAccount([pullLock], left, right);
    proposer.currentHeight = 4;
    proposer.currentFrame.height = 4;
    proposer.currentFrame.timestamp = env.state.timestamp;
    proposer.currentFrame.stateHash = `0x${'cc'.repeat(32)}`;
    const delta = createDefaultDelta(1);
    delta.leftCreditLimit = 1_000n;
    proposer.state.deltas = proposer.state.deltas.updated(1, delta);
    const receiver = forkAccountReplicaShell(proposer);
    receiver.proofHeader = { fromEntity: right, toEntity: left, nextProofNonce: 0 };

    const proposed = await proposeAccountFrame(createAccountConsensusContext(env), proposer, env.state.timestamp);
    if (!isProposedAccountFrame(proposed)) throw new Error(proposeAccountFrameMessage(proposed) || 'proposal failed');
    const frame = proposed.accountInput!.proposal.frame;
    expect(frame.timestamp).toBe(env.state.timestamp);

    const replayed = await applyAccountTxToMutableReplica(
      receiver,
      pullLock,
      accountProposerIsLeft(proposer),
      frame.timestamp,
      frame.jHeight,
      true,
      createAccountConsensusContext(env),
    );
    expect(replayed.ok).toBe(true);
    expect(computeAccountStateRoot(receiver.state)).toBe(frame.accountStateRoot);
  });

  test('nested Account proposal accepts a future committed Entity timestamp across validator ticks', async () => {
    const seed = 'account-frame-entity-timestamp-authority';
    const proposerEnv = createEmptyEnv(seed);
    const validatorEnv = createEmptyEnv(seed);
    proposerEnv.state.timestamp = 1_000;
    validatorEnv.state.timestamp = 1_100;
    const left = registerLazySigner(seed, '1');
    const right = registerLazySigner(seed, '2');
    attachSigningReplica(proposerEnv, left.entityId, left.signerId);
    attachSigningReplica(validatorEnv, left.entityId, left.signerId);
    const base = makeProposalAccount(
      [{ type: 'set_credit_limit', data: { tokenId: 1, amount: 100n } }],
      left.entityId,
      right.entityId,
    );
    base.state.deltas = base.state.deltas.updated(1, createDefaultDelta(1));
    const committedEntityTimestamp = 1_777;

    const proposer = await proposeAccountFrame(createAccountConsensusContext(proposerEnv), forkAccountReplicaShell(base), committedEntityTimestamp);
    const validator = await proposeAccountFrame(createAccountConsensusContext(validatorEnv), forkAccountReplicaShell(base), committedEntityTimestamp);

    expect(isProposedAccountFrame(proposer)).toBe(true);
    expect(isProposedAccountFrame(validator)).toBe(true);
    expect(proposer.accountInput?.proposal.frame.timestamp).toBe(committedEntityTimestamp);
    expect(validator.accountInput?.proposal.frame).toEqual(proposer.accountInput?.proposal.frame);
  });

  test('profile update preserves the committed Entity timestamp across validator ticks', async () => {
    const entityId = `0x${'a7'.repeat(32)}`;
    const proposerState = makeEntityState(entityId);
    const validatorState = makeEntityState(entityId);
    proposerState.timestamp = 777;
    validatorState.timestamp = 777;
    const proposerEnv = createEmptyEnv('profile-timestamp-proposer');
    const validatorEnv = createEmptyEnv('profile-timestamp-validator');
    provisionEntityState(proposerEnv, proposerState);
    provisionEntityState(validatorEnv, validatorState);
    proposerEnv.state.timestamp = 1_000;
    validatorEnv.state.timestamp = 1_100;
    const tx = {
      type: 'profile-update',
      data: { profile: { entityId, name: 'Committed timestamp' } },
    } as const;

    const proposer = await applyEntityTx(proposerEnv, proposerState, tx);
    const validator = await applyEntityTx(validatorEnv, validatorState, tx);

    expect(proposer.newState.timestamp).toBe(777);
    expect(validator.newState).toEqual(proposer.newState);
  });

  test('r2c quote expiry uses the committed Entity timestamp across validator ticks', async () => {
    const entityId = `0x${'a8'.repeat(32)}`;
    const counterpartyId = `0x${'a9'.repeat(32)}`;
    const quoteId = 1_000;
    const makeState = (env: RuntimeReplica): EntityState => {
      const state = provisionEntityState(env, makeEntityState(entityId));
      state.timestamp = quoteId + QUOTE_EXPIRY_MS;
      state.reserves.set(1, 100n);
      const account = makeProposalAccount([], entityId, counterpartyId);
      account.shadow.rebalance.activeQuote = {
        quoteId,
        tokenId: 1,
        amount: 10n,
        feeTokenId: 1,
        feeAmount: 1n,
        accepted: true,
      };
      state.accounts.set(counterpartyId, account);
      return state;
    };
    const proposerEnv = createEmptyEnv('r2c-timestamp-proposer');
    const validatorEnv = createEmptyEnv('r2c-timestamp-validator');
    proposerEnv.state.timestamp = quoteId + QUOTE_EXPIRY_MS;
    validatorEnv.state.timestamp = proposerEnv.state.timestamp + 1;
    const tx = {
      type: 'r2c',
      data: {
        counterpartyId,
        tokenId: 1,
        amount: 10n,
        rebalanceQuoteId: quoteId,
        rebalanceFeeTokenId: 1,
        rebalanceFeeAmount: 1n,
      },
    } as const;

    const proposer = await applyEntityTx(proposerEnv, makeState(proposerEnv), tx);
    const validator = await applyEntityTx(validatorEnv, makeState(validatorEnv), tx);

    expect(validator.newState).toEqual(proposer.newState);
    expect(readEntityFrameEventMessages(validator.newState).some(message => message.includes('quote expired'))).toBe(false);
  });

  test('openAccount rejects an unmaterialized watch seed and replays the signed seed identically', async () => {
    const seed = 'open-account-watch-seed-materialization';
    const proposerEnv = createEmptyEnv(seed);
    const validatorEnv = createEmptyEnv('different-validator-runtime-seed');
    proposerEnv.state.timestamp = 1_000;
    validatorEnv.state.timestamp = 1_100;
    const author = registerLazySigner(seed, '1');
    const targetEntityId = `0x${'b7'.repeat(32)}`;
    const state = provisionEntityState(proposerEnv, makeEntityState(author.entityId));
    state.timestamp = 777;
    state.config = makeSingleSignerConfigFor(author.signerId);
    attachSigningReplica(proposerEnv, author.entityId, author.signerId);
    const installTarget = (env: RuntimeReplica): void => {
      const target = provisionEntityState(env, makeEntityState(targetEntityId));
      target.config = state.config;
      env.state.eReplicas.set(`${targetEntityId}:target-signer`, {
        entityId: targetEntityId,
        signerId: 'target-signer',
        entityEncPubKey: '',
        mempool: [],
        isProposer: true,
        state: target,
      });
    };
    installTarget(proposerEnv);
    installTarget(validatorEnv);
    const rawTx = {
      type: 'openAccount',
      data: {
        targetEntityId,
        disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
      },
    } as const;

    await expect(applyEntityTx(proposerEnv, state, rawTx)).rejects.toThrow(
      'OPEN_ACCOUNT_WATCH_SEED_REQUIRED',
    );
    expect(state.accounts.size).toBe(0);

    const [commandTx] = prepareLocallyAuthoredEntityTxs(proposerEnv, state, author.signerId, [rawTx]);
    if (commandTx?.type !== 'entityCommand') throw new Error('TEST_OPEN_ACCOUNT_COMMAND_MISSING');
    const proposalTx = commandTx.data.txs[0];
    if (proposalTx?.type !== 'propose' || proposalTx.data.action.type !== 'entity_transaction') {
      throw new Error('TEST_OPEN_ACCOUNT_PROPOSAL_MISSING');
    }
    const materializedTx = proposalTx.data.action.data.txs[0];
    if (materializedTx?.type !== 'openAccount') throw new Error('TEST_OPEN_ACCOUNT_TX_MISSING');
    expect(materializedTx.data.watchSeed).toMatch(/^0x[0-9a-f]{64}$/);

    const proposer = await applyEntityTx(
      proposerEnv,
      provisionEntityState(proposerEnv, makeEntityState(author.entityId)),
      materializedTx,
    );
    const validatorState = provisionEntityState(validatorEnv, makeEntityState(author.entityId));
    validatorState.config = state.config;
    const validator = await applyEntityTx(validatorEnv, validatorState, materializedTx);
    expect(validator.newState.accounts.get(targetEntityId)?.state.watchSeed).toBe(
      proposer.newState.accounts.get(targetEntityId)?.state.watchSeed,
    );
  });

  test('proposeAccountFrame throws instead of dropping invalid cross-j pull close', async () => {
    const env = createEmptyEnv('cross-pull-close-propose-failfast');
    env.state.timestamp = 10_000;
    env.quietRuntimeLogs = true;
    const left = `0x${'11'.repeat(32)}`;
    const right = `0x${'22'.repeat(32)}`;
    const account = makeProposalAccount(
      [
        {
          type: 'cross_pull_close',
          data: {
            pullId: 'target-pull',
            binary: '0x1234',
            proof: {
              orderId: 'cross-pull-propose-failfast',
              routeHash: `0x${'cc'.repeat(32)}`,
              sourcePullId: 'source-pull',
              targetPullId: 'target-pull',
              fillRatio: 1,
              cumulativeSourceAmount: 1n,
              cumulativeTargetAmount: 1n,
              binaryHash: `0x${'dd'.repeat(32)}`,
              closeMode: 'partial_cancel_remainder',
            },
          },
        },
      ],
      left,
      right,
    );
    account.state.pulls = PersistentAccountStateMap.fromEntries('pulls', [
      [
        'target-pull',
        {
          pullId: 'target-pull',
          tokenId: 1,
          amount: 1_000n,
          claimedRatio: 0,
          deadline: 120,
          claimedAmount: 0n,
          fullHash: `0x${'aa'.repeat(32)}`,
          partialRoot: `0x${'bb'.repeat(32)}`,
          crossJurisdiction: {
            orderId: 'cross-pull-propose-failfast',
            routeHash: `0x${'cc'.repeat(32)}`,
            leg: 'target',
            status: 'clearing',
          },
          createdHeight: 0,
          createdTimestamp: 1,
        },
      ],
    ]);
    // A committed pull always has its token row; the dispute gas charge
    // (82e34b604) builds the proof body before any tx and requires it.
    account.state.deltas = PersistentAccountStateMap.fromEntries('deltas', [[1, createDefaultDelta(1)]]);

    // The close proof claims a cumulative target amount the chain-proportional
    // settlement at `fillRatio` would never pay. `proposeAccountFrame` must
    // fail the Entity candidate instead of silently dropping the tx.
    await expect(proposeAccountFrame(createAccountConsensusContext(env), account, env.state.timestamp)).rejects.toThrow(
      /CROSS_J_PULL_CLOSE_PROPOSAL_FAILED: pull=target-pull error=Cross-j close proof mismatch/,
    );
    expect(account.mempool).toHaveLength(1);
  });

  test('proposeAccountFrame throws instead of dropping invalid cross-j swap offer', async () => {
    const env = createEmptyEnv('cross-swap-offer-propose-failfast');
    env.state.timestamp = 10_000;
    env.quietRuntimeLogs = true;
    const left = `0x${'11'.repeat(32)}`;
    const right = `0x${'22'.repeat(32)}`;
    const amount = SWAP_LOT_SCALE;
    const route = withCanonicalCrossJurisdictionRouteHash({
      orderId: 'cross-swap-offer-propose-failfast',
      makerEntityId: left,
      sourceDisputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
      targetDisputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
      hubEntityId: right,
      source: {
        jurisdiction: `stack:1:0x${'c1'.repeat(20)}`,
        entityId: left,
        counterpartyEntityId: right,
        tokenId: 1,
        amount,
      },
      target: {
        jurisdiction: `stack:2:0x${'c2'.repeat(20)}`,
        entityId: right,
        counterpartyEntityId: left,
        tokenId: 2,
        amount,
      },
      sourcePull: {
        pullId: 'missing-source-pull', deadline: 60,
        tokenId: 1,
        amount: -amount,
        signedAmount: -amount,
        fullHash: `0x${'aa'.repeat(32)}`,
        partialRoot: `0x${'bb'.repeat(32)}`,
      },
      targetPull: {
        pullId: 'target-pull', deadline: 293,
        tokenId: 2,
        amount,
        signedAmount: amount,
        fullHash: `0x${'dd'.repeat(32)}`,
        partialRoot: `0x${'ee'.repeat(32)}`,
      },
      priceTicks: ORDERBOOK_PRICE_SCALE,
      status: 'resting',
      createdAt: 1,
      updatedAt: 1,
      expiresAt: 60_000,
    } as CrossJurisdictionSwapRoute);
    const account = makeProposalAccount(
      [
        {
          type: 'swap_offer',
          data: {
            offerId: route.orderId,
            giveTokenId: 1,
            ...getStaticSwapTokenDimensions(1, 2),
            giveAmount: amount,
            wantTokenId: 2,
            wantAmount: amount,
            crossJurisdiction: route,
          },
        },
      ],
      left,
      right,
    );

    await expect(proposeAccountFrame(createAccountConsensusContext(env), account, env.state.timestamp)).rejects.toThrow(
      /CROSS_J_SWAP_OFFER_PROPOSAL_FAILED/,
    );
    expect(account.mempool).toHaveLength(1);
  });

  test('proposeAccountFrame keeps valid swap_resolve txs when optimistic batch validation falls back', async () => {
    const env = createEmptyEnv('swap-resolve-batch-regression');
    env.state.timestamp = 10_000;
    env.quietRuntimeLogs = true;

    const makerIdentity = registerLazySigner('swap-resolve-batch-regression', 'maker');
    const hubIdentity = registerLazySigner('swap-resolve-batch-regression', 'hub');
    const maker = makerIdentity.entityId;
    const hub = hubIdentity.entityId;
    const makerIsLeft = isLeftEntity(maker, hub);
    const [leftEntity, rightEntity] = makerIsLeft ? [maker, hub] : [hub, maker];
    const giveAmount = SWAP_LOT_SCALE;
    const wantAmount = 3_000n * SWAP_LOT_SCALE;
    const validTx: Extract<AccountTx, { type: 'swap_resolve' }> = {
      type: 'swap_resolve',
      data: {
        offerId: 'valid-batch-fill',
        fillRatio: 65_535,
        fillNumerator: 1n,
        fillDenominator: 1n,
        cancelRemainder: true,
        executionGiveAmount: giveAmount,
        executionWantAmount: wantAmount,
      },
    };
    // What forces the per-tx revalidation must be an optimistic-batch tx type whose rejection
    // is an ordinary `remove`. A rejected `swap_resolve` is deliberately NOT
    // that: it is matcher-emitted, so `throwCriticalProposalFailure` halts the
    // Entity candidate instead of silently dropping an already-matched fill.
    const invalidTx: Extract<AccountTx, { type: 'direct_payment' }> = {
      type: 'direct_payment',
      data: {
        tokenId: 1,
        amount: 1n,
        fromEntityId: rightEntity,
        toEntityId: leftEntity,
        route: [''],
      },
    };
    const account = makeProposalAccount([validTx, invalidTx], leftEntity, rightEntity);
    account.proofHeader = { fromEntity: hub, toEntity: maker, nextProofNonce: 0 };
    attachSigningReplica(env, hub, hubIdentity.signerId);

    const giveDelta = createDefaultDelta(2);
    giveDelta.leftCreditLimit = 10n ** 30n;
    giveDelta.rightCreditLimit = 10n ** 30n;
    if (makerIsLeft) giveDelta.leftHold = giveAmount;
    else giveDelta.rightHold = giveAmount;
    account.state.deltas = account.state.deltas.updated(2, giveDelta);

    const wantDelta = createDefaultDelta(1);
    wantDelta.leftCreditLimit = 10n ** 30n;
    wantDelta.rightCreditLimit = 10n ** 30n;
    account.state.deltas = account.state.deltas.updated(1, wantDelta);

    const liveOffer = {
      offerId: 'valid-batch-fill',
      giveTokenId: 2,
      ...getStaticSwapTokenDimensions(2, 1),
      giveAmount,
      wantTokenId: 1,
      wantAmount,
      maxFee: 0n,
      minNetReceive: wantAmount,
      priceTicks: 3_000n * ORDERBOOK_PRICE_SCALE,
      timeInForce: 0,
      makerIsLeft,
      createdHeight: 0,
      quantizedGive: giveAmount,
      quantizedWant: wantAmount,
    };
    account.state.swapOffers = account.state.swapOffers.updated(liveOffer.offerId, liveOffer);

    const result = await proposeAccountFrame(createAccountConsensusContext(env), account, env.state.timestamp);

    expect(isProposedAccountFrame(result)).toBe(true);
    expect(result.accountInput?.proposal.frame.accountTxs).toEqual([validTx]);
    expect(account.pendingFrame?.accountTxs).toEqual([validTx]);
    expect(account.mempool).toEqual([]);
  });

  test('same-chain offers match and queue both resolves in one hub Entity frame', async () => {
    const seed = 'same-chain-single-hub-frame';
    const env = createEmptyEnv(seed);
    env.state.timestamp = 10_000;
    env.quietRuntimeLogs = true;
    const hub = registerLazySigner(seed, 'hub');
    const maker = registerLazySigner(seed, 'maker');
    const taker = registerLazySigner(seed, 'taker');
    for (const identity of [hub, maker, taker]) {
      attachSigningReplica(env, identity.entityId, identity.signerId);
    }

    const fundedAccount = (proposerId: string, counterpartyId: string): AccountState => {
      const leftEntity = isLeftEntity(proposerId, counterpartyId) ? proposerId : counterpartyId;
      const rightEntity = leftEntity === proposerId ? counterpartyId : proposerId;
      const account = makeProposalAccount([], leftEntity, rightEntity);
      account.proofHeader = { fromEntity: proposerId, toEntity: counterpartyId, nextProofNonce: 0 };
      for (const tokenId of [1, 2]) {
        account.state.deltas = account.state.deltas.updated(tokenId, {
          ...createDefaultDelta(tokenId),
          leftCreditLimit: 10n ** 24n,
          rightCreditLimit: 10n ** 24n,
        });
      }
      return account;
    };

    const proposalFor = async (
      identity: typeof maker,
      tx: Extract<AccountTx, { type: 'swap_offer' }>,
    ): Promise<{ input: AccountInput; hubAccount: AccountState }> => {
      const proposerAccount = fundedAccount(identity.entityId, hub.entityId);
      proposerAccount.mempool.push(tx);
      const proposed = await proposeAccountFrame(createAccountConsensusContext(env), proposerAccount, env.state.timestamp, 0);
      if (!isProposedAccountFrame(proposed)) {
        throw new Error(`SAME_CHAIN_PROPOSAL_FAILED:${proposeAccountFrameMessage(proposed) || 'missing input'}`);
      }
      return {
        input: await attachAccountDraftHankosAsEntity(env, identity.entityId, identity.signerId, proposed),
        hubAccount: fundedAccount(hub.entityId, identity.entityId),
      };
    };

    const baseAmount = SWAP_LOT_SCALE;
    const quoteAmount = 1_000_000n;
    const makerOffer = await proposalFor(maker, {
      type: 'swap_offer',
      data: {
        offerId: 'same-frame-maker',
        giveTokenId: 2,
        ...getStaticSwapTokenDimensions(2, 1),
        giveAmount: baseAmount,
        wantTokenId: 1,
        wantAmount: quoteAmount,
        maxFee: 0n,
        minNetReceive: quoteAmount,
      },
    });
    const takerOffer = await proposalFor(taker, {
      type: 'swap_offer',
      data: {
        offerId: 'same-frame-taker',
        giveTokenId: 1,
        ...getStaticSwapTokenDimensions(1, 2),
        giveAmount: quoteAmount,
        wantTokenId: 2,
        wantAmount: baseAmount,
        maxFee: 0n,
        minNetReceive: baseAmount,
      },
    });

    const hubState = provisionEntityState(env, makeEntityState(hub.entityId));
    hubState.config = makeSingleSignerConfigFor(hub.signerId);
    hubState.profile.isHub = true;
    hubState.accounts.set(maker.entityId, makerOffer.hubAccount);
    hubState.accounts.set(taker.entityId, takerOffer.hubAccount);
    hubState.orderbookExt = {
      books: new Map(),
      orderPairs: new Map(),
      pairDimensions: new Map(),
      referrals: new Map(),
      hubProfile: {
        entityId: hub.entityId,
        name: 'Single-frame Hub',
        minTradeSize: 0n,
        spreadDistribution: {
          makerBps: 0,
          takerBps: 10_000,
          hubBps: 0,
          makerReferrerBps: 0,
          takerReferrerBps: 0,
        },
        referenceTokenId: 1,
        supportedPairs: ['1/2'],
      },
    };

    const frameTxs: EntityTx[] = [
      { type: 'accountInput', data: makerOffer.input },
      { type: 'accountInput', data: takerOffer.input },
    ];
    const entityContext = await materializeEntityInfraContext(
      env,
      env.state.eReplicas.get(`${hub.entityId}:${hub.signerId}`)!,
      frameTxs,
      { usePersistedReplayContext: true },
    );
    const result = await applyEntityFrame(env, hubState, entityContext, frameTxs, env.state.timestamp);

    for (const accountId of [maker.entityId, taker.entityId]) {
      const pending = result.newState.accounts.get(accountId)?.pendingFrame;
      expect(pending?.accountTxs.some(tx => tx.type === 'swap_resolve')).toBe(true);
    }
    expect(
      result.outputs.filter(output =>
        output.entityTxs?.some(
          tx =>
            tx.type === 'accountInput' &&
            'proposal' in tx.data &&
            tx.data.proposal.frame.accountTxs.some(accountTx => accountTx.type === 'swap_resolve'),
        ),
      ),
    ).toHaveLength(2);
  });

  test('entity frame commits mark the entity core doc dirty for storage replay', async () => {
    const seed = 'entity-frame-storage-mark seed alpha beta gamma';
    const env = createEmptyEnv(seed);
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    env.state.timestamp = 10_000;
    const { signerId, entityId } = registerLazySigner(seed, '1');
    const replica = {
      entityId,
      signerId,
      entityEncPubKey: '',
      mempool: [],
      isProposer: true,
      state: provisionEntityState(env, makeEntityState(entityId)),
    } as EntityReplica;
    replica.state.config = makeSingleSignerConfigFor(signerId);

    const result = await applyEntityInput(env, replica, {
      entityId,
      signerId,
      entityTxs: [
        {
          type: 'profile-update',
          data: {
            profile: {
              entityId,
              name: 'Storage Marked',
            },
          },
        } as any,
      ],
    });
    expect(env.infrastructure?.currentStorageOverlayMarks ?? new Map()).toEqual(new Map());
    expect(
      result.storageChanges.some(record => record.family === 'entity' && record.entityId === entityId),
    ).toBe(true);
  });

  test('entity reducers return exact storage changes and invalidate account Merkle cache only after success', async () => {
    const entityId = `0x${'a1'.repeat(32)}`;
    const counterpartyId = `0x${'b2'.repeat(32)}`;
    const env = createEmptyEnv('storage changes reducer seed alpha beta gamma');
    const state = provisionEntityState(env, makeEntityState(entityId));
    state.accounts.set(counterpartyId, makeProposalAccount([], entityId, counterpartyId));
    env.state.eReplicas.set(`${entityId}:test`, {
      entityId,
      signerId: 'test',
      entityEncPubKey: '',
      mempool: [],
      isProposer: true,
      state,
    });

    const reduced = await applyEntityTx(env, state, {
      type: 'profile-update',
      data: { profile: { entityId, name: 'Storage changes' } },
    });
    expect(env.infrastructure?.currentStorageOverlayMarks ?? new Map()).toEqual(new Map());
    expect(reduced.storageChanges).toEqual([{ family: 'entity', entityId }]);
    applyStorageChanges(env, reduced.newState, reduced.storageChanges);
    expect(Array.from(env.infrastructure?.currentStorageOverlayMarks?.values() ?? []))
      .toEqual([{ family: 'entity', entityId }]);

    // An unknown tx type cannot pass wire validation; at the reducer it is a
    // local bug that throws and leaves the overlay marks untouched.
    await expect(
      applyEntityTx(env, reduced.newState, { type: '__unknown__' } as unknown as EntityTx),
    ).rejects.toThrow();
    expect(Array.from(env.infrastructure?.currentStorageOverlayMarks?.values() ?? []))
      .toEqual([{ family: 'entity', entityId }]);

    // Claim a writable Account shell first: `getForWrite` drops the cached
    // projection, so the root below is computed over the exact shell the
    // in-place envelope mutation then edits.
    const writableAccount = state.accounts.getForWrite(counterpartyId)!;
    const cachedRoot = computeCanonicalEntityConsensusStateHash(state);
    writableAccount.currentHeight += 1;
    expect(computeCanonicalEntityConsensusStateHash(state)).toBe(cachedRoot);
    applyStorageChanges(env, state, [{ family: 'account', entityId, counterpartyId }]);
    const invalidatedRoot = computeCanonicalEntityConsensusStateHash(state);
    expect(invalidatedRoot).not.toBe(cachedRoot);
    expect(invalidatedRoot).toBe(computeCanonicalEntityConsensusStateHashCold(state));
    expect(Array.from(env.infrastructure?.currentStorageOverlayMarks?.values() ?? [])).toContainEqual({
      family: 'account',
      entityId,
      counterpartyId,
    });
  });

  test('crontab-only canonical mutations stay local until Entity frame commit', async () => {
    const seed = 'crontab-storage-mark seed alpha beta gamma';
    const env = createEmptyEnv(seed);
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    const { signerId, entityId } = registerLazySigner(seed, '1');
    const state = provisionEntityState(env, makeEntityState(entityId));
    state.config = makeSingleSignerConfigFor(signerId);
    state.timestamp = 50_000;
    state.crontabState = initCrontab();
    state.crontabState.tasks.clear();
    scheduleHook(state.crontabState, {
      id: 'test-settlement-window',
      triggerAt: 49_000,
      type: 'settlement_window',
      data: {},
    });
    const replica = {
      entityId,
      signerId,
      entityEncPubKey: '',
      mempool: [],
      isProposer: true,
      state,
    } as EntityReplica;

    await executeCrontab(env, replica, state.crontabState, {
      manualBroadcastInInput: false,
      accountChanges: new Set(),
    });

    const marks = env.infrastructure?.currentStorageOverlayMarks ?? new Map();
    expect(state.crontabState.hooks.has('test-settlement-window')).toBe(false);
    expect(marks).toEqual(new Map());
  });

  test('single-signer j_broadcast attaches consensus hanko to J batch output', async () => {
    const seed = 'single-signer-j-broadcast-hanko seed alpha beta gamma';
    const env = createEmptyEnv(seed);
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    env.state.timestamp = 30_000;
    const { signerId, entityId } = registerLazySigner(seed, '1');
    const jurisdiction = {
      name: 'Testnet',
      address: 'http://localhost:8545',
      depositoryAddress: hex20('1'),
      entityProviderAddress: hex20('2'),
      chainId: 31337,
    };
    env.activeJurisdiction = 'Testnet';
    env.state.jReplicas.set('Testnet', {
      name: 'Testnet',
      blockNumber: 0n,
      stateRoot: new Uint8Array(32),
      mempool: [],
      blockDelayMs: 0,
      lastBlockTimestamp: 0,
      position: { x: 0, y: 0, z: 0 },
      contracts: { depository: jurisdiction.depositoryAddress, entityProvider: jurisdiction.entityProviderAddress },
      contracts: {
        account: hex20('3'),
        depository: jurisdiction.depositoryAddress,
        entityProvider: jurisdiction.entityProviderAddress,
        deltaTransformer: hex20('4'),
      },
      rpcs: [jurisdiction.address],
      chainId: jurisdiction.chainId,
    });
    const state = provisionEntityState(env, makeEntityState(entityId));
    state.config = {
      ...makeSingleSignerConfigFor(signerId),
      jurisdiction,
    };
    const batch = createEmptyBatch();
    batch.reserveToReserve.push({
      receivingEntity: `0x${'ef'.repeat(32)}`,
      tokenId: 1,
      amount: 10n,
    });
    batch.disputeStarts.push({
      counterentity: `0x${'ab'.repeat(32)}`,
      nonce: 1,
      proofbodyHash: `0x${'cd'.repeat(32)}`,
      initialProofbody: {
        watchSeed: `0x${'12'.repeat(32)}`,
        leftResponseSeconds: 10n,
        rightResponseSeconds: 10n,
        offdeltas: [],
        tokenIds: [],
        transformers: [],
      },
      watchSeed: `0x${'12'.repeat(32)}`,
      sig: '0x1234',
      starterInitialArguments: '0x',
      starterCounterArguments: '0x',
        starterCounterProofCommitment: '0x0000000000000000000000000000000000000000000000000000000000000000',
    });
    const finalizationCounterparties = Array.from(
      { length: 8 },
      (_, index) => `0x${(index + 16).toString(16).padStart(2, '0').repeat(32)}`,
    );
    for (const [index, counterentity] of finalizationCounterparties.entries()) {
      batch.disputeFinalizations.push({
        counterentity,
        initialNonce: index + 1,
        finalNonce: index + 2,
        initialProofbodyHash: `0x${(index + 32).toString(16).padStart(2, '0').repeat(32)}`,
        finalProofbody: {
          watchSeed: `0x${(index + 48).toString(16).padStart(2, '0').repeat(32)}`,
          leftResponseSeconds: 10n,
          rightResponseSeconds: 10n,
          offdeltas: [],
          tokenIds: [],
          transformers: [],
        },
        starterArguments: '0x',
        otherArguments: '0x',
        sig: '0x1234',
        startedByLeft: true,
        cooperative: false,
      });
    }
    batch.revealSecrets.push(
      { transformer: hex20('5'), secret: `0x${'55'.repeat(32)}` },
      { transformer: hex20('6'), secret: `0x${'66'.repeat(32)}` },
    );
    state.jBatchState = {
      batch,
      jurisdiction,
      lastBroadcast: 0,
      broadcastCount: 0,
      failedAttempts: 0,
      status: 'accumulating',
      entityNonce: 0,
    };
    const replica = {
      entityId,
      signerId,
      entityEncPubKey: '',
      mempool: [],
      isProposer: true,
      state,
    } as EntityReplica;

    const result = await applyEntityInput(env, replica, {
      entityId,
      signerId,
      entityTxs: [{ type: 'j_broadcast', data: {} }],
    });

    expect(result.jOutputs).toHaveLength(1);
    const jTx = result.jOutputs[0]?.jTxs[0];
    expect(jTx?.type).toBe('batch');
    if (jTx?.type === 'batch') {
      expect(jTx.data.batchHash).toMatch(/^0x[a-fA-F0-9]{64}$/);
      expect(jTx.data.encodedBatch).toMatch(/^0x/);
      expect(jTx.data.entityNonce).toBe(1);
      expect(jTx.data.batchGeneration).toBe(1);
      expect(jTx.data.hankoSignature).toMatch(/^0x/);
      expect(jTx.data.batch.disputeStarts).toHaveLength(1);
      expect(jTx.data.batch.disputeFinalizations.map(({ counterentity }) => counterentity))
        .toEqual(finalizationCounterparties.slice(0, 1));
      expect(jTx.data.batch.revealSecrets).toHaveLength(2);
      expect(jTx.data.batch.reserveToReserve).toEqual([]);
    }
    expect(result.workingReplica.state.jBatchState?.broadcastCount).toBe(1);
    expect(result.workingReplica.state.jBatchState?.sentBatch?.batch.disputeStarts).toHaveLength(1);
    expect(result.workingReplica.state.jBatchState?.sentBatch?.batch.disputeFinalizations)
      .toHaveLength(1);
    expect(result.workingReplica.state.jBatchState?.batch.reserveToReserve).toHaveLength(1);
    expect(result.workingReplica.state.jBatchState?.batch.disputeStarts).toEqual([]);
    expect(result.workingReplica.state.jBatchState?.batch.disputeFinalizations.map(
      ({ counterentity }) => counterentity,
    )).toEqual(finalizationCounterparties.slice(1));
    expect(result.workingReplica.state.jBatchState?.batch.revealSecrets).toEqual([]);
    expect(result.workingReplica.state.jBatchState?.autoBroadcastDraft).toBe(true);
  });
});
