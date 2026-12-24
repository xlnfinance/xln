import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { keccak256 } from 'ethers';

import { applyAccountTx, applyAccountTxToMutableReplica } from '../../../account/tx/apply';
import { canonicalAccountJClaimTx } from '../../../account/j-claims/pending';
import { FailureDispositionError } from '../../../protocol/errors/failure-taxonomy';
import { createSettlementWorkspaceHash } from '../../../account/tx/handlers/settlement/transition';
import { applyEntityFrameWithMaterializedTestInfraContext } from '../../helpers/entity-frame';
import { applyEntityTx } from '../../../entity/tx/apply';
import type { EntityTx } from '../../../types/entity-tx';
import { selectSettlementContinuation } from '../../../entity/consensus/account/settlement-continuation';
import { runAccountAuthorityEntityStage } from '../../../entity/consensus/account/execution-stage';
import { TsAccountWorkerAuthority } from '../../../runtime/workers/account';
import { proposeAccountFrame } from '../../../account/consensus/proposal/propose';
import { applyAccountInput } from '../../../account/consensus';
import { commitAccountFrameTransition } from '../../../account/consensus/frame/commit-transition';
import { accountInputFailureMessage, accountInputPeerRejectionCode } from '../../../account/consensus/result';
import { computeFrameHash } from '../../../account/consensus/frame/hash';
import { computeAccountStateRoot } from '../../../account/commitment/state-root';
import { safeStringify } from '../../../protocol/serialization';
import {
  assertEntityStateRootCache,
  computeCanonicalEntityConsensusStateHash,
} from '../../../entity/consensus/state-root';
import { buildSignedEntityCommand } from '../../../entity/command';
import { signedEntityCommandTx } from '../../../entity/command/command-codec';
import { buildCollectiveEntityProposalTx } from '../../../entity/auth/authorization';
import { accountAfterOwnProposal, captureDisputeStartedPreFreezeSwapFills } from '../../../entity/dispute-arguments';
import {
  attachHankoWitnessesToState,
  type HankoWitnessEntry,
} from '../../../entity/consensus/input/hanko-witness';
import { signEntityHashes } from '../../../hanko/signing';
import { encodeBoard, generateLazyEntityId, generateNumberedEntityId, hashBoard } from '../../../entity/factory';
import {
  canAutoApproveWorkspace,
  buildSettlementHankoDraft,
  handleSettleApprove,
  handleSettleExecute,
  handleSettlePropose,
  handleSettleUpdate,
  processCommittedSettlementTransitionFollowup,
} from '../../../entity/tx/handlers/payments/settle';
import { handleJAbortSentBatch } from '../../../entity/tx/handlers/j-batch/j-abort-sent-batch';
import { handleR2C } from '../../../entity/tx/handlers/j-batch/moves/r2c';
import { applyHankoBatchProcessedEvent } from '../../../entity/tx/j-events-batch';
import {
  executeCrontab,
  HUB_REBALANCE_INTERVAL_MS,
  initCrontab,
} from '../../../entity/scheduler';
import { hubRebalanceHandler } from '../../../entity/scheduler/rebalance';
import { applyFinalizedAccountJEventsOnView } from '../../../account/tx/handlers/j-events/finality';
import { createEmptyBatch, encodeJBatch, initJBatch } from '../../../jurisdiction/machine/batch';
import { buildAccountProofBody } from '../../../protocol/dispute/proof-builder';
import { compileOps } from '../../../protocol/settlement/operations';
import {
  applyCertifiedBoardRegistryEvent,
  cacheCertifiedBoardNodes,
  getCertifiedBoardNodeStore,
  resolveObserverCertifiedBoardHash,
} from '../../../jurisdiction/machine/board-registry';
import { createEmptyEnv } from '../../../runtime';
import { decodeBuffer, encodeBuffer } from '../../../node/storage/codec/codec';
import { hydrateAccountDocFromStorage, projectPortableAccountDoc } from '../../../node/storage/read/projections';
import { validateStorageAccountDocValue } from '../../../node/storage/schema/schema-state-docs';
import { buildPreparedCrossJurisdictionRoute, withCanonicalCrossJurisdictionRouteHash } from '../../../extensions/cross-j';
import { createAccountConsensusContext } from '../../../entity/account/account-consensus-context';
import { forkAccountReplicaShell } from '../../../account/state/account-replica-shell';
import type { AccountReplica, AccountTx, Delta, SettlementOp } from '../../../types/account';
import type { RebalanceRequestFeeState } from '../../../types/finance/rebalance';
import type { EntityState, HashToSign, JurisdictionConfig } from '../../../entity/types';
import type { RuntimeReplica } from '../../../runtime/types';
import type { JurisdictionEvent } from '../../../types/jurisdiction-events';
import { createDefaultDelta } from '../../../account/state/delta';
import { LIMITS, TOKENS } from '../../../config/constants';
import { getDefaultCreditLimit } from '../../../account/utils';
import { projectSettlementDeltaOverrides } from '../../../account/settlement/settlement-projection';
import { PersistentAccountStateMap, requirePersistentAccountStateMap } from '../../../account/state/persistent-state-map';
import {
  EntityAccountCandidateMap,
  PersistentEntityAccountMap,
} from '../../../entity/state/persistent-account-map';
import { commitEntityAccountCandidate } from '../../../entity/state/candidate-map';
import {
  accountTransitionView,
  beginAccountTransition,
  commitAccountTransition,
  discardAccountTransition,
  publishAccountTransition,
} from '../../../account/state/candidate-overlay';
import {
  addReplica,
  addr,
  entity,
  jref,
  makeAccount,
  makeAnchoredJurisdiction,
  makeJurisdiction,
  makeState,
  openWritableEntityAccounts,
  registerTestSigner,
} from '../../helpers/cross-j';
import { swapResolveTx } from '../../helpers/consensus/swap-resolve';
import { boardEvent, installEvents, jurisdiction as registryJurisdiction, registeredEntityId } from '../../helpers/jurisdiction/board-activation';

const LEFT = entity('11');
const RIGHT = entity('22');
const externalWallet = `0x${'00'.repeat(12)}${'44'.repeat(20)}`;
const TEST_ACCOUNT_CONTRACT = addr('c1');
const TEST_CLAUSE_EVALUATOR = addr('d1');

/** Atomic J finality on a committed replica, the way an Account transition applies it. */
const applyFinalizedAccountJEvents = (
  account: AccountReplica,
  counterpartyId: string,
  events: readonly JurisdictionEvent[],
  clauseEvaluatorAddress: string,
): void => {
  const overlay = beginAccountTransition(account);
  try {
    applyFinalizedAccountJEventsOnView(
      accountTransitionView(overlay),
      counterpartyId,
      events,
      clauseEvaluatorAddress,
    );
    publishAccountTransition(account, overlay, 'jFinality');
  } catch (error) {
    if (overlay.lifecycle.status === 'active') discardAccountTransition(overlay);
    throw error;
  }
};

const transition = (data: Record<string, unknown>): AccountTx => ({
  type: 'settle_transition',
  data,
} as unknown as AccountTx);

const putDelta = (account: AccountReplica, delta: Delta): void => {
  account.state.deltas = requirePersistentAccountStateMap(account.state.deltas, 'deltas')
    .updated(delta.tokenId, delta);
};

const putRequestedRebalance = (
  account: AccountReplica,
  tokenId: number,
  amount: bigint,
): void => {
  account.state.requestedRebalance = requirePersistentAccountStateMap(
    account.state.requestedRebalance,
    'requestedRebalance',
  ).updated(tokenId, amount);
};

const putRequestedRebalanceFeeState = (
  account: AccountReplica,
  tokenId: number,
  feeState: RebalanceRequestFeeState,
): void => {
  account.state.requestedRebalanceFeeState = requirePersistentAccountStateMap(
    account.state.requestedRebalanceFeeState,
    'requestedRebalanceFeeState',
  ).updated(tokenId, feeState);
};

const writableAccount = (state: EntityState, counterpartyId: string): AccountReplica => {
  const replica = openWritableEntityAccounts(state).getForWrite(counterpartyId);
  if (!replica) throw new Error(`TEST_ACCOUNT_MISSING:${counterpartyId}`);
  return replica;
};

const sealWritableAccounts = (state: EntityState): void => {
  state.accounts = commitEntityAccountCandidate(state.accounts);
};

const applyEntityAccountTx = async (
  state: EntityState,
  counterpartyId: string,
  accountTx: AccountTx,
  byLeft: boolean,
  timestamp: number,
  consensusContext?: ReturnType<typeof createAccountConsensusContext>,
  isValidation = false,
  counterpartyCertifiedBoardHash?: string,
) => {
  const base = state.accounts.get(counterpartyId);
  if (!base) throw new Error(`TEST_ACCOUNT_MISSING:${counterpartyId}`);
  const owner = beginAccountTransition(base);
  const result = await applyAccountTx(
    accountTransitionView(owner),
    accountTx,
    byLeft,
    timestamp,
    0,
    isValidation,
    consensusContext,
    counterpartyCertifiedBoardHash,
  );
  if (!result.ok) {
    discardAccountTransition(owner);
    return result;
  }
  const committed = commitAccountTransition(owner);
  if (state.accounts instanceof PersistentEntityAccountMap) {
    state.accounts = state.accounts.updated(counterpartyId, committed.account);
  } else if (state.accounts instanceof EntityAccountCandidateMap) {
    state.accounts.set(counterpartyId, committed.account);
  } else {
    throw new Error('TEST_ENTITY_ACCOUNT_MAP_INVALID');
  }
  return result;
};

const upsert = async (
  account: ReturnType<typeof makeAccount>,
  data: {
    revision: number;
    previousWorkspaceHash?: string;
    ops: SettlementOp[];
    executorIsLeft: boolean;
    memo?: string;
  },
) => applyAccountTxToMutableReplica(account, transition({ kind: 'upsert', ...data }), true, 1_000);

const upsertOnState = async (
  state: EntityState,
  counterpartyId: string,
  data: {
    revision: number;
    previousWorkspaceHash?: string;
    ops: SettlementOp[];
    executorIsLeft: boolean;
    memo?: string;
  },
  byLeft = true,
) => applyEntityAccountTx(state, counterpartyId, transition({ kind: 'upsert', ...data }), byLeft, 1_000);

const applyOnEntity = async (
  state: EntityState,
  counterpartyId: string,
  accountTx: AccountTx,
  byLeft: boolean,
  timestamp = 1_000,
  consensusContext?: ReturnType<typeof createAccountConsensusContext>,
) => {
  const result = await applyEntityAccountTx(
    state,
    counterpartyId,
    accountTx,
    byLeft,
    timestamp,
    consensusContext,
  );
  return { result, account: writableAccount(state, counterpartyId) };
};

const signedWorkspaceAccount = async (nonceAtSign: number) => {
  const account = makeAccount(LEFT, RIGHT);
  expect((await upsert(account, {
    revision: 1,
    ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
    executorIsLeft: false,
  })).ok).toBe(true);
  const workspace = account.state.settlementWorkspace!;
  const compiled = compileOps(workspace.ops, true);
  workspace.compiledDiffs = compiled.diffs;
  workspace.compiledForgiveDebts = compiled.forgiveDebts;
  workspace.leftHanko = '0x1234';
  workspace.rightHanko = '0x5678';
  account.state.settlementWorkspace!.nonceAtSign = nonceAtSign;
  account.state.settlementWorkspace!.settlementHash = `0x${'81'.repeat(32)}`;
  const proofBodyHash = buildAccountProofBody(account, TEST_CLAUSE_EVALUATOR).proofBodyHash;
  account.state.settlementWorkspace!.postSettlementDisputeProof = {
    leftHanko: '0x9abc',
    rightHanko: '0xdef0',
    disputeHash: `0x${'82'.repeat(32)}`,
    proofBodyHash,
    nonce: nonceAtSign + 1,
    proposerIsLeft: true,
  };
  return account;
};

const accountSettledEvent = (nonce: number) => ({
  type: 'AccountSettled' as const,
  data: {
    leftEntity: LEFT,
    rightEntity: RIGHT,
    tokenId: 1,
    leftReserve: '0',
    rightReserve: '0',
    collateral: '0',
    ondelta: '0',
    nonce,
  },
});

const installRegisteredBoard = (
  env: RuntimeReplica,
  observerState: EntityState,
  jurisdiction: JurisdictionConfig,
  boardHash: string,
  registeredEntityId = observerState.entityId,
): void => {
  const events: JurisdictionEvent[] = [{
    type: 'FoundationBootstrapped',
    data: {
      recipient: addr('f1'),
      boardHash: `0x${'f2'.repeat(32)}`,
      controlTokenId: '2',
      dividendTokenId: '3',
    },
    blockNumber: 1,
    blockHash: `0x${'01'.repeat(32)}`,
    transactionHash: `0x${'11'.repeat(32)}`,
    logIndex: 0,
  }, {
    type: 'EntityRegistered',
    data: {
      entityId: registeredEntityId,
      entityNumber: BigInt(registeredEntityId).toString(),
      boardHash,
    },
    blockNumber: 2,
    blockHash: `0x${'02'.repeat(32)}`,
    transactionHash: `0x${'12'.repeat(32)}`,
    logIndex: 0,
  }];
  for (const event of events) {
    const applied = applyCertifiedBoardRegistryEvent(
      observerState.certifiedBoardState,
      getCertifiedBoardNodeStore(env),
      jurisdiction,
      event,
    );
    cacheCertifiedBoardNodes(env, applied.newNodes);
    observerState.certifiedBoardState = applied.state;
  }
};

const installProofStack = (env: RuntimeReplica, state: EntityState): void => {
  const jurisdiction = state.config.jurisdiction;
  if (!jurisdiction) throw new Error('TEST_PROOF_JURISDICTION_MISSING');
  if (![...env.state.eReplicas.values()].some((replica) => replica.entityId === state.entityId)) {
    const signerId = state.config.validators[0];
    if (!signerId) throw new Error('TEST_PROOF_SIGNER_MISSING');
    addReplica(env, state, signerId);
  }
  env.state.jReplicas.set(jurisdiction.name, {
    name: jurisdiction.name,
    chainId: jurisdiction.chainId,
    contracts: {
      depository: jurisdiction.depositoryAddress,
      entityRegistry: jurisdiction.entityRegistryAddress,
      account: TEST_ACCOUNT_CONTRACT,
      clauseEvaluator: TEST_CLAUSE_EVALUATOR,
    },
    blockNumber: 0n,
    stateRoot: null,
    mempool: [],
    blockDelayMs: 0,
    lastBlockTimestamp: 0,
    position: { x: 0, y: 0, z: 0 },
  });
};

const attachSettlementHankoWitness = async (
  env: RuntimeReplica,
  state: EntityState,
  counterpartyId: string,
  tx: Extract<AccountTx, { type: 'settle_transition' }>,
  hashesToSign: readonly HashToSign[],
  entityHeight: number,
): Promise<Extract<AccountTx, { type: 'settle_transition' }>> => {
  const signerId = state.config.validators[0];
  if (!signerId) throw new Error('TEST_SETTLEMENT_SIGNER_MISSING');
  const hankos = await signEntityHashes(
    env,
    state.entityId,
    signerId,
    hashesToSign.map(({ hash }) => hash),
  );
  const witness = new Map<string, HankoWitnessEntry>();
  hashesToSign.forEach((entry, index) => {
    const hanko = hankos[index];
    if (!hanko || (entry.type !== 'settlement' && entry.type !== 'dispute')) {
      throw new Error(`TEST_SETTLEMENT_WITNESS_INVALID:${entry.type}`);
    }
    witness.set(entry.hash, {
      hanko,
      type: entry.type,
      entityHeight,
      createdAt: state.timestamp,
    });
  });
  const account = writableAccount(state, counterpartyId);
  account.mempool.push(tx);
  const releases = tx.data.kind === 'hanko' && tx.data.settlementHash !== undefined;
  expect(attachHankoWitnessesToState(state, witness, entityHeight, [counterpartyId])).toBe(releases ? 2 : 1);
  return account.mempool.at(-1) as Extract<AccountTx, { type: 'settle_transition' }>;
};

/** Draft, sign and commit one side's next settlement step in both replicas. */
const commitHankoStep = async (
  env: RuntimeReplica, source: EntityState, peer: EntityState, timestamp: number,
  contextOf = (_state: EntityState) => createAccountConsensusContext(env),
) => {
  const sourceIsLeft = source.entityId < peer.entityId;
  const { tx, hashesToSign } = buildSettlementHankoDraft(
    source.accounts.get(peer.entityId)!, source, peer.entityId, env,
  );
  const signed = await attachSettlementHankoWitness(env, source, peer.entityId, tx, hashesToSign, timestamp);
  writableAccount(source, peer.entityId).mempool.pop();
  if (signed.data.kind !== 'hanko') throw new Error('TEST_SETTLEMENT_HANKO_STEP_INVALID');
  for (const [state, counterparty] of [[source, peer.entityId], [peer, source.entityId]] as const) {
    const context = contextOf(state);
    expect((await applyEntityAccountTx(state, counterparty, signed, sourceIsLeft, timestamp, context)).ok).toBe(true);
    const account = writableAccount(state, counterparty);
    const frame = { ...account.currentFrame, height: 1, timestamp, accountTxs: [signed] };
    await processCommittedSettlementTransitionFollowup(account, signed, frame, sourceIsLeft, counterparty, state, env);
  }
  return { data: signed.data, signs: hashesToSign.map(({ type }) => type) };
};

describe('atomic settlement Account transition', () => {
  test('hub rebalance funds what a full draft still has room for and leaves the rest requested', async () => {
    const env = createEmptyEnv('rebalance-r2c-atomic-batch');
    const jurisdiction = makeAnchoredJurisdiction('rebalance-r2c-atomic', 31337, 'a1', 'b2');
    const signer = registerTestSigner(env, 'rebalance-r2c-atomic-batch', '1');
    const state = makeState(LEFT, signer, jurisdiction, RIGHT);
    state.timestamp = 1_000;
    state.hubRebalanceConfig = {
      matchingStrategy: 'amount',
      policyVersion: 1,
      routingFeePPM: 0,
      baseFee: 0n,
      rebalanceLiquidityFeeBps: 0n,
    };
    state.jBatchState = initJBatch();
    state.reserves.set(1, 100n);
    state.reserves.set(2, 100n);
    const account = writableAccount(state, RIGHT);
    for (const tokenId of [1, 2]) {
      const delta = createDefaultDelta(tokenId);
      delta.offdelta = -100n;
      putDelta(account, delta);
      putRequestedRebalance(account, tokenId, 10n);
      putRequestedRebalanceFeeState(account, tokenId, {
        requestId: `request-${String(tokenId)}`,
        feeTokenId: tokenId,
        feePaidUpfront: 10n ** 30n,
        requestedAmount: 10n,
        policyVersion: 1,
        requestedAt: tokenId,
        requestedByLeft: false,
      });
    }
    state.jBatchState.batch.reserveToCollateral.push({
      receivingEntity: LEFT,
      tokenId: 1,
      pairs: [{ entity: RIGHT, amount: 1n }],
    });
    for (let index = 0; index < 49; index += 1) {
      state.jBatchState.batch.reserveToCollateral.push({
        receivingEntity: entity((index + 48).toString(16).padStart(2, '0')),
        tokenId: 1,
        pairs: [{ entity: RIGHT, amount: 1n }],
      });
    }
    addReplica(env, state, signer);
    const replica = env.state.eReplicas.values().next().value;
    if (!replica) throw new Error('REBALANCE_ATOMIC_TEST_REPLICA_MISSING');

    await hubRebalanceHandler(
      env,
      replica,
      {
        method: 'hubRebalance',
        intervalMs: HUB_REBALANCE_INTERVAL_MS,
        lastRun: 0,
        enabled: true,
        params: {},
      },
      {
        manualBroadcastInInput: false,
        accountChanges: new Set(),
      },
    );
    const funded = state.jBatchState.batch.reserveToCollateral;
    expect(funded).toHaveLength(50);
    expect(funded[0]?.pairs).toEqual([{ entity: RIGHT, amount: 11n }]);
    const submitted = state.accounts.get(RIGHT)!.shadow.rebalance.submittedAtByToken;
    expect([submitted.has(1), submitted.has(2)]).toEqual([true, false]);
  });

  test('hub scheduler waits for the fully Hanko-authorized settlement state before execute', async () => {
    const env = createEmptyEnv('settlement-transition-scheduler-awaiting-hanko');
    const jurisdiction = makeJurisdiction('settlement-transition-scheduler', 31337, 'a1', 'b2');
    const signer = registerTestSigner(env, 'settlement-transition-scheduler-awaiting-hanko', '1');
    const state = makeState(LEFT, signer, jurisdiction, RIGHT);
    putDelta(writableAccount(state, RIGHT), { ...createDefaultDelta(1), collateral: 1n, ondelta: 1n });
    state.timestamp = HUB_REBALANCE_INTERVAL_MS;
    state.hubRebalanceConfig = {
      matchingStrategy: 'amount',
      policyVersion: 1,
      routingFeePPM: 1,
      baseFee: 0n,
      rebalanceLiquidityFeeBps: 1n,
    };
    state.jBatchState = initJBatch();
    state.crontabState = initCrontab();
    for (const task of state.crontabState.tasks.values()) task.lastRun = state.timestamp;
    state.crontabState.tasks.get('hubRebalance')!.lastRun = 0;
    addReplica(env, state, signer);

    expect((await upsertOnState(state, RIGHT, {
      revision: 1,
      ops: [{ type: 'c2r', tokenId: 1, amount: 1n }],
      executorIsLeft: true,
    })).ok).toBe(true);
    const account = writableAccount(state, RIGHT);
    account.state.settlementWorkspace!.rightHanko = '0x1234';
    expect(account.state.settlementWorkspace!.status).toBe('awaiting_counterparty');
    const replica = env.state.eReplicas.values().next().value;
    if (!replica) throw new Error('SETTLEMENT_SCHEDULER_TEST_REPLICA_MISSING');

    const outputs = await executeCrontab(env, replica, state.crontabState, {
      manualBroadcastInInput: false,
      accountChanges: new Set(),
    });

    expect(outputs.flatMap(output => output.entityTxs ?? []).map(tx => tx.type))
      .not.toContain('settle_execute');
  });

  test('hub scheduler does not duplicate a ready settlement while its submit transition is pending', async () => {
    const env = createEmptyEnv('settlement-transition-scheduler-pending-submit');
    const jurisdiction = makeJurisdiction('settlement-transition-scheduler', 31337, 'a1', 'b2');
    const signer = registerTestSigner(env, 'settlement-transition-scheduler-pending-submit', '1');
    const state = makeState(LEFT, signer, jurisdiction, RIGHT);
    putDelta(writableAccount(state, RIGHT), { ...createDefaultDelta(1), collateral: 1n, ondelta: 1n });
    state.timestamp = HUB_REBALANCE_INTERVAL_MS;
    state.hubRebalanceConfig = {
      matchingStrategy: 'amount',
      policyVersion: 1,
      routingFeePPM: 1,
      baseFee: 0n,
      rebalanceLiquidityFeeBps: 1n,
    };
    state.jBatchState = initJBatch();
    state.crontabState = initCrontab();
    for (const task of state.crontabState.tasks.values()) task.lastRun = state.timestamp;
    state.crontabState.tasks.get('hubRebalance')!.lastRun = 0;
    addReplica(env, state, signer);

    expect((await upsertOnState(state, RIGHT, {
      revision: 1,
      ops: [{ type: 'c2r', tokenId: 1, amount: 1n }],
      executorIsLeft: true,
    })).ok).toBe(true);
    const account = writableAccount(state, RIGHT);
    const workspace = account.state.settlementWorkspace!;
    workspace.status = 'ready_to_submit';
    workspace.rightHanko = '0x1234';
    account.mempool.push(transition({
      kind: 'submit',
      revision: workspace.revision,
      workspaceHash: workspace.workspaceHash,
    }));
    const workspaceBefore = structuredClone(workspace);
    const mempoolBefore = structuredClone(account.mempool);
    const batchBefore = structuredClone(state.jBatchState);
    const replica = env.state.eReplicas.values().next().value;
    if (!replica) throw new Error('SETTLEMENT_SCHEDULER_TEST_REPLICA_MISSING');

    const outputs = await executeCrontab(env, replica, state.crontabState, {
      manualBroadcastInInput: false,
      accountChanges: new Set(),
    });

    expect(outputs.flatMap(output => output.entityTxs ?? []).map(tx => tx.type))
      .not.toContain('settle_execute');
    expect(account.state.settlementWorkspace).toEqual(workspaceBefore);
    expect(account.mempool).toEqual(mempoolBefore);
    expect(state.jBatchState).toEqual(batchBefore);
  });

  test('keeps an unsigned settlement Hanko queued until its Entity quorum Hanko exists', async () => {
    const env = createEmptyEnv('settlement-transition-two-phase-hanko');
    const jurisdiction = makeJurisdiction('settlement-transition-two-phase', 31337, 'a5', 'b6');
    const signerA = registerTestSigner(env, 'settlement-transition-two-phase-hanko', '1');
    const signerB = registerTestSigner(env, 'settlement-transition-two-phase-hanko', '2');
    const entityA = generateLazyEntityId([signerA], 1n).toLowerCase();
    const entityB = generateLazyEntityId([signerB], 1n).toLowerCase();
    const [leftEntity, rightEntity] = entityA < entityB ? [entityA, entityB] : [entityB, entityA];
    const leftSigner = leftEntity === entityA ? signerA : signerB;
    const rightSigner = rightEntity === entityA ? signerA : signerB;
    const leftState = makeState(leftEntity, leftSigner, jurisdiction, rightEntity);
    const rightState = makeState(rightEntity, rightSigner, jurisdiction, leftEntity);
    addReplica(env, leftState, leftSigner);
    addReplica(env, rightState, rightSigner);
    installProofStack(env, rightState);
    expect((await upsertOnState(rightState, leftEntity, {
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: true,
    })).ok).toBe(true);
    const account = rightState.accounts.get(leftEntity)!;
    // Prime the certified Entity's persistent Account commitment. The frame
    // candidate must fork this cache and refresh the touched Account after all
    // proposal-envelope mutations, never fall back to a cold full scan.
    computeCanonicalEntityConsensusStateHash(rightState);

    const approve = {
      type: 'settle_approve',
      data: { counterpartyEntityId: leftEntity, workspaceHash: account.state.settlementWorkspace!.workspaceHash },
    } as const;
    const proposal = buildCollectiveEntityProposalTx(rightSigner, [approve]);
    const execution = await applyEntityFrameWithMaterializedTestInfraContext(env, rightState, [
      signedEntityCommandTx(buildSignedEntityCommand(env, rightState, rightSigner, [proposal])),
    ], 2_000);
    expect(assertEntityStateRootCache(execution.newState)).toBe(
      computeCanonicalEntityConsensusStateHash(execution.newState),
    );
    const queued = execution.newState.accounts.get(leftEntity)!;

    // The genesis Entity frame also certifies its public profile. The executor's
    // proof is not pinned yet, so this side signs its own proof and nothing more.
    expect(execution.collectedHashes?.map(({ type }) => type)).toEqual(['dispute', 'profile']);
    expect(queued.mempool).toHaveLength(1);
    expect(queued.mempool[0]).toMatchObject({
      type: 'settle_transition',
      data: { kind: 'hanko' },
    });
    const hankoTx = queued.mempool[0];
    if (hankoTx?.type !== 'settle_transition' || hankoTx.data.kind !== 'hanko') {
      throw new Error('TEST_UNSIGNED_SETTLEMENT_HANKO_MISSING');
    }
    expect(hankoTx.data.postProof.hanko).toBeUndefined();
    expect(queued.pendingFrame).toBeUndefined();
    const unsignedEntityStateRoot = computeCanonicalEntityConsensusStateHash(execution.newState);

    const hashesToSign = execution.collectedHashes ?? [];
    const hankos = await signEntityHashes(
      env,
      rightEntity,
      rightSigner,
      hashesToSign.map(({ hash }) => hash),
    );
    const witness = new Map<string, HankoWitnessEntry>();
    hashesToSign.forEach((entry, index) => {
      if (entry.type !== 'settlement' && entry.type !== 'dispute' && entry.type !== 'profile') {
        throw new Error(`TEST_SETTLEMENT_HASH_TYPE_INVALID:${entry.type}`);
      }
      const hanko = hankos[index];
      if (!hanko) throw new Error(`TEST_SETTLEMENT_HANKO_MISSING:${entry.hash}`);
      witness.set(entry.hash, {
        hanko,
        type: entry.type,
        entityHeight: 1,
        createdAt: 2_000,
      });
    });
    expect(attachHankoWitnessesToState(execution.newState, witness, 1, [leftEntity])).toBe(1);
    const attached = execution.newState.accounts.get(leftEntity)?.mempool[0];
    if (attached?.type !== 'settle_transition' || attached.data.kind !== 'hanko') {
      throw new Error('TEST_ATTACHED_SETTLEMENT_HANKO_MISSING');
    }
    expect(attached.data.settlementHanko).toBeUndefined();
    expect(attached.data.postProof.hanko).toBeDefined();
    expect(computeCanonicalEntityConsensusStateHash(execution.newState)).toBe(unsignedEntityStateRoot);

    const nextExecution = await applyEntityFrameWithMaterializedTestInfraContext(env, execution.newState, [], 2_001);
    expect(assertEntityStateRootCache(nextExecution.newState)).toBe(
      computeCanonicalEntityConsensusStateHash(nextExecution.newState),
    );
    const proposed = nextExecution.newState.accounts.get(leftEntity)!;
    expect(proposed.mempool).toHaveLength(0);
    expect(proposed.pendingFrame?.accountTxs).toHaveLength(1);
    expect(proposed.pendingFrame?.accountTxs[0]).toEqual(attached);
  });

  test('materializes an exact approval only after earlier Account work drains and uses the first unused nonce', async () => {
    const env = createEmptyEnv('settlement-transition-deferred-fresh-nonce');
    const jurisdiction = makeJurisdiction('settlement-transition-deferred', 31337, 'a6', 'b7');
    const signer = registerTestSigner(env, 'settlement-transition-deferred-fresh-nonce', '1');
    const self = generateLazyEntityId([signer], 1n).toLowerCase();
    const counterparty = entity('45');
    const state = makeState(self, signer, jurisdiction, counterparty);
    addReplica(env, state, signer);
    installProofStack(env, state);
    expect((await upsertOnState(state, counterparty, {
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: true,
    })).ok).toBe(true);
    const account = writableAccount(state, counterparty);
    account.mempool.push({
      type: 'direct_payment',
      data: {
        tokenId: 1,
        amount: 1n,
        route: [self, counterparty],
        fromEntityId: self,
        toEntityId: counterparty,
        deliveryMode: 'direct',
      },
    });
    const workspaceHash = account.state.settlementWorkspace!.workspaceHash;

    const approved = await handleSettleApprove(state, {
      type: 'settle_approve',
      data: { counterpartyEntityId: counterparty, workspaceHash },
    }, env);
    expect(approved.hashesToSign).toBeUndefined();
    expect(approved.newState.deferredAccountProposals?.get(counterparty)).toBe(workspaceHash);
    expect(approved.newState.accounts.get(counterparty)?.mempool).toHaveLength(1);

    // An opening whose sibling leg never came cannot drain, and neither can a lock past the lock limit: the approval passes both.
    const siblingHub = entity('46');
    const siblingJurisdiction = makeJurisdiction('settlement-transition-sibling', 31338, 'c6', 'd7');
    addReplica(env, makeState(siblingHub, signer, siblingJurisdiction), signer);
    const intent = withCanonicalCrossJurisdictionRouteHash({
      orderId: 'waiting-opening',
      sourceSignerId: signer, sourceHubSignerId: signer, targetHubSignerId: signer, targetSignerId: signer,
      source: { jurisdiction: jref(siblingJurisdiction), entityId: entity('47'), counterpartyEntityId: siblingHub, tokenId: 1, amount: 2n },
      target: { jurisdiction: jref(jurisdiction), entityId: self, counterpartyEntityId: counterparty, tokenId: 1, amount: 2n },
      status: 'intent', createdAt: 1_000, updatedAt: 1_000,
    });
    const route = buildPreparedCrossJurisdictionRoute(intent, { runtimeSeed: 'waiting-opening', now: 1_000 });
    const drainedAccount = writableAccount(approved.newState, counterparty);
    const lock = (index: number) => ({
      lockId: `0x${index.toString(16).padStart(64, '0')}`, hashlock: `0x${index.toString(16).padStart(64, '0')}`,
      tokenId: 1, amount: 1n, timelock: 100_000n, revealBeforeHeight: 100,
    });
    drainedAccount.state.locks = PersistentAccountStateMap.fromEntries('locks', Array.from({ length: LIMITS.MAX_ACCOUNT_HTLC_LOCKS }, (_, index) => [
      lock(index).lockId, { ...lock(index), senderIsLeft: true, createdHeight: 0, createdTimestamp: 1_000 },
    ]));
    drainedAccount.mempool = [{ type: 'htlc_lock', data: lock(LIMITS.MAX_ACCOUNT_HTLC_LOCKS) }, { type: 'cross_pull_lock', data: { leg: 'target', route } }];
    drainedAccount.proofHeader.nextProofNonce = 6;
    sealWritableAccounts(approved.newState);
    const materialized = await applyEntityFrameWithMaterializedTestInfraContext(env, approved.newState, [], 2_000);
    const hankoTx = materialized.newState.accounts.get(counterparty)?.mempool[2];
    expect(materialized.newState.deferredAccountProposals?.has(counterparty)).toBe(false);
    expect(materialized.collectedHashes?.map(({ type }) => type)).toEqual(['dispute', 'profile']);
    expect(hankoTx).toMatchObject({
      type: 'settle_transition',
      data: { kind: 'hanko', settlementNonce: 6, postProof: { nonce: 7 } },
    });

    const signedAccount = writableAccount(materialized.newState, counterparty);
    signedAccount.mempool.splice(0, 2);
    signedAccount.proofHeader.nextProofNonce = 7;
    sealWritableAccounts(materialized.newState);
    await expect(proposeAccountFrame(
      createAccountConsensusContext(env),
      materialized.newState.accounts.get(counterparty)!,
      2_001,
    )).resolves.toMatchObject({
      ok: true,
      outcome: 'idle',
      message: 'Transactions deferred until signed settlement finalizes: 1',
    });
    const refreshed = await applyEntityFrameWithMaterializedTestInfraContext(env, materialized.newState, [], 2_001);
    const refreshedAccount = refreshed.newState.accounts.get(counterparty)!;
    expect(refreshed.newState.deferredAccountProposals?.has(counterparty)).toBe(false);
    expect(refreshed.collectedHashes?.map(({ type }) => type)).toEqual(['dispute', 'profile']);
    expect(refreshedAccount.mempool).toHaveLength(1);
    expect(refreshedAccount.mempool[0]).toMatchObject({
      type: 'settle_transition',
      data: { kind: 'hanko', settlementNonce: 7, postProof: { nonce: 8 } },
    });
  });

  test('materializes a deferred counter-Hanko beside an ordinary tx frozen by the peer-signed workspace', async () => {
    const env = createEmptyEnv('settlement-transition-frozen-counter-hanko');
    const jurisdiction = makeJurisdiction('settlement-transition-frozen-counter-hanko', 31337, 'a7', 'b8');
    const signerA = registerTestSigner(env, 'settlement-transition-frozen-counter-hanko', '1');
    const signerB = registerTestSigner(env, 'settlement-transition-frozen-counter-hanko', '2');
    const entityA = generateLazyEntityId([signerA], 1n).toLowerCase();
    const entityB = generateLazyEntityId([signerB], 1n).toLowerCase();
    const [leftEntity, rightEntity] = entityA < entityB ? [entityA, entityB] : [entityB, entityA];
    const leftSigner = leftEntity === entityA ? signerA : signerB;
    const rightSigner = rightEntity === entityA ? signerA : signerB;
    const leftState = makeState(leftEntity, leftSigner, jurisdiction, rightEntity);
    const rightState = makeState(rightEntity, rightSigner, jurisdiction, leftEntity);
    addReplica(env, leftState, leftSigner);
    addReplica(env, rightState, rightSigner);
    installProofStack(env, rightState);
    const upsertTx = transition({
      kind: 'upsert',
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: true,
    });
    expect((await applyEntityAccountTx(leftState, rightEntity, upsertTx, true, 1_000)).ok).toBe(true);
    expect((await applyEntityAccountTx(rightState, leftEntity, upsertTx, true, 1_000)).ok).toBe(true);
    const leftAccount = writableAccount(leftState, rightEntity);
    const rightAccount = writableAccount(rightState, leftEntity);

    const peerDraft = buildSettlementHankoDraft(rightAccount, rightState, leftEntity, env);
    const peerHankoTx = await attachSettlementHankoWitness(
      env,
      rightState,
      leftEntity,
      peerDraft.tx,
      peerDraft.hashesToSign,
      1,
    );
    expect((await applyEntityAccountTx(
      leftState,
      rightEntity,
      peerHankoTx,
      false,
      2_000,
      createAccountConsensusContext(env),
    )).ok).toBe(true);
    const leftAccountAfterHanko = writableAccount(leftState, rightEntity);
    expect(leftAccountAfterHanko.state.settlementWorkspace?.rightHanko).toBeUndefined();
    expect(leftAccountAfterHanko.state.settlementWorkspace?.postSettlementDisputeProof?.rightHanko).toBeDefined();

    await processCommittedSettlementTransitionFollowup(
      leftAccountAfterHanko,
      peerHankoTx,
      {
        ...leftAccountAfterHanko.currentFrame,
        height: 1,
        timestamp: 2_000,
        accountTxs: [peerHankoTx],
      },
      false,
      rightEntity,
      leftState,
      env,
    );
    const workspaceHash = leftAccountAfterHanko.state.settlementWorkspace!.workspaceHash;
    expect(leftState.deferredAccountProposals?.get(rightEntity)).toBe(workspaceHash);
    leftAccountAfterHanko.mempool.push({
      type: 'direct_payment',
      data: {
        tokenId: 1,
        amount: 1n,
        route: [leftEntity, rightEntity],
        fromEntityId: leftEntity,
        toEntityId: rightEntity,
        deliveryMode: 'direct',
      },
    });

    const materialized = await applyEntityFrameWithMaterializedTestInfraContext(env, leftState, [], 3_000);
    const materializedAccount = materialized.newState.accounts.get(rightEntity)!;

    expect(materialized.newState.deferredAccountProposals?.has(rightEntity)).toBe(false);
    expect(materialized.collectedHashes?.map(({ type }) => type)).toEqual(['dispute', 'profile']);
    expect(materializedAccount.mempool.map(tx => tx.type)).toEqual([
      'direct_payment',
      'settle_transition',
    ]);
    expect(materializedAccount.mempool[1]).toMatchObject({
      type: 'settle_transition',
      data: {
        kind: 'hanko',
        workspaceHash,
        settlementNonce: 1,
        postProof: { nonce: 2 },
      },
    });
  });

  test('receiver rejects a one-slot settlement nonce tolerance before any Hanko mutation', async () => {
    const account = makeAccount(LEFT, RIGHT);
    expect((await upsert(account, {
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: false,
    })).ok).toBe(true);
    account.proofHeader.nextProofNonce = 5;
    const workspaceHash = account.state.settlementWorkspace!.workspaceHash;
    const result = await applyAccountTxToMutableReplica(account, transition({
      kind: 'hanko',
      revision: 1,
      workspaceHash,
      settlementNonce: 6,
      settlementHash: `0x${'91'.repeat(32)}`,
      postProof: {
        nonce: 7,
        proofBodyHash: `0x${'92'.repeat(32)}`,
        disputeHash: `0x${'93'.repeat(32)}`,
        hanko: '0x1234',
      },
      settlementHanko: '0x5678',
    }), true, 2_000, 0, false, createEmptyEnv('settlement-exact-nonce-reject'));

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected settlement Hanko nonce rejection');
    expect(result.rejection).toEqual({
      kind: 'settlement_hanko_nonce_mismatch',
      code: 'SETTLEMENT_HANKO_NONCE_MISMATCH',
      message: 'SETTLEMENT_HANKO_NONCE_MISMATCH:6:5:j=0:next=5:local=0:peer=0',
      suppliedNonce: 6,
      requiredNonce: 5,
      basis: 'account',
    });
    expect(account.state.settlementWorkspace?.nonceAtSign).toBeUndefined();
    expect(account.state.settlementWorkspace?.leftHanko).toBeUndefined();
    expect(account.state.settlementWorkspace?.postSettlementDisputeProof).toBeUndefined();
  });

  test('workspace hash binds parties, revision, ops, modifier side, executor, and memo only', () => {
    const leftView = makeAccount(LEFT, RIGHT);
    const rightView = makeAccount(RIGHT, LEFT);
    const body = {
      revision: 1,
      ops: [{ type: 'r2r' as const, tokenId: 1, amount: 4n }],
      lastModifiedByLeft: true,
      executorIsLeft: false,
      memo: 'canonical',
    };
    const hash = createSettlementWorkspaceHash(leftView.state, body);
    expect(createSettlementWorkspaceHash(rightView.state, body)).toBe(hash);
    expect(createSettlementWorkspaceHash(leftView.state, { ...body, revision: 2 })).not.toBe(hash);
    expect(createSettlementWorkspaceHash(leftView.state, { ...body, executorIsLeft: true })).not.toBe(hash);
    expect(createSettlementWorkspaceHash(leftView.state, { ...body, memo: 'different' })).not.toBe(hash);
    expect(createSettlementWorkspaceHash(leftView.state, {
      ...body,
      ops: [{ type: 'r2r', tokenId: 1, amount: 5n }],
    })).not.toBe(hash);
    expect(createSettlementWorkspaceHash(makeAccount(entity('01'), RIGHT).state, body)).not.toBe(hash);
  });

  test.each([LEFT, RIGHT])('R2C funds an agreed asset from zero without another settlement handshake (%s)', async self => {
    const peer = self === LEFT ? RIGHT : LEFT;
    const env = createEmptyEnv('first-r2c-funding');
    const state = makeState(self, addr('31'), makeJurisdiction('first-r2c', 31337, 'a1', 'b2'), peer);
    state.reserves.set(1, 100n);
    const account = writableAccount(state, peer);
    account.currentHeight = 1;
    putDelta(account, { ...createDefaultDelta(1), collateral: 0n });
    sealWritableAccounts(state);
    const result = await handleR2C(env, state, {
      type: 'r2c', data: { counterpartyId: peer, tokenId: 1, amount: 60n },
    });
    expect(result.newState.jBatchState?.batch.reserveToCollateral).toEqual([
      { tokenId: 1, receivingEntity: self, pairs: [{ entity: peer, amount: 60n }] },
    ]);
    expect(result.newState.reserves.get(1)).toBe(100n);
    expect(result.newState.accounts.get(peer)?.state.deltas.get(1)?.collateral).toBe(0n);
    expect(result.accountTxs).toEqual([]);
    expect(result.newState.settlementContinuations?.get(peer)).toBeUndefined();

    // Rejects unilateral R2C when the token is not yet in signed account deltas
    state.reserves.set(4, 100n);
    const refused = async (from: EntityState, tokenId: number, reason: string) => {
      await expect(handleR2C(env, from, {
        type: 'r2c', data: { counterpartyId: peer, tokenId, amount: 60n },
      })).rejects.toMatchObject({ disposition: 'reject', rejection: `❌ Cannot deposit collateral: ${reason}` });
      expect(from.jBatchState?.batch.reserveToCollateral ?? []).toEqual([]);
    };
    await refused(state, 4, `token 4 is not in signed account deltas with ${peer.slice(-4)}`);

    // Rejects unilateral R2C before the counterparty has signed frame height >= 1
    const unsignedState = makeState(self, addr('31'), makeJurisdiction('first-r2c-unsigned', 31337, 'a1', 'b2'), peer);
    unsignedState.reserves.set(1, 100n);
    putDelta(writableAccount(unsignedState, peer), { ...createDefaultDelta(1), collateral: 0n });
    sealWritableAccounts(unsignedState);
    await refused(unsignedState, 1, `wait for counterparty ${peer.slice(-4)} to sign account before funding`);

    const funded = writableAccount(state, peer);
    funded.currentHeight = 1;
    putDelta(funded, { ...createDefaultDelta(1), collateral: 10n });
    sealWritableAccounts(state);
    const topup = await handleR2C(env, state, {
      type: 'r2c', data: { counterpartyId: peer, tokenId: 1, amount: 60n },
    });
    expect(topup.accountTxs).toEqual([]);
    expect(topup.newState.jBatchState?.batch.reserveToCollateral).toEqual([
      { tokenId: 1, receivingEntity: self, pairs: [{ entity: peer, amount: 60n }] },
    ]);
  });

  test('Entity proposal only queues the bilateral transition and does not pre-mutate workspace', async () => {
    const env = createEmptyEnv('settlement-transition-entity-proposal');
    const jurisdiction = makeJurisdiction('settlement-transition', 31337, 'a1', 'b2');
    const leftSigner = addr('31');
    const rightSigner = addr('32');
    const leftState = makeState(LEFT, leftSigner, jurisdiction, RIGHT);
    const rightState = makeState(RIGHT, rightSigner, jurisdiction, LEFT);
    addReplica(env, leftState, leftSigner);
    addReplica(env, rightState, rightSigner);

    const result = await handleSettlePropose(leftState, {
      type: 'settle_propose',
      data: {
        counterpartyEntityId: RIGHT,
        ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
        executorIsLeft: false,
      },
    }, env);

    expect(result.newState.accounts.get(RIGHT)?.state.settlementWorkspace).toBeUndefined();
    expect(result.outputs).toEqual([]);
    expect(result.accountTxs).toHaveLength(1);
    expect(result.accountTxs[0]?.tx).toMatchObject({
      type: 'settle_transition',
      data: { kind: 'upsert', revision: 1, executorIsLeft: false },
    });
  });

  test.each([0, 1, 4])('settle_propose retains its withdrawal continuation through the complete Entity frame (workers=%i)', async (workers) => {
    const seed = 'settlement-continuation-frame-admission';
    const env = createEmptyEnv(seed);
    const jurisdiction = makeJurisdiction(seed, 31337, 'a5', 'b6');
    const signerA = registerTestSigner(env, seed, '1');
    const signerB = registerTestSigner(env, seed, '2');
    const entityA = generateLazyEntityId([signerA], 1n).toLowerCase();
    const entityB = generateLazyEntityId([signerB], 1n).toLowerCase();
    const [left, right] = entityA < entityB ? [entityA, entityB] : [entityB, entityA];
    const signer = left === entityA ? signerA : signerB;
    const state = makeState(left, signer, jurisdiction, right);
    putDelta(writableAccount(state, right), { ...createDefaultDelta(1), collateral: 4n, ondelta: 4n });
    addReplica(env, state, signer);
    installProofStack(env, state);
    const command = buildCollectiveEntityProposalTx(signer, [{ type: 'settle_propose', data: {
      counterpartyEntityId: right, ops: [{ type: 'c2r', tokenId: 1, amount: 4n }],
      continuation: { actions: [{ type: 'r2e', receivingEntity: externalWallet, tokenId: 1, amount: 4n }], broadcast: true },
    } }]);
    const authority = workers > 0 ? new TsAccountWorkerAuthority(env, workers) : null;
    try {
      const result = await runAccountAuthorityEntityStage(env, authority ? {
        ownerEntityId: left, ownerSignerId: signer, provider: authority.provider,
        occurrence: { kind: 'runtime-input', inputIndex: 0 }, deferProposal: false,
      } : null, () => applyEntityFrameWithMaterializedTestInfraContext(env, state, [
        signedEntityCommandTx(buildSignedEntityCommand(env, state, signer, [command])),
      ], 2_000));
      expect(result.newState.settlementContinuations?.has(right)).toBe(true);
      expect(selectSettlementContinuation(result.newState)).toEqual({ kind: 'wait', counterpartyId: right });
    } finally { await authority?.close(); }
  });

  test('continuation waits for its matching batch receipt and then selects its exact ready workspace', async () => {
    const jurisdiction = makeJurisdiction('settlement-transition', 31337, 'a1', 'b2');
    const state = makeState(LEFT, addr('31'), jurisdiction, RIGHT);
    const account = writableAccount(state, RIGHT);
    const workspace = {
      workspaceHash: '',
      ops: [{ type: 'c2r' as const, tokenId: 1, amount: 4n }],
      lastModifiedByLeft: true,
      status: 'ready_to_submit' as const,
      revision: 1,
      createdAt: 1,
      lastUpdatedAt: 2,
      executorIsLeft: true,
    };
    workspace.workspaceHash = createSettlementWorkspaceHash(account.state, workspace);
    account.state.settlementWorkspace = workspace;
    state.settlementContinuations = new Map([[
      RIGHT,
      {
        workspaceHash: workspace.workspaceHash,
        actions: [{ type: 'r2e', receivingEntity: externalWallet, tokenId: 1, amount: 4n }],
        broadcast: true,
      },
    ]]);

    const executable = {
      kind: 'execute',
      counterpartyId: RIGHT,
      txs: [
        {
          type: 'settle_execute',
          data: { counterpartyEntityId: RIGHT, disableC2RShortcut: true },
        },
        {
          type: 'r2e',
          data: { receivingEntity: externalWallet, tokenId: 1, amount: 4n },
        },
        { type: 'j_broadcast', data: {} },
      ],
    };
    expect(selectSettlementContinuation(state)).toEqual(executable);

    // A recovered batch leaves first and may spend the same reserve.
    state.jBatchState = { ...initJBatch(), recoveryBatches: [createEmptyBatch()] };
    expect(selectSettlementContinuation(state)).toEqual({ kind: 'wait', counterpartyId: RIGHT });

    const unrelatedBatch = createEmptyBatch();
    unrelatedBatch.reserveToReserve.push({ receivingEntity: entity('55'), tokenId: 1, amount: 1n });
    const encodedBatch = encodeJBatch(unrelatedBatch);
    const batchHash = keccak256(encodedBatch);
    state.jBatchState = initJBatch();
    state.jBatchState.sentBatch = {
      batch: unrelatedBatch, encodedBatch, batchHash, entityNonce: 2,
      firstSubmittedAt: 1, lastSubmittedAt: 1, submitAttempts: 1,
    };
    state.jBatchState.status = 'sent';
    expect(selectSettlementContinuation(state)).toEqual({ kind: 'wait', counterpartyId: RIGHT });
    await applyHankoBatchProcessedEvent({
      newState: state, blockNumber: 3,
      event: { type: 'HankoBatchProcessed', data: { entityId: LEFT, batchHash: entity('66'), nonce: 1 } },
    });
    expect(selectSettlementContinuation(state)).toEqual({ kind: 'wait', counterpartyId: RIGHT });
    await applyHankoBatchProcessedEvent({
      newState: state, blockNumber: 4,
      event: { type: 'HankoBatchProcessed', data: { entityId: LEFT, batchHash, nonce: 2 } },
    });
    expect(state.jBatchState.sentBatch).toBeUndefined();
    expect(state.jBatchState.entityNonce).toBe(2);
    expect(selectSettlementContinuation(state)).toEqual(executable);
    expect(state.settlementContinuations.has(RIGHT)).toBe(true);

    state.jBatchState = initJBatch();
    state.jBatchState.batch.reserveToReserve.push({
      receivingEntity: entity('55'),
      tokenId: 1,
      amount: 1n,
    });
    expect(selectSettlementContinuation(state)).toEqual({
      kind: 'wait',
      counterpartyId: RIGHT,
    });

    state.jBatchState = initJBatch();
    account.state.settlementWorkspace = { ...workspace, memo: 'collision' };
    account.state.settlementWorkspace.workspaceHash = createSettlementWorkspaceHash(
      account.state,
      account.state.settlementWorkspace,
    );
    expect(selectSettlementContinuation(state)).toEqual({
      kind: 'discard',
      counterpartyId: RIGHT,
      reason: 'workspace_changed',
    });
  });

  test('settle_transition rejects collateral withdrawal backed only by credit before committing a workspace', async () => {
    for (const byLeft of [true, false]) {
      const account = makeAccount(LEFT, RIGHT);
      const before = account.state;
      const result = await applyAccountTxToMutableReplica(account, {
        type: 'settle_transition',
        data: { kind: 'upsert', revision: 1, executorIsLeft: !byLeft,
          ops: [{ type: 'c2r', tokenId: 1, amount: 1n }] },
      }, byLeft, 1_000);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('Expected invalid collateral withdrawal rejection');
      expect(result.rejection.message).toBe('SETTLEMENT_PROJECTED_COLLATERAL_RANGE:token=1');
      expect(account.state).toEqual(before);
      expect(account.state.settlementWorkspace).toBeUndefined();
    }
  });

  test('an Account frame creates the workspace and its holds without Entity-local prestate', async () => {
    const account = makeAccount(LEFT, RIGHT);
    putDelta(account, { ...account.state.deltas.get(1)!, collateral: 100n, ondelta: 100n });

    const result = await upsert(account, {
      revision: 1,
      ops: [{ type: 'c2r', tokenId: 1, amount: 4n }],
      executorIsLeft: false,
      memo: 'frame-only proposal',
    });

    expect(result.ok).toBe(true);
    expect(account.state.settlementWorkspace).toMatchObject({
      revision: 1,
      lastModifiedByLeft: true,
      executorIsLeft: false,
      memo: 'frame-only proposal',
      status: 'awaiting_counterparty',
    });
    expect(account.state.settlementWorkspace?.workspaceHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(account.state.deltas.get(1)?.leftHold).toBe(4n);
  });

  test('invalid user settlement is evicted without halting Account proposal processing', async () => {
    const account = makeAccount(LEFT, RIGHT);
    account.mempool.push({ type: 'settle_transition', data: {
      kind: 'upsert', revision: 1, executorIsLeft: true,
      ops: [{ type: 'c2r', tokenId: 1, amount: 1n }],
    } });
    const result = await proposeAccountFrame(
      createAccountConsensusContext(createEmptyEnv('invalid-settlement-eviction')), account, 1_000,
    );
    expect(result).toMatchObject({ ok: true, outcome: 'idle', proposalDroppedTransactions: [{
      index: 0, disposition: 'removed', message: 'SETTLEMENT_PROJECTED_COLLATERAL_RANGE:token=1',
    }] });
    expect(account.mempool).toHaveLength(0);
    expect(account.state.settlementWorkspace).toBeUndefined();
    expect((await upsert(account, { revision: 1, executorIsLeft: true,
      ops: [{ type: 'r2c', tokenId: 1, amount: 1n }],
    })).ok).toBe(true);
  });

  test('peer-signed frame with a credit-only collateral withdrawal is a typed failure, not a Runtime halt', async () => {
    const account = makeAccount(LEFT, RIGHT);
    account.currentFrame.accountStateRoot = computeAccountStateRoot(account.state);
    const frame = {
      height: 1,
      timestamp: 1_000,
      jHeight: 0,
      accountTxs: [transition({ kind: 'upsert', revision: 1, executorIsLeft: false,
        ops: [{ type: 'c2r', tokenId: 1, amount: 1n }] })],
      prevFrameHash: 'genesis',
      accountStateRoot: computeAccountStateRoot(account.state),
      deltas: [],
      stateHash: '',
      byLeft: false,
    };
    frame.stateHash = computeFrameHash(frame);
    const context = {
      ...createAccountConsensusContext(createEmptyEnv('peer-invalid-settlement-frame')),
      verifyHanko: async (_hanko: string, _hash: string, expectedEntityId: string) =>
        ({ valid: true, entityId: expectedEntityId }),
    };
    const before = safeStringify(account);

    const result = await applyAccountInput(context, account, {
      kind: 'ack_frame',
      fromEntityId: RIGHT,
      toEntityId: LEFT,
      domain: { ...account.state.domain },
      disputeConfig: { ...account.state.disputeConfig },
      watchSeed: account.state.watchSeed,
      proposal: { frame, frameHanko: `0x${'66'.repeat(65)}` },
    });

    expect(result.ok).toBe(false);
    expect('committedFrames' in result).toBe(false);
    expect(accountInputFailureMessage(result)).toContain('SETTLEMENT_PROJECTED_COLLATERAL_RANGE:token=1');
    expect(safeStringify(account)).toBe(before);
    expect(account.state.settlementWorkspace).toBeUndefined();
  });

  test('safe counterparty auto-approval starts only after the upsert Account frame commits', async () => {
    const env = createEmptyEnv('settlement-transition-committed-auto-approve');
    const jurisdiction = makeJurisdiction('settlement-transition', 31337, 'a1', 'b2');
    const leftSigner = registerTestSigner(env, 'settlement-transition-committed-auto-approve', '1');
    const rightSigner = registerTestSigner(env, 'settlement-transition-committed-auto-approve', '2');
    const leftState = makeState(LEFT, leftSigner, jurisdiction, RIGHT);
    const rightState = makeState(RIGHT, rightSigner, jurisdiction, LEFT);
    const rightSecondSigner = addr('33');
    rightState.config.validators = [rightSigner, rightSecondSigner];
    rightState.config.shares = { [rightSigner]: 1n, [rightSecondSigner]: 1n };
    rightState.config.threshold = 2n;
    addReplica(env, leftState, leftSigner);
    addReplica(env, rightState, rightSigner);
    const tx = transition({
      kind: 'upsert',
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: true,
    });

    expect(rightState.accounts.get(LEFT)?.state.settlementWorkspace).toBeUndefined();
    const { result: applied, account: rightAccount } = await applyOnEntity(rightState, LEFT, tx, true);
    expect(applied.ok).toBe(true);
    expect(rightAccount.state.settlementWorkspace?.rightHanko).toBeUndefined();

    const followup = await processCommittedSettlementTransitionFollowup(
      rightAccount,
      tx,
      {
        ...rightAccount.currentFrame,
        height: 1,
        timestamp: 1_000,
        accountTxs: [tx],
      },
      true,
      LEFT,
      rightState,
      env,
    );

    // Auto-approval records exact intent. Consensus materializes its nonce and
    // secondary hashes only after every earlier Account transition drains.
    expect(rightAccount.state.settlementWorkspace?.rightHanko).toBeUndefined();
    expect(followup.outputs).toEqual([]);
    expect(followup.accountTxs).toEqual([]);
    expect(followup.hashesToSign).toEqual([]);
    expect(rightState.deferredAccountProposals?.get(LEFT))
      .toBe(rightAccount.state.settlementWorkspace?.workspaceHash);

    // The peer replaces its workspace before our approval materializes. The
    // stale deferral yields to the newly committed workspace; it used to throw
    // SETTLEMENT_APPROVAL_ALREADY_DEFERRED after commit and halt the Runtime.
    const firstHash = rightAccount.state.settlementWorkspace!.workspaceHash;
    const replacement = transition({
      kind: 'upsert',
      revision: 2,
      previousWorkspaceHash: firstHash,
      ops: [{ type: 'r2r', tokenId: 1, amount: 3n }],
      executorIsLeft: true,
    });
    const { result: replaced, account: replacedAccount } =
      await applyOnEntity(rightState, LEFT, replacement, true);
    expect(replaced.ok).toBe(true);
    await processCommittedSettlementTransitionFollowup(
      replacedAccount,
      replacement,
      { ...replacedAccount.currentFrame, height: 2, timestamp: 1_001, accountTxs: [replacement] },
      true,
      LEFT,
      rightState,
      env,
    );
    const secondHash = replacedAccount.state.settlementWorkspace!.workspaceHash;
    expect(secondHash).not.toBe(firstHash);
    expect(rightState.deferredAccountProposals?.get(LEFT)).toBe(secondHash);
  });

  test('pure debt forgiveness is never classified as safe for automatic approval', async () => {
    const pureForgiveness = makeAccount(LEFT, RIGHT);
    expect((await upsert(pureForgiveness, {
      revision: 1,
      ops: [{ type: 'forgive', leftIsDebtor: true, tokenId: 1, debtIndex: 0, createdSeq: 1n }],
      executorIsLeft: true,
    })).ok).toBe(true);
    expect(canAutoApproveWorkspace(pureForgiveness.state.settlementWorkspace!, false, pureForgiveness)).toBe(false);
  });

  test('a committed rawDiff never auto-attaches a Hanko for its counterparty', async () => {
    const env = createEmptyEnv('settlement-transition-raw-diff-manual-only');
    const jurisdiction = makeJurisdiction('settlement-transition', 31337, 'a1', 'b2');
    const leftSigner = registerTestSigner(env, 'settlement-transition-raw-diff-manual-only', '1');
    const rightSigner = registerTestSigner(env, 'settlement-transition-raw-diff-manual-only', '2');
    const leftState = makeState(LEFT, leftSigner, jurisdiction, RIGHT);
    const rightState = makeState(RIGHT, rightSigner, jurisdiction, LEFT);
    addReplica(env, leftState, leftSigner);
    addReplica(env, rightState, rightSigner);
    const tx = transition({
      kind: 'upsert',
      revision: 1,
      ops: [{
        type: 'rawDiff',
        tokenId: 1,
        leftDiff: 0n,
        rightDiff: 0n,
        collateralDiff: 0n,
        ondeltaDiff: 1n,
      }],
      executorIsLeft: true,
    });

    const { result: applied, account: rightAccount } = await applyOnEntity(rightState, LEFT, tx, true);
    expect(applied.ok).toBe(true);
    expect(canAutoApproveWorkspace(rightAccount.state.settlementWorkspace!, false, rightAccount)).toBe(false);

    const followup = await processCommittedSettlementTransitionFollowup(
      rightAccount,
      tx,
      {
        ...rightAccount.currentFrame,
        height: 1,
        timestamp: 1_000,
        accountTxs: [tx],
      },
      true,
      LEFT,
      rightState,
      env,
    );

    expect(followup).toEqual({ outputs: [], accountTxs: [], hashesToSign: [] });
    expect(rightState.deferredAccountProposals?.has(LEFT) ?? false).toBe(false);
    expect(rightAccount.state.settlementWorkspace?.rightHanko).toBeUndefined();
  });

  test('settlement ops reject token ids outside the canonical Account domain', async () => {
    const account = makeAccount(LEFT, RIGHT);
    const result = await upsert(account, {
      revision: 1,
      ops: [{ type: 'forgive', leftIsDebtor: true, tokenId: TOKENS.MAX_TOKEN_ID + 1, debtIndex: 0, createdSeq: 1n }],
      executorIsLeft: true,
    });

    expect(result.ok).toBe(false);
    expect(result.ok ? undefined : result.rejection.message).toContain('SETTLEMENT_TOKEN_INVALID');
    expect(account.state.settlementWorkspace).toBeUndefined();
  });

  test('settlement projection bounds new token rows and preserves default credit policy', () => {
    const account = makeAccount(LEFT, RIGHT);
    const projected = projectSettlementDeltaOverrides(account, [], [{ leftIsDebtor: true, tokenId: 9, debtIndex: 0, createdSeq: 1n }]);
    const projectedDelta = projected.get(9);
    const defaultCredit = getDefaultCreditLimit(9);
    expect(projectedDelta?.leftCreditLimit).toBe(defaultCredit);
    expect(projectedDelta?.rightCreditLimit).toBe(defaultCredit);
    expect(account.state.deltas.has(9)).toBe(false);

    for (let tokenId = 2; tokenId <= LIMITS.MAX_ACCOUNT_TOKEN_ROWS; tokenId += 1) {
      putDelta(account, createDefaultDelta(tokenId));
    }
    expect(account.state.deltas.size).toBe(LIMITS.MAX_ACCOUNT_TOKEN_ROWS);
    expect(() => projectSettlementDeltaOverrides(account, [], [{ leftIsDebtor: true, tokenId: TOKENS.MAX_TOKEN_ID, debtIndex: 0, createdSeq: 1n }]))
      .toThrow('ACCOUNT_DELTA_ROW_LIMIT_EXCEEDED:insert');
    expect(account.state.deltas.size).toBe(LIMITS.MAX_ACCOUNT_TOKEN_ROWS);
    expect(account.state.deltas.has(TOKENS.MAX_TOKEN_ID)).toBe(false);
  });

  test('pure forgiveness pre-signs a post-settlement proof containing the newly observed token slot', async () => {
    const jurisdiction = makeJurisdiction('settlement-forgiveness-proof', 31337, 'a8', 'b9');
    const state = makeState(LEFT, addr('38'), jurisdiction, RIGHT);
    const tokenId = 9;
    expect(state.accounts.get(RIGHT)?.state.deltas.has(tokenId)).toBe(false);
    const before = buildAccountProofBody(state.accounts.get(RIGHT)!, TEST_CLAUSE_EVALUATOR).proofBodyHash;
    expect((await upsertOnState(state, RIGHT, {
      revision: 1,
      ops: [{ type: 'forgive', leftIsDebtor: true, tokenId, debtIndex: 0, createdSeq: 1n }],
      executorIsLeft: true,
    })).ok).toBe(true);
    const account = writableAccount(state, RIGHT);

    const env = createEmptyEnv('settlement-forgiveness-proof');
    installProofStack(env, state);
    const draft = buildSettlementHankoDraft(account, state, RIGHT, env).tx;
    if (draft.type !== 'settle_transition' || draft.data.kind !== 'hanko') {
      throw new Error('TEST_FORGIVENESS_SETTLEMENT_HANKO_MISSING');
    }
    const expected = forkAccountReplicaShell(account);
    putDelta(expected, createDefaultDelta(tokenId));
    expect(draft.data.postProof.proofBodyHash)
      .toBe(buildAccountProofBody(expected, TEST_CLAUSE_EVALUATOR).proofBodyHash);
    expect(draft.data.postProof.proofBodyHash)
      .not.toBe(before);
    expect(account.state.deltas.has(tokenId)).toBe(true);
    expect(draft.data.postProof.proofBodyHash)
      .toBe(buildAccountProofBody(account, TEST_CLAUSE_EVALUATOR).proofBodyHash);
  });

  test('a first settlement Hanko cannot choose the post-settlement proposer side', async () => {
    // Both builders use workspace.lastModifiedByLeft. Accepting the other side
    // pinned a proof our deferred counter-Hanko could never match, and
    // POST_SETTLEMENT_PROOF_PIN_MISMATCH halted the Runtime after commit.
    const jurisdiction = makeJurisdiction('settlement-proposer-pin', 31337, 'ac', 'bd');
    const state = makeState(LEFT, addr('3a'), jurisdiction, RIGHT);
    expect((await upsertOnState(state, RIGHT, {
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: true,
    })).ok).toBe(true);
    const account = writableAccount(state, RIGHT);
    const env = createEmptyEnv('settlement-proposer-pin');
    installProofStack(env, state);
    const draft = buildSettlementHankoDraft(account, state, RIGHT, env).tx;
    if (draft.type !== 'settle_transition' || draft.data.kind !== 'hanko') {
      throw new Error('TEST_SETTLEMENT_HANKO_DRAFT_MISSING');
    }
    const modifierIsLeft = account.state.settlementWorkspace!.lastModifiedByLeft;
    expect(draft.data.postProof.proposerIsLeft).toBe(modifierIsLeft);
    const forged = transition({
      ...draft.data,
      postProof: { ...draft.data.postProof, proposerIsLeft: !modifierIsLeft, hanko: '0x1234' },
      settlementHanko: '0x5678',
    });
    const result = await applyAccountTxToMutableReplica(account, forged, true, 2_000, 0, false, env);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected post-settlement proposer rejection');
    expect(result.rejection.message)
      .toBe(`POST_SETTLEMENT_PROOF_PROPOSER_MISMATCH:${!modifierIsLeft}:${modifierIsLeft}`);
    expect(account.state.settlementWorkspace?.postSettlementDisputeProof).toBeUndefined();
  });

  test('pure-forgiveness AccountSettled finality activates the exact projected recovery proof', async () => {
    const jurisdiction = makeJurisdiction('settlement-forgiveness-finality', 31337, 'aa', 'bb');
    const state = makeState(LEFT, addr('39'), jurisdiction, RIGHT);
    const tokenId = 9;
    expect((await upsertOnState(state, RIGHT, {
      revision: 1,
      ops: [{ type: 'forgive', leftIsDebtor: true, tokenId, debtIndex: 0, createdSeq: 1n }],
      executorIsLeft: true,
    })).ok).toBe(true);
    const account = writableAccount(state, RIGHT);
    const env = createEmptyEnv('settlement-forgiveness-finality');
    installProofStack(env, state);
    const draft = buildSettlementHankoDraft(account, state, RIGHT, env).tx;
    if (draft.type !== 'settle_transition' || draft.data.kind !== 'hanko') {
      throw new Error('TEST_FORGIVENESS_SETTLEMENT_HANKO_MISSING');
    }
    const workspace = account.state.settlementWorkspace!;
    workspace.nonceAtSign = draft.data.settlementNonce;
    workspace.settlementHash = draft.data.settlementHash;
    workspace.leftHanko = '0x1234';
    workspace.rightHanko = '0x5678';
    workspace.postSettlementDisputeProof = {
      ...draft.data.postProof,
      leftHanko: '0x9abc',
      rightHanko: '0xdef0',
    };
    const event = accountSettledEvent(draft.data.settlementNonce);
    event.data.tokenId = tokenId;

    applyFinalizedAccountJEvents(account, RIGHT, [event], TEST_CLAUSE_EVALUATOR);

    expect(account.state.deltas.has(tokenId)).toBe(true);
    expect(account.currentDisputeProofBodyHash).toBe(draft.data.postProof.proofBodyHash);
    expect(account.counterpartyDisputeProofBodyHash).toBe(draft.data.postProof.proofBodyHash);
    expect(account.currentDisputeProofNonce).toBe(draft.data.postProof.nonce);
    expect(account.state.settlementWorkspace).toBeUndefined();
  });

  test('a mixed workspace containing debt forgiveness always requires explicit approval', async () => {
    const mixedForgiveness = makeAccount(LEFT, RIGHT);
    expect((await upsert(mixedForgiveness, {
      revision: 1,
      ops: [
        { type: 'r2r', tokenId: 1, amount: 4n },
        { type: 'forgive', leftIsDebtor: true, tokenId: 1, debtIndex: 0, createdSeq: 1n },
      ],
      executorIsLeft: true,
    })).ok).toBe(true);
    expect(canAutoApproveWorkspace(mixedForgiveness.state.settlementWorkspace!, false, mixedForgiveness)).toBe(false);
  });

  test('duplicate execute is a typed rejection that preserves signed settlement and queued work', async () => {
    const env = createEmptyEnv('settlement-duplicate-execute');
    const jurisdiction = makeJurisdiction('settlement-duplicate-execute', 31337, 'a1', 'b2');
    const signer = registerTestSigner(env, 'settlement-duplicate-execute', '1');
    const state = makeState(LEFT, signer, jurisdiction, RIGHT);
    const account = await signedWorkspaceAccount(7);
    account.mempool.push(transition({
      kind: 'submit', revision: 1,
      workspaceHash: account.state.settlementWorkspace!.workspaceHash,
    }));
    openWritableEntityAccounts(state).set(RIGHT, account);
    sealWritableAccounts(state);
    const beforeRoot = computeCanonicalEntityConsensusStateHash(state);
    const beforeAccount = forkAccountReplicaShell(account);

    const execution = handleSettleExecute(state, {
      type: 'settle_execute', data: { counterpartyEntityId: RIGHT },
    }, env);
    await expect(execution).rejects.toBeInstanceOf(FailureDispositionError);
    await expect(execution).rejects.toMatchObject({
      disposition: 'reject', code: 'SETTLEMENT_TRANSITION_ALREADY_PENDING',
    });
    expect(computeCanonicalEntityConsensusStateHash(state)).toBe(beforeRoot);
    expect(state.accounts.get(RIGHT)).toEqual(beforeAccount);
    expect(state.jBatchState).toBeUndefined();
  });

  test('stale approvals, wrong executors and signed cancellations refuse only the request', async () => {
    const env = createEmptyEnv('settlement-transition-non-executor');
    const jurisdiction = makeJurisdiction('settlement-transition', 31337, 'a1', 'b2');
    const leftSigner = registerTestSigner(env, 'settlement-transition-non-executor', '1');
    const leftState = makeState(LEFT, leftSigner, jurisdiction, RIGHT);
    addReplica(env, leftState, leftSigner);
    expect((await upsertOnState(leftState, RIGHT, {
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: false,
    })).ok).toBe(true);
    const account = writableAccount(leftState, RIGHT);
    account.state.settlementWorkspace!.rightHanko = '0x1234';
    account.state.settlementWorkspace!.nonceAtSign = 1;
    account.state.settlementWorkspace!.settlementHash = `0x${'91'.repeat(32)}`;

    for (const [tx, reason] of [
      [{ type: 'settle_execute', data: { counterpartyEntityId: RIGHT, disableC2RShortcut: true } }, 'SETTLEMENT_EXECUTOR_MISMATCH'],
      [{ type: 'settle_approve', data: { counterpartyEntityId: RIGHT, workspaceHash: entity('98') } }, 'SETTLEMENT_APPROVAL_WORKSPACE_HASH_MISMATCH'],
      [{ type: 'settle_reject', data: { counterpartyEntityId: RIGHT } }, 'SETTLEMENT_REJECT_SIGNED_FORBIDDEN'],
    ] satisfies [EntityTx, string][]) {
      const rejected = await applyEntityTx(env, leftState, tx);
      expect(rejected.skippedError).toContain(reason);
      expect(rejected.newState).toBe(leftState);
      expect(rejected.candidateEffects).toEqual([]);
      expect(rejected.storageChanges).toEqual([]);
    }

    expect(leftState.jBatchState).toBeUndefined();
    expect(account.mempool).toHaveLength(0);
  });

  test('elected executor rejects a signed workspace missing its exact nonce before J batch mutation', async () => {
    const env = createEmptyEnv('settlement-transition-missing-signed-nonce');
    const jurisdiction = makeJurisdiction('settlement-transition', 31337, 'a1', 'b2');
    const leftSigner = registerTestSigner(env, 'settlement-transition-missing-signed-nonce', '1');
    const leftState = makeState(LEFT, leftSigner, jurisdiction, RIGHT);
    addReplica(env, leftState, leftSigner);
    expect((await upsertOnState(leftState, RIGHT, {
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: true,
    })).ok).toBe(true);
    const account = writableAccount(leftState, RIGHT);
    account.state.settlementWorkspace!.rightHanko = '0x1234';
    account.state.settlementWorkspace!.settlementHash = `0x${'92'.repeat(32)}`;

    await expect(handleSettleExecute(leftState, {
      type: 'settle_execute',
      data: { counterpartyEntityId: RIGHT, disableC2RShortcut: true },
    }, env)).rejects.toThrow('SETTLEMENT_SIGNED_NONCE_MISSING');

    expect(leftState.jBatchState).toBeUndefined();
    expect(account.mempool).toHaveLength(0);
  });

  test('elected executor rejects a signed workspace missing its exact hash before J batch mutation', async () => {
    const env = createEmptyEnv('settlement-transition-missing-signed-hash');
    const jurisdiction = makeJurisdiction('settlement-transition', 31337, 'a1', 'b2');
    const leftSigner = registerTestSigner(env, 'settlement-transition-missing-signed-hash', '1');
    const leftState = makeState(LEFT, leftSigner, jurisdiction, RIGHT);
    addReplica(env, leftState, leftSigner);
    expect((await upsertOnState(leftState, RIGHT, {
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: true,
    })).ok).toBe(true);
    const account = writableAccount(leftState, RIGHT);
    account.state.settlementWorkspace!.rightHanko = '0x1234';
    account.state.settlementWorkspace!.nonceAtSign = 1;

    await expect(handleSettleExecute(leftState, {
      type: 'settle_execute',
      data: { counterpartyEntityId: RIGHT, disableC2RShortcut: true },
    }, env)).rejects.toThrow('SETTLEMENT_SIGNED_HASH_MISSING');

    expect(leftState.jBatchState).toBeUndefined();
    expect(account.mempool).toHaveLength(0);
  });

  test('the executor receives the settlement Hanko only after its own new proof is pinned', async () => {
    const rightEnv = createEmptyEnv('settlement-transition-post-proof-wire');
    const jurisdiction = makeJurisdiction('settlement-transition', 31337, 'a1', 'b2');
    const signerA = registerTestSigner(rightEnv, 'settlement-transition-post-proof-wire', '1');
    const signerB = registerTestSigner(rightEnv, 'settlement-transition-post-proof-wire', '2');
    const entityA = generateLazyEntityId([signerA], 1n).toLowerCase();
    const entityB = generateLazyEntityId([signerB], 1n).toLowerCase();
    const [leftEntity, rightEntity] = entityA < entityB ? [entityA, entityB] : [entityB, entityA];
    const leftSigner = leftEntity === entityA ? signerA : signerB;
    const rightSigner = rightEntity === entityA ? signerA : signerB;
    const rightState = makeState(rightEntity, rightSigner, jurisdiction, leftEntity);
    const leftState = makeState(leftEntity, leftSigner, jurisdiction, rightEntity);
    addReplica(rightEnv, rightState, rightSigner);
    addReplica(rightEnv, leftState, leftSigner);
    installProofStack(rightEnv, rightState);
    const tx = transition({
      kind: 'upsert',
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: true,
    });
    expect((await applyEntityAccountTx(rightState, leftEntity, tx, true, 1_000)).ok).toBe(true);
    expect((await applyEntityAccountTx(leftState, rightEntity, tx, true, 1_000)).ok).toBe(true);
    const workspaceOf = (state: EntityState, peer: string) => state.accounts.get(peer)!.state.settlementWorkspace!;
    const workspaceHash = workspaceOf(leftState, rightEntity).workspaceHash;

    const approval = await commitHankoStep(rightEnv, rightState, leftState, 2_000);
    expect(approval.signs).toEqual(['dispute']);
    expect(approval.data).toMatchObject({ settlementNonce: 1, postProof: { nonce: 2 } });
    expect(approval.data.postProof.hanko).toBeDefined();
    // An executor that falls silent here holds nothing it can broadcast.
    expect(approval.data.settlementHash).toBeUndefined();
    expect(workspaceOf(leftState, rightEntity)).toMatchObject({ status: 'awaiting_counterparty' });
    expect(workspaceOf(leftState, rightEntity).rightHanko).toBeUndefined();
    const { settlementHash } = workspaceOf(leftState, rightEntity);
    const [settlementHanko] = await signEntityHashes(rightEnv, rightEntity, rightSigner, [settlementHash!]);
    const early = transition({ ...approval.data, settlementHash, settlementHanko });
    for (const [state, peer] of [[leftState, rightEntity], [rightState, leftEntity]] as const) {
      const context = createAccountConsensusContext(rightEnv);
      expect(await applyEntityAccountTx(state, peer, early, false, 2_001, context)).toMatchObject({
        ok: false,
        rejection: { message: expect.stringContaining('SETTLEMENT_RELEASE_BEFORE_EXECUTOR_PROOF') },
      });
    }

    expect(leftState.deferredAccountProposals?.get(rightEntity)).toBe(workspaceHash);
    expect(rightState.deferredAccountProposals?.has(leftEntity) ?? false).toBe(false);
    const executor = await commitHankoStep(rightEnv, leftState, rightState, 3_000);
    expect(executor.signs).toEqual(['dispute']);
    expect(executor.data.settlementHash).toBeUndefined();
    expect(workspaceOf(rightState, leftEntity).status).toBe('awaiting_counterparty');

    expect(rightState.deferredAccountProposals?.get(leftEntity)).toBe(workspaceHash);
    const release = await commitHankoStep(rightEnv, rightState, leftState, 4_000);
    expect(release.signs).toEqual(['settlement']);
    expect(release.data.settlementHanko).toBeDefined();
    expect(release.data.postProof.hanko).toBe(approval.data.postProof.hanko);

    const finalized = workspaceOf(leftState, rightEntity);
    expect(finalized.status).toBe('ready_to_submit');
    expect(finalized.leftHanko).toBeUndefined();
    expect(finalized.rightHanko).toBeDefined();
    expect(finalized.postSettlementDisputeProof?.leftHanko).toBeDefined();
    expect(finalized.postSettlementDisputeProof?.rightHanko).toBeDefined();
    expect(workspaceOf(rightState, leftEntity)).toEqual(finalized);
  });

  test('a registered local proposer verifies its Hanko against certified board authority', async () => {
    const env = createEmptyEnv('settlement-transition-registered-hanko');
    const jurisdiction = makeJurisdiction('settlement-transition-registered', 31337, 'a3', 'b4');
    const leftSigner = registerTestSigner(env, 'settlement-transition-registered-hanko', '1');
    const rightSigner = registerTestSigner(env, 'settlement-transition-registered-hanko', '2');
    const leftEntity = generateNumberedEntityId(2).toLowerCase();
    const rightEntity = generateLazyEntityId([rightSigner], 1n).toLowerCase();
    const leftState = makeState(leftEntity, leftSigner, jurisdiction, rightEntity);
    const rightState = makeState(rightEntity, rightSigner, jurisdiction, leftEntity);
    addReplica(env, leftState, leftSigner);
    addReplica(env, rightState, rightSigner);
    installProofStack(env, leftState);
    const registeredBoardHash = generateLazyEntityId([leftSigner], 1n).toLowerCase();
    installRegisteredBoard(
      env,
      leftState,
      jurisdiction,
      registeredBoardHash,
    );
    installRegisteredBoard(
      env,
      rightState,
      jurisdiction,
      registeredBoardHash,
      leftEntity,
    );
    expect(resolveObserverCertifiedBoardHash(
      rightState,
      getCertifiedBoardNodeStore(env),
      leftEntity,
    )).toBe(registeredBoardHash);

    const upsertTx = transition({
      kind: 'upsert',
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: false,
    });
    expect((await applyEntityAccountTx(leftState, rightEntity, upsertTx, false, 1_000)).ok).toBe(true);
    expect((await applyEntityAccountTx(rightState, leftEntity, upsertTx, false, 1_000)).ok).toBe(true);

    await commitHankoStep(env, rightState, leftState, 1_500);
    const hankoDraft = buildSettlementHankoDraft(leftState.accounts.get(rightEntity)!, leftState, rightEntity, env);
    expect(hankoDraft.hashesToSign.map(({ type }) => type)).toEqual(['settlement', 'dispute']);
    const draft = hankoDraft.tx;
    if (draft?.type !== 'settle_transition' || draft.data.kind !== 'hanko') {
      throw new Error('TEST_REGISTERED_SETTLEMENT_HANKO_MISSING');
    }
    const hankoState = leftState;
    const hankoTx = await attachSettlementHankoWitness(
      env,
      hankoState,
      rightEntity,
      draft,
      hankoDraft.hashesToSign,
      1,
    );
    const result = await applyEntityAccountTx(
      hankoState,
      rightEntity,
      hankoTx,
      true,
      2_000,
      createAccountConsensusContext(env, hankoState),
    );
    expect(result).toMatchObject({ ok: true });
    expect(hankoState.accounts.get(rightEntity)!.state.settlementWorkspace?.leftHanko).toBeDefined();
    const receiverResult = await applyEntityAccountTx(
      rightState,
      leftEntity,
      hankoTx,
      true,
      2_000,
      createAccountConsensusContext(env, rightState),
      true,
      registeredBoardHash,
    );
    expect(receiverResult).toMatchObject({ ok: true });
  });

  test('only the final settlement transition in a committed Account frame can trigger approval', async () => {
    const env = createEmptyEnv('settlement-transition-final-frame-state');
    const jurisdiction = makeJurisdiction('settlement-transition', 31337, 'a1', 'b2');
    const leftSigner = registerTestSigner(env, 'settlement-transition-final-frame-state', '1');
    const rightSigner = registerTestSigner(env, 'settlement-transition-final-frame-state', '2');
    const leftState = makeState(LEFT, leftSigner, jurisdiction, RIGHT);
    const rightState = makeState(RIGHT, rightSigner, jurisdiction, LEFT);
    const rightSecondSigner = addr('34');
    rightState.config.validators = [rightSigner, rightSecondSigner];
    rightState.config.shares = { [rightSigner]: 1n, [rightSecondSigner]: 1n };
    rightState.config.threshold = 2n;
    addReplica(env, leftState, leftSigner);
    addReplica(env, rightState, rightSigner);
    const first = transition({
      kind: 'upsert',
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: false,
    });
    expect((await applyEntityAccountTx(rightState, LEFT, first, true, 1_000)).ok).toBe(true);
    const account = writableAccount(rightState, LEFT);
    const second = transition({
      kind: 'upsert',
      revision: 2,
      previousWorkspaceHash: account.state.settlementWorkspace!.workspaceHash,
      ops: [{ type: 'r2r', tokenId: 1, amount: 2n }],
      executorIsLeft: false,
    });
    expect((await applyEntityAccountTx(rightState, LEFT, second, true, 1_001)).ok).toBe(true);
    const afterSecond = writableAccount(rightState, LEFT);
    const frame = {
      ...afterSecond.currentFrame,
      height: 1,
      timestamp: 1_001,
      accountTxs: [first, second],
    };

    const staleFollowup = await processCommittedSettlementTransitionFollowup(
      afterSecond,
      first,
      frame,
      true,
      LEFT,
      rightState,
      env,
    );
    const finalFollowup = await processCommittedSettlementTransitionFollowup(
      afterSecond,
      second,
      frame,
      true,
      LEFT,
      rightState,
      env,
    );

    expect(staleFollowup).toEqual({ outputs: [], accountTxs: [], hashesToSign: [] });
    expect(finalFollowup.outputs).toEqual([]);
    expect(finalFollowup.accountTxs).toEqual([]);
    expect(finalFollowup.hashesToSign).toEqual([]);
    expect(rightState.deferredAccountProposals?.get(LEFT))
      .toBe(afterSecond.state.settlementWorkspace?.workspaceHash);
  });

  test('a multi-token update plans on owned leaves and publishes old-release/new-add atomically', async () => {
    const account = makeAccount(LEFT, RIGHT);
    putDelta(account, { ...account.state.deltas.get(1)!, collateral: 100n, ondelta: 100n });
    const token2 = createDefaultDelta(2);
    token2.collateral = 100n;
    token2.leftCreditLimit = 100n;
    token2.rightCreditLimit = 100n;
    const unrelated = createDefaultDelta(3);
    unrelated.leftHold = 9n;
    unrelated.rightHold = 8n;
    putDelta(account, token2);
    putDelta(account, unrelated);

    const first = await upsert(account, {
      revision: 1,
      ops: [
        { type: 'c2r', tokenId: 1, amount: 3n },
        {
          type: 'rawDiff',
          tokenId: 2,
          leftDiff: 0n,
          rightDiff: 2n,
          collateralDiff: -2n,
          ondeltaDiff: 0n,
        },
      ],
      executorIsLeft: false,
    });
    expect(first.ok).toBe(true);
    const firstHash = account.state.settlementWorkspace?.workspaceHash;
    expect(firstHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(account.state.deltas.get(1)?.leftHold).toBe(3n);
    expect(account.state.deltas.get(2)?.rightHold).toBe(2n);

    const invalid = await upsert(account, {
      revision: 2,
      previousWorkspaceHash: firstHash,
      ops: [
        { type: 'c2r', tokenId: 1, amount: 1n },
        {
          type: 'rawDiff',
          tokenId: 2,
          leftDiff: 0n,
          rightDiff: 10n ** 31n,
          collateralDiff: -(10n ** 31n),
          ondeltaDiff: 0n,
        },
      ],
      executorIsLeft: true,
    });

    expect(invalid.ok).toBe(false);
    expect(account.state.settlementWorkspace?.workspaceHash).toBe(firstHash);
    expect(account.state.settlementWorkspace?.revision).toBe(1);
    expect(account.state.deltas.get(1)?.leftHold).toBe(3n);
    expect(account.state.deltas.get(2)?.rightHold).toBe(2n);
    expect(account.state.deltas.get(3)?.leftHold).toBe(9n);
    expect(account.state.deltas.get(3)?.rightHold).toBe(8n);

    const valid = await upsert(account, {
      revision: 2,
      previousWorkspaceHash: firstHash,
      ops: [
        { type: 'c2r', tokenId: 1, amount: 1n },
        {
          type: 'rawDiff',
          tokenId: 2,
          leftDiff: 0n,
          rightDiff: 4n,
          collateralDiff: -4n,
          ondeltaDiff: 0n,
        },
      ],
      executorIsLeft: true,
    });

    expect(valid.ok).toBe(true);
    expect(account.state.settlementWorkspace?.revision).toBe(2);
    expect(account.state.settlementWorkspace?.workspaceHash).not.toBe(firstHash);
    expect(account.state.settlementWorkspace?.lastModifiedByLeft).toBe(true);
    expect(account.state.deltas.get(1)?.leftHold).toBe(1n);
    expect(account.state.deltas.get(2)?.rightHold).toBe(4n);
    expect(account.state.deltas.get(3)?.leftHold).toBe(9n);
    expect(account.state.deltas.get(3)?.rightHold).toBe(8n);
  });

  test('submit requires the elected executor and exact workspace hash, then releases only workspace holds', async () => {
    const account = makeAccount(LEFT, RIGHT);
    putDelta(account, { ...account.state.deltas.get(1)!, collateral: 100n, ondelta: 100n });
    putDelta(account, { ...account.state.deltas.get(1)!, rightHold: 7n });
    const first = await upsert(account, {
      revision: 1,
      ops: [{ type: 'c2r', tokenId: 1, amount: 4n }],
      executorIsLeft: false,
    });
    expect(first.ok).toBe(true);
    const workspaceHash = account.state.settlementWorkspace!.workspaceHash;
    const compiled = compileOps(account.state.settlementWorkspace!.ops, true);
    account.state.settlementWorkspace!.compiledDiffs = compiled.diffs;
    account.state.settlementWorkspace!.compiledForgiveDebts = compiled.forgiveDebts;
    account.state.settlementWorkspace!.leftHanko = '0x1234';
    account.state.settlementWorkspace!.nonceAtSign = 1;
    account.state.settlementWorkspace!.settlementHash = `0x${'41'.repeat(32)}`;
    account.state.settlementWorkspace!.postSettlementDisputeProof = {
      leftHanko: '0x5678',
      rightHanko: '0x9abc',
      disputeHash: `0x${'42'.repeat(32)}`,
      proofBodyHash: `0x${'43'.repeat(32)}`,
      nonce: 2,
      proposerIsLeft: true,
    };
    account.state.settlementWorkspace!.status = 'ready_to_submit';

    const wrongSide = await applyAccountTxToMutableReplica(account, transition({
      kind: 'submit',
      revision: 1,
      workspaceHash,
    }), true, 2_000);
    expect(wrongSide.ok).toBe(false);
    expect(account.state.settlementWorkspace?.status).toBe('ready_to_submit');
    expect(account.state.deltas.get(1)?.leftHold).toBe(4n);
    expect(account.state.deltas.get(1)?.rightHold).toBe(7n);

    const submitted = await applyAccountTxToMutableReplica(account, transition({
      kind: 'submit',
      revision: 1,
      workspaceHash,
    }), false, 2_001);
    expect(submitted.ok).toBe(true);
    expect(account.state.settlementWorkspace?.status).toBe('submitted');
    expect(account.state.deltas.get(1)?.leftHold).toBe(0n);
    expect(account.state.deltas.get(1)?.rightHold).toBe(7n);
  });

  test('clear derives releases from the exact active workspace and removes it atomically', async () => {
    const account = makeAccount(LEFT, RIGHT);
    putDelta(account, { ...account.state.deltas.get(1)!, collateral: 100n, ondelta: 100n });
    const first = await upsert(account, {
      revision: 1,
      ops: [{ type: 'c2r', tokenId: 1, amount: 4n }],
      executorIsLeft: false,
    });
    expect(first.ok).toBe(true);
    const workspaceHash = account.state.settlementWorkspace!.workspaceHash;

    const mismatched = await applyAccountTxToMutableReplica(account, transition({
      kind: 'clear',
      revision: 1,
      workspaceHash: `0x${'ff'.repeat(32)}`,
    }), false, 2_000);
    expect(mismatched.ok).toBe(false);
    expect(account.state.settlementWorkspace?.workspaceHash).toBe(workspaceHash);
    expect(account.state.deltas.get(1)?.leftHold).toBe(4n);

    const cleared = await applyAccountTxToMutableReplica(account, transition({
      kind: 'clear',
      revision: 1,
      workspaceHash,
    }), false, 2_001);
    expect(cleared.ok).toBe(true);
    expect(account.state.settlementWorkspace).toBeUndefined();
    expect(account.state.deltas.get(1)?.leftHold).toBe(0n);
  });

  test('a finalized disputed Account permanently rejects financial Account txs', async () => {
    const account = await signedWorkspaceAccount(10);
    const beforeOffdelta = account.state.deltas.get(1)?.offdelta;

    const payment = await applyAccountTxToMutableReplica(account, {
      type: 'direct_payment',
      data: {
        tokenId: 1,
        amount: 1n,
        route: [LEFT, RIGHT],
        fromEntityId: LEFT,
        toEntityId: RIGHT,
        deliveryMode: 'direct',
      },
    }, true, 2_000);
    expect(payment.ok).toBe(false);
    expect(payment.ok ? undefined : payment.rejection.message).toBe('SETTLEMENT_SIGNED_ACCOUNT_FROZEN:direct_payment');
    expect(payment.ok ? undefined : payment.rejection).toMatchObject({
      kind: 'settlement_signed_account_frozen',
      txType: 'direct_payment',
    });
    expect(account.state.deltas.get(1)?.offdelta).toBe(beforeOffdelta);

    account.status = 'disputed';
    const finalizedNonce = account.state.jNonce;
    const afterFinality = await applyAccountTxToMutableReplica(account, {
      type: 'direct_payment',
      data: {
        tokenId: 1,
        amount: 1n,
        route: [LEFT, RIGHT],
        fromEntityId: LEFT,
        toEntityId: RIGHT,
        deliveryMode: 'direct',
      },
    }, true, 2_001);
    expect(afterFinality.ok).toBe(false);
    expect(afterFinality.ok ? undefined : afterFinality.rejection.message).toBe('ACCOUNT_CLOSED_FOR_DISPUTE:status=disputed;tx=direct_payment');
    expect(account.status).toBe('disputed');
    expect(account.state.jNonce).toBe(finalizedNonce);
  });

  test('AccountSettled finality wins a submit retry race by releasing exact workspace holds', async () => {
    const account = makeAccount(LEFT, RIGHT);
    putDelta(account, { ...account.state.deltas.get(1)!, rightHold: 6n });
    const first = await upsert(account, {
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: false,
    });
    expect(first.ok).toBe(true);
    account.state.settlementWorkspace!.leftHanko = '0x1234';
    account.state.settlementWorkspace!.nonceAtSign = 1;
    account.state.settlementWorkspace!.settlementHash = `0x${'51'.repeat(32)}`;
    account.state.settlementWorkspace!.postSettlementDisputeProof = {
      leftHanko: '0x5678',
      rightHanko: '0x9abc',
      disputeHash: `0x${'52'.repeat(32)}`,
      proofBodyHash: buildAccountProofBody(account, TEST_CLAUSE_EVALUATOR).proofBodyHash,
      nonce: 2,
    };

    applyFinalizedAccountJEvents(account, RIGHT, [{
      type: 'AccountSettled',
      data: {
        leftEntity: LEFT,
        rightEntity: RIGHT,
        tokenId: 1,
        leftReserve: '0',
        rightReserve: '0',
        collateral: '0',
        ondelta: '0',
        nonce: 1,
      },
    }], TEST_CLAUSE_EVALUATOR);

    expect(account.state.settlementWorkspace).toBeUndefined();
    expect(account.state.deltas.get(1)?.leftHold).toBe(0n);
    expect(account.state.deltas.get(1)?.rightHold).toBe(6n);
    expect(account.state.jNonce).toBe(1);
  });

  /** A submitted token-1 settlement at nonce 1, and a claim of one block by both sides. */
  const submittedSettlement = async () => {
    const env = createEmptyEnv('settlement-transition-finalized-claim');
    const jurisdiction = makeJurisdiction('settlement-transition', 31337, 'a1', 'b2');
    const signer = addr('37');
    const state = makeState(LEFT, signer, jurisdiction, RIGHT);
    addReplica(env, state, signer);
    installProofStack(env, state);
    expect((await upsertOnState(state, RIGHT, {
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: false,
    })).ok).toBe(true);
    const account = writableAccount(state, RIGHT);
    account.state.settlementWorkspace!.leftHanko = '0x1234';
    account.state.settlementWorkspace!.status = 'submitted';
    account.state.settlementWorkspace!.nonceAtSign = 1;
    account.state.settlementWorkspace!.settlementHash = `0x${'70'.repeat(32)}`;
    account.state.settlementWorkspace!.postSettlementDisputeProof = {
      leftHanko: '0x5678',
      rightHanko: '0x9abc',
      disputeHash: `0x${'72'.repeat(32)}`,
      proofBodyHash: buildAccountProofBody(account, TEST_CLAUSE_EVALUATOR).proofBodyHash,
      nonce: 2,
    };
    const prepareClaim = (jHeight: number, tokenIds: number[]) => canonicalAccountJClaimTx({
      type: 'j_event_claim' as const,
      data: {
        jHeight,
        jBlockHash: `0x${String(jHeight).padStart(64, '0')}`,
        events: tokenIds.map(tokenId => ({
          type: 'AccountSettled' as const,
          data: {
            leftEntity: LEFT,
            rightEntity: RIGHT,
            tokenId,
            leftReserve: '0',
            rightReserve: '0',
            collateral: tokenId === 1 ? '0' : '1',
            ondelta: '0',
            nonce: 1,
          },
        })),
      },
    });
    const claimBlock = async (byLeft: boolean, jHeight: number, tokenIds: number[]) => {
      return applyAccountTxToMutableReplica(
        account, prepareClaim(jHeight, tokenIds), byLeft, 2_000, 0, false, createAccountConsensusContext(env),
      );
    };
    return { env, account, prepareClaim, claimBlock };
  };

  test('bilaterally finalized AccountSettled claim deletes the submitted optional workspace', async () => {
    const { account, claimBlock } = await submittedSettlement();
    expect((await claimBlock(true, 7, [1])).ok).toBe(true);
    expect((await claimBlock(false, 7, [1])).ok).toBe(true);

    expect(account.state.lastFinalizedJHeight).toBe(7);
    expect(account.state.pendingJClaims.size).toBe(0);
    expect(account.state.settlementWorkspace).toBeUndefined();
  });

  test('a later 1-wei deposit of another token cannot finalize before the settlement itself', async () => {
    const { account, claimBlock } = await submittedSettlement();
    expect((await claimBlock(true, 7, [1])).ok).toBe(true);
    expect((await claimBlock(true, 8, [2])).ok).toBe(true);
    // Block 8 carries the same nonce 1. Its finality would prune the claim of
    // block 7, so token 1 would keep collateral that the chain already paid out.
    const skipped = await claimBlock(false, 8, [2]);
    expect(skipped.ok).toBe(false);
    expect(!skipped.ok && skipped.rejection.message).toContain('J_CLAIM_SKIPS_SETTLEMENT:jHeight=8:token=1');
    expect(account.state.settlementWorkspace?.status).toBe('submitted');
    expect(account.state.lastFinalizedJHeight).toBe(0);

    expect((await claimBlock(false, 7, [1])).ok).toBe(true);
    expect(account.state.settlementWorkspace).toBeUndefined();
    expect((await claimBlock(false, 8, [2])).ok).toBe(true);
    expect(account.state.lastFinalizedJHeight).toBe(8);
  });

  test('a signed peer frame with such a claim is dropped, not disputed with a spent nonce', async () => {
    const { env, account, prepareClaim, claimBlock } = await submittedSettlement();
    expect((await claimBlock(true, 8, [2])).ok).toBe(true);
    account.currentHeight = 1;
    account.currentFrame = { ...account.currentFrame, height: 1, stateHash: `0x${'91'.repeat(32)}` };
    account.currentFrame.accountStateRoot = computeAccountStateRoot(account.state);
    const frame = {
      height: 2,
      timestamp: 2_000,
      jHeight: 0,
      accountTxs: [prepareClaim(8, [2])],
      prevFrameHash: account.currentFrame.stateHash,
      accountStateRoot: computeAccountStateRoot(account.state),
      stateHash: '',
    };
    frame.stateHash = computeFrameHash(frame);
    const before = safeStringify(account);
    const result = await applyAccountInput({
      ...createAccountConsensusContext(env),
      verifyHanko: async (_hanko: string, _hash: string, expectedEntityId: string) =>
        ({ valid: true, entityId: expectedEntityId }),
    }, account, {
      kind: 'ack_frame',
      fromEntityId: RIGHT,
      toEntityId: LEFT,
      domain: { ...account.state.domain },
      disputeConfig: { ...account.state.disputeConfig },
      watchSeed: account.state.watchSeed,
      proposal: { frame, frameHanko: `0x${'66'.repeat(65)}` },
    });
    expect(accountInputPeerRejectionCode(result)).toBe('ACCOUNT_INPUT_FRAME_J_CLAIM_SKIPS_SETTLEMENT');
    expect(safeStringify(account)).toBe(before);
  });

  test('older AccountSettled nonce retains a newer signed workspace and does not activate its proof', async () => {
    const account = await signedWorkspaceAccount(10);
    const workspaceHash = account.state.settlementWorkspace!.workspaceHash;

    applyFinalizedAccountJEvents(account, RIGHT, [accountSettledEvent(9)], TEST_CLAUSE_EVALUATOR);

    expect(account.state.jNonce).toBe(9);
    expect(account.state.settlementWorkspace?.workspaceHash).toBe(workspaceHash);
    expect(account.currentDisputeHash).toBeUndefined();
    expect(account.currentDisputeProofHanko).toBeUndefined();
  });

  test('R2C AccountSettled nonce zero retains a signed workspace for nonce one', async () => {
    const account = await signedWorkspaceAccount(1);
    const workspaceHash = account.state.settlementWorkspace!.workspaceHash;

    applyFinalizedAccountJEvents(account, RIGHT, [accountSettledEvent(0)], TEST_CLAUSE_EVALUATOR);

    expect(account.state.jNonce).toBe(0);
    expect(account.state.settlementWorkspace?.workspaceHash).toBe(workspaceHash);
    expect(account.currentDisputeHash).toBeUndefined();
    expect(account.currentDisputeProofHanko).toBeUndefined();
  });

  test('AccountSettled finality rejects an event for a different bilateral pair before mutation', async () => {
    const account = await signedWorkspaceAccount(10);
    const event = accountSettledEvent(10);
    event.data.leftEntity = entity('33');
    event.data.collateral = '99';

    expect(() => applyFinalizedAccountJEvents(account, RIGHT, [event], TEST_CLAUSE_EVALUATOR))
      .toThrow('ACCOUNT_SETTLED_PAIR_MISMATCH');

    expect(account.state.jNonce).toBe(0);
    expect(account.state.deltas.get(1)?.collateral).toBe(0n);
    expect(account.state.settlementWorkspace).toBeDefined();
  });

  test('AccountSettled finality rejects out-of-domain tokens before mutation', () => {
    const account = makeAccount(LEFT, RIGHT);
    const event = accountSettledEvent(1);
    event.data.tokenId = TOKENS.MAX_TOKEN_ID + 1;
    event.data.collateral = '99';

    expect(() => applyFinalizedAccountJEvents(account, RIGHT, [event], TEST_CLAUSE_EVALUATOR))
      .toThrow('SETTLEMENT_TOKEN_INVALID:AccountSettled');
    expect(account.state.jNonce).toBe(0);
    expect(account.state.deltas.has(event.data.tokenId)).toBe(false);
  });

  test('unsolicited AccountSettled custody cannot consume the token-row budget', () => {
    const account = makeAccount(LEFT, RIGHT);
    for (let tokenId = 2; tokenId <= LIMITS.MAX_ACCOUNT_TOKEN_ROWS; tokenId += 1) {
      putDelta(account, createDefaultDelta(tokenId));
    }
    const event = accountSettledEvent(0);
    event.data.tokenId = TOKENS.MAX_TOKEN_ID;
    event.data.collateral = '99';

    applyFinalizedAccountJEvents(account, RIGHT, [event], TEST_CLAUSE_EVALUATOR);
    expect(account.state.jNonce).toBe(0);
    expect(account.state.deltas.size).toBe(LIMITS.MAX_ACCOUNT_TOKEN_ROWS);
    expect(account.state.deltas.has(TOKENS.MAX_TOKEN_ID)).toBe(false);
    expect(account.state.deltas.get(1)?.collateral).toBe(0n);
  });

  test('matching AccountSettled nonce clears the workspace and activates its next proof', async () => {
    const account = await signedWorkspaceAccount(10);

    applyFinalizedAccountJEvents(account, RIGHT, [accountSettledEvent(10)], TEST_CLAUSE_EVALUATOR);

    expect(account.state.jNonce).toBe(10);
    expect(account.state.settlementWorkspace).toBeUndefined();
    expect(account.currentDisputeHash).toBe(`0x${'82'.repeat(32)}`);
    expect(account.currentDisputeProofHanko).toBe('0x9abc');
    expect(account.counterpartyDisputeProofHanko).toBe('0xdef0');
    expect(account.proofHeader.nextProofNonce).toBe(12);
  });

  test('an executor that withholds its N+1 proof half cannot halt finality of its settlement', async () => {
    const account = await signedWorkspaceAccount(10);
    const proof = account.state.settlementWorkspace!.postSettlementDisputeProof!;
    expect(account.state.settlementWorkspace!.executorIsLeft).toBe(false);
    const ownHanko = proof.leftHanko;
    delete proof.rightHanko;

    applyFinalizedAccountJEvents(account, RIGHT, [accountSettledEvent(10)], TEST_CLAUSE_EVALUATOR);

    expect(account.state.settlementWorkspace).toBeUndefined();
    expect(account.state.jNonce).toBe(10);
    expect(account.currentDisputeProofNonce).toBe(11);
    expect(account.currentDisputeProofHanko).toBe(ownHanko);
    expect(account.counterpartyDisputeProofNonce ?? 0).toBeLessThan(11);
    expect(account.proofHeader.nextProofNonce).toBeGreaterThan(11);
  });

  test('matching AccountSettled finality never rolls a newer signed proof frontier backward', async () => {
    const account = await signedWorkspaceAccount(2);
    account.currentDisputeProofNonce = 4;
    account.currentDisputeProofHanko = '0xaaaa';
    account.currentDisputeProofBodyHash = `0x${'a1'.repeat(32)}`;
    account.currentDisputeHash = `0x${'a2'.repeat(32)}`;
    account.counterpartyDisputeProofNonce = 5;
    account.counterpartyDisputeProofHanko = '0xbbbb';
    account.counterpartyDisputeProofBodyHash = `0x${'b1'.repeat(32)}`;
    account.counterpartyDisputeHash = `0x${'b2'.repeat(32)}`;
    account.proofHeader.nextProofNonce = 6;

    applyFinalizedAccountJEvents(account, RIGHT, [accountSettledEvent(2)], TEST_CLAUSE_EVALUATOR);

    expect(account.state.jNonce).toBe(2);
    expect(account.state.settlementWorkspace).toBeUndefined();
    expect(account.currentDisputeProofNonce).toBe(4);
    expect(account.currentDisputeProofHanko).toBe('0xaaaa');
    expect(account.currentDisputeProofBodyHash).toBe(`0x${'a1'.repeat(32)}`);
    expect(account.currentDisputeHash).toBe(`0x${'a2'.repeat(32)}`);
    expect(account.counterpartyDisputeProofNonce).toBe(5);
    expect(account.counterpartyDisputeProofHanko).toBe('0xbbbb');
    expect(account.counterpartyDisputeProofBodyHash).toBe(`0x${'b1'.repeat(32)}`);
    expect(account.counterpartyDisputeHash).toBe(`0x${'b2'.repeat(32)}`);
    expect(account.proofHeader.nextProofNonce).toBe(6);
  });

  test('matching finality rejects a post-settlement proof that is not exactly nonce plus one', async () => {
    const account = await signedWorkspaceAccount(10);
    account.state.settlementWorkspace!.postSettlementDisputeProof!.nonce = 12;

    expect(() => applyFinalizedAccountJEvents(account, RIGHT, [accountSettledEvent(10)], TEST_CLAUSE_EVALUATOR))
      .toThrow('POST_SETTLEMENT_PROOF_NONCE_MISMATCH');

    expect(account.state.settlementWorkspace).toBeDefined();
    expect(account.currentDisputeHash).toBeUndefined();
  });

  test('a signed workspace without its exact settlement nonce fails loud at finality', async () => {
    const account = await signedWorkspaceAccount(10);
    delete account.state.settlementWorkspace!.nonceAtSign;

    expect(() => applyFinalizedAccountJEvents(account, RIGHT, [accountSettledEvent(10)], TEST_CLAUSE_EVALUATOR))
      .toThrow('SETTLEMENT_SIGNED_NONCE_MISSING');

    expect(account.state.settlementWorkspace).toBeDefined();
    expect(account.currentDisputeHash).toBeUndefined();
  });

  test('AccountSettled finality clears an unsigned workspace whose holds were based on old state', async () => {
    const account = makeAccount(LEFT, RIGHT);
    putDelta(account, { ...account.state.deltas.get(1)!, collateral: 100n, ondelta: 100n });
    expect(
      (
        await upsert(account, {
          revision: 1,
          ops: [{ type: 'c2r', tokenId: 1, amount: 4n }],
          executorIsLeft: false,
        })
      ).ok,
    ).toBe(true);
    expect(account.state.deltas.get(1)?.leftHold).toBe(4n);

    applyFinalizedAccountJEvents(account, RIGHT, [accountSettledEvent(1)], TEST_CLAUSE_EVALUATOR);

    expect(account.state.jNonce).toBe(1);
    expect(account.state.settlementWorkspace).toBeUndefined();
    expect(account.state.deltas.get(1)?.leftHold).toBe(0n);
  });

  test('R2C AccountSettled nonce zero clears an unsigned workspace with stale capacity holds', async () => {
    const account = makeAccount(LEFT, RIGHT);
    putDelta(account, { ...account.state.deltas.get(1)!, collateral: 100n, ondelta: 100n });
    expect(
      (
        await upsert(account, {
          revision: 1,
          ops: [{ type: 'c2r', tokenId: 1, amount: 4n }],
          executorIsLeft: false,
        })
      ).ok,
    ).toBe(true);
    expect(account.state.jNonce).toBe(0);
    expect(account.state.deltas.get(1)?.leftHold).toBe(4n);

    applyFinalizedAccountJEvents(account, RIGHT, [accountSettledEvent(0)], TEST_CLAUSE_EVALUATOR);

    expect(account.state.jNonce).toBe(0);
    expect(account.state.settlementWorkspace).toBeUndefined();
    expect(account.state.deltas.get(1)?.leftHold).toBe(0n);
  });

  test('multi-token AccountSettled events sharing one nonce finalize as one settlement', async () => {
    const account = makeAccount(LEFT, RIGHT);
    const token2 = createDefaultDelta(2);
    token2.leftCreditLimit = 100n;
    token2.rightCreditLimit = 100n;
    putDelta(account, token2);
    expect((await upsert(account, {
      revision: 1,
      ops: [
        { type: 'r2r', tokenId: 1, amount: 4n },
        { type: 'r2r', tokenId: 2, amount: 2n },
      ],
      executorIsLeft: false,
    })).ok).toBe(true);
    account.state.settlementWorkspace!.leftHanko = '0x1234';
    account.state.settlementWorkspace!.rightHanko = '0x5678';
    account.state.settlementWorkspace!.nonceAtSign = 10;
    account.state.settlementWorkspace!.postSettlementDisputeProof = {
      leftHanko: '0x9abc',
      rightHanko: '0xdef0',
      disputeHash: `0x${'84'.repeat(32)}`,
      proofBodyHash: buildAccountProofBody(account, TEST_CLAUSE_EVALUATOR).proofBodyHash,
      nonce: 11,
    };
    const token2Event = accountSettledEvent(10);
    token2Event.data.tokenId = 2;
    token2Event.data.collateral = '25';
    token2Event.data.ondelta = '7';

    applyFinalizedAccountJEvents(
      account,
      RIGHT,
      [accountSettledEvent(10), token2Event],
      TEST_CLAUSE_EVALUATOR,
    );

    expect(account.state.jNonce).toBe(10);
    expect(account.state.settlementWorkspace).toBeUndefined();
    expect(account.state.deltas.get(1)?.leftHold).toBe(0n);
    expect(account.state.deltas.get(2)?.leftHold).toBe(0n);
    expect(account.state.deltas.get(2)?.collateral).toBe(25n);
    expect(account.state.deltas.get(2)?.ondelta).toBe(7n);
    expect(account.currentDisputeHash).toBe(`0x${'84'.repeat(32)}`);
  });

  test('newer AccountSettled nonce clears a stale workspace without activating its post proof', async () => {
    const account = await signedWorkspaceAccount(10);

    applyFinalizedAccountJEvents(account, RIGHT, [accountSettledEvent(12)], TEST_CLAUSE_EVALUATOR);

    expect(account.state.jNonce).toBe(12);
    expect(account.state.settlementWorkspace).toBeUndefined();
    expect(account.currentDisputeHash).toBeUndefined();
    expect(account.currentDisputeProofHanko).toBeUndefined();
    expect(account.counterpartyDisputeProofHanko).toBeUndefined();
  });

  test('the highest nonce in a multi-event finalized claim governs post-proof activation', async () => {
    const account = await signedWorkspaceAccount(10);

    applyFinalizedAccountJEvents(account, RIGHT, [
      accountSettledEvent(10),
      accountSettledEvent(12),
    ], TEST_CLAUSE_EVALUATOR);

    expect(account.state.jNonce).toBe(12);
    expect(account.state.settlementWorkspace).toBeUndefined();
    expect(account.currentDisputeHash).toBeUndefined();
    expect(account.currentDisputeProofHanko).toBeUndefined();
  });

  test('AccountSettled finality rejects missing or unsafe nonces loudly', async () => {
    const invalidNonces = [undefined, -1, 1.5, Number.MAX_SAFE_INTEGER + 1];
    for (const nonce of invalidNonces) {
      const account = await signedWorkspaceAccount(10);
      const invalidEvent = accountSettledEvent(10) as unknown as {
        type: 'AccountSettled';
        data: Record<string, unknown>;
      };
      invalidEvent.data['nonce'] = nonce;
      expect(() => applyFinalizedAccountJEvents(
        account,
        RIGHT,
        [invalidEvent as never],
        TEST_CLAUSE_EVALUATOR,
      )).toThrow('ACCOUNT_SETTLED_NONCE_INVALID');
    }
  });

  test('aborting a stale J batch cannot delete a newer workspace or strand its holds', async () => {
    const env = createEmptyEnv('settlement-transition-stale-j-abort');
    const jurisdiction = makeJurisdiction('settlement-transition', 31337, 'a1', 'b2');
    const state = makeState(LEFT, addr('35'), jurisdiction, RIGHT);
    const funded = writableAccount(state, RIGHT);
    putDelta(funded, { ...funded.state.deltas.get(1)!, collateral: 100n, ondelta: 100n });
    expect(
      (
        await upsertOnState(state, RIGHT, {
          revision: 1,
          ops: [{ type: 'c2r', tokenId: 1, amount: 4n }],
          executorIsLeft: false,
        })
      ).ok,
    ).toBe(true);
    const account = writableAccount(state, RIGHT);
    const workspaceHash = account.state.settlementWorkspace!.workspaceHash;
    account.state.jNonce = 2;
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
          collateralToReserve: [{
            counterparty: RIGHT,
            tokenId: 1,
            amount: 1n,
            nonce: 1,
            sig: '0x1234',
          }],
        },
        batchHash: `0x${'44'.repeat(32)}`,
        encodedBatch: '0x',
        entityNonce: 1,
        firstSubmittedAt: 1_000,
        lastSubmittedAt: 1_000,
        submitAttempts: 1,
      },
      entityNonce: 1,
    };

    const result = await handleJAbortSentBatch(
      state,
      { type: 'j_abort_sent_batch', data: { requeueToCurrent: true, reason: 'stale' } },
      env,
    );
    const resultAccount = result.newState.accounts.get(RIGHT)!;

    expect(result.newState.jBatchState?.batch.collateralToReserve).toEqual([]);
    expect(resultAccount.state.settlementWorkspace?.workspaceHash).toBe(workspaceHash);
    expect(resultAccount.state.deltas.get(1)?.leftHold).toBe(4n);
  });

  test('restored Account state continues the same exact workspace hash/revision chain', async () => {
    const live = makeAccount(LEFT, RIGHT);
    const first = await upsert(live, {
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: false,
    });
    expect(first.ok).toBe(true);
    const restored = forkAccountReplicaShell(live);
    const previousWorkspaceHash = live.state.settlementWorkspace!.workspaceHash;
    const update = transition({
      kind: 'upsert',
      revision: 2,
      previousWorkspaceHash,
      ops: [{ type: 'r2r', tokenId: 1, amount: 2n }],
      executorIsLeft: true,
      memo: 'after restore',
    });

    const [liveResult, restoredResult] = await Promise.all([
      applyAccountTxToMutableReplica(live, update, true, 2_000),
      applyAccountTxToMutableReplica(restored, update, true, 2_000),
    ]);

    expect(liveResult.ok).toBe(true);
    expect(restoredResult.ok).toBe(true);
    expect(restored.state.settlementWorkspace).toEqual(live.state.settlementWorkspace);
    expect(restored.state.deltas.get(1)?.leftHold).toBe(live.state.deltas.get(1)?.leftHold);
  });

  test('Account cloning isolates nested post-settlement proof signatures', async () => {
    const account = makeAccount(LEFT, RIGHT);
    expect((await upsert(account, {
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: false,
    })).ok).toBe(true);
    account.state.settlementWorkspace!.postSettlementDisputeProof = {
      disputeHash: `0x${'61'.repeat(32)}`,
      proofBodyHash: `0x${'62'.repeat(32)}`,
      nonce: 2,
    };

    const clone = forkAccountReplicaShell(account);
    clone.state.settlementWorkspace!.postSettlementDisputeProof!.leftHanko = '0x1234';

    expect(account.state.settlementWorkspace?.postSettlementDisputeProof?.leftHanko).toBeUndefined();
    expect(clone.state.settlementWorkspace?.postSettlementDisputeProof?.leftHanko).toBe('0x1234');
  });
  /**
   * Wiring guard, not a behavioural one: it asserts the two settlement Hanko
   * call sites pass opposite board authority, matching the jurisdiction.
   * Cooperative settlement moves fresh funds and is current-board-only on-chain
   * (Account.sol:894 / Account.sol:790 use verifyCurrentHankoSignature); the
   * post-settlement dispute proof is historical evidence and Account.sol:1063
   * grants it the full previous-board grace. Accepting a rotated-out board on
   * the money path would advance the bilateral state off-chain on a signature
   * the jurisdiction rejects.
   */
  test('settlement Hanko is current-board-only while its dispute proof keeps board grace', () => {
    const repoRoot = process.cwd();
    const accountHankoSource = readFileSync(
      join(repoRoot, 'core/account/tx/handlers/settlement/transition.ts'),
      'utf8',
    );
    const entityHankoSource = readFileSync(
      join(repoRoot, 'core/entity/tx/handlers/payments/settle.ts'),
      'utf8',
    );

    const postProofCall = accountHankoSource.indexOf('prepared.expectedDisputeHash');
    const settlementCall = accountHankoSource.indexOf('prepared.expectedSettlementHash');
    expect(postProofCall).toBeGreaterThanOrEqual(0);
    expect(settlementCall).toBeGreaterThan(postProofCall);
    expect(accountHankoSource.slice(postProofCall, settlementCall)).toContain('allowPreviousBoard: true');
    expect(accountHankoSource.slice(settlementCall)).toContain('allowPreviousBoard: false');

    // The Entity helper is shared by both, so the split lives in its argument.
    expect(entityHankoSource).toContain("allowPreviousBoard = authority === 'historicalEvidence'");
    const nonExecutor = entityHankoSource.indexOf("'SETTLEMENT_NONEXECUTOR',");
    const postLeft = entityHankoSource.indexOf("'POST_SETTLEMENT_LEFT',");
    const postRight = entityHankoSource.indexOf("'POST_SETTLEMENT_RIGHT',");
    expect(nonExecutor).toBeGreaterThanOrEqual(0);
    expect(entityHankoSource.slice(nonExecutor, nonExecutor + 80)).toContain("'freshMovement'");
    expect(entityHankoSource.slice(postLeft, postLeft + 80)).toContain("'historicalEvidence'");
    expect(entityHankoSource.slice(postRight, postRight + 80)).toContain("'historicalEvidence'");
  });

  test('stale settle_propose/settle_update reject with FailureDispositionError and continuations skip waiting peers', async () => {
    const state = makeState(LEFT, 100);
    const missingPeer = entity('99');
    const ops: SettlementOp[] = [{ type: 'c2r', tokenId: TOKENS.USDC, amount: 1n }];
    await expect(
      handleSettlePropose(
        state,
        { type: 'settle_propose', data: { counterpartyEntityId: missingPeer, ops } },
        createEmptyEnv('settle-propose-missing') as never,
      ),
    ).rejects.toBeInstanceOf(FailureDispositionError);

    const peerA = entity('22');
    const peerB = entity('33');
    const acctA = makeAccount(LEFT, peerA);
    const acctB = makeAccount(LEFT, peerB);
    const baseA = {
      revision: 1,
      ops,
      lastModifiedByLeft: true,
      executorIsLeft: true,
      status: 'awaiting_counterparty' as const,
      leftHanko: `0x${'11'.repeat(65)}`,
    };
    const hashA = createSettlementWorkspaceHash(acctA.state, baseA);
    acctA.state.settlementWorkspace = { ...baseA, workspaceHash: hashA };
    const baseB = {
      revision: 1,
      ops,
      lastModifiedByLeft: true,
      executorIsLeft: true,
      status: 'ready_to_submit' as const,
      leftHanko: `0x${'22'.repeat(65)}`,
      rightHanko: `0x${'33'.repeat(65)}`,
    };
    const hashB = createSettlementWorkspaceHash(acctB.state, baseB);
    acctB.state.settlementWorkspace = { ...baseB, workspaceHash: hashB };
    const withPeers = makeState(LEFT, 100);
    const accounts = openWritableEntityAccounts(withPeers);
    accounts.set(peerA, acctA);
    accounts.set(peerB, acctB);
    withPeers.settlementContinuations = new Map([
      [peerA, { workspaceHash: hashA, actions: [], broadcast: false }],
      [peerB, { workspaceHash: hashB, actions: [], broadcast: false }],
    ]);

    await expect(
      handleSettleUpdate(
        withPeers,
        { type: 'settle_update', data: { counterpartyEntityId: peerA, ops } },
        createEmptyEnv('settle-update-signed') as never,
      ),
    ).rejects.toBeInstanceOf(FailureDispositionError);

    // Peer A is waiting for right signature, so selector must not HOL-block ready Peer B.
    const selected = selectSettlementContinuation(withPeers);
    expect(selected.kind).toBe('execute');
    if (selected.kind === 'execute') {
      expect(selected.counterpartyId).toBe(peerB);
    }
  });

  /** The Hub's open frame releases its settlement Hanko, and then the board of the Hub can be replaced on chain. */
  const openReleaseOfReplacedBoard = async () => {
    const env = createEmptyEnv('settlement-replaced-board');
    const [hubSigner, peerSigner, nextSigner] = ['1', '2', '3'].map(slot => registerTestSigner(env, 'settlement-replaced-board', slot)) as [string, string, string];
    const peerId = generateLazyEntityId([peerSigner], 1n).toLowerCase();
    const hub = makeState(registeredEntityId, hubSigner, registryJurisdiction, peerId);
    const peer = makeState(peerId, peerSigner, registryJurisdiction, registeredEntityId);
    const oldBoard = hashBoard(encodeBoard(hub.config)).toLowerCase();
    const offer = {
      offerId: 'order', giveTokenId: 1, giveTokenDecimals: 6, giveAmount: 50n, wantTokenId: 2, wantTokenDecimals: 6,
      wantAmount: 60n, maxFee: 0n, minNetReceive: 0n, priceTicks: 12_000n, makerIsLeft: false, createdHeight: 1,
    };
    for (const [state, other, signer] of [[hub, peerId, hubSigner], [peer, registeredEntityId, peerSigner]] as const) {
      addReplica(env, state, signer);
      installEvents(env, state, [boardEvent('FoundationBootstrapped', `0x${'31'.repeat(32)}`), boardEvent('EntityRegistered', oldBoard)]);
      const { state: account } = writableAccount(state, other);
      account.deltas = account.deltas.updated(2, { ...createDefaultDelta(2), collateral: 100n, ondelta: 100n });
      account.swapOffers = account.swapOffers.updated('order', offer);
    }
    installProofStack(env, hub);
    const contextOf = (state: EntityState) => createAccountConsensusContext(env, state);
    const upsert = transition({ kind: 'upsert', revision: 1, ops: [{ type: 'r2r', tokenId: 1, amount: 4n }], executorIsLeft: false });
    for (const [state, other] of [[hub, peerId], [peer, registeredEntityId]] as const) {
      expect((await applyEntityAccountTx(state, other, upsert, true, 1_000)).ok).toBe(true);
    }
    await commitHankoStep(env, hub, peer, 2_000, contextOf);
    await commitHankoStep(env, peer, hub, 3_000, contextOf);

    const draft = buildSettlementHankoDraft(hub.accounts.get(peerId)!, hub, peerId, env);
    expect(draft.hashesToSign.map(({ type }) => type)).toEqual(['settlement']);
    const release = await attachSettlementHankoWitness(env, hub, peerId, draft.tx, draft.hashesToSign, 4_000);
    const account = forkAccountReplicaShell(writableAccount(hub, peerId));
    account.currentFrame.accountStateRoot = computeAccountStateRoot(account.state);
    account.mempool = [release];
    const proposed = await proposeAccountFrame(contextOf(hub), account, 4_000);
    if (!proposed.ok || proposed.outcome !== 'proposed') throw new Error('TEST_RELEASE_NOT_PROPOSED');
    const nextConfig = { ...hub.config, validators: [nextSigner], shares: { [nextSigner]: 1n } };
    const newBoard = hashBoard(encodeBoard(nextConfig)).toLowerCase();
    return {
      env, hub, hubSigner, peer, peerSigner, account, proposed, offer, contextOf,
      /** The chain has the new board, and this Hub still runs the old one. */
      replaceBoard: () => installEvents(env, hub, [boardEvent('BoardActivated', newBoard, { height: 3, previousBoardHash: oldBoard })]),
      activateBoard: () => { hub.config = nextConfig; },
    };
  };

  // The Court takes a dispute proof of the old board for seven more days (BoardRotationGrace.test.ts), so the peer can
  // start with that frame. A fill of its order waits behind the frame, and the Hub must still claim it.
  test('a replaced board of ours does not lose the fill behind our own proposal', async () => {
    const { hub, account, offer, contextOf, replaceBoard, activateBoard } = await openReleaseOfReplacedBoard();
    account.mempool.push(swapResolveTx(offer, { giveAmount: 50n, wantAmount: 60n }));

    const claimed = () => captureDisputeStartedPreFreezeSwapFills(account, true, true, contextOf(hub));
    const fill = [{ offer, fill: { give: 50n, want: 60n } }];
    expect(await claimed()).toEqual(fill);
    replaceBoard();
    expect(await claimed()).toEqual(fill);
    activateBoard();
    expect(await claimed()).toEqual(fill);
  });

  // The peer signed its ACK while the old board was the current one, so for the peer this frame is committed.
  // A Hub that refused the ACK would stand one frame behind for ever.
  test.each(['live', 'restarted'])('a %s Hub takes the ACK of its settlement frame after its board was replaced', async mode => {
    const {
      env, hub, hubSigner, peer, peerSigner, account: live, proposed, contextOf, replaceBoard, activateBoard,
    } = await openReleaseOfReplacedBoard();
    const [frameHanko, disputeHanko] = await signEntityHashes(env, hub.entityId, hubSigner, proposed.hashesToSign.map(({ hash }) => hash));
    const wire = structuredClone(proposed.accountInput);
    wire.proposal!.frameHanko = frameHanko;
    if (wire.proposal!.disputeHanko) wire.proposal!.disputeHanko.hanko = disputeHanko!;
    const peerAccount = forkAccountReplicaShell(writableAccount(peer, hub.entityId));
    peerAccount.currentFrame.accountStateRoot = computeAccountStateRoot(peerAccount.state);
    const applied = await applyAccountInput(contextOf(peer), peerAccount, wire);
    if (!applied.ok || applied.response?.kind !== 'ack' || !applied.hashesToSign) throw new Error(`TEST_ACK_MISSING:${safeStringify(applied)}`);
    const [ackFrame, ackDispute] = await signEntityHashes(env, peer.entityId, peerSigner, applied.hashesToSign.map(({ hash }) => hash));
    const ack = structuredClone(applied.response);
    ack.ack.frameHanko = ackFrame;
    if (ack.ack.disputeHanko && ackDispute) ack.ack.disputeHanko.hanko = ackDispute;

    replaceBoard();
    activateBoard();
    const account = mode === 'live' ? live : hydrateAccountDocFromStorage(
      validateStorageAccountDocValue(decodeBuffer(encodeBuffer(projectPortableAccountDoc(live)))),
    );
    const committed = await applyAccountInput(contextOf(hub), account, ack);
    expect(committed.ok).toBe(true);
    expect(account.pendingFrame).toBeUndefined();
    expect(account.currentFrame.stateHash).toBe(peerAccount.currentFrame.stateHash);
    expect(computeAccountStateRoot(account.state)).toBe(computeAccountStateRoot(peerAccount.state));
  });

  test('proposer/commit replays settle_transition hanko without SETTLEMENT_HANKO_NONCE_MISMATCH after proposal proof cursor advance', async () => {
    const env = createEmptyEnv('settlement-proposer-commit-nonce-replay');
    const jurisdiction = makeJurisdiction('settlement-transition', 31337, 'a1', 'b2');
    const signerA = registerTestSigner(env, 'settlement-proposer-commit-nonce-replay', '1');
    const signerB = registerTestSigner(env, 'settlement-proposer-commit-nonce-replay', '2');
    const entityA = generateLazyEntityId([signerA], 1n).toLowerCase();
    const entityB = generateLazyEntityId([signerB], 1n).toLowerCase();
    const [leftEntity, rightEntity] = entityA < entityB ? [entityA, entityB] : [entityB, entityA];
    const leftSigner = leftEntity === entityA ? signerA : signerB;
    const rightSigner = rightEntity === entityA ? signerA : signerB;
    const rightState = makeState(rightEntity, rightSigner, jurisdiction, leftEntity);
    const leftState = makeState(leftEntity, leftSigner, jurisdiction, rightEntity);
    addReplica(env, rightState, rightSigner);
    addReplica(env, leftState, leftSigner);
    installProofStack(env, rightState);
    installProofStack(env, leftState);

    const upsertTx = transition({
      kind: 'upsert',
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: true,
    });
    expect((await applyEntityAccountTx(rightState, leftEntity, upsertTx, true, 1_000)).ok).toBe(true);
    expect((await applyEntityAccountTx(leftState, rightEntity, upsertTx, true, 1_000)).ok).toBe(true);

    const rightAccount = writableAccount(rightState, leftEntity);
    const leftAccount = writableAccount(leftState, rightEntity);
    // Match the exact browser worker failure cursors: pre-proposal local=22, peer=21, next=23.
    rightAccount.currentDisputeProofNonce = 22;
    rightAccount.counterpartyDisputeProofNonce = 21;
    rightAccount.proofHeader.nextProofNonce = 23;
    leftAccount.currentDisputeProofNonce = 21;
    leftAccount.counterpartyDisputeProofNonce = 22;
    leftAccount.proofHeader.nextProofNonce = 23;
    rightAccount.currentFrame.accountStateRoot = computeAccountStateRoot(rightAccount.state);
    leftAccount.currentFrame.accountStateRoot = computeAccountStateRoot(leftAccount.state);

    const rightApproval = await handleSettleApprove(
      rightState,
      {
        type: 'settle_approve',
        data: { counterpartyEntityId: leftEntity, workspaceHash: rightAccount.state.settlementWorkspace!.workspaceHash },
      },
      env,
    );
    const rightHankoDraft = buildSettlementHankoDraft(
      rightApproval.newState.accounts.get(leftEntity)!,
      rightApproval.newState,
      leftEntity,
      env,
    );
    if (rightHankoDraft.tx?.type !== 'settle_transition' || rightHankoDraft.tx.data.kind !== 'hanko') {
      throw new Error('TEST_PROPOSER_REPLAY_HANKO_MISSING');
    }
    expect(rightHankoDraft.tx.data.settlementNonce).toBe(23);
    const signedTx = await attachSettlementHankoWitness(
      env,
      rightApproval.newState,
      leftEntity,
      rightHankoDraft.tx,
      rightHankoDraft.hashesToSign,
      1,
    );
    const liveRight = forkAccountReplicaShell(rightAccount);
    const liveLeft = forkAccountReplicaShell(leftAccount);
    liveRight.mempool = [signedTx];

    const rightCtx = createAccountConsensusContext(env);
    const proposed = await proposeAccountFrame(rightCtx, liveRight, 2_000);
    expect(proposed.ok).toBe(true);
    if (!proposed.ok || proposed.outcome !== 'proposed') throw new Error('TEST_PROPOSER_REPLAY_PROPOSAL_FAILED');
    // finalizeAccountProposal bumped these onto liveRight while pendingFrame is in flight.
    expect(liveRight.currentDisputeProofNonce).toBe(23);
    expect(liveRight.proofHeader.nextProofNonce).toBe(24);
    expect(liveRight.pendingAccountInput?.proposal?.disputeHanko?.proofNonce).toBe(23);

    // A dispute rebuilds the state of the unanswered proposal, also after a refusal signed above it.
    const refused = forkAccountReplicaShell(liveRight);
    refused.currentDisputeProofNonce = 24;
    refused.proofHeader.nextProofNonce = 25;
    for (const frozen of [liveRight, refused]) {
      const rebuilt = await accountAfterOwnProposal(frozen, rightCtx);
      expect(rebuilt?.state.settlementWorkspace?.nonceAtSign).toBe(23);
      expect(computeAccountStateRoot(rebuilt!.state)).toBe(liveRight.pendingFrame!.accountStateRoot);
    }
    expect(liveRight.proofHeader.nextProofNonce).toBe(24);

    // Negative check: receiver/collision-commit (without proposer/commit cursor rewind) still rejects 23 vs 24.
    await expect(commitAccountFrameTransition({
      context: rightCtx,
      account: forkAccountReplicaShell(liveRight),
      frame: liveRight.pendingFrame!,
      proposerIsLeft: false,
      role: 'receiver/collision-commit',
    })).rejects.toThrow('SETTLEMENT_HANKO_NONCE_MISMATCH:23:24');

    const [frameSig, disputeSig] = await signEntityHashes(
      env,
      rightEntity,
      rightSigner,
      proposed.hashesToSign.map(({ hash }) => hash),
    );
    const wireProposal = structuredClone(proposed.accountInput);
    if (!wireProposal.proposal) throw new Error('TEST_PROPOSER_REPLAY_MISSING_WIRE_PROPOSAL');
    wireProposal.proposal.frameHanko = frameSig;
    if (wireProposal.proposal.disputeHanko && disputeSig) {
      wireProposal.proposal.disputeHanko.hanko = disputeSig;
    }

    const leftCtx = createAccountConsensusContext(env);
    const ackBuild = await applyAccountInput(leftCtx, liveLeft, wireProposal);
    expect(ackBuild.ok).toBe(true);
    if (!ackBuild.ok || !ackBuild.response || !ackBuild.hashesToSign) {
      throw new Error('TEST_PROPOSER_REPLAY_LEFT_ACK_BUILD_FAILED');
    }
    const [leftFrameSig, leftDisputeSig] = await signEntityHashes(
      env,
      leftEntity,
      leftSigner,
      ackBuild.hashesToSign.map(({ hash }) => hash),
    );
    const wireAck = structuredClone(ackBuild.response);
    if (wireAck.ack) {
      wireAck.ack.frameHanko = leftFrameSig;
      if (wireAck.ack.disputeHanko && leftDisputeSig) {
        wireAck.ack.disputeHanko.hanko = leftDisputeSig;
      }
    }

    // Proposer commits via commitAccountFrameTransition re-execution (settle_transition is never cached).
    const committed = await applyAccountInput(rightCtx, liveRight, wireAck);
    expect(committed.ok).toBe(true);
    expect(liveRight.pendingFrame).toBeUndefined();
    expect(liveRight.currentDisputeProofNonce).toBe(23);
    expect(liveRight.proofHeader.nextProofNonce).toBeGreaterThanOrEqual(24);
    expect(liveRight.state.settlementWorkspace?.nonceAtSign).toBe(23);
  });

  test('proposer/commit does not rewind a reused dispute proof N when settle_transition uses N+1', async () => {
    const env = createEmptyEnv('settlement-proposer-commit-reused-proof-nonce');
    const jurisdiction = makeJurisdiction('settlement-transition', 31337, 'a1', 'b2');
    const signerA = registerTestSigner(env, 'settlement-proposer-commit-reused-proof-nonce', '1');
    const signerB = registerTestSigner(env, 'settlement-proposer-commit-reused-proof-nonce', '2');
    const entityA = generateLazyEntityId([signerA], 1n).toLowerCase();
    const entityB = generateLazyEntityId([signerB], 1n).toLowerCase();
    const [leftEntity, rightEntity] = entityA < entityB ? [entityA, entityB] : [entityB, entityA];
    const leftSigner = leftEntity === entityA ? signerA : signerB;
    const rightSigner = rightEntity === entityA ? signerA : signerB;
    const rightState = makeState(rightEntity, rightSigner, jurisdiction, leftEntity);
    addReplica(env, rightState, rightSigner);
    installProofStack(env, rightState);

    const upsertTx = transition({
      kind: 'upsert',
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: true,
    });
    expect((await applyEntityAccountTx(rightState, leftEntity, upsertTx, true, 1_000)).ok).toBe(true);

    const rightAccount = forkAccountReplicaShell(rightState.accounts.get(leftEntity)!);
    const clauseEvaluator = env.state.jReplicas.get(jurisdiction.name)!.contracts.clauseEvaluator;
    const body = buildAccountProofBody(rightAccount, clauseEvaluator);
    rightAccount.currentDisputeProofNonce = 25;
    rightAccount.counterpartyDisputeProofNonce = 24;
    rightAccount.currentDisputeProofBodyHash = body.proofBodyHash;
    rightAccount.currentDisputeProofProposerIsLeft = false;
    rightAccount.currentDisputeHash = keccak256('0x1234');
    rightAccount.currentDisputeProofHanko = `0x${'77'.repeat(65)}`;
    rightAccount.proofHeader.nextProofNonce = 26;
    rightAccount.currentFrame.accountStateRoot = computeAccountStateRoot(rightAccount.state);

    // Sync nextProofNonce in state view for buildSettlementHankoDraft (settlementNonce = 26, postProof = 27).
    const stateAcct = openWritableEntityAccounts(rightState).getForWrite(leftEntity)!;
    stateAcct.currentDisputeProofNonce = 25;
    stateAcct.counterpartyDisputeProofNonce = 24;
    stateAcct.proofHeader.nextProofNonce = 26;

    const rightApproval = await handleSettleApprove(
      rightState,
      {
        type: 'settle_approve',
        data: { counterpartyEntityId: leftEntity, workspaceHash: stateAcct.state.settlementWorkspace!.workspaceHash },
      },
      env,
    );
    const rightHankoDraft = buildSettlementHankoDraft(
      rightApproval.newState.accounts.get(leftEntity)!,
      rightApproval.newState,
      leftEntity,
      env,
    );
    if (rightHankoDraft.tx?.type !== 'settle_transition' || rightHankoDraft.tx.data.kind !== 'hanko') {
      throw new Error('TEST_REUSED_PROOF_HANKO_MISSING');
    }
    expect(rightHankoDraft.tx.data.settlementNonce).toBe(26);
    const signedTx = await attachSettlementHankoWitness(
      env,
      rightApproval.newState,
      leftEntity,
      rightHankoDraft.tx,
      rightHankoDraft.hashesToSign,
      1,
    );
    rightAccount.mempool = [signedTx];

    const rightCtx = createAccountConsensusContext(env);
    const proposed = await proposeAccountFrame(rightCtx, rightAccount, 2_000);
    expect(proposed.ok).toBe(true);
    if (!proposed.ok || proposed.outcome !== 'proposed') throw new Error('TEST_REUSED_PROOF_PROPOSAL_FAILED');
    // Unchanged proofBodyHash reuses proof nonce 25 while nextProofNonce remains 26.
    expect(rightAccount.pendingAccountInput?.proposal?.disputeHanko?.proofNonce).toBe(25);
    expect(rightAccount.currentDisputeProofNonce).toBe(25);
    expect(rightAccount.proofHeader.nextProofNonce).toBe(26);

    const committed = await commitAccountFrameTransition({
      context: rightCtx,
      account: rightAccount,
      frame: rightAccount.pendingFrame!,
      proposerIsLeft: false,
      role: 'proposer/commit',
    });
    expect(committed.accountStateRoot).toBe(rightAccount.pendingFrame!.accountStateRoot);
    expect(rightAccount.state.settlementWorkspace?.nonceAtSign).toBe(26);
    expect(rightAccount.currentDisputeProofNonce).toBe(25);
    expect(rightAccount.proofHeader.nextProofNonce).toBe(26);
  });

  test('fails closed on corrupted persisted workspaceHash while rejecting stale command hashes', async () => {
    const account = makeAccount(LEFT, RIGHT);
    const created = await upsert(account, {
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: true,
    });
    expect(created.ok).toBe(true);
    const workspaceHash = account.state.settlementWorkspace!.workspaceHash;

    // Peer/command stale hash -> typed validation rejection, does not throw.
    const staleClear = await applyAccountTxToMutableReplica(
      account,
      transition({
        kind: 'clear',
        revision: 1,
        workspaceHash: '0x' + '11'.repeat(32),
      }),
      true,
      2_000,
    );
    expect(staleClear.ok).toBe(false);
    if (!staleClear.ok) {
      expect(staleClear.rejection.message).toContain('SETTLEMENT_WORKSPACE_TARGET_HASH_MISMATCH');
    }
    expect(account.state.settlementWorkspace?.workspaceHash).toBe(workspaceHash);

    // Corrupted persisted workspaceHash -> must fail loudly, never swallow as tx validation reject.
    account.state.settlementWorkspace = {
      ...account.state.settlementWorkspace!,
      workspaceHash: '0x' + '00'.repeat(32),
    };
    await expect(
      applyAccountTxToMutableReplica(
        account,
        transition({
          kind: 'clear',
          revision: 1,
          workspaceHash: '0x' + '00'.repeat(32),
        }),
        true,
        3_000,
      ),
    ).rejects.toThrow('SETTLEMENT_WORKSPACE_HASH_CORRUPTION');
  });
});
