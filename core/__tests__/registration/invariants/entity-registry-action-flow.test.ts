import { describe, expect, test } from 'bun:test';

import {
  deriveSignerAddressSync,
  deriveSignerKeySync,
  registerSignerKey,
  signAccountFrame,
} from '../../../account/crypto';
import {
  assertEntityRegistryActionJTxBinding,
  recomputeEntityRegistryActionHash,
} from '../../../entity/entity-registry-action';
import { buildCollectiveEntityProposalTx } from '../../../entity/auth/authorization';
import { buildSignedEntityCommand } from '../../../entity/command';
import { signedEntityCommandTx } from '../../../entity/command/command-codec';
import { applyEntityInput } from '../../../entity/consensus';
import { computeEntityAccountValueHash } from '../../../entity/consensus/state-root';
import { applyEntityFrameWithMaterializedTestInfraContext } from '../../helpers/entity-frame';
import { deliverBftOutputs } from '../../helpers/entity-proposal-fixture';
import {
  commitEntityFrameCandidateState,
  createEntityFrameCandidateState,
} from '../../../entity/state-clone';
import { PersistentEntityAccountMap } from '../../../entity/state/persistent-account-map';
import { applyEntityTx } from '../../../entity/tx/apply';
import { handleEntityRegistryTransfer } from '../../../entity/tx/handlers/entity-registry-action';
import { handleEntityRegistryProposeControlBoard } from '../../../entity/tx/handlers/control-board-proposal';
import {
  applyEntityRegistryActionCancelled,
  applyEntityRegistryActionExecuted,
} from '../../../entity/tx/j-events-entity-registry-action';
import { rawEventToJEvents } from '../../../jurisdiction/adapter/events/j-event-payloads';
import { encodeBoard, generateLazyEntityId, hashBoard } from '../../../entity/factory';
import { provisionTestEntityEncryptionKey } from '../../helpers/cross-j';
import { buildQuorumHanko, verifyHankoForHash } from '../../../hanko/signing';
import { buildSingleSignerHanko } from '../../../hanko/batch';
import { hashBoardProposalHankoPayload } from '../../../hanko/onchain-domain';
import {
  applyRetryEntityRegistryActionRuntimeTx,
} from '../../../runtime/registration/entity-registry-action-submit-state';
import {
  assertEntityRegistryActionRuntimeTxAuthorized,
  markLocalEntityRegistryActionRuntimeTx,
} from '../../../runtime/registration/entity-registry-action-submit-auth';
import {
  applyRecordEntityRegistryActionResultRuntimeTx,
  makeEntityRegistryActionResultRuntimeTx,
} from '../../../runtime/registration/entity-registry-action-submit-result';
import {
  collectDueEntityRegistryActionRuntimeTxs,
  getNextEntityRegistryActionRetryTimestamp,
} from '../../../runtime/registration/entity-registry-action-submit-scheduler';
import {
  registerPendingCommittedJOutbox,
  splitJOutboxForDurableSubmit,
} from '../../../runtime/j-submit/j-submit-state';
import { classifyJAdapterFailure } from '../../../protocol/errors/j-adapter-failure';
import { createEmptyEnv } from '../../../runtime';
import { createJAdapter } from '../../../jurisdiction/adapter';
import {
  applyCertifiedBoardRegistryEvent,
  cacheCertifiedBoardNodes,
  getCertifiedBoardNodeStore,
  resolveObserverCertifiedBoardRecord,
} from '../../../jurisdiction/machine/board-registry';
import {
  buildCanonicalEntityReplicaSnapshot,
  buildDurableRuntimeMachineSnapshot,
  restoreDurableRuntimeSnapshot,
} from '../../../node/storage/wal/snapshot';
import { hydrateEntityStateFromStorage } from '../../../node/storage/read/hydration';
import { projectEntityCoreDoc } from '../../../node/storage/read/projections';
import { keyLiveEntity } from '../../../node/storage/keys';
import { prepareEntityStorageLayout, readEntityStorageLayout } from '../../../node/storage/schema/entity/layout';
import { MemoryRuntimeDb } from '../../fixtures/storage/memory-runtime-db';
import type { ConsensusConfig, EntityReplica, EntityState } from '../../../entity/types';
import type { RuntimeReplica } from '../../../runtime/types';
import { validateRuntimeTx } from '../../../runtime/decode/runtime-tx';
import { advanceAppliedRuntimeFrame } from '../../../runtime/frame/intake/finalize';
import { readRuntimeFrameEvents } from '../../../runtime/observability/env-events';
import { initJBatch } from '../../../jurisdiction/machine/batch';
import { attachLiveJAdapter } from '../../../runtime/j-submit/live-jadapters';
import type { EntityTx } from '../../../types/entity-tx';
import type { JTx } from '../../../types/jurisdiction-runtime';
import { applyJEventRange, buildJEventRangeData } from '../../helpers/j-history';
import { submitRuntimeJOutbox } from '../../../runtime/j-submit/j-submit';
import { enqueueRuntimeInputs, requireRuntimeMempool } from '../../../runtime/mempool/input-queue';

const address = (byte: string): string => `0x${byte.repeat(20)}`;
const numberedEntityId = (value: bigint): string => `0x${value.toString(16).padStart(64, '0')}`;
const blockHash = (byte: string): string => `0x${byte.repeat(32)}`;

const baseState = (entityId: string, config: ConsensusConfig, timestamp: number): EntityState => ({
  entityId,
  entityEncryptionPublicKey: `0x${'44'.repeat(32)}`,
  height: 0,
  timestamp,
  nonces: new Map(),
  proposals: new Map(),
  config,
  reserves: new Map(),
  accounts: PersistentEntityAccountMap.empty(entityId, computeEntityAccountValueHash),
  lastFinalizedJHeight: 0,
  profile: { name: '', isHub: false, avatar: '', bio: '', website: '' },
  paybook: { entries: new Map(), feesEarned: 0n },
});

const installCertifiedBoardAuthority = (env: RuntimeReplica, state: EntityState): void => {
  const jurisdiction = state.config.jurisdiction;
  if (!jurisdiction) throw new Error('TEST_CERTIFIED_BOARD_JURISDICTION_MISSING');
  const boardHash = hashBoard(encodeBoard(state.config, env));
  const events = [
    {
      type: 'FoundationBootstrapped' as const,
      data: { recipient: env.runtimeId, boardHash, controlTokenId: '2', dividendTokenId: '3' },
      blockNumber: 1,
      blockHash: blockHash('11'),
      transactionHash: blockHash('21'),
      logIndex: 0,
    },
    {
      type: 'EntityRegistered' as const,
      data: { entityId: state.entityId, entityNumber: BigInt(state.entityId).toString(), boardHash },
      blockNumber: 2,
      blockHash: blockHash('12'),
      transactionHash: blockHash('22'),
      logIndex: 0,
    },
  ];
  for (const event of events) {
    const applied = applyCertifiedBoardRegistryEvent(
      state.certifiedBoardState,
      getCertifiedBoardNodeStore(env),
      jurisdiction,
      event,
    );
    cacheCertifiedBoardNodes(env, applied.newNodes);
    state.certifiedBoardState = applied.state;
  }
};

const applyCertifiedBoardEvent = (
  env: RuntimeReplica,
  state: EntityState,
  event: Parameters<typeof applyCertifiedBoardRegistryEvent>[3],
): void => {
  const jurisdiction = state.config.jurisdiction;
  if (!jurisdiction) throw new Error('TEST_CERTIFIED_BOARD_JURISDICTION_MISSING');
  const applied = applyCertifiedBoardRegistryEvent(
    state.certifiedBoardState,
    getCertifiedBoardNodeStore(env),
    jurisdiction,
    event,
  );
  cacheCertifiedBoardNodes(env, applied.newNodes);
  state.certifiedBoardState = applied.state;
};

const setup = (label = 'single') => {
  const env = createEmptyEnv(`entity-registry-action-flow:${label}`);
  env.scenarioMode = true;
  env.state.timestamp = 1_000;
  const signerId = deriveSignerAddressSync(env.runtimeSeed!, 'validator').toLowerCase();
  registerSignerKey(env, signerId, deriveSignerKeySync(env.runtimeSeed!, 'validator'));
  env.runtimeId = signerId;
  const config: ConsensusConfig = {
    mode: 'proposer-based',
    threshold: 1n,
    validators: [signerId],
    shares: { [signerId]: 1n },
    jurisdiction: {
      address: address('a1'),
      name: 'EntityRegistryActions',
      chainId: 31_337,
      depositoryAddress: address('a2'),
      entityRegistryAddress: address('a3'),
    },
  };
  const state = baseState(numberedEntityId(2n), config, env.state.timestamp);
  installCertifiedBoardAuthority(env, state);
  state.entityEncryptionPublicKey = provisionTestEntityEncryptionKey(env, state.entityId);
  const replica: EntityReplica = {
    entityId: state.entityId,
    signerId,
    state,
    mempool: [],
    isProposer: true,
  };
  env.state.eReplicas.set(`${state.entityId}:${signerId}`, replica);
  env.state.jReplicas.set('EntityRegistryActions', {
    name: 'EntityRegistryActions',
    blockNumber: 0n,
    stateRoot: null,
    mempool: [],
    blockDelayMs: 0,
    lastBlockTimestamp: 0,
    chainId: 31_337,
    position: { x: 0, y: 0, z: 0 },
    depositoryAddress: address('a2'),
    entityRegistryAddress: address('a3'),
    contracts: { depository: address('a2'), entityRegistry: address('a3') },
  });
  return { env, state, signerId, replica };
};

const transferTx = (amount = 11n): Extract<EntityTx, { type: 'entityRegistryTransfer' }> => ({
  type: 'entityRegistryTransfer',
  data: { to: address('b1'), tokenId: 7n, amount },
});

const requireActionJTx = (jTx: JTx | undefined) => {
  if (
    jTx?.type !== 'entityRegistryTransfer' &&
    jTx?.type !== 'entityRegistryReleaseControlShares' &&
    jTx?.type !== 'entityRegistryCancelAction'
  ) {
    throw new Error(`TEST_ENTITY_REGISTRY_ACTION_JTX_MISSING:${jTx?.type ?? 'none'}`);
  }
  return jTx;
};

const buildPending = async (fixture: ReturnType<typeof setup>, tx: EntityTx = transferTx()) => {
  const result = await applyEntityTx(fixture.env, fixture.state, tx);
  if (result.skippedError) throw result.skippedError;
  const jTx = requireActionJTx(result.jOutputs[0]?.jTxs[0]);
  fixture.replica.state = result.newState;
  const pending = result.newState.entityRegistryActionState?.pending;
  if (!pending) throw new Error('TEST_ENTITY_REGISTRY_ACTION_PENDING_MISSING');
  fixture.replica.hankoWitness = new Map([[pending.actionHash, {
    hanko: `0x${'12'.repeat(65)}`,
    type: 'entityRegistryAction',
    entityHeight: 1,
    createdAt: fixture.env.state.timestamp,
  }]]);
  return { result, jTx, pending };
};

const installRegisteredTarget = (
  fixture: ReturnType<typeof setup>,
  targetEntityId: string,
): void => {
  const initialBoardHash = hashBoard(encodeBoard(fixture.state.config, fixture.env));
  applyCertifiedBoardEvent(fixture.env, fixture.state, {
    type: 'EntityRegistered',
    data: {
      entityId: targetEntityId,
      entityNumber: BigInt(targetEntityId).toString(),
      boardHash: initialBoardHash,
    },
    blockNumber: 3,
    blockHash: blockHash('13'),
    transactionHash: blockHash('23'),
    logIndex: 0,
  });
  // Give the target a different epoch from the shareholder. This makes the
  // domain assertion catch accidentally reading the shareholder board epoch.
  applyCertifiedBoardEvent(fixture.env, fixture.state, {
    type: 'BoardActivated',
    data: {
      entityId: targetEntityId,
      previousBoardHash: initialBoardHash,
      newBoardHash: blockHash('55'),
      previousBoardValidUntil: '1700604800',
      boardEpoch: '1',
      encodedBoard: '0x',
    },
    blockNumber: 4,
    blockHash: blockHash('14'),
    transactionHash: blockHash('24'),
    logIndex: 0,
  });
};

describe('EntityRegistry action flow', () => {
  test('builds the exact reserve-CONTROL board proposal domain and rejects duplicate or invalid authority', async () => {
    const fixture = setup('control-board-proposal');
    const targetEntityId = numberedEntityId(3n);
    const nextSigner = address('7a');
    const board = { threshold: 1n, validators: [nextSigner], shares: { [nextSigner]: 1n } };
    const encodedBoard = encodeBoard({ mode: 'proposer-based', ...board });
    const nextBoardHash = hashBoard(encodedBoard).toLowerCase();
    installRegisteredTarget(fixture, targetEntityId);

    const result = await handleEntityRegistryProposeControlBoard(createEntityFrameCandidateState(fixture.state), {
      type: 'entityRegistryProposeControlBoard',
      data: {
        targetEntityId,
        board,
        actionNonce: 7n,
      },
    }, fixture.env);
    const output = result.jOutputs?.[0]?.jTxs[0];
    if (!output || output.type !== 'entityRegistryProposeControlBoard') {
      throw new Error('TEST_CONTROL_BOARD_PROPOSAL_OUTPUT_MISSING');
    }
    const target = resolveObserverCertifiedBoardRecord(
      fixture.state,
      getCertifiedBoardNodeStore(fixture.env),
      targetEntityId,
    );
    if (!target) throw new Error('TEST_CONTROL_BOARD_TARGET_AUTHORITY_MISSING');
    expect(target.boardEpoch).toBe(1);
    const expectedHash = hashBoardProposalHankoPayload({
      chainId: 31_337n,
      entityRegistryAddress: address('a3'),
      boardEpoch: 1,
    }, {
      entityId: targetEntityId,
      newBoardHash: nextBoardHash,
      authority: 1,
      actionNonce: 7n,
    }).toLowerCase();
    expect(output.data).toEqual({
      targetEntityId,
      encodedBoard,
      boardEpoch: 1n,
      actionNonce: 7n,
      proposalHash: expectedHash,
      supporterVotes: [{ entityId: fixture.state.entityId }],
      signerId: fixture.signerId,
    });
    expect(result.hashesToSign).toEqual([expect.objectContaining({
      hash: expectedHash,
      type: 'entityRegistryAction',
    })]);

    await expect((async () => handleEntityRegistryProposeControlBoard(createEntityFrameCandidateState(fixture.state), {
      type: 'entityRegistryProposeControlBoard',
      data: {
        targetEntityId,
        board,
        actionNonce: 7n,
        supporterVotes: [{
          entityId: fixture.state.entityId,
          hankoSignature: `0x${'11'.repeat(65)}`,
        }],
      },
    }, fixture.env))()).rejects.toThrow('CONTROL_BOARD_PROPOSAL_SUPPORTER_DUPLICATE');
    await expect((async () => handleEntityRegistryProposeControlBoard(createEntityFrameCandidateState(fixture.state), {
      type: 'entityRegistryProposeControlBoard',
      data: {
        targetEntityId: numberedEntityId(99n),
        board,
        actionNonce: 7n,
      },
    }, fixture.env))()).rejects.toThrow('CONTROL_BOARD_PROPOSAL_TARGET_AUTHORITY_MISSING');
    await expect((async () => handleEntityRegistryProposeControlBoard(createEntityFrameCandidateState(fixture.state), {
      type: 'entityRegistryProposeControlBoard',
      data: {
        targetEntityId,
        board,
        actionNonce: 0n,
      },
    }, fixture.env))()).rejects.toThrow('CONTROL_BOARD_PROPOSAL_NONCE_INVALID');

    const companyMember = numberedEntityId(5n);
    await expect((async () => handleEntityRegistryProposeControlBoard(createEntityFrameCandidateState(fixture.state), {
      type: 'entityRegistryProposeControlBoard',
      data: {
        targetEntityId,
        board: {
          threshold: 1n,
          validators: [nextSigner, companyMember],
          shares: { [nextSigner]: 1n, [companyMember]: 1n },
        },
        actionNonce: 7n,
      },
    }, fixture.env))()).rejects.toThrow('CONTROL_BOARD_PROPOSAL_BOARD_INVALID');

    const selfBoard = await handleEntityRegistryProposeControlBoard(createEntityFrameCandidateState(fixture.state), {
      type: 'entityRegistryProposeControlBoard',
      data: {
        targetEntityId: fixture.state.entityId,
        board,
        actionNonce: 8n,
        authority: 'board',
      },
    }, fixture.env);
    const selfBoardJTx = selfBoard.jOutputs?.[0]?.jTxs[0];
    if (!selfBoardJTx || selfBoardJTx.type !== 'entityRegistryProposeControlBoard') {
      throw new Error('TEST_BOARD_AUTHORITY_JTX_MISSING');
    }
    const expectedBoardHash = hashBoardProposalHankoPayload({
      chainId: 31_337n,
      entityRegistryAddress: address('a3'),
      boardEpoch: 0,
    }, {
      entityId: fixture.state.entityId,
      newBoardHash: nextBoardHash,
      authority: 0,
      actionNonce: 8n,
    }).toLowerCase();
    expect(selfBoardJTx.data.authority).toBe(0);
    expect(selfBoardJTx.data.proposalHash).toBe(expectedBoardHash);
    await expect((async () => handleEntityRegistryProposeControlBoard(createEntityFrameCandidateState(fixture.state), {
      type: 'entityRegistryProposeControlBoard',
      data: {
        targetEntityId,
        board,
        actionNonce: 8n,
        authority: 'board',
      },
    }, fixture.env))()).rejects.toThrow('CONTROL_BOARD_PROPOSAL_BOARD_TARGET_MISMATCH');
  });

  test('a person who holds most of the CONTROL shares proposes a board as a company does', async () => {
    const fixture = setup('personal-majority');
    const { env, signerId, state } = fixture;
    const targetEntityId = numberedEntityId(3n);
    installRegisteredTarget(fixture, targetEntityId);
    // The id of a personal wallet is the hash of its board, so the registry has no record of it.
    const person = { ...state, entityId: generateLazyEntityId([signerId], 1n).toLowerCase() };
    const { jOutputs } = await handleEntityRegistryProposeControlBoard(createEntityFrameCandidateState(person), {
      type: 'entityRegistryProposeControlBoard',
      data: { targetEntityId, board: { threshold: 1n, validators: [signerId], shares: { [signerId]: 1n } }, actionNonce: 1n },
    }, env);
    expect(jOutputs?.[0]?.jTxs[0]).toMatchObject({
      type: 'entityRegistryProposeControlBoard',
      entityId: person.entityId,
      data: { targetEntityId, supporterVotes: [{ entityId: person.entityId }], signerId },
    });
  });

  test('restores a pending vote with its comment, rejects a second vote and closes when quorum is unreachable', async () => {
    const fixture = setup('abstain-early-reject');
    const proposerId = deriveSignerAddressSync(fixture.env.runtimeSeed!, 'dir1').toLowerCase();
    const director2 = deriveSignerAddressSync(fixture.env.runtimeSeed!, 'dir2').toLowerCase();
    const director3 = deriveSignerAddressSync(fixture.env.runtimeSeed!, 'dir3').toLowerCase();
    registerSignerKey(fixture.env, proposerId, deriveSignerKeySync(fixture.env.runtimeSeed!, 'dir1'));
    registerSignerKey(fixture.env, director2, deriveSignerKeySync(fixture.env.runtimeSeed!, 'dir2'));
    registerSignerKey(fixture.env, director3, deriveSignerKeySync(fixture.env.runtimeSeed!, 'dir3'));
    const boardState = baseState(
      numberedEntityId(9n),
      {
        mode: 'proposer-based',
        threshold: 2n,
        validators: [proposerId, director2, director3],
        shares: { [proposerId]: 1n, [director2]: 1n, [director3]: 1n },
        jurisdiction: fixture.state.config.jurisdiction,
      },
      fixture.env.state.timestamp,
    );
    installCertifiedBoardAuthority(fixture.env, boardState);
    const proposed = await applyEntityTx(fixture.env, boardState, {
      type: 'propose',
      data: {
        proposer: proposerId,
        action: { type: 'collective_message', data: { message: 'Approve Q4 treasury policy' } },
      },
    });
    const [proposalId] = Array.from(proposed.newState.proposals.keys());
    if (!proposalId) throw new Error('TEST_ABSTAIN_PROPOSAL_MISSING');

    const oversized = await applyEntityTx(fixture.env, proposed.newState, {
      type: 'vote',
      data: { proposalId, voter: director2, choice: 'abstain', comment: 'x'.repeat(281) },
    });
    expect(String(oversized.skippedError)).toContain('ENTITY_PROPOSAL_COMMENT_TOO_LONG');

    // Board threshold=2 out of 3: director1 voted yes (1); director2 abstains (1) -> director3 can still make yes=2.
    const afterAbstain = await applyEntityTx(fixture.env, proposed.newState, {
      type: 'vote',
      data: { proposalId, voter: director2, choice: 'abstain', comment: 'conflict of interest' },
    });
    expect(afterAbstain.newState.proposals.get(proposalId)?.votes.get(director2.toLowerCase())).toEqual({
      choice: 'abstain',
      comment: 'conflict of interest',
    });

    const db = new MemoryRuntimeDb();
    const root = keyLiveEntity(boardState.entityId);
    const snapshot = prepareEntityStorageLayout(boardState.entityId, root, commitEntityFrameCandidateState(afterAbstain.newState));
    const batch = db.batch();
    for (const row of snapshot.puts) batch.put(row.key, row.value);
    await batch.write();
    const saved = await readEntityStorageLayout(db, boardState.entityId, root);
    if (!saved) throw new Error('TEST_VOTE_STORAGE_MISSING');
    const restored = hydrateEntityStateFromStorage({ core: saved.doc, accounts: new Map(), books: new Map() });
    const expectedVotes = new Map<string, unknown>([
      [proposerId, 'yes'], [director2, { choice: 'abstain', comment: 'conflict of interest' }],
    ]);
    expect(restored.proposals.get(proposalId)?.votes).toEqual(expectedVotes);
    const duplicate = await applyEntityTx(fixture.env, restored, {
      type: 'vote', data: { proposalId, voter: '0x' + director2.slice(2).toUpperCase(), choice: 'yes' },
    });
    expect(duplicate.skippedError).toContain('ENTITY_PROPOSAL_DUPLICATE_VOTE');
    expect(duplicate.newState.proposals.get(proposalId)?.votes).toEqual(expectedVotes);

    // When director3 votes no, yes(1) + unvoted(0) < threshold(2) -> proposal closes immediately.
    const afterNo = await applyEntityTx(fixture.env, duplicate.newState, {
      type: 'vote',
      data: { proposalId, voter: director3, choice: 'no' },
    });
    expect(afterNo.newState.proposals.has(proposalId)).toBe(false);
  });

  test('builds exact trusted-domain transfer and release intents', async () => {
    const fixture = setup('exact-domain');
    const transfer = await buildPending(fixture);
    expect(transfer.result.hashesToSign).toEqual([expect.objectContaining({
      hash: transfer.pending.actionHash,
      type: 'entityRegistryAction',
    })]);
    expect(transfer.pending).toMatchObject({
      entityId: fixture.state.entityId,
      chainId: 31_337n,
      entityRegistryAddress: address('a3'),
      actionNonce: 1n,
      generation: 1,
    });
    expect(recomputeEntityRegistryActionHash(transfer.pending)).toBe(transfer.pending.actionHash);

    const finalized = createEntityFrameCandidateState(transfer.result.newState);
    applyEntityRegistryActionExecuted(finalized, {
      entityId: finalized.entityId,
      actionNonce: 1n,
      actionHash: transfer.pending.actionHash,
      actionKind: 0,
    }, 10);
    const release = await applyEntityTx(fixture.env, finalized, {
      type: 'entityRegistryReleaseControlShares',
      data: {
        recipientAddress: address('a4'),
        controlAmount: 2n,
        dividendAmount: 3n,
        purpose: 'Series A',
      },
    });
    const releaseIntent = requireActionJTx(release.jOutputs[0]?.jTxs[0]).data.intent;
    expect(releaseIntent.payload).toEqual({
      kind: 'releaseControlShares',
      release: {
        recipientAddress: address('a4'),
        controlAmount: 2n,
        dividendAmount: 3n,
        purpose: 'Series A',
      },
    });
  });

  test('builds an exact domain-bound cancellation for the current pending nonce', async () => {
    const fixture = setup('cancel-intent');
    const original = await buildPending(fixture);
    const cancellation = await applyEntityTx(
      fixture.env,
      original.result.newState,
      {
        type: 'entityRegistryCancelAction',
        data: { actionHash: original.pending.actionHash },
      } as never,
    );
    expect(cancellation.skippedError).toBeUndefined();
    const cancelJTx = cancellation.jOutputs[0]?.jTxs[0] as unknown as {
      type?: string;
      data?: { intent?: { actionHash?: string; actionNonce?: bigint; payload?: unknown } };
    };
    expect(cancelJTx.type).toBe('entityRegistryCancelAction');
    expect(cancelJTx.data?.intent).toMatchObject({
      actionNonce: original.pending.actionNonce,
      payload: {
        kind: 'cancelPendingAction',
        cancel: {
          cancelledActionHash: original.pending.actionHash,
          cancelledActionKind: 0,
        },
      },
    });
    expect(cancelJTx.data?.intent?.actionHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(cancelJTx.data?.intent?.actionHash).not.toBe(original.pending.actionHash);
    expect(cancellation.hashesToSign).toEqual([expect.objectContaining({
      hash: cancelJTx.data?.intent?.actionHash,
      type: 'entityRegistryAction',
    })]);
    const cancelTx = {
      type: 'entityRegistryCancelAction' as const,
      data: { actionHash: original.pending.actionHash },
    };
    expect(() => buildSignedEntityCommand(
      fixture.env,
      original.result.newState,
      fixture.signerId,
      [cancelTx],
    )).toThrow('ENTITY_COMMAND_COLLECTIVE_ACTION_REQUIRES_PROPOSAL:entityRegistryCancelAction');
    const cancelProposal = buildCollectiveEntityProposalTx(fixture.signerId, [cancelTx]);
    const cancelCommand = buildSignedEntityCommand(
      fixture.env,
      original.result.newState,
      fixture.signerId,
      [cancelProposal],
    );
    const quorumAuthorized = await applyEntityFrameWithMaterializedTestInfraContext(
      fixture.env,
      original.result.newState,
      [signedEntityCommandTx(cancelCommand)],
      fixture.env.state.timestamp + 1,
    );
    expect(quorumAuthorized.newState.entityRegistryActionState?.pending?.actionHash)
      .toBe(cancelJTx.data?.intent?.actionHash);
    const cancelPending = cancellation.newState.entityRegistryActionState?.pending;
    if (!cancelPending || cancelPending.payload.kind !== 'cancelPendingAction') {
      throw new Error('TEST_ENTITY_REGISTRY_CANCEL_PENDING_MISSING');
    }

    const executeWins = createEntityFrameCandidateState(cancellation.newState);
    applyEntityRegistryActionExecuted(executeWins, {
      entityId: executeWins.entityId,
      actionNonce: original.pending.actionNonce,
      actionHash: original.pending.actionHash,
      actionKind: 0,
    }, 10);
    expect(executeWins.entityRegistryActionState).toEqual({
      version: 1,
      confirmedNonce: original.pending.actionNonce,
      generation: 2,
    });

    const cancelWins = createEntityFrameCandidateState(cancellation.newState);
    applyEntityRegistryActionCancelled(cancelWins, {
      entityId: cancelWins.entityId,
      actionNonce: original.pending.actionNonce,
      cancelledActionHash: original.pending.actionHash,
      cancelledActionKind: 0,
      cancelHash: cancelPending.actionHash,
    }, 11);
    expect(cancelWins.entityRegistryActionState).toEqual({
      version: 1,
      confirmedNonce: original.pending.actionNonce,
      generation: 2,
    });

    const mismatched = createEntityFrameCandidateState(cancellation.newState);
    expect(() => applyEntityRegistryActionCancelled(mismatched, {
      entityId: mismatched.entityId,
      actionNonce: original.pending.actionNonce,
      cancelledActionHash: original.pending.actionHash,
      cancelledActionKind: 0,
      cancelHash: `0x${'ff'.repeat(32)}`,
    }, 12)).toThrow('ENTITY_REGISTRY_CANCEL_RECEIPT_MISMATCH');
    expect(mismatched.entityRegistryActionState?.pending?.actionHash).toBe(cancelPending.actionHash);
  });

  test('rejects payload authority over chain, contracts, entity, JTx variant, and payload shape', async () => {
    const fixture = setup('binding');
    const { jTx } = await buildPending(fixture);
    const trusted = {
      chainId: 31_337,
      entityRegistryAddress: address('a3'),
      depositoryAddress: address('a2'),
    };
    expect(() => assertEntityRegistryActionJTxBinding(jTx, trusted)).not.toThrow();
    const wrongEntity = structuredClone(jTx);
    wrongEntity.entityId = numberedEntityId(3n);
    expect(() => assertEntityRegistryActionJTxBinding(wrongEntity, trusted))
      .toThrow('ENTITY_REGISTRY_ACTION_INTENT_INVALID');
    const wrongVariant = { ...structuredClone(jTx), type: 'entityRegistryReleaseControlShares' as const };
    expect(() => assertEntityRegistryActionJTxBinding(wrongVariant, trusted))
      .toThrow('ENTITY_REGISTRY_ACTION_KIND_MISMATCH');
    for (const type of ['batch', 'toString']) {
      expect(() => assertEntityRegistryActionJTxBinding({ ...structuredClone(jTx), type } as never, trusted))
        .toThrow('ENTITY_REGISTRY_ACTION_JTX_TYPE_INVALID');
    }
    expect(() => assertEntityRegistryActionJTxBinding(jTx, { ...trusted, chainId: 1 }))
      .toThrow('ENTITY_REGISTRY_ACTION_INTENT_INVALID');
    expect(() => assertEntityRegistryActionJTxBinding(jTx, {
      ...trusted,
      entityRegistryAddress: address('ff'),
    })).toThrow('ENTITY_REGISTRY_ACTION_INTENT_INVALID');

    const malformed = structuredClone(jTx);
    if (malformed.data.intent.payload.kind !== 'entityTransferTokens') throw new Error('TEST_TRANSFER_PAYLOAD_MISSING');
    (malformed.data.intent.payload.transfer as { amount: bigint }).amount = 0n;
    expect(() => assertEntityRegistryActionJTxBinding(malformed, trusted))
      .toThrow('ENTITY_REGISTRY_ACTION_AMOUNT_INVALID');
  });

  test('rejects uint256 nonce exhaustion and safe-integer generation exhaustion before increment', () => {
    const fixture = setup('exhaustion');
    fixture.state.entityRegistryActionState = {
      version: 1,
      confirmedNonce: (1n << 256n) - 1n,
      generation: 1,
    };
    expect(() => handleEntityRegistryTransfer(createEntityFrameCandidateState(fixture.state), transferTx(), fixture.env))
      .toThrow('ENTITY_REGISTRY_ACTION_NONCE_EXHAUSTED');
    fixture.state.entityRegistryActionState = {
      version: 1,
      confirmedNonce: 1n,
      generation: Number.MAX_SAFE_INTEGER,
    };
    expect(() => handleEntityRegistryTransfer(createEntityFrameCandidateState(fixture.state), transferTx(), fixture.env))
      .toThrow('ENTITY_REGISTRY_ACTION_GENERATION_EXHAUSTED');
  });

  test('allows the action only through signed proposal quorum, never a direct board-signer command', async () => {
    const fixture = setup('collective-only');
    expect(() => buildSignedEntityCommand(
      fixture.env,
      fixture.state,
      fixture.signerId,
      [transferTx()],
    )).toThrow('ENTITY_COMMAND_COLLECTIVE_ACTION_REQUIRES_PROPOSAL:entityRegistryTransfer');
    const proposal = buildCollectiveEntityProposalTx(fixture.signerId, [transferTx()]);
    const command = buildSignedEntityCommand(
      fixture.env,
      fixture.state,
      fixture.signerId,
      [proposal],
    );
    const applied = await applyEntityFrameWithMaterializedTestInfraContext(
      fixture.env,
      fixture.state,
      [signedEntityCommandTx(command)],
      fixture.env.state.timestamp + 1,
    );
    expect(applied.newState.entityRegistryActionState?.pending?.payload.kind)
      .toBe('entityTransferTokens');
    expect(applied.collectedHashes.some(({ type }) => type === 'entityRegistryAction')).toBe(true);
    // Executed governance work leaves the live proposal map; its action and
    // signed frame carry the result instead of an unbounded terminal record.
    expect(applied.newState.proposals.size).toBe(0);
  });

  test('clears pending only for the exact canonical nonce/hash/kind receipt', async () => {
    const fixture = setup('receipt');
    const { result, pending } = await buildPending(fixture);
    for (const bad of [
      { actionNonce: 2n, actionHash: pending.actionHash, actionKind: 0 as const },
      { actionNonce: 1n, actionHash: `0x${'ff'.repeat(32)}`, actionKind: 0 as const },
      { actionNonce: 1n, actionHash: pending.actionHash, actionKind: 1 as const },
    ]) {
      const state = createEntityFrameCandidateState(result.newState);
      expect(() => applyEntityRegistryActionExecuted(state, {
        entityId: state.entityId,
        ...bad,
      }, 10)).toThrow(/ENTITY_REGISTRY_ACTION_(EVENT_NONCE_MISMATCH|RECEIPT_MISMATCH)/);
      expect(state.entityRegistryActionState?.pending?.actionHash).toBe(pending.actionHash);
    }
    const state = createEntityFrameCandidateState(result.newState);
    applyEntityRegistryActionExecuted(state, {
      entityId: state.entityId,
      actionNonce: 1n,
      actionHash: pending.actionHash,
      actionKind: 0,
    }, 10);
    expect(state.entityRegistryActionState).toEqual({ version: 1, confirmedNonce: 1n, generation: 1 });
  });

  test('reconciles historical on-chain action nonces in strict linked order without local pending', () => {
    const fixture = setup('historical-reconcile');
    const hash1 = `0x${'11'.repeat(32)}`;
    const hash2 = `0x${'22'.repeat(32)}`;
    applyEntityRegistryActionExecuted(fixture.state, {
      entityId: fixture.state.entityId,
      actionNonce: 1n,
      actionHash: hash1,
      actionKind: 0,
    }, 11);
    applyEntityRegistryActionExecuted(fixture.state, {
      entityId: fixture.state.entityId,
      actionNonce: 2n,
      actionHash: hash2,
      actionKind: 1,
    }, 12);
    applyEntityRegistryActionExecuted(fixture.state, {
      entityId: fixture.state.entityId,
      actionNonce: 3n,
      actionHash: `0x${'33'.repeat(32)}`,
      actionKind: 2,
    }, 13);
    applyEntityRegistryActionExecuted(fixture.state, {
      entityId: fixture.state.entityId,
      actionNonce: 4n,
      actionHash: `0x${'44'.repeat(32)}`,
      actionKind: 3,
    }, 14);
    expect(fixture.state.entityRegistryActionState?.confirmedNonce).toBe(4n);
    expect(() => applyEntityRegistryActionExecuted(fixture.state, {
      entityId: fixture.state.entityId,
      actionNonce: 6n,
      actionHash: `0x${'66'.repeat(32)}`,
      actionKind: 0,
    }, 16)).toThrow('ENTITY_REGISTRY_ACTION_EVENT_NONCE_MISMATCH');
  });

  test('decodes raw EntityRegistryActionExecuted with actionKind 3 and advances confirmedNonce', () => {
    const fixture = setup('pair-min-sequence-event');
    const hash3 = `0x${'33'.repeat(32)}`;
    const hash4 = `0x${'44'.repeat(32)}`;
    const normalized = rawEventToJEvents({
      name: 'EntityRegistryActionExecuted',
      blockNumber: 14,
      args: {
        entityId: fixture.state.entityId,
        actionNonce: '1',
        actionHash: hash3,
        actionKind: 3,
      },
    }, fixture.state.entityId);
    expect(normalized).toHaveLength(1);
    const decoded = normalized[0];
    if (decoded?.type !== 'EntityRegistryActionExecuted') {
      throw new Error(`EXPECTED_EXECUTED_EVENT:${String(decoded?.type)}`);
    }
    expect(decoded.data.actionKind).toBe(3);
    applyEntityRegistryActionExecuted(fixture.state, decoded.data, 14);
    applyEntityRegistryActionExecuted(fixture.state, {
      entityId: fixture.state.entityId,
      actionNonce: 2n,
      actionHash: hash4,
      actionKind: 0,
    }, 15);
    expect(fixture.state.entityRegistryActionState?.confirmedNonce).toBe(2n);
  });

  test('materializes only a quorum-witnessed action as a durable post-commit attempt', async () => {
    const fixture = setup('durable-attempt');
    const { jTx, pending } = await buildPending(fixture);
    jTx.data.hankoSignature = fixture.replica.hankoWitness?.get(pending.actionHash)?.hanko;
    const split = splitJOutboxForDurableSubmit([{
      jurisdictionName: 'EntityRegistryActions',
      jTxs: [jTx],
    }]);
    expect(split.maintenance).toEqual([]);
    expect(split.durable).toEqual([]);
    expect(split.retries.map((tx) => tx.type)).toEqual(['retryEntityRegistryAction']);

    const attemptOutbox = applyRetryEntityRegistryActionRuntimeTx(
      fixture.env,
      split.retries[0] as Extract<(typeof split.retries)[number], { type: 'retryEntityRegistryAction' }>,
    );
    expect(attemptOutbox[0]?.jTxs[0]).toMatchObject({
      type: 'entityRegistryTransfer',
      data: {
        signerId: fixture.signerId,
        intent: { actionHash: pending.actionHash },
        runtimeSubmitAttempt: { attemptNumber: 1, generation: 1 },
      },
    });
    registerPendingCommittedJOutbox(fixture.env, attemptOutbox);
    expect(fixture.env.infrastructure?.pendingCommittedJOutbox).toHaveLength(1);
    expect(collectDueEntityRegistryActionRuntimeTxs(fixture.env, fixture.env.state.timestamp)).toEqual([]);
  });

  test('a retry hint whose pending action was cleared or replaced is a no-op, never a halt', async () => {
    // Hints are built at frame N and applied at N+1; a committed J event can
    // clear or replace the pending action first. The batch twin and Rust treat
    // that as a no-op; TS threw inside RuntimeTx apply and halted.
    const fixture = setup('stale-retry-hint');
    const { jTx, pending } = await buildPending(fixture);
    jTx.data.hankoSignature = fixture.replica.hankoWitness?.get(pending.actionHash)?.hanko;
    const retry = splitJOutboxForDurableSubmit([{ jurisdictionName: 'EntityRegistryActions', jTxs: [jTx] }])
      .retries[0] as Extract<ReturnType<typeof splitJOutboxForDurableSubmit>['retries'][number], { type: 'retryEntityRegistryAction' }>;

    expect(applyRetryEntityRegistryActionRuntimeTx(fixture.env, { ...retry, data: { ...retry.data, generation: retry.data.generation + 1 } }))
      .toEqual([]);
    const actionState = fixture.replica.state.entityRegistryActionState!;
    fixture.replica.state.entityRegistryActionState = { ...actionState, pending: undefined };
    expect(applyRetryEntityRegistryActionRuntimeTx(fixture.env, retry)).toEqual([]);
  });

  test('BoardActivated expires pending only for this Entity and preserves nonce plus generation', async () => {
    const fixture = setup('board-activation-pending-scope');
    const { pending } = await buildPending(fixture);
    const foreignEntityId = numberedEntityId(3n);
    const foreignBoardHash = blockHash('31');
    applyCertifiedBoardEvent(fixture.env, fixture.replica.state, {
      type: 'EntityRegistered',
      data: {
        entityId: foreignEntityId,
        entityNumber: '3',
        boardHash: foreignBoardHash,
      },
      blockNumber: 2,
      blockHash: blockHash('12'),
      transactionHash: blockHash('23'),
      logIndex: 1,
    });
    const foreignActivation = {
      type: 'BoardActivated' as const,
      data: {
        entityId: foreignEntityId,
        previousBoardHash: foreignBoardHash,
        newBoardHash: blockHash('32'),
        previousBoardValidUntil: '1700604800',
        boardEpoch: '1',
        encodedBoard: '0x',
      },
      blockNumber: 3,
      blockHash: blockHash('13'),
      transactionHash: blockHash('33'),
      logIndex: 0,
    };
    const afterForeign = await applyJEventRange(fixture.replica.state, {
      from: fixture.signerId,
      jurisdictionRef: '',
      event: foreignActivation,
      observedAt: 3,
      blockNumber: 3,
      blockHash: foreignActivation.blockHash,
      transactionHash: foreignActivation.transactionHash,
    }, fixture.env);
    expect(afterForeign.newState.entityRegistryActionState?.pending?.actionHash).toBe(pending.actionHash);

    const currentSelf = resolveObserverCertifiedBoardRecord(
      afterForeign.newState,
      getCertifiedBoardNodeStore(fixture.env),
      fixture.replica.entityId,
    );
    if (!currentSelf) throw new Error('TEST_SELF_CERTIFIED_BOARD_RECORD_MISSING');
    const selfActivation = {
      type: 'BoardActivated' as const,
      data: {
        entityId: fixture.replica.entityId,
        previousBoardHash: currentSelf.boardHash,
        newBoardHash: blockHash('34'),
        previousBoardValidUntil: '1700604800',
        boardEpoch: '1',
        encodedBoard: '0x',
      },
      blockNumber: 4,
      blockHash: blockHash('14'),
      transactionHash: blockHash('34'),
      logIndex: 0,
    };
    const afterSelf = await applyJEventRange(afterForeign.newState, {
      from: fixture.signerId,
      jurisdictionRef: '',
      event: selfActivation,
      observedAt: 4,
      blockNumber: 4,
      blockHash: selfActivation.blockHash,
      transactionHash: selfActivation.transactionHash,
    }, fixture.env);
    expect(afterSelf.newState.entityRegistryActionState).toEqual({
      version: 1,
      confirmedNonce: 0n,
      generation: 1,
    });
  });

  test('retry rejects a pending action from an older certified board epoch', async () => {
    const fixture = setup('stale-board-epoch-retry');
    await buildPending(fixture);
    const current = resolveObserverCertifiedBoardRecord(
      fixture.replica.state,
      getCertifiedBoardNodeStore(fixture.env),
      fixture.replica.entityId,
    );
    if (!current) throw new Error('TEST_CURRENT_CERTIFIED_BOARD_RECORD_MISSING');
    applyCertifiedBoardEvent(fixture.env, fixture.replica.state, {
      type: 'BoardActivated',
      data: {
        entityId: fixture.replica.entityId,
        previousBoardHash: current.boardHash,
        newBoardHash: blockHash('35'),
        previousBoardValidUntil: '1700604800',
        boardEpoch: '1',
        encodedBoard: '0x',
      },
      blockNumber: 3,
      blockHash: blockHash('15'),
      transactionHash: blockHash('35'),
      logIndex: 0,
    });
    const retry = collectDueEntityRegistryActionRuntimeTxs(fixture.env, fixture.env.state.timestamp)[0];
    if (!retry) throw new Error('TEST_STALE_EPOCH_RETRY_MISSING');
    expect(() => applyRetryEntityRegistryActionRuntimeTx(fixture.env, retry))
      .toThrow('ENTITY_REGISTRY_ACTION_PENDING_BOARD_EPOCH_STALE');
  });

  test('a queued J event defers share release until the next frame without RPC backoff', async () => {
    const fixture = setup('release-event-barrier');
    const { env, replica, signerId } = fixture;
    const { pending } = await buildPending(fixture, {
      type: 'entityRegistryReleaseControlShares',
      data: {
        recipientAddress: address('a2'), controlAmount: 100_000_000_000n,
        dividendAmount: 100_000_000_000n, purpose: 'Entity treasury issuance',
      },
    });
    const [retry] = collectDueEntityRegistryActionRuntimeTxs(env, env.state.timestamp);
    if (!retry) throw new Error('TEST_RELEASE_RETRY_MISSING');
    const outbox = applyRetryEntityRegistryActionRuntimeTx(env, retry);
    registerPendingCommittedJOutbox(env, outbox);
    const event = {
      type: 'ReserveUpdated' as const, data: { entity: replica.entityId, tokenId: 1, newBalance: '7' },
      blockNumber: 3, blockHash: blockHash('13'), transactionHash: blockHash('33'), logIndex: 0,
    };
    const range = { ...event, from: signerId, jurisdictionRef: '', observedAt: 3, event };
    const queue = requireRuntimeMempool(env);
    queue.entityInputs.push({
      entityId: replica.entityId, signerId,
      entityTxs: [{ type: 'j_event', data: buildJEventRangeData(replica.state, range, env) }],
    });
    const adapter = await createJAdapter({ mode: 'browservm', chainId: 31_337 });
    try {
      attachLiveJAdapter(env, 'EntityRegistryActions', adapter);
      await submitRuntimeJOutbox(env, outbox, { enqueueRuntimeInputs });
    } finally {
      await adapter.close();
    }
    const result = queue.runtimeTxs.shift();
    if (result?.type !== 'recordEntityRegistryActionSubmitResult') throw new Error('TEST_RELEASE_RESULT_MISSING');
    expect(result.data.outcome).toBe('eventBarrier');
    expect(validateRuntimeTx(structuredClone(result), 'WAL')).toEqual(structuredClone(result));
    env.state.timestamp += 1;
    queue.entityInputs.shift();
    replica.state = (await applyJEventRange(replica.state, range, env)).newState;
    applyRecordEntityRegistryActionResultRuntimeTx(env, result);
    expect(replica.entityRegistryActionSubmitState?.lastFailure).toBeUndefined();
    const saved = buildCanonicalEntityReplicaSnapshot(replica);
    expect(saved.entityRegistryActionSubmitState?.lastResultAt).toBe(env.state.timestamp);
    expect(saved.entityRegistryActionSubmitState?.lastResultOutcome).toBe('eventBarrier');
    expect(getNextEntityRegistryActionRetryTimestamp(env)).toBe(env.state.timestamp);
    const [next] = collectDueEntityRegistryActionRuntimeTxs(env, env.state.timestamp);
    if (!next) throw new Error('TEST_RELEASE_BARRIER_RETRY_MISSING');
    const retried = applyRetryEntityRegistryActionRuntimeTx(env, next);
    const action = requireActionJTx(retried[0]?.jTxs[0]);
    expect(action.data.intent).toEqual(pending);
    expect(action.data.runtimeSubmitAttempt?.attemptNumber).toBe(2);
    // Two retry hints can be selected before the new outbox becomes visible.
    expect(applyRetryEntityRegistryActionRuntimeTx(env, next)).toEqual([]);
    expect(getNextEntityRegistryActionRetryTimestamp(env)).toBe(env.state.timestamp + 60_000);
    registerPendingCommittedJOutbox(env, retried);
    expect(applyRetryEntityRegistryActionRuntimeTx(env, next)).toEqual([]);
  });

  test('a pre-submit barrier cannot carry evidence of a broadcast', async () => {
    const fixture = setup('barrier-with-hash');
    await buildPending(fixture);
    const { env } = fixture;
    const [retry] = collectDueEntityRegistryActionRuntimeTxs(env, env.state.timestamp);
    if (!retry) throw new Error('TEST_BARRIER_RETRY_MISSING');
    const outbox = applyRetryEntityRegistryActionRuntimeTx(env, retry);
    registerPendingCommittedJOutbox(env, outbox);
    const tx = requireActionJTx(outbox[0]?.jTxs[0]);
    const invalid = makeEntityRegistryActionResultRuntimeTx(tx, 'EntityRegistryActions', 'eventBarrier', {
      txHash: blockHash('ab'),
    });
    expect(() => validateRuntimeTx(structuredClone(invalid), 'WAL')).toThrow('BARRIER_SUBMIT_EVIDENCE');
    expect(() => applyRecordEntityRegistryActionResultRuntimeTx(env, invalid)).toThrow('BARRIER_SUBMIT_EVIDENCE');
    const failed = makeEntityRegistryActionResultRuntimeTx(tx, 'EntityRegistryActions', 'eventBarrier', {
      message: 'rpc unavailable',
      adapterFailure: { category: 'transient', code: 'RPC_UNAVAILABLE', message: 'rpc unavailable' },
    });
    expect(() => validateRuntimeTx(structuredClone(failed), 'WAL')).toThrow('BARRIER_SUBMIT_EVIDENCE');
    expect(() => applyRecordEntityRegistryActionResultRuntimeTx(env, failed)).toThrow('BARRIER_SUBMIT_EVIDENCE');
    expect(getNextEntityRegistryActionRetryTimestamp(env)).toBeNull();
    const deferred = makeEntityRegistryActionResultRuntimeTx(tx, 'EntityRegistryActions', 'eventBarrier');
    applyRecordEntityRegistryActionResultRuntimeTx(env, deferred);
    const local = fixture.replica.entityRegistryActionSubmitState;
    if (!local) throw new Error('TEST_RELEASE_STATE_MISSING');
    delete local.lastResultAt;
    expect(() => getNextEntityRegistryActionRetryTimestamp(env)).toThrow('BARRIER_TIME_MISSING');
    expect(() => applyRetryEntityRegistryActionRuntimeTx(env, retry)).toThrow('BARRIER_TIME_MISSING');
  });

  test('restore schedules never-attempted pending action immediately; backoff starts after durable attempt', async () => {
    const fixture = setup('retry-scheduler');
    await buildPending(fixture);
    expect(getNextEntityRegistryActionRetryTimestamp(fixture.env)).toBe(0);
    const [retry] = collectDueEntityRegistryActionRuntimeTxs(fixture.env, fixture.env.state.timestamp);
    expect(retry?.type).toBe('retryEntityRegistryAction');
    const outbox = applyRetryEntityRegistryActionRuntimeTx(fixture.env, retry!);
    registerPendingCommittedJOutbox(fixture.env, outbox);
    const action = requireActionJTx(outbox[0]?.jTxs[0]);
    const resultTx = makeEntityRegistryActionResultRuntimeTx(action, 'EntityRegistryActions', 'transientFailure', {
      message: 'rpc unavailable',
    });
    applyRecordEntityRegistryActionResultRuntimeTx(fixture.env, resultTx);
    expect(collectDueEntityRegistryActionRuntimeTxs(fixture.env, fixture.env.state.timestamp)).toEqual([]);
    expect(collectDueEntityRegistryActionRuntimeTxs(fixture.env, fixture.env.state.timestamp + 60_000)).toHaveLength(1);
  });

  test('stale RPC result retires only its exact old attempt and never mutates a new generation', async () => {
    const fixture = setup('stale-result');
    const { pending } = await buildPending(fixture);
    const retry = collectDueEntityRegistryActionRuntimeTxs(fixture.env, fixture.env.state.timestamp)[0]!;
    const outbox = applyRetryEntityRegistryActionRuntimeTx(fixture.env, retry);
    registerPendingCommittedJOutbox(fixture.env, outbox);
    const oldAction = requireActionJTx(outbox[0]?.jTxs[0]);
    const oldResult = makeEntityRegistryActionResultRuntimeTx(oldAction, 'EntityRegistryActions', 'submitted', {
      txHash: `0x${'aa'.repeat(32)}`,
    });

    applyEntityRegistryActionExecuted(fixture.replica.state, {
      entityId: fixture.replica.entityId,
      actionNonce: 1n,
      actionHash: pending.actionHash,
      actionKind: 0,
    }, 15);
    const next = handleEntityRegistryTransfer(createEntityFrameCandidateState(fixture.replica.state), transferTx(12n), fixture.env);
    fixture.replica.state = next.newState;
    fixture.replica.entityRegistryActionSubmitState = {
      jurisdictionName: 'EntityRegistryActions',
      actionHash: next.newState.entityRegistryActionState!.pending!.actionHash,
      actionNonce: 2n,
      generation: 2,
      submitAttempts: 3,
      lastSubmittedAt: 9_999,
    };
    const newLocalBefore = structuredClone(fixture.replica.entityRegistryActionSubmitState);
    applyRecordEntityRegistryActionResultRuntimeTx(fixture.env, oldResult);
    expect(fixture.replica.entityRegistryActionSubmitState).toEqual(newLocalBefore);
    expect(fixture.replica.state.entityRegistryActionState?.pending?.generation).toBe(2);
    expect(fixture.env.infrastructure?.pendingCommittedJOutbox).toEqual([]);

    applyRecordEntityRegistryActionResultRuntimeTx(fixture.env, oldResult);
    expect(fixture.replica.entityRegistryActionSubmitState).toEqual(newLocalBefore);
    expect(fixture.replica.state.entityRegistryActionState?.pending?.generation).toBe(2);
    expect(fixture.env.infrastructure?.pendingCommittedJOutbox).toEqual([]);
  });

  test('terminal revert remains fail-closed: receipt is durable but consensus pending is never cleared', async () => {
    const fixture = setup('terminal');
    const { pending } = await buildPending(fixture);
    const retry = collectDueEntityRegistryActionRuntimeTxs(fixture.env, fixture.env.state.timestamp)[0]!;
    const outbox = applyRetryEntityRegistryActionRuntimeTx(fixture.env, retry);
    registerPendingCommittedJOutbox(fixture.env, outbox);
    const action = requireActionJTx(outbox[0]?.jTxs[0]);
    const resultTx = makeEntityRegistryActionResultRuntimeTx(action, 'EntityRegistryActions', 'terminalFailure', {
      message: 'ERC1155 receiver rejected',
      adapterFailure: {
        category: 'terminal',
        code: 'CALL_EXCEPTION',
        message: 'ERC1155 receiver rejected',
      },
    });
    applyRecordEntityRegistryActionResultRuntimeTx(fixture.env, resultTx);
    expect(fixture.replica.state.entityRegistryActionState?.pending?.actionHash).toBe(pending.actionHash);
    expect(fixture.replica.entityRegistryActionSubmitState?.terminalFailure?.message)
      .toBe('ERC1155 receiver rejected');
    expect(getNextEntityRegistryActionRetryTimestamp(fixture.env)).toBeNull();
  });

  test('a share job of a company is no chain batch, so no money row waits for a batch that never ends', async () => {
    const fixture = setup('no-batch');
    const { env, state: { entityId } } = fixture;
    const { jTx } = await buildPending(fixture);
    const recorded = (job: JTx): string[] => {
      const before = readRuntimeFrameEvents(env).length;
      advanceAppliedRuntimeFrame(env, [], [], true, [], [{ jurisdictionName: 'EntityRegistryActions', jTxs: [job] }], false);
      return readRuntimeFrameEvents(env).slice(before).map(log => log.message);
    };
    expect(recorded(jTx)).toEqual(['RuntimeTick']);
    expect(recorded({ type: 'batch', entityId, data: { batch: initJBatch().batch, batchSize: 1 }, timestamp: 1 }))
      .toEqual(['JBatchQueued', 'RuntimeTick']);
  });

  test('a release that finds no gas waits for a top-up and is sent again', async () => {
    const fixture = setup('no-gas');
    const { env, replica } = fixture;
    const { pending } = await buildPending(fixture);
    const [first] = collectDueEntityRegistryActionRuntimeTxs(env, env.state.timestamp);
    const outbox = applyRetryEntityRegistryActionRuntimeTx(env, first!);
    registerPendingCommittedJOutbox(env, outbox);
    const failure = classifyJAdapterFailure(Object.assign(
      new Error('insufficient funds for intrinsic transaction cost'), { code: 'INSUFFICIENT_FUNDS' },
    ));
    expect(failure).toMatchObject({ category: 'transient', code: 'INSUFFICIENT_FUNDS' });
    expect(classifyJAdapterFailure(new Error('TRON_PREPARED_BROADCAST_FAILED:BANDWITH_ERROR')).category).toBe('transient');
    applyRecordEntityRegistryActionResultRuntimeTx(env, makeEntityRegistryActionResultRuntimeTx(
      requireActionJTx(outbox[0]?.jTxs[0]), 'EntityRegistryActions', 'transientFailure',
      { message: failure.message, adapterFailure: failure },
    ));
    expect(replica.entityRegistryActionSubmitState?.terminalFailure).toBeUndefined();
    const dueAt = getNextEntityRegistryActionRetryTimestamp(env);
    expect(dueAt).toBe(env.state.timestamp + 60_000);
    expect(collectDueEntityRegistryActionRuntimeTxs(env, dueAt!).map(tx => tx.data.actionHash)).toEqual([pending.actionHash]);
  });

  test('snapshot/restore preserves exact pending intent, local attempt, and durable outbox', async () => {
    const fixture = setup('snapshot-restore');
    const { pending: originalPending } = await buildPending(fixture);
    const cancellation = await applyEntityTx(fixture.env, fixture.replica.state, {
      type: 'entityRegistryCancelAction',
      data: { actionHash: originalPending.actionHash },
    });
    if (cancellation.skippedError) throw cancellation.skippedError;
    fixture.replica.state = cancellation.newState;
    const pending = cancellation.newState.entityRegistryActionState?.pending;
    if (!pending || pending.payload.kind !== 'cancelPendingAction') {
      throw new Error('TEST_SNAPSHOT_CANCEL_PENDING_MISSING');
    }
    fixture.replica.hankoWitness = new Map([[pending.actionHash, {
      hanko: `0x${'34'.repeat(65)}`,
      type: 'entityRegistryAction',
      entityHeight: 2,
      createdAt: fixture.env.state.timestamp,
    }]]);
    const retry = collectDueEntityRegistryActionRuntimeTxs(fixture.env, fixture.env.state.timestamp)[0]!;
    const outbox = applyRetryEntityRegistryActionRuntimeTx(fixture.env, retry);
    registerPendingCommittedJOutbox(fixture.env, outbox);
    const machineSnapshot = buildDurableRuntimeMachineSnapshot(fixture.env);
    const replicaSnapshot = buildCanonicalEntityReplicaSnapshot(fixture.replica);
    const restored = createEmptyEnv('entity-registry-action:snapshot-restored');
    restoreDurableRuntimeSnapshot(restored, machineSnapshot);
    restored.state.eReplicas.set(
      `${replicaSnapshot.entityId}:${replicaSnapshot.signerId}`,
      replicaSnapshot,
    );
    expect(restored.infrastructure?.pendingCommittedJOutbox).toEqual(outbox);
    expect(replicaSnapshot.entityRegistryActionSubmitState)
      .toEqual(fixture.replica.entityRegistryActionSubmitState);
    expect(replicaSnapshot.state.entityRegistryActionState?.pending?.actionHash).toBe(pending.actionHash);
    expect(collectDueEntityRegistryActionRuntimeTxs(restored, restored.state.timestamp)).toEqual([]);

    const hydrated = hydrateEntityStateFromStorage({
      core: projectEntityCoreDoc(fixture.replica.state),
      accounts: new Map(),
      books: new Map(),
    });
    expect(hydrated.entityRegistryActionState).toEqual(fixture.replica.state.entityRegistryActionState);
  });

  test('isolated validators recompute one action hash and only real board quorum certifies it', async () => {
    const seed = 'entity-registry-action:multisig';
    const signers = ['a', 'b', 'c'].map((label) =>
      deriveSignerAddressSync(seed, label).toLowerCase());
    const config: ConsensusConfig = {
      mode: 'proposer-based',
      threshold: 3n,
      validators: signers,
      shares: Object.fromEntries(signers.map((signerId) => [signerId, 1n])),
      jurisdiction: {
        address: address('a1'),
        name: 'EntityRegistryActions',
        chainId: 31_337,
        depositoryAddress: address('a2'),
        entityRegistryAddress: address('a3'),
      },
    };
    const proposerEnv = createEmptyEnv(`${seed}:proposer`);
    proposerEnv.scenarioMode = true;
    proposerEnv.state.timestamp = 1_000;
    proposerEnv.state.jReplicas.set('EntityRegistryActions', {
      name: 'EntityRegistryActions',
      blockNumber: 0n,
      stateRoot: null,
      mempool: [],
      blockDelayMs: 0,
      lastBlockTimestamp: 0,
      chainId: 31_337,
      position: { x: 0, y: 0, z: 0 },
      depositoryAddress: address('a2'),
      entityRegistryAddress: address('a3'),
      contracts: { depository: address('a2'), entityRegistry: address('a3') },
    });
    const entityId = hashBoard(encodeBoard(config, proposerEnv)).toLowerCase();
    const proposerState = baseState(entityId, config, proposerEnv.state.timestamp);
    installCertifiedBoardAuthority(proposerEnv, proposerState);
    const result = handleEntityRegistryTransfer(createEntityFrameCandidateState(proposerState), transferTx(), proposerEnv);
    const intent = requireActionJTx(result.jOutputs[0]?.jTxs[0]).data.intent;
    const signatures = signers.map((signerId, index) => {
      const verifierEnv = createEmptyEnv(`${seed}:validator:${index}`);
      const key = deriveSignerKeySync(seed, ['a', 'b', 'c'][index]!);
      registerSignerKey(verifierEnv, signerId, key);
      expect(recomputeEntityRegistryActionHash(structuredClone(intent))).toBe(intent.actionHash);
      return { signerId, signature: signAccountFrame(verifierEnv, signerId, intent.actionHash) };
    });
    await expect(buildQuorumHanko(
      proposerEnv,
      entityId,
      intent.actionHash,
      signatures.slice(0, 1),
      config,
    )).rejects.toThrow('BUILD_QUORUM_HANKO_INSUFFICIENT_QUORUM');
    const hanko = await buildQuorumHanko(
      proposerEnv,
      entityId,
      intent.actionHash,
      signatures,
      config,
    );
    expect((await verifyHankoForHash(hanko, intent.actionHash, entityId, proposerEnv)).valid).toBe(true);
  });

  test('common multisig pipeline makes every isolated validator replay and sign the action hash', async () => {
    const boardSeed = 'entity-registry-action:pipeline';
    const labels = ['a', 'b', 'c'];
    const signers = labels.map((label) => deriveSignerAddressSync(boardSeed, label).toLowerCase());
    const config: ConsensusConfig = {
      mode: 'proposer-based',
      threshold: 3n,
      validators: signers,
      shares: Object.fromEntries(signers.map((signerId) => [signerId, 1n])),
      jurisdiction: {
        address: address('a1'),
        name: 'EntityRegistryActions',
        chainId: 31_337,
        depositoryAddress: address('a2'),
        entityRegistryAddress: address('a3'),
      },
    };
    const preparationEnv = createEmptyEnv(`${boardSeed}:preparation`);
    preparationEnv.scenarioMode = true;
    preparationEnv.state.timestamp = 5_000;
    signers.forEach((signerId, index) =>
      registerSignerKey(preparationEnv, signerId, deriveSignerKeySync(boardSeed, labels[index]!)));
    const entityId = hashBoard(encodeBoard(config, preparationEnv)).toLowerCase();
    const genesis = baseState(entityId, config, preparationEnv.state.timestamp);
    genesis.entityEncryptionPublicKey = provisionTestEntityEncryptionKey(preparationEnv, entityId);
    installCertifiedBoardAuthority(preparationEnv, genesis);
    const proposalCommand = buildSignedEntityCommand(
      preparationEnv,
      genesis,
      signers[0]!,
      [buildCollectiveEntityProposalTx(signers[0]!, [transferTx()])],
    );
    const proposalFrame = await applyEntityFrameWithMaterializedTestInfraContext(
      preparationEnv,
      genesis,
      [signedEntityCommandTx(proposalCommand)],
      5_001,
    );
    // These two setup frames model already-certified history. Promote each
    // touched candidate before using it as the parent of another frame.
    commitEntityFrameCandidateState(proposalFrame.newState);
    const proposalId = Array.from(proposalFrame.newState.proposals.keys())[0];
    if (!proposalId) throw new Error('TEST_ACTION_PROPOSAL_ID_MISSING');
    const secondVote = buildSignedEntityCommand(
      preparationEnv,
      proposalFrame.newState,
      signers[1]!,
      [{ type: 'vote', data: { proposalId, voter: signers[1]!, choice: 'yes' } }],
    );
    const twoVotes = await applyEntityFrameWithMaterializedTestInfraContext(
      preparationEnv,
      proposalFrame.newState,
      [signedEntityCommandTx(secondVote)],
      5_002,
    );
    commitEntityFrameCandidateState(twoVotes.newState);
    const pendingProposal = twoVotes.newState.proposals.get(proposalId);
    expect(pendingProposal).toBeDefined();
    expect([...pendingProposal!.votes]).toEqual([[signers[0]!, 'yes'], [signers[1]!, 'yes']]);
    expect(twoVotes.newState.entityRegistryActionState?.pending).toBeUndefined();
    expect(twoVotes.collectedHashes.some(({ type }) => type === 'entityRegistryAction')).toBe(false);

    const makeIsolated = (index: number) => {
      const signerId = signers[index]!;
      const env = createEmptyEnv(`${boardSeed}:isolated:${index}`);
      env.scenarioMode = true;
      env.state.timestamp = 5_003;
      env.runtimeId = signerId;
      registerSignerKey(env, signerId, deriveSignerKeySync(boardSeed, labels[index]!));
      expect(provisionTestEntityEncryptionKey(env, entityId)).toBe(
        twoVotes.newState.entityEncryptionPublicKey,
      );
      cacheCertifiedBoardNodes(env, getCertifiedBoardNodeStore(preparationEnv));
      env.state.jReplicas.set('EntityRegistryActions', {
        name: 'EntityRegistryActions',
        blockNumber: 0n,
        stateRoot: null,
        mempool: [],
        blockDelayMs: 0,
        lastBlockTimestamp: 0,
        chainId: 31_337,
        position: { x: 0, y: 0, z: 0 },
        depositoryAddress: address('a2'),
        entityRegistryAddress: address('a3'),
        contracts: { depository: address('a2'), entityRegistry: address('a3') },
      });
      const replica: EntityReplica = {
        entityId,
        signerId,
        entityEncPubKey: '',
        state: createEntityFrameCandidateState(twoVotes.newState),
        mempool: [],
        isProposer: index === 0,
      };
      env.state.eReplicas.set(`${entityId}:${signerId}`, replica);
      return { env, replica, signerId };
    };
    const third = makeIsolated(2);
    const thirdVote = buildSignedEntityCommand(
      third.env,
      third.replica.state,
      third.signerId,
      [{ type: 'vote', data: { proposalId, voter: third.signerId, choice: 'yes' } }],
    );
    const proposer = makeIsolated(0);
    const proposed = await applyEntityInput(proposer.env, proposer.replica, {
      entityId,
      signerId: proposer.signerId,
      entityTxs: [signedEntityCommandTx(thirdVote)],
    });
    const frame = proposed.workingReplica.proposal;
    if (!frame) throw new Error('TEST_ACTION_ENTITY_FRAME_MISSING');
    const actionManifest = frame.hashesToSign?.find(({ type }) => type === 'entityRegistryAction');
    if (!actionManifest) throw new Error('TEST_ACTION_MANIFEST_MISSING');
    expect(frame.hashesToSign?.map(({ type }) => type)).toContain('entityRegistryAction');

    const validator1 = makeIsolated(1);
    const validator2 = makeIsolated(2);
    const phase1 = await applyEntityInput(validator1.env, validator1.replica, {
      entityId,
      signerId: validator1.signerId,
      proposedFrame: structuredClone(frame),
    });
    expect(phase1.workingReplica.lockedFrame).toBeUndefined();
    expect(phase1.outputs.some(o => Boolean(o.hashPrecommits))).toBe(false);

    const nodes = new Map([
      [proposer.signerId.toLowerCase(), { env: proposer.env, replica: proposed.workingReplica }],
      [validator1.signerId.toLowerCase(), { env: validator1.env, replica: phase1.workingReplica }],
      [validator2.signerId.toLowerCase(), { env: validator2.env, replica: validator2.replica }],
    ]);
    const { results } = await deliverBftOutputs(nodes, [...proposed.outputs, ...phase1.outputs]);
    const leaderReplica = nodes.get(proposer.signerId.toLowerCase())!.replica;
    expect(leaderReplica.state.height).toBe(twoVotes.newState.height + 1);
    expect(leaderReplica.state.proposals.has(proposalId)).toBe(false);
    const jTx = results.flatMap(result => result.jOutputs).flatMap(out => out.jTxs).find(Boolean);
    const certified = requireActionJTx(jTx);
    expect(certified.data.intent.actionHash).toBe(actionManifest.hash);
    expect(certified.data.signerId).toBe(proposer.signerId);
    expect(certified.data.hankoSignature).toBeDefined();
    expect((await verifyHankoForHash(
      certified.data.hankoSignature!,
      certified.data.intent.actionHash,
      entityId,
      proposer.env,
    )).valid).toBe(true);
  });

  test('external ingress cannot forge action retry/result RuntimeTx authority markers', () => {
    const forged = {
      type: 'retryEntityRegistryAction',
      data: {
        entityId: numberedEntityId(2n),
        signerId: address('11'),
        jurisdictionName: 'EntityRegistryActions',
        actionHash: `0x${'22'.repeat(32)}`,
        actionNonce: 1n,
        generation: 1,
      },
    } as const;
    expect(() => assertEntityRegistryActionRuntimeTxAuthorized(forged, false))
      .toThrow('ENTITY_REGISTRY_ACTION_RUNTIME_TX_EXTERNAL_INGRESS_REJECTED');
    const marked = markLocalEntityRegistryActionRuntimeTx(structuredClone(forged));
    expect(() => assertEntityRegistryActionRuntimeTxAuthorized(marked, false)).not.toThrow();
  });

  test('BrowserVM executes and reconciles real quorum-certified transfer/release/cancel', async () => {
    const chainId = 31_337;
    const adapter = await createJAdapter({ mode: 'browservm', chainId });
    try {
      await adapter.deployStack();
      const browserVM = adapter.getBrowserVM();
      if (!browserVM) throw new Error('TEST_BROWSERVM_PROVIDER_MISSING');
      const seed = 'entity-registry-action:browservm';
      const privateKey = deriveSignerKeySync(seed, 'validator');
      const signerId = deriveSignerAddressSync(seed, 'validator').toLowerCase();
      const [entityNumber] = await browserVM.registerEntitiesWithSigners([{
        signerId,
        privateKey: `0x${Buffer.from(privateKey).toString('hex')}`,
      }]);
      if (!entityNumber) throw new Error('TEST_BROWSERVM_ENTITY_REGISTRATION_MISSING');
      const entityId = numberedEntityId(BigInt(entityNumber));
      const env = createEmptyEnv(seed);
      env.scenarioMode = true;
      env.state.timestamp = 2_000;
      registerSignerKey(env, signerId, privateKey);
      const config: ConsensusConfig = {
        mode: 'proposer-based',
        threshold: 1n,
        validators: [signerId],
        shares: { [signerId]: 1n },
        jurisdiction: {
          name: 'BrowserVMAction',
          address: 'browservm://action',
          chainId,
          depositoryAddress: adapter.addresses.depository,
          entityRegistryAddress: adapter.addresses.entityRegistry,
        },
      };
      env.state.jReplicas.set('BrowserVMAction', {
        name: 'BrowserVMAction',
        blockNumber: 0n,
        stateRoot: null,
        mempool: [],
        blockDelayMs: 0,
        lastBlockTimestamp: 0,
        chainId,
        position: { x: 0, y: 0, z: 0 },
        depositoryAddress: adapter.addresses.depository,
        entityRegistryAddress: adapter.addresses.entityRegistry,
        contracts: {
          depository: adapter.addresses.depository,
          entityRegistry: adapter.addresses.entityRegistry,
        },
      });
      attachLiveJAdapter(env, 'BrowserVMAction', adapter);
      const state = baseState(entityId, config, env.state.timestamp);
      installCertifiedBoardAuthority(env, state);
      const dividendTokenId = BigInt(entityNumber) | (1n << 255n);
      const result = handleEntityRegistryTransfer(createEntityFrameCandidateState(state), {
          type: 'entityRegistryTransfer',
          data: { to: address('b1'), tokenId: dividendTokenId, amount: 5n },
        }, env);
      const jTx = requireActionJTx(result.jOutputs[0]?.jTxs[0]);
      jTx.data.hankoSignature = buildSingleSignerHanko(
        entityId,
        jTx.data.intent.actionHash,
        privateKey,
      );
      const submitted = await adapter.submitTx(jTx, { env, signerId, timestamp: env.state.timestamp });
      if (!submitted.success) {
        throw new Error(`TEST_BROWSERVM_ACTION_SUBMIT_FAILED:${submitted.error ?? 'unknown'}`);
      }
      expect(submitted.success).toBe(true);
      expect(submitted.events?.filter((event) => event.name === 'EntityRegistryActionExecuted'))
        .toHaveLength(1);
      expect(await adapter.getEntityRegistryActionNonce?.(entityId)).toBe(1n);
      const receipt = await adapter.getEntityRegistryActionReceipt?.(entityId, 1n);
      expect(receipt?.args['actionHash']).toBe(jTx.data.intent.actionHash);

      const reconciled = await adapter.submitTx(jTx, { env, signerId, timestamp: env.state.timestamp + 1 });
      expect(reconciled.success).toBe(true);
      expect(await adapter.getEntityRegistryActionNonce?.(entityId)).toBe(1n);
      expect(reconciled.events?.filter((event) => event.name === 'EntityRegistryActionExecuted'))
        .toHaveLength(1);

      const afterTransfer = createEntityFrameCandidateState(result.newState);
      applyEntityRegistryActionExecuted(afterTransfer, {
        entityId,
        actionNonce: 1n,
        actionHash: jTx.data.intent.actionHash,
        actionKind: 0,
      }, submitted.blockNumber ?? 1);
      // Wave 2C anti-dilution: actionNonce 1 circulated external DIVIDEND shares,
      // so unilateral Board issuance of additional DIVIDEND shares must revert.
      const blockedReleaseResult = await applyEntityTx(env, afterTransfer, {
        type: 'entityRegistryReleaseControlShares',
        data: {
          recipientAddress: adapter.addresses.depository,
          controlAmount: 3n,
          dividendAmount: 4n,
          purpose: 'BrowserVM integration blocked',
        },
      });
      if (blockedReleaseResult.skippedError) throw blockedReleaseResult.skippedError;
      const blockedReleaseJTx = requireActionJTx(blockedReleaseResult.jOutputs[0]?.jTxs[0]);
      blockedReleaseJTx.data.hankoSignature = buildSingleSignerHanko(
        entityId,
        blockedReleaseJTx.data.intent.actionHash,
        privateKey,
      );
      const blockedRelease = await adapter.submitTx(blockedReleaseJTx, {
        env,
        signerId,
        timestamp: env.state.timestamp + 2,
      });
      expect(blockedRelease.success).toBe(false);
      expect(blockedRelease.error).toContain('ControlAuthorityRequired()');
      expect(await adapter.getEntityRegistryActionNonce?.(entityId)).toBe(1n);

      // CONTROL shares have not left treasury yet, so Board release with dividendAmount=0 succeeds.
      const releaseResult = await applyEntityTx(env, afterTransfer, {
        type: 'entityRegistryReleaseControlShares',
        data: {
          // Share issuance enters custody first so the ERC1155 callback can
          // atomically register the asset and credit the Entity reserve.
          recipientAddress: adapter.addresses.depository,
          controlAmount: 3n,
          dividendAmount: 0n,
          purpose: 'BrowserVM integration',
        },
      });
      if (releaseResult.skippedError) throw releaseResult.skippedError;
      const releaseJTx = requireActionJTx(releaseResult.jOutputs[0]?.jTxs[0]);
      releaseJTx.data.hankoSignature = buildSingleSignerHanko(
        entityId,
        releaseJTx.data.intent.actionHash,
        privateKey,
      );
      const released = await adapter.submitTx(releaseJTx, {
        env,
        signerId,
        timestamp: env.state.timestamp + 2,
      });
      if (!released.success) {
        throw new Error(`TEST_BROWSERVM_RELEASE_SUBMIT_FAILED:${released.error ?? 'unknown'}`);
      }
      expect(await adapter.getEntityRegistryActionNonce?.(entityId)).toBe(2n);
      const releaseEvent = released.events?.find((event) => event.name === 'EntityRegistryActionExecuted');
      expect(Number(releaseEvent?.args['actionKind'])).toBe(1);
      expect(String(releaseEvent?.args['actionHash']).toLowerCase())
        .toBe(releaseJTx.data.intent.actionHash);

      const afterRelease = createEntityFrameCandidateState(releaseResult.newState);
      applyEntityRegistryActionExecuted(afterRelease, {
        entityId,
        actionNonce: 2n,
        actionHash: releaseJTx.data.intent.actionHash,
        actionKind: 1,
      }, released.blockNumber ?? 2);
      const pendingTransfer = await applyEntityTx(env, afterRelease, transferTx(1n));
      if (pendingTransfer.skippedError) throw pendingTransfer.skippedError;
      const pendingTransferJTx = requireActionJTx(pendingTransfer.jOutputs[0]?.jTxs[0]);
      pendingTransferJTx.data.hankoSignature = buildSingleSignerHanko(
        entityId,
        pendingTransferJTx.data.intent.actionHash,
        privateKey,
      );
      const cancellation = await applyEntityTx(env, pendingTransfer.newState, {
        type: 'entityRegistryCancelAction',
        data: { actionHash: pendingTransferJTx.data.intent.actionHash },
      });
      if (cancellation.skippedError) throw cancellation.skippedError;
      const cancelJTx = requireActionJTx(cancellation.jOutputs[0]?.jTxs[0]);
      cancelJTx.data.hankoSignature = buildSingleSignerHanko(
        entityId,
        cancelJTx.data.intent.actionHash,
        privateKey,
      );
      const cancelled = await adapter.submitTx(cancelJTx, {
        env,
        signerId,
        timestamp: env.state.timestamp + 3,
      });
      if (!cancelled.success) {
        throw new Error(`TEST_BROWSERVM_CANCEL_SUBMIT_FAILED:${cancelled.error ?? 'unknown'}`);
      }
      expect(await adapter.getEntityRegistryActionNonce?.(entityId)).toBe(3n);
      const cancelEvent = cancelled.events?.find((event) => event.name === 'EntityRegistryActionCancelled');
      expect(String(cancelEvent?.args['cancelledActionHash']).toLowerCase())
        .toBe(pendingTransferJTx.data.intent.actionHash);
      expect(String(cancelEvent?.args['cancelHash']).toLowerCase())
        .toBe(cancelJTx.data.intent.actionHash);

      const cancelledOriginal = await adapter.submitTx(pendingTransferJTx, {
        env,
        signerId,
        timestamp: env.state.timestamp + 4,
      });
      expect(cancelledOriginal.success).toBe(true);
      expect(cancelledOriginal.events?.filter((event) => event.name === 'EntityRegistryActionCancelled'))
        .toHaveLength(1);
      expect(await adapter.getEntityRegistryActionNonce?.(entityId)).toBe(3n);
    } finally {
      await adapter.close();
    }
  }, 30_000);
});
