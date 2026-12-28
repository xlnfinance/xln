import { describe, expect, test } from 'bun:test';
import { createAccountConsensusContext } from '../../../entity/account/account-consensus-context';
import { readEntityFrameEventMessages } from '../../../entity/frame-events';
import { proposeAccountFrame } from '../../../account/consensus/index';
import { computeAccountStateRoot, computeAccountStateRootCold } from '../../../account/commitment/state-root';
import { PersistentAccountStateMap } from '../../../account/state/persistent-state-map';
import { applyAccountTx } from '../../../account/tx/apply';
import { handleHtlcLock } from '../../../account/tx/handlers/htlc/lock';
import { createSettlementWorkspaceHash } from '../../../account/tx/handlers/settlement/transition';
import { LIMITS } from '../../../config/constants';
import { isLeftEntity } from '../../../entity/id';
import {
  applyEntityInput,
} from '../../../entity/consensus/index';
import { applyEntityFrameWithMaterializedTestInfraContext } from '../../helpers/entity-frame';
import { applyCommittedCrossJurisdictionAccountTxFollowup } from '../../../entity/tx/handlers/account-cross-j-followups';
import {
  handleDisputeFinalize,
} from '../../../entity/tx/handlers/dispute/index';
import { handleJRebroadcast } from '../../../entity/tx/handlers/j-batch/j-rebroadcast';
import { buildSettlementHankoDraft, processCommittedSettlementTransitionFollowup } from '../../../entity/tx/handlers/payments/settle';
import { applyJEventRange } from '../../helpers/j-history';
import {
  canonicalDisputeFinalizationEvidenceHash,
  getJEventJurisdictionRef,
} from '../../../jurisdiction/machine/event-observation';
import { createEmptyBatch, encodeJBatch } from '../../../jurisdiction/machine/batch';
import { createEmptyEnv } from '../../../runtime';
import { safeStringify } from '../../../protocol/serialization';
import type { ProofBodyStruct } from '../../../protocol/dispute/proof-body';
import { decodeInt512, encodeInt512 } from '../../../protocol/crypto/abi-money';
import { projectAccountDoc } from '../../../node/storage/read/projections';
import { createDefaultDelta } from '../../../account/state/delta';
import { createEntityFrameCandidateState } from '../../../entity/state-clone';
import {
  buildAccountProofBody,
  createDisputeProofHashWithNonce,
  hashProofBodyStruct,
} from '../../../protocol/dispute/proof-builder';
import { attachAccountDraftHankosAsEntity } from '../../../qa/account/draft';
import type { AccountState, AccountTx } from '../../../types/account';
import type { RuntimeReplica } from '../../../runtime/types';
import type { EntityReplica, EntityState } from '../../../entity/types';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import type { DisputeFinalizationEvidence, JurisdictionEvent } from '../../../types/jurisdiction-events';
import type { EntityTx } from '../../../types/entity-tx';
import { Wallet, ethers } from 'ethers';
import { buildBoardQuorumHanko } from '../../../hanko/batch';
import { hashHankoBoardClaim, resolveHankoBoardDelays } from '../../../hanko/claims';
import {
  applyCertifiedBoardRegistryEvent,
  cacheCertifiedBoardNodes,
  getCertifiedBoardNodeStore,
} from '../../../jurisdiction/machine/board-registry';
import {
  isProposedAccountFrame,
  proposeAccountFrameMessage,
} from '../../../account/consensus/result';
import { applyFinalizedAccountJEvents } from '../../helpers/jurisdiction/account-j-finality';
import {
  attachSigningReplica as attachAuditReplica,
  hex20,
  makeEmptyProofBody,
  makeProposalAccount,
  makeSealedEntityState as makeEntityState,
  makeSingleSignerConfigFor,
  prepareJEventInput,
  registerLazySigner,
} from './audit-fixture';

const attachSigningReplica = (env: RuntimeReplica, entityId: string, signerId: string): void =>
  attachAuditReplica(env, entityId, signerId, {
    state: makeEntityState(entityId),
    jReplica: { watcherConfirmationDepth: 0 },
  });

const makeDisputeFinalizedFixture = (seed: string, finalProofbody: ProofBodyStruct) => {
  const entityId = `0x${'12'.repeat(32)}`;
  const counterpartyId = `0x${'34'.repeat(32)}`;
  const state = makeEntityState(entityId);
  const account = makeProposalAccount([], entityId, counterpartyId);
  account.state.watchSeed = finalProofbody.watchSeed;
  account.state.disputeConfig = {
    leftResponseSeconds: Number(finalProofbody.leftResponseSeconds),
    rightResponseSeconds: Number(finalProofbody.rightResponseSeconds),
  };
  if (finalProofbody.tokenIds.length === finalProofbody.offdeltas.length) {
    account.state.deltas = PersistentAccountStateMap.fromEntries(
      'deltas',
      finalProofbody.tokenIds.map((rawTokenId, index) => {
        const tokenId = Number(rawTokenId);
        return [tokenId, {
          ...createDefaultDelta(tokenId),
          offdelta: decodeInt512(finalProofbody.offdeltas[index]),
        }] as const;
      }),
    );
  }
  const finalProofbodyHash = hashProofBodyStruct(finalProofbody);
  account.activeDispute = {
    startedByLeft: true,
    initialProposerIsLeft: true,
    disputeTimeout: 1700000123,
        disputeStartTimestamp: 1700000000,
    initialProofbodyHash: finalProofbodyHash,
    initialNonce: 7,
    finalizeQueued: true,
  } as AccountState['activeDispute'];
  return {
    account,
    counterpartyId,
    env: (() => {
      const env = createEmptyEnv(seed);
      attachSigningReplica(env, entityId, '1');
      return env;
    })(),
    event: {
      type: 'DisputeFinalized',
      data: {
        sender: entityId,
        counterentity: counterpartyId,
        initialNonce: '7',
        initialProofbodyHash: finalProofbodyHash,
        finalProofbodyHash,
        finalizationEvidenceHash: ethers.ZeroHash,
        finalProofbody,
      },
    } satisfies JurisdictionEvent,
    finalProofbodyHash,
    state,
  };
};

const applyDisputeFinalizedFixture = async (
  fixture: ReturnType<typeof makeDisputeFinalizedFixture>,
  evidence: DisputeFinalizationEvidence[] = [],
) => {
  fixture.state.accounts = fixture.state.accounts.updated(fixture.counterpartyId, fixture.account);
  return applyJEventRange(
    fixture.state,
    {
      from: '1',
      observedAt: 22,
      blockNumber: 22,
      blockHash: `0x${'99'.repeat(32)}`,
      transactionHash: `0x${'88'.repeat(32)}`,
      event: fixture.event,
      jurisdictionRef: getJEventJurisdictionRef(fixture.state.config.jurisdiction),
      ...(evidence.length > 0
        ? {
            disputeFinalizationEvidence: evidence,
            disputeFinalizationEvidenceHash: canonicalDisputeFinalizationEvidenceHash(evidence),
          }
        : {}),
    },
    fixture.env,
  );
};

describe('audit fail-fast regressions', () => {
  test('Entity flush does not re-carry LEFT winning proposal after simultaneous-frame collision', async () => {
    const seed = 'entity-flush-simultaneous-left-winner';
    const env = createEmptyEnv(seed);
    env.quietRuntimeLogs = true;
    env.state.timestamp = 10_000;

    const first = registerLazySigner(seed, '1');
    const second = registerLazySigner(seed, '2');
    const left = isLeftEntity(first.entityId, second.entityId) ? first : second;
    const right = left === first ? second : first;
    attachSigningReplica(env, left.entityId, left.signerId);
    attachSigningReplica(env, right.entityId, right.signerId);

    const leftAccount = makeProposalAccount(
      [{ type: 'add_delta', data: { tokenId: 1 } }],
      left.entityId,
      right.entityId,
    );
    const rightAccount = makeProposalAccount(
      [{ type: 'add_delta', data: { tokenId: 2 } }],
      left.entityId,
      right.entityId,
    );
    rightAccount.proofHeader = {
      fromEntity: right.entityId,
      toEntity: left.entityId,
      nextProofNonce: 0,
    };

    const leftProposal = await proposeAccountFrame(createAccountConsensusContext(env), leftAccount, env.state.timestamp);
    const rightProposal = await proposeAccountFrame(createAccountConsensusContext(env), rightAccount, env.state.timestamp);
    if (!isProposedAccountFrame(leftProposal)) {
      throw new Error(`LEFT_SIMULTANEOUS_PROPOSAL_FAILED:${proposeAccountFrameMessage(leftProposal) ?? 'missing input'}`);
    }
    if (!isProposedAccountFrame(rightProposal)) {
      throw new Error(`RIGHT_SIMULTANEOUS_PROPOSAL_FAILED:${proposeAccountFrameMessage(rightProposal) ?? 'missing input'}`);
    }
    const leftInput = await attachAccountDraftHankosAsEntity(env, left.entityId, left.signerId, leftProposal);
    const rightInput = await attachAccountDraftHankosAsEntity(env, right.entityId, right.signerId, rightProposal);
    if (leftInput.kind !== 'ack_frame') throw new Error('LEFT_SIMULTANEOUS_ACK_FRAME_REQUIRED');
    // This collision begins after LEFT has already emitted its signed proposal.
    // Persist the same witnesses that Entity finalization would attach before
    // the peer's competing frame can arrive.
    leftAccount.pendingAccountInput = structuredClone(leftInput);
    leftAccount.currentFrameHanko = leftInput.proposal.frameHanko;
    leftAccount.currentDisputeProofHanko = leftInput.proposal.disputeHanko?.hanko;

    const leftState = makeEntityState(left.entityId);
    leftState.config = makeSingleSignerConfigFor(left.signerId);
    leftState.accounts = leftState.accounts.updated(right.entityId, leftAccount);
    const applied = await applyEntityFrameWithMaterializedTestInfraContext(
      env,
      leftState,
      [
        {
          type: 'accountInput',
          data: rightInput,
        },
      ],
      env.state.timestamp,
    );

    const accountOutputs = applied.outputs
      .flatMap(output => output.entityTxs ?? [])
      .filter((tx): tx is Extract<EntityTx, { type: 'accountInput' }> => tx.type === 'accountInput');
    expect(accountOutputs).toHaveLength(0);
    expect(applied.newState.accounts.get(right.entityId)?.pendingFrame?.stateHash).toBe(
      leftAccount.pendingFrame?.stateHash,
    );
  });

  test('failed proposal keeps queued txs, including late arrivals, instead of wiping the mempool', async () => {
    const seed = 'account-proposal-failure-retains-mempool';
    const env = createEmptyEnv(seed);
    env.quietRuntimeLogs = true;
    env.state.timestamp = 1_000;

    const left = registerLazySigner(seed, '1');
    const right = registerLazySigner(seed, '2');
    const firstTx: AccountTx = { type: 'add_delta', data: { tokenId: 1 } };
    const lateTx: AccountTx = { type: 'add_delta', data: { tokenId: 2 } };
    const accountMachine = makeProposalAccount([firstTx], left.entityId, right.entityId);
    attachSigningReplica(env, accountMachine.proofHeader.fromEntity, left.signerId);
    const signingJurisdiction = Array.from(env.state.jReplicas.values()).find(
      replica =>
        replica.chainId === accountMachine.state.domain.chainId &&
        replica.contracts?.depository?.toLowerCase() === accountMachine.state.domain.depositoryAddress.toLowerCase(),
    );
    if (!signingJurisdiction?.contracts) throw new Error('TEST_SIGNING_JURISDICTION_MISSING');
    delete signingJurisdiction.contracts.clauseEvaluator;

    queueMicrotask(() => {
      accountMachine.mempool.push(lateTx);
    });

    await expect(proposeAccountFrame(createAccountConsensusContext(env), accountMachine, env.state.timestamp)).rejects.toThrow(
      'DISPUTE_PROOF_BUILD_FAILED: JURISDICTION_DURABLE_STACK_CLAUSE_EVALUATOR_MISSING',
    );
    expect(accountMachine.pendingFrame).toBeUndefined();
    expect(accountMachine.mempool).toHaveLength(2);
    expect(accountMachine.mempool).toEqual([firstTx, lateTx]);
  });

  test('DisputeFinalized retires an invalidated sealed batch and requeues its remaining operations', async () => {
    const entityId = `0x${'12'.repeat(32)}`;
    const counterpartyId = `0x${'34'.repeat(32)}`;
    const state = makeEntityState(entityId);
    const account = makeProposalAccount([], entityId, counterpartyId);
    const finalProofbody: ProofBodyStruct = {
      watchSeed: account.state.watchSeed,
      leftResponseSeconds: account.state.disputeConfig.leftResponseSeconds,
      rightResponseSeconds: account.state.disputeConfig.rightResponseSeconds,
      offdeltas: [encodeInt512(50n)],
      tokenIds: [1n],
      transformers: [],
    };
    const finalProofbodyHash = hashProofBodyStruct(finalProofbody);
    account.state.deltas = account.state.deltas.updated(1, {
      tokenId: 1,
      collateral: 100n,
      ondelta: 25n,
      offdelta: 50n,
      leftCreditLimit: 0n,
      rightCreditLimit: 0n,
      leftAllowance: 5n,
      rightAllowance: 7n,
      leftHold: 11n,
      rightHold: 13n,
    });
    account.activeDispute = {
      startedByLeft: true,
      initialProposerIsLeft: true,
      disputeTimeout: 1700000123,
        disputeStartTimestamp: 1700000000,
      initialProofbodyHash: finalProofbodyHash,
      initialNonce: 7,
      finalizeQueued: true,
    } as AccountState['activeDispute'];
    // Prime the incremental trie before the jurisdiction event mutates the
    // same Delta objects in place. Dispute finalization must invalidate it.
    computeAccountStateRoot(account.state);
    state.accounts = state.accounts.updated(counterpartyId, account);
    state.jBatchState = {
      batch: {
        ...createEmptyBatch(),
        // Fill the editable draft to the 50-op contract limit. The sealed
        // batch below still has two valid operations after finality scrubs its
        // stale finalize; recovery must preserve both batches separately.
        reserveToReserve: Array.from({ length: 16 }, (_, index) => ({
          receivingEntity: `0x${'55'.repeat(31)}${index.toString(16).padStart(2, '0')}`,
          tokenId: 1,
          amount: 1n,
        })),
        revealSecrets: Array.from({ length: 32 }, (_, index) => ({
          transformer: `0x${'66'.repeat(20)}`,
          secret: `0x${index.toString(16).padStart(64, '0')}`,
        })),
        hashLadderRegistrations: [{
          fullHash: `0x${'01'.repeat(32)}`,
          partialRoot: `0x${'02'.repeat(32)}`,
          witness: {
            fillRatio: 1,
            fullSecret: `0x${'00'.repeat(32)}`,
            reveals: Array(4).fill(`0x${'00'.repeat(32)}`) as [string, string, string, string],
          },
        }],
        disputeFinalizations: [
          {
            counterentity: counterpartyId,
            initialNonce: 7,
            finalNonce: 7,
            proposerIsLeft: true,
            initialProofbodyHash: finalProofbodyHash,
            finalProofbody,
            starterArguments: '0x',
            otherArguments: '0x',
            sig: '0x',
            startedByLeft: true,
            cooperative: false,
          },
        ],
      },
      jurisdiction: null,
      lastBroadcast: 0,
      broadcastCount: 0,
      failedAttempts: 0,
      status: 'sent',
      sentBatch: {
        batch: {
          ...createEmptyBatch(),
          reserveToReserve: [
            {
              receivingEntity: `0x${'56'.repeat(32)}`,
              tokenId: 1,
              amount: 25n,
            },
          ],
          hashLadderRegistrations: [{
            fullHash: `0x${'01'.repeat(32)}`,
            partialRoot: `0x${'02'.repeat(32)}`,
            witness: {
              fillRatio: 1,
              fullSecret: `0x${'00'.repeat(32)}`,
              reveals: Array(4).fill(`0x${'00'.repeat(32)}`) as [string, string, string, string],
            },
          }],
          disputeFinalizations: [
            {
              counterentity: counterpartyId,
              initialNonce: 7,
              finalNonce: 7,
              proposerIsLeft: true,
              initialProofbodyHash: finalProofbodyHash,
              finalProofbody,
              starterArguments: '0x',
              otherArguments: '0x',
              sig: '0x',
              startedByLeft: true,
              cooperative: false,
            },
          ],
        },
        batchHash: `0x${'78'.repeat(32)}`,
        encodedBatch: '0x',
        entityNonce: 7,
        firstSubmittedAt: 1000,
        lastSubmittedAt: 1000,
        submitAttempts: 1,
      },
      entityNonce: 6,
    } as EntityState['jBatchState'];

    const env = createEmptyEnv('dispute-finalize-scrub-seed');
    attachSigningReplica(env, entityId, '1');
    const disputeFinalizedEvent: JurisdictionEvent = {
      type: 'DisputeFinalized',
      data: {
        sender: counterpartyId,
        counterentity: entityId,
        initialNonce: 7,
        initialProofbodyHash: finalProofbodyHash,
        finalProofbodyHash,
        finalizationEvidenceHash: ethers.ZeroHash,
        finalProofbody,
      },
    };
    const disputeFinalizationEvidence: DisputeFinalizationEvidence[] = [
      {
        sender: counterpartyId,
        counterentity: entityId,
        initialNonce: '7',
        finalNonce: '7',
        initialProofbodyHash: finalProofbodyHash,
        finalProofbodyHash,
        proposerIsLeft: true,
        leftArguments: '0x',
        rightArguments: '0x',
        startedByLeft: true,
        starterInitialArguments: '0x',
        starterCounterArguments: '0x',
        starterCounterProofbodyHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
        sig: '0x',
      },
    ];
    const signedDisputeFinalized = prepareJEventInput(env, entityId, '1', {
      blockNumber: 22,
      blockHash: `0x${'99'.repeat(32)}`,
      transactionHash: `0x${'88'.repeat(32)}`,
      events: [disputeFinalizedEvent],
      disputeFinalizationEvidence,
      jurisdictionRef: getJEventJurisdictionRef(state.config.jurisdiction),
    });
    const sealedBatchBefore = encodeJBatch(state.jBatchState.sentBatch!.batch);
    state.jBatchState.sentBatch!.encodedBatch = sealedBatchBefore;
    const clonedSealedBatch = createEntityFrameCandidateState(state).jBatchState!.sentBatch!.batch;
    expect(safeStringify(clonedSealedBatch)).toBe(safeStringify(state.jBatchState.sentBatch!.batch));
    const finalized = await applyJEventRange(
      state,
      {
        from: '1',
        observedAt: 2000,
        blockNumber: 22,
        blockHash: `0x${'99'.repeat(32)}`,
        transactionHash: `0x${'88'.repeat(32)}`,
        ...signedDisputeFinalized,
        event: disputeFinalizedEvent,
        disputeFinalizationEvidence,
      },
      env,
    );

    expect(finalized.newState.accounts.get(counterpartyId)?.activeDispute).toBeUndefined();
    expect(finalized.newState.jBatchState?.batch.disputeFinalizations.length).toBe(0);
    // Registry publication is independent of dispute lifetime. The draft keeps
    // one copy of the reveal that was in both the draft and the sent batch.
    expect(finalized.newState.jBatchState?.batch.hashLadderRegistrations).toHaveLength(1);
    expect(finalized.newState.jBatchState?.batch.reserveToReserve).toHaveLength(16);
    expect(finalized.newState.jBatchState?.recoveryBatches?.[0]?.reserveToReserve).toEqual([
      {
        receivingEntity: `0x${'56'.repeat(32)}`,
        tokenId: 1,
        amount: 25n,
      },
    ]);
    expect(finalized.newState.jBatchState?.sentBatch).toBeUndefined();
    expect(finalized.newState.jBatchState?.status).toBe('accumulating');
    expect(finalized.outputs.filter(output =>
      output.entityId.toLowerCase() === entityId.toLowerCase()
      && output.entityTxs?.some(tx => tx.type === 'j_broadcast'),
    )).toHaveLength(1);
    expect(state.jBatchState?.sentBatch?.encodedBatch).toBe(sealedBatchBefore);
    expect(encodeJBatch(state.jBatchState!.sentBatch!.batch)).toBe(sealedBatchBefore);
    const finalizedDelta = finalized.newState.accounts.get(counterpartyId)?.state.deltas.get(1);
    expect(finalizedDelta?.collateral).toBe(0n);
    expect(finalizedDelta?.ondelta).toBe(0n);
    expect(finalizedDelta?.offdelta).toBe(0n);
    expect(finalizedDelta?.leftAllowance).toBe(0n);
    expect(finalizedDelta?.rightAllowance).toBe(0n);
    expect(finalized.newState.accounts.get(counterpartyId)?.state.jNonce).toBe(2 ** 40);
    const finalizedAccount = finalized.newState.accounts.get(counterpartyId);
    if (!finalizedAccount) throw new Error('FINALIZED_ACCOUNT_MISSING');
    expect(computeAccountStateRoot(finalizedAccount.state)).toBe(computeAccountStateRootCold(finalizedAccount.state));
  });

  test('DisputeFinalized rejects missing signed final body before mutating account state', async () => {
    const finalProofbody: ProofBodyStruct = {
      watchSeed: `0x${'f1'.repeat(32)}`,
      leftResponseSeconds: 10,
      rightResponseSeconds: 10,
      offdeltas: [encodeInt512(50n)],
      tokenIds: [1n],
      transformers: [],
    };
    const fixture = makeDisputeFinalizedFixture('dispute-finalized-body-missing', finalProofbody);
    delete (fixture.event.data as { finalProofbody?: ProofBodyStruct }).finalProofbody;
    fixture.account.state.deltas = fixture.account.state.deltas.updated(1, {
      ...createDefaultDelta(1),
      collateral: 100n,
      offdelta: 50n,
    });
    const stateBefore = safeStringify(fixture.state);

    await expect(applyDisputeFinalizedFixture(fixture)).rejects.toThrow('J_EVENT_PROOFBODY');
    expect(safeStringify(fixture.state)).toBe(stateBefore);
  });

  test('DisputeFinalized rejects an oversized nonce before mutating account state', async () => {
    const finalProofbody: ProofBodyStruct = {
      watchSeed: `0x${'f1'.repeat(32)}`,
      leftResponseSeconds: 10,
      rightResponseSeconds: 10,
      offdeltas: [encodeInt512(50n)],
      tokenIds: [1n],
      transformers: [],
    };
    const fixture = makeDisputeFinalizedFixture(
      'dispute-finalized-nonce-boundary',
      finalProofbody,
    );
    fixture.event.data.initialNonce = '9007199254740993';
    const stateBefore = safeStringify(fixture.state);

    await expect(applyDisputeFinalizedFixture(fixture)).rejects.toThrow(
      'J_EVENT_DISPUTE_INITIAL_NONCE_INVALID:9007199254740993',
    );
    expect(safeStringify(fixture.state)).toBe(stateBefore);
  });

  test('selected equal-nonce LEFT finality adopts N instead of inventing N+1', async () => {
    const finalProofbody: ProofBodyStruct = {
      watchSeed: `0x${'f1'.repeat(32)}`,
      leftResponseSeconds: 10,
      rightResponseSeconds: 10,
      offdeltas: [encodeInt512(50n)],
      tokenIds: [1n],
      transformers: [],
    };
    const fixture = makeDisputeFinalizedFixture('selected-equal-nonce-left-finality', finalProofbody);
    fixture.account.activeDispute!.initialProposerIsLeft = false;
    fixture.account.activeDispute!.selectedCounterNonce = 7;
    fixture.account.activeDispute!.selectedCounterProposerIsLeft = true;
    fixture.account.activeDispute!.selectedCounterProofbodyHash = fixture.finalProofbodyHash;
    const evidence: DisputeFinalizationEvidence[] = [{
      sender: fixture.state.entityId,
      counterentity: fixture.counterpartyId,
      initialNonce: '7',
      finalNonce: '7',
      proposerIsLeft: true,
      initialProofbodyHash: fixture.finalProofbodyHash,
      finalProofbodyHash: fixture.finalProofbodyHash,
      leftArguments: '0x',
      rightArguments: '0x',
      startedByLeft: true,
      sig: '0x',
    }];

    const finalized = await applyDisputeFinalizedFixture(fixture, evidence);
    // Finalization advances jNonce to the next dispute epoch base (ACCOUNT_NONCE_EPOCH_BITS = 40)
    // so pre-dispute proofs with higher nonces cannot replay against the emptied account.
    expect(finalized.newState.accounts.get(fixture.counterpartyId)!.state.jNonce).toBe(2 ** 40);
  });

  test('DisputeFinalized accepts a winning body that is not our committed state', async () => {
    // The peer withheld its ACK of our frame and the chain finalized that
    // signed-but-uncommitted body (or an older one). Requiring it to equal our
    // committed body halted the Runtime on every replay of this J event.
    const finalProofbody: ProofBodyStruct = {
      watchSeed: `0x${'f1'.repeat(32)}`,
      leftResponseSeconds: 10,
      rightResponseSeconds: 10,
      offdeltas: [encodeInt512(50n)],
      tokenIds: [1n],
      transformers: [],
    };
    const fixture = makeDisputeFinalizedFixture('final-body-not-committed', finalProofbody);
    fixture.account.state.deltas = PersistentAccountStateMap.fromEntries('deltas', [
      [1, { ...createDefaultDelta(1), offdelta: 40n }] as const,
    ]);
    const evidence: DisputeFinalizationEvidence[] = [{
      sender: fixture.state.entityId,
      counterentity: fixture.counterpartyId,
      initialNonce: '7',
      finalNonce: '7',
      proposerIsLeft: true,
      initialProofbodyHash: fixture.finalProofbodyHash,
      finalProofbodyHash: fixture.finalProofbodyHash,
      leftArguments: '0x',
      rightArguments: '0x',
      startedByLeft: true,
      sig: '0x',
    }];

    const finalized = await applyDisputeFinalizedFixture(fixture, evidence);
    const account = finalized.newState.accounts.get(fixture.counterpartyId)!;
    // Finalization moves jNonce to the next dispute epoch base (2^40).
    expect(account.state.jNonce).toBe(2 ** 40);
    expect(account.activeDispute).toBeUndefined();
  });

  test('DisputeFinalized rejects malformed token/offdelta shape instead of clearing every delta', async () => {
    const malformedProofbody: ProofBodyStruct = {
      watchSeed: `0x${'f1'.repeat(32)}`,
      leftResponseSeconds: 10,
      rightResponseSeconds: 10,
      offdeltas: [],
      tokenIds: [1n],
      transformers: [],
    };
    const fixture = makeDisputeFinalizedFixture('dispute-finalized-body-shape', malformedProofbody);
    fixture.account.state.deltas = fixture.account.state.deltas.updated(1, {
      ...createDefaultDelta(1),
      collateral: 100n,
      offdelta: 50n,
    });

    await expect(applyDisputeFinalizedFixture(fixture)).rejects.toThrow('J_EVENT_DISPUTE_FINAL_PROOFBODY_INVALID');
  });

  test('DisputeFinalized clears every frozen proof token and retires offchain fields', async () => {
    const finalProofbody: ProofBodyStruct = {
      watchSeed: `0x${'f1'.repeat(32)}`,
      leftResponseSeconds: 10,
      rightResponseSeconds: 10,
      offdeltas: [encodeInt512(50n), encodeInt512(75n)],
      tokenIds: [1n, 2n],
      transformers: [],
    };
    const fixture = makeDisputeFinalizedFixture('dispute-finalized-exact-token-cleanup', finalProofbody);
    fixture.account.state.deltas = fixture.account.state.deltas.updated(1, {
      ...createDefaultDelta(1),
      collateral: 100n,
      offdelta: 50n,
    });
    fixture.account.state.deltas = fixture.account.state.deltas.updated(2, {
      ...createDefaultDelta(2),
      collateral: 200n,
      ondelta: -9n,
      offdelta: 75n,
      leftHold: 3n,
      rightHold: 5n,
      leftAllowance: 7n,
      rightAllowance: 11n,
    });

    const finalized = await applyDisputeFinalizedFixture(fixture);
    const account = finalized.newState.accounts.get(fixture.counterpartyId)!;
    expect(account.state.deltas.get(1)).toMatchObject({ collateral: 0n, ondelta: 0n, offdelta: 0n });
    expect(account.state.deltas.get(2)).toMatchObject({
      collateral: 0n,
      ondelta: 0n,
      offdelta: 0n,
      leftHold: 0n,
      rightHold: 0n,
      leftAllowance: 0n,
      rightAllowance: 0n,
    });
    expect(Object.hasOwn(account, 'disputeProofBodiesByHash')).toBeFalse();
    expect(Object.hasOwn(account, 'disputeProofNoncesByHash')).toBeFalse();
    expect(Object.hasOwn(account, 'disputeArgumentSnapshotsByHash')).toBeFalse();
    const persisted = projectAccountDoc(account);
    expect(Object.hasOwn(persisted, 'disputeProofBodiesByHash')).toBeFalse();
    expect(Object.hasOwn(persisted, 'disputeProofNoncesByHash')).toBeFalse();
    expect(Object.hasOwn(persisted, 'disputeArgumentSnapshotsByHash')).toBeFalse();
  });

  test('DisputeFinalized invalidates a competing settlement workspace and its deferred retry', async () => {
    const finalProofbody: ProofBodyStruct = {
      watchSeed: `0x${'f2'.repeat(32)}`,
      leftResponseSeconds: 10,
      rightResponseSeconds: 10,
      offdeltas: [encodeInt512(50n)],
      tokenIds: [1n],
      transformers: [],
    };
    const fixture = makeDisputeFinalizedFixture('dispute-finalized-settlement-race', finalProofbody);
    fixture.account.state.deltas = fixture.account.state.deltas.updated(1, {
      ...createDefaultDelta(1),
      collateral: 100n,
      offdelta: 50n,
      leftCreditLimit: 100n,
      rightCreditLimit: 100n,
    });
    const upsertTx: AccountTx = {
      type: 'settle_transition',
      data: {
        kind: 'upsert',
        revision: 1,
        // Channel withdrawal reserves collateral; reserve-to-reserve transfer does not.
        ops: [{ type: 'c2r', tokenId: 1, amount: 4n }],
        executorIsLeft: true,
      },
    };
    expect((await applyAccountTx(fixture.account, upsertTx, true, 1_000)).ok).toBe(true);
    fixture.account.state.settlementWorkspace!.leftHanko = '0x1234';
    fixture.account.state.settlementWorkspace!.nonceAtSign = 8;
    fixture.account.state.settlementWorkspace!.settlementHash = `0x${'81'.repeat(32)}`;
    fixture.account.mempool.push(structuredClone(upsertTx));
    fixture.state.deferredAccountProposals = new Map([
      [fixture.counterpartyId, fixture.account.state.settlementWorkspace!.workspaceHash],
    ]);
    expect(fixture.account.state.deltas.get(1)?.leftHold).toBe(4n);

    const finalized = await applyDisputeFinalizedFixture(fixture);
    const account = finalized.newState.accounts.get(fixture.counterpartyId)!;
    expect(account.state.settlementWorkspace).toBeUndefined();
    expect(account.state.deltas.get(1)?.leftHold).toBe(0n);
    expect(account.mempool.some(tx => tx.type === 'settle_transition')).toBe(false);
    expect(finalized.newState.deferredAccountProposals?.has(fixture.counterpartyId)).toBe(false);
  });

  test('disputeFinalize waits for on-chain DisputeStarted before drafting a finalization', async () => {
    const starterId = `0x${'41'.repeat(32)}`;
    const finalizerId = `0x${'42'.repeat(32)}`;
    const state = makeEntityState(finalizerId);
    const account = makeProposalAccount([], starterId, finalizerId);
    const initialProof = buildAccountProofBody(account, '');
    account.activeDispute = {
      startedByLeft: true,
      initialProofbodyHash: initialProof.proofBodyHash,
      initialNonce: 1,
      disputeTimeout: 1700000100,
        disputeStartTimestamp: 1700000000,
      jNonce: 0,
      starterInitialArguments: '0x',
      starterCounterArguments: '0x',
        starterCounterProofbodyHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
      observedOnChain: false,
      finalizeQueued: false,
    };
    state.accounts = state.accounts.updated(starterId, account);

    const env = createEmptyEnv('placeholder-dispute-finalize-runtime');
    env.quietRuntimeLogs = true;

    const { newState } = await handleDisputeFinalize(
      state,
      {
        type: 'disputeFinalize',
        data: { counterpartyEntityId: starterId },
      },
      env,
    );

    expect(newState.jBatchState?.batch.disputeFinalizations ?? []).toEqual([]);
    expect(newState.accounts.get(starterId)?.activeDispute?.finalizeQueued).toBe(false);
    expect(readEntityFrameEventMessages(newState).join('\n'))
      .toContain('blocked until DisputeStarted is observed on-chain');
  });

  test('disputeFinalize uses signed counter-proof and counter starter arguments when a newer proof is available', async () => {
    const starterId = `0x${'21'.repeat(32)}`;
    const finalizerId = `0x${'22'.repeat(32)}`;
    const depositoryAddress = hex20('1');
    const state = makeEntityState(finalizerId);
    state.config = {
      ...state.config,
      jurisdiction: {
        name: 'Testnet',
        depositoryAddress,
        entityRegistryAddress: hex20('2'),
        chainId: 31337,
      },
    } as EntityState['config'];
    const account = makeProposalAccount([], starterId, finalizerId);
    account.state.domain = { chainId: 31337, depositoryAddress };
    account.proofHeader = { fromEntity: starterId, toEntity: finalizerId, nextProofNonce: 2 };
    account.state.deltas = account.state.deltas.updated(1, { ...createDefaultDelta(1), offdelta: 50n });

    const initialProof = buildAccountProofBody(account, '');
    account.state.deltas = account.state.deltas.updated(1, { ...createDefaultDelta(1), offdelta: 75n });
    const counterProof = buildAccountProofBody(account, '');
    const counterDisputeHash = createDisputeProofHashWithNonce(
      account.state,
      counterProof.proofBodyHash,
      { chainId: 31337, depositoryAddress },
      2,
      true,
    );
    const starterWallet = new Wallet(`0x${'21'.repeat(32)}`);
    const starterBoardHash = hashHankoBoardClaim({
      entityId: ethers.ZeroHash,
      members: [{ entityId: ethers.zeroPadValue(starterWallet.address, 32).toLowerCase() as `0x${string}`, weight: 1n }],
      threshold: 1n,
      delays: resolveHankoBoardDelays(),
    });
    const counterProofHanko = buildBoardQuorumHanko({
      entityId: starterId,
      hash: counterDisputeHash,
      validators: [starterWallet.address.toLowerCase()],
      shares: { [starterWallet.address.toLowerCase()]: 1n },
      threshold: 1n,
      privateKeysByAddress: new Map([[starterWallet.address, starterWallet.privateKey]]),
    });
    account.counterpartyDisputeProofBodyHash = counterProof.proofBodyHash;
    account.counterpartyDisputeProofNonce = 2;
    account.counterpartyDisputeProofProposerIsLeft = true;
    account.counterpartyDisputeProofHanko = counterProofHanko;
    account.counterpartyDisputeHash = counterDisputeHash;
    account.activeDispute = {
      startedByLeft: true,
      initialProposerIsLeft: true,
      initialProofbodyHash: initialProof.proofBodyHash,
      initialNonce: 1,
      disputeTimeout: 1700000100,
        disputeStartTimestamp: 1700000000,
      jNonce: 0,
      starterInitialArguments: '0x1111',
      starterCounterArguments: '0x2222',
      starterCounterProofbodyHash: counterProof.proofBodyHash,
      observedOnChain: true,
      finalizeQueued: false,
    };
    state.accounts = state.accounts.updated(starterId, account);

    const env = createEmptyEnv('counter-finalize-runtime');
    env.quietRuntimeLogs = true;
    env.lastJBlock = 1;
    const jurisdiction = {
      chainId: 31337,
      depositoryAddress,
      entityRegistryAddress: hex20('2'),
    };
    const bootstrapped = applyCertifiedBoardRegistryEvent(
      undefined,
      getCertifiedBoardNodeStore(env),
      jurisdiction,
      {
        type: 'FoundationBootstrapped',
        data: { boardHash: starterBoardHash },
        blockNumber: 1,
        blockHash: `0x${'a0'.repeat(32)}`,
        transactionHash: `0x${'b0'.repeat(32)}`,
        logIndex: 0,
      },
    );
    cacheCertifiedBoardNodes(env, bootstrapped.newNodes);
    const registeredBoard = applyCertifiedBoardRegistryEvent(
      bootstrapped.state,
      getCertifiedBoardNodeStore(env),
      jurisdiction,
      {
        type: 'EntityRegistered',
        data: { entityId: starterId, entityNumber: BigInt(starterId).toString(), boardHash: starterBoardHash },
        blockNumber: 2,
        blockHash: `0x${'a1'.repeat(32)}`,
        transactionHash: `0x${'b1'.repeat(32)}`,
        logIndex: 0,
      },
    );
    cacheCertifiedBoardNodes(env, registeredBoard.newNodes);
    state.certifiedBoardState = registeredBoard.state;
    env.state.jReplicas.set('Testnet', {
      name: 'Testnet',
      blockNumber: 1n,
      stateRoot: new Uint8Array(32),
      mempool: [],
      blockDelayMs: 0,
      lastBlockTimestamp: 0,
      watcherConfirmationDepth: 0,
      position: { x: 0, y: 0, z: 0 },
      depositoryAddress,
      entityRegistryAddress: hex20('2'),
      contracts: {
        account: hex20('3'),
        depository: depositoryAddress,
        entityRegistry: hex20('2'),
        clauseEvaluator: hex20('4'),
      },
      rpcs: ['http://localhost:8545'],
      chainId: 31337,
    });

    const { newState } = await handleDisputeFinalize(
      state,
      {
        type: 'disputeFinalize',
        data: { counterpartyEntityId: starterId },
      },
      env,
    );

    const finalization = newState.jBatchState?.batch.disputeFinalizations[0];
    expect(finalization).toBeDefined();
    expect(finalization?.initialNonce).toBe(1);
    expect(finalization?.finalNonce).toBe(2);
    expect(finalization?.sig).toBe(counterProofHanko);
    expect(finalization?.initialProofbodyHash).toBe(initialProof.proofBodyHash);
    expect(finalization?.finalProofbody.offdeltas.map(decodeInt512)).toEqual([75n]);
    expect(finalization?.finalProofbody.tokenIds).toEqual([1n]);
    expect(finalization?.starterArguments).toBe('0x2222');
    expect(finalization?.otherArguments).toBe('0x');
    expect(newState.accounts.get(starterId)?.activeDispute?.finalizeQueued).toBe(true);
  });

  test('auto-approved settlement nonce outranks stale high-nonce dispute proofs', async () => {
    const seed = 'auto-settlement-nonce-bumps-proof';
    const env = createEmptyEnv(seed);
    env.quietRuntimeLogs = true;
    const user = registerLazySigner(seed, '1');
    const hub = registerLazySigner(seed, '2');
    attachSigningReplica(env, user.entityId, user.signerId);
    attachSigningReplica(env, hub.entityId, hub.signerId);

    const depositoryAddress = hex20('1');
    const userState = makeEntityState(user.entityId);
    userState.config = {
      ...makeSingleSignerConfigFor(user.signerId),
      jurisdiction: {
        name: 'Testnet',
        depositoryAddress,
        entityRegistryAddress: hex20('2'),
        chainId: 31337,
      },
    } as EntityState['config'];

    const account = makeProposalAccount([], user.entityId, hub.entityId);
    account.state.jNonce = 1;
    account.proofHeader = { fromEntity: user.entityId, toEntity: hub.entityId, nextProofNonce: 50 };
    account.state.deltas = account.state.deltas.updated(1, { ...createDefaultDelta(1), collateral: 10n });

    const transition: AccountTx = {
      type: 'settle_transition',
      data: {
        kind: 'upsert',
        revision: 1,
        ops: [{ type: 'c2r', tokenId: 1, amount: 1n }],
        executorIsLeft: true,
      },
    };
    const applied = await applyAccountTx(account, transition, false, 1_000);
    expect(applied.ok).toBe(true);
    const candidateState = createEntityFrameCandidateState(userState);
    const result = await processCommittedSettlementTransitionFollowup(
      account,
      transition,
      {
        ...account.currentFrame,
        height: 1,
        timestamp: 1_000,
        accountTxs: [transition],
      },
      false,
      hub.entityId,
      candidateState,
      env,
    );

    expect(result.outputs).toEqual([]);
    expect(result.accountTxs).toEqual([]);
    expect(candidateState.deferredAccountProposals?.get(hub.entityId)).toBe(account.state.settlementWorkspace?.workspaceHash);
    expect(buildSettlementHankoDraft(account, candidateState, hub.entityId, env).tx).toMatchObject({
      type: 'settle_transition',
      data: {
        kind: 'hanko',
        settlementNonce: 50,
        postProof: { nonce: 51 },
      },
    });
    expect(account.state.settlementWorkspace?.nonceAtSign).toBeUndefined();
    expect(account.state.settlementWorkspace?.postSettlementDisputeProof).toBeUndefined();
  });

  test('settlement finalization activates post-settlement dispute hash atomically', () => {
    const leftId = `0x${'31'.repeat(32)}`;
    const rightId = `0x${'32'.repeat(32)}`;
    const depositoryAddress = hex20('1');
    const account = makeProposalAccount([], leftId, rightId);
    account.proofHeader = { fromEntity: leftId, toEntity: rightId, nextProofNonce: 2 };
    account.state.deltas = account.state.deltas.updated(1, { ...createDefaultDelta(1), offdelta: 50n });

    const postProof = buildAccountProofBody(account, '');
    const postDisputeHash = createDisputeProofHashWithNonce(
      account.state,
      postProof.proofBodyHash,
      { chainId: 31337, depositoryAddress },
      2,
      true,
    );
    account.counterpartyDisputeHash = `0x${'aa'.repeat(32)}`;
    account.state.settlementWorkspace = {
      workspaceHash: '',
      ops: [],
      lastModifiedByLeft: true,
      status: 'submitted',
      revision: 1,
      createdAt: 1,
      lastUpdatedAt: 2,
      executorIsLeft: true,
      nonceAtSign: 1,
      leftHanko: '0x11',
      rightHanko: '0x22',
      postSettlementDisputeProof: {
        leftHanko: '0x33',
        rightHanko: '0x44',
        disputeHash: postDisputeHash,
        proofBodyHash: postProof.proofBodyHash,
        nonce: 2,
      },
    };
    account.state.settlementWorkspace.workspaceHash = createSettlementWorkspaceHash(account.state, account.state.settlementWorkspace);

    const settledEvent: JurisdictionEvent = {
      type: 'AccountSettled',
      data: {
        leftEntity: leftId,
        rightEntity: rightId,
        tokenId: 1,
        leftReserve: '0',
        rightReserve: '0',
        collateral: '125',
        ondelta: '0',
        nonce: 1,
      },
    };
    applyFinalizedAccountJEvents(account, rightId, [settledEvent], '');
    account.state.lastFinalizedJHeight = 7;

    expect(account.state.settlementWorkspace).toBeUndefined();
    expect(account.currentDisputeHash).toBe(postDisputeHash);
    expect(account.counterpartyDisputeHash).toBe(postDisputeHash);
    expect(account.currentDisputeProofBodyHash).toBe(postProof.proofBodyHash);
    expect(account.counterpartyDisputeProofBodyHash).toBe(postProof.proofBodyHash);
    expect(account.currentDisputeProofNonce).toBe(2);
    expect(account.state.jNonce).toBe(1);
  });

  test('j_rebroadcast resubmits the exact sent batch without mutating ops', async () => {
    const entityId = `0x${'ab'.repeat(32)}`;
    const counterpartyId = `0x${'cd'.repeat(32)}`;
    const state = makeEntityState(entityId);
    state.config = {
      ...state.config,
      jurisdiction: {
        name: 'Testnet',
        depositoryAddress: hex20('1'),
        entityRegistryAddress: hex20('2'),
        chainId: 31337,
      },
    } as EntityState['config'];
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
          reserveToReserve: [
            {
              receivingEntity: `0x${'ef'.repeat(32)}`,
              tokenId: 1,
              amount: 10n,
            },
          ],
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
        encodedBatch: '0x1234',
        entityNonce: 9,
        firstSubmittedAt: 1000,
        lastSubmittedAt: 1000,
        submitAttempts: 1,
      },
      entityNonce: 8,
    } as EntityState['jBatchState'];

    const env = createEmptyEnv('j-rebroadcast-scrub-seed');
    env.activeJurisdiction = 'Testnet';
    env.state.jReplicas.set('Testnet', {
      name: 'Testnet',
      blockNumber: 0n,
      stateRoot: new Uint8Array(32),
      mempool: [],
      blockDelayMs: 0,
      lastBlockTimestamp: 0,
      watcherConfirmationDepth: 0,
      position: { x: 0, y: 0, z: 0 },
      depositoryAddress: hex20('1'),
      entityRegistryAddress: hex20('2'),
      contracts: {
        account: hex20('3'),
        depository: hex20('1'),
        entityRegistry: hex20('2'),
        clauseEvaluator: hex20('4'),
      },
      rpcs: ['http://localhost:8545'],
      chainId: 31337,
    });

    const result = await handleJRebroadcast(state, { type: 'j_rebroadcast', data: {} }, env);

    expect(result.jOutputs.length).toBe(1);
    const rebroadcast = result.jOutputs[0]?.jTxs[0];
    expect(rebroadcast?.type).toBe('batch');
    if (rebroadcast?.type === 'batch') {
      expect(rebroadcast.data.batch.disputeFinalizations.length).toBe(1);
      expect(rebroadcast.data.batch.reserveToReserve.length).toBe(1);
    }
    expect(result.newState.jBatchState?.sentBatch?.batch.disputeFinalizations.length).toBe(1);
  });

  test('j_rebroadcast rejects mismatched expectedBatchHash without emitting jOutputs or mutating sentBatch', async () => {
    const entityId = `0x${'ab'.repeat(32)}`;
    const state = makeEntityState(entityId);
    state.config = {
      ...state.config,
      jurisdiction: {
        name: 'Testnet',
        depositoryAddress: hex20('1'),
        entityRegistryAddress: hex20('2'),
        chainId: 31337,
      },
    } as EntityState['config'];
    const batch = {
      ...createEmptyBatch(),
      reserveToReserve: [{ receivingEntity: `0x${'ef'.repeat(32)}`, tokenId: 1, amount: 10n }],
    };
    const encodedBatch = encodeJBatch(batch);
    const env = createEmptyEnv('j-rebroadcast-expected-hash-seed');
    env.activeJurisdiction = 'Testnet';
    env.state.jReplicas.set('Testnet', {
      name: 'Testnet',
      blockNumber: 0n,
      stateRoot: new Uint8Array(32),
      mempool: [],
      blockDelayMs: 0,
      lastBlockTimestamp: 0,
      watcherConfirmationDepth: 0,
      position: { x: 0, y: 0, z: 0 },
      depositoryAddress: hex20('1'),
      entityRegistryAddress: hex20('2'),
      contracts: {
        account: hex20('3'),
        depository: hex20('1'),
        entityRegistry: hex20('2'),
        clauseEvaluator: hex20('4'),
      },
      rpcs: ['http://localhost:8545'],
      chainId: 31337,
    });
    const actualHash = `0x${'44'.repeat(32)}`;
    state.jBatchState = {
      batch: createEmptyBatch(),
      jurisdiction: null,
      lastBroadcast: 0,
      broadcastCount: 1,
      failedAttempts: 0,
      status: 'sent',
      sentBatch: {
        batch,
        batchHash: actualHash,
        encodedBatch,
        entityNonce: 9,
        firstSubmittedAt: 1000,
        lastSubmittedAt: 1000,
        submitAttempts: 1,
      },
      entityNonce: 8,
    } as EntityState['jBatchState'];

    const beforeMessages = readEntityFrameEventMessages(state).length;
    let firstErr: unknown;
    try {
      await handleJRebroadcast(
        state,
        { type: 'j_rebroadcast', data: { gasBumpBps: 1250, expectedBatchHash: `0x${'33'.repeat(32)}` } },
        env,
        true,
      );
    } catch (error) {
      firstErr = error;
    }
    expect(firstErr).toBeInstanceOf(Error);
    expect((firstErr as { disposition?: string }).disposition).toBe('reject');
    expect((firstErr as Error).message).toContain('J_REBROADCAST_BATCH_HASH_MISMATCH');
    expect(readEntityFrameEventMessages(state).length).toBe(beforeMessages);
    expect(state.jBatchState.sentBatch?.batchHash).toBe(actualHash);
    expect(state.jBatchState.broadcastCount).toBe(1);

    let blankErr: unknown;
    try {
      await handleJRebroadcast(
        state,
        { type: 'j_rebroadcast', data: { gasBumpBps: 1250, expectedBatchHash: '   ' } },
        env,
        true,
      );
    } catch (error) {
      blankErr = error;
    }
    expect((blankErr as { disposition?: string }).disposition).toBe('reject');
    expect((blankErr as Error).message).toContain('J_REBROADCAST_BATCH_HASH_MISMATCH');
    expect(readEntityFrameEventMessages(state).length).toBe(beforeMessages);
    expect(state.jBatchState.sentBatch?.batchHash).toBe(actualHash);
  });

  test('j_rebroadcast refuses a terminally failed sent batch instead of retrying the same bad tx', async () => {
    const entityId = `0x${'ae'.repeat(32)}`;
    const state = makeEntityState(entityId);
    state.jBatchState = {
      batch: createEmptyBatch(),
      jurisdiction: null,
      lastBroadcast: 0,
      broadcastCount: 1,
      failedAttempts: 0,
      status: 'sent',
      sentBatch: {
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
        batchHash: `0x${'22'.repeat(32)}`,
        encodedBatch: '0x1234',
        entityNonce: 9,
        firstSubmittedAt: 1000,
        lastSubmittedAt: 1000,
        submitAttempts: 1,
      },
      entityNonce: 8,
    } as EntityState['jBatchState'];
    const signerId = state.config.validators[0]!;
    const failure = {
      message: 'J_SUBMIT_FATAL: staticCall revert: E3()',
      failedAt: 1001,
      failure: {
        category: 'Contradiction' as const,
        code: 'J_SUBMIT_FATAL',
        message: 'J_SUBMIT_FATAL: staticCall revert: E3()',
        retryable: false,
        fatal: true,
      },
    };
    const replica: EntityReplica = {
      entityId,
      signerId,
      entityEncPubKey: '',
      state,
      mempool: [],
      isProposer: true,
      jSubmitState: {
        jurisdictionName: 'Testnet',
        batchHash: state.jBatchState.sentBatch!.batchHash,
        entityNonce: state.jBatchState.sentBatch!.entityNonce,
        batchGeneration: state.jBatchState.broadcastCount,
        submitAttempts: 1,
        lastSubmittedAt: 1000,
        lastFailure: failure,
        terminalFailure: failure,
        lastResultAttemptId: `0x${'33'.repeat(32)}`,
        lastResultAt: 1001,
        lastResultOutcome: 'terminalFailure',
        lastResultFingerprint: 'terminal-result-fingerprint',
      },
    };

    await expect(
      applyEntityInput(createEmptyEnv('j-rebroadcast-terminal-failure'), replica, {
        entityId,
        signerId,
        entityTxs: [{ type: 'j_rebroadcast', data: {} }],
      }),
    ).rejects.toThrow(/Cannot rebroadcast terminal J-submit/);
  });

  test('htlc_lock refuses to add more than the configured per-account cap', async () => {
    const accountMachine = {
      state: {
        deltas: new Map(),
        locks: new Map(Array.from({ length: LIMITS.MAX_ACCOUNT_HTLC_LOCKS }, (_, index) => [String(index), {}])),
      },
      currentHeight: 0,
    };

    const result = await handleHtlcLock(
      accountMachine as Parameters<typeof handleHtlcLock>[0],
      {
        type: 'htlc_lock',
        data: {
          lockId: `0x${'11'.repeat(32)}`,
          hashlock: `0x${'11'.repeat(32)}`,
          timelock: 1_000_000n,
          revealBeforeHeight: 100,
          amount: 1n,
          tokenId: 1,
        },
      },
      true,
      1,
      0,
    );

    expect(result.ok).toBe(false);
    expect(result.ok ? undefined : result.rejection.message).toContain(`max ${LIMITS.MAX_ACCOUNT_HTLC_LOCKS}`);
    expect(accountMachine.state.locks.size).toBe(LIMITS.MAX_ACCOUNT_HTLC_LOCKS);
  });

  test('cross-j committed cross_pull_close followup rejects malformed binary instead of skipping it', () => {
    const sourceUser = `0x${'10'.repeat(32)}`;
    const sourceHub = `0x${'20'.repeat(32)}`;
    const targetHub = `0x${'30'.repeat(32)}`;
    const targetUser = `0x${'40'.repeat(32)}`;
    const sourceState = makeEntityState(sourceHub);
    sourceState.crossJurisdictionSwaps = new Map([
      [
        'cross-invalid-binary',
        {
          orderId: 'cross-invalid-binary',
          source: {
            jurisdiction: 'eth',
            entityId: sourceUser,
            counterpartyEntityId: sourceHub,
            tokenId: 1,
            amount: 1_000n,
          },
          target: {
            jurisdiction: 'tron',
            entityId: targetHub,
            counterpartyEntityId: targetUser,
            tokenId: 1,
            amount: 1_000n,
          },
          sourcePull: {
            pullId: 'source-pull',
            tokenId: 1,
            amount: 1_000n,
            signedAmount: 1_000n,
            fullHash: `0x${'aa'.repeat(32)}`,
            partialRoot: `0x${'bb'.repeat(32)}`,
          },
          targetPull: {
            pullId: 'target-pull',
            tokenId: 1,
            amount: 1_000n,
            signedAmount: 1_000n,
            fullHash: `0x${'cc'.repeat(32)}`,
            partialRoot: `0x${'dd'.repeat(32)}`,
          },
          status: 'partially_filled',
          cumulativeFillRatio: 1,
          fillSeq: 1,
          createdAt: 1,
          updatedAt: 1,
        } satisfies CrossJurisdictionSwapRoute,
      ],
    ]);

    expect(() =>
      applyCommittedCrossJurisdictionAccountTxFollowup(
        sourceState,
        sourceUser,
        {
          type: 'cross_pull_close',
          data: {
            pullId: 'source-pull',
            binary: '0x1234',
            crossJurisdiction: { orderId: 'cross-invalid-binary', routeHash: `0x${'ee'.repeat(32)}`, leg: 'source' },
          },
        },
        [],
        1,
        [],
        [],
      ),
    ).toThrow();
  });
});
