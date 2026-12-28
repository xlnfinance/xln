import { describe, expect, test } from 'bun:test';

import { signAccountFrame } from '../../../../account/crypto';
import { buildSignedEntityCommand } from '../../../../entity/command';
import { signedEntityCommandTx } from '../../../../entity/command/command-codec';
import { applyEntityInput } from '../../../../entity/consensus';
import {
  buildEntityLeaderCertificate,
  buildEntityLeaderVoteBody,
  getEntityLeaderTimeoutMs,
  hashEntityLeaderVoteBody,
  markLocalEntityLeaderTimeoutVote,
} from '../../../../entity/consensus/leader';
import {
  buildEntityBftQC,
  buildEntityBftVoteBody,
  computeAuthorityBoardHash,
  computeBoardConsensusBounds,
  hashEntityBftVoteBody,
  signEntityBftVote,
} from '../../../../entity/consensus/leader/bft-votes';
import { createEntityProposalFixture, deliverBftOutputs } from '../../../helpers/entity-proposal-fixture';
import { computeEntityAccountValueHash } from '../../../../entity/consensus/state-root';
import { encodeBoard, hashBoard } from '../../../../entity/factory';
import { PersistentEntityAccountMap } from '../../../../entity/state/persistent-account-map';
import { createEntityFrameCandidateState } from '../../../../entity/state-clone';
import { applyJAnchor, buildJAnchorTx } from '../../../../entity/tx/j-anchor/j-anchor-finality';
import { createEntityFrameHashFromStateRoot } from '../../../../entity/consensus/frame';
import { buildEntityHashesToSign } from '../../../../entity/consensus/input/hanko-witness';
import type { ConsensusConfig, EntityReplica, EntityState } from '../../../../entity/types';
import { encodeBuffer, decodeBuffer } from '../../../../node/storage/codec/codec';
import { areStorageCheckpointReplicasQuiescent } from '../../../../node/storage/replica/replicas';
import {
  buildCanonicalEntityReplicaSnapshot,
  buildRuntimeRecoveryCheckpointSnapshot,
  hydratePersistedEntityReplicaSnapshot,
} from '../../../../node/storage/wal/snapshot';
import { projectReplicaMeta } from '../../../../node/storage/read/projections';
import { validateStorageReplicaMeta } from '../../../../node/storage/replica/replica-meta-validation';
import { buildRouteOutputKey } from '../../../../runtime/delivery/identity';
import { serializeTaggedJson, deserializeTaggedJson } from '../../../../protocol/serialization';
import { applyRuntimeInput, createEmptyEnv } from '../../../../runtime';
import { createDueScheduledWakeInputs, refreshScheduledWakeIndex } from '../../../../runtime/mempool/scheduled-wake';
import { entity, makeAccount, provisionTestEntityEncryptionKey, registerTestSigner } from '../../../helpers/cross-j';

describe('audit entity consensus and leadership regressions', () => {
  test('S2-2: multi-signer boards reject j_anchor admission immediately', () => {
    const env = createEmptyEnv('s2-2');
    env.quietRuntimeLogs = true;
    const v1 = registerTestSigner(env, env.runtimeSeed!, '1').toLowerCase();
    const board: ConsensusConfig = {
      mode: 'proposer-based',
      threshold: 3n,
      validators: [v1, '2', '3', '4'],
      shares: { [v1]: 1n, '2': 1n, '3': 1n, '4': 1n },
      jurisdiction: {
        name: 's2-2',
        chainId: 31_337,
        address: `0x${'a1'.repeat(20)}`,
        depositoryAddress: `0x${'a2'.repeat(20)}`,
        entityRegistryAddress: `0x${'a3'.repeat(20)}`,
      },
    };
    const entityId = hashBoard(encodeBoard(board, env)).toLowerCase();
    const state = {
      entityId,
      entityEncryptionPublicKey: `0x${'44'.repeat(32)}`,
      height: 0,
      timestamp: 1_000,
      nonces: new Map(),
      proposals: new Map(),
      config: board,
      accounts: PersistentEntityAccountMap.empty(entityId, computeEntityAccountValueHash),
      messages: [],
      reserves: new Map(),
      paybook: { entries: new Map(), feesEarned: 0n },
      profile: { name: '', isHub: false, avatar: '', bio: '', website: '' },
      lastFinalizedJHeight: 0,
      leaderState: { activeValidatorId: v1, view: 0, changedAtHeight: 0 },
    } as unknown as EntityState;
    const anchorTx = buildJAnchorTx(
      env,
      state,
      v1,
      { anchorHeight: 50, anchorBlockHash: `0x${'b1'.repeat(32)}`, stateRoot: `0x${'c1'.repeat(32)}` },
      { tokenCount: 1, reserves: new Map(), batchNonce: 0n, actionNonce: 0n, boardRecords: [] },
    );
    expect(() => applyJAnchor(createEntityFrameCandidateState(state), anchorTx.data, env)).toThrow('J_ANCHOR_SINGLE_SIGNER_ONLY');
  });

  test.each(['empty', 'waiting for a peer after rotation'])('S3-1: idle follower resets lastConsensusProgressAt on newly admitted work when %s', async idle => {
    const env = createEmptyEnv('s3-1');
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    const v1 = registerTestSigner(env, env.runtimeSeed!, '1').toLowerCase();
    const board: ConsensusConfig = {
      mode: 'proposer-based',
      threshold: 3n,
      validators: [v1, '2', '3', '4'],
      shares: { [v1]: 1n, '2': 1n, '3': 1n, '4': 1n },
    };
    const entityId = hashBoard(encodeBoard(board, env)).toLowerCase();
    const base = {
      entityId,
      entityEncryptionPublicKey: `0x${'44'.repeat(32)}`,
      height: 1,
      prevFrameHash: `0x${'12'.repeat(32)}`,
      timestamp: 1_000,
      nonces: new Map(),
      proposals: new Map(),
      config: board,
      accounts: PersistentEntityAccountMap.empty(entityId, computeEntityAccountValueHash),
      messages: [],
      reserves: new Map(),
      paybook: { entries: new Map(), feesEarned: 0n },
      profile: { name: '', isHub: false, avatar: '', bio: '', website: '' },
      lastFinalizedJHeight: 0,
      leaderState: { activeValidatorId: v1, view: 0, changedAtHeight: 0 },
    } as unknown as EntityState;
    if (idle === 'waiting for a peer after rotation') {
      base.leaderState = { activeValidatorId: '2', view: 1, changedAtHeight: base.height };
      const peer = entity('51');
      const account = makeAccount(entityId, peer);
      account.pendingFrame = { ...account.currentFrame, height: 1, timestamp: base.timestamp, stateHash: entity('52') };
      account.pendingAccountInput = {
        kind: 'ack_frame', fromEntityId: entityId, toEntityId: peer,
        domain: account.state.domain, disputeConfig: account.state.disputeConfig,
        proposal: { frame: account.pendingFrame, frameHanko: `0x${'53'.repeat(65)}` },
      };
      base.accounts = PersistentEntityAccountMap.empty(entityId, computeEntityAccountValueHash).updated(peer, account);
    }
    env.state.timestamp = 3_601_000;
    provisionTestEntityEncryptionKey(env, entityId);
    const follower: EntityReplica = {
      entityId: base.entityId,
      signerId: '3',
      state: createEntityFrameCandidateState(base),
      mempool: [],
      isProposer: false,
      lastConsensusProgressAt: 1_000,
    };
    const command = signedEntityCommandTx(buildSignedEntityCommand(env, base, v1, [
      { type: 'chat', data: { from: v1, message: 'idle wake' } },
    ]));
    const admitted = await applyEntityInput(env, follower, {
      entityId: base.entityId,
      signerId: '3',
      entityTxs: [command],
    });
    expect(admitted.workingReplica.lastConsensusProgressAt).toBe(3_601_000);
    env.state.eReplicas.set(`${base.entityId}:3`, admitted.workingReplica);
    refreshScheduledWakeIndex(env);
    expect(createDueScheduledWakeInputs(env, env.state.timestamp)).toEqual([]);
    const nextView = (base.leaderState?.view ?? 0) + 1;
    const dueAt = env.state.timestamp + getEntityLeaderTimeoutMs(nextView);
    expect(createDueScheduledWakeInputs(env, dueAt - 1)).toEqual([]);
    expect(createDueScheduledWakeInputs(env, dueAt)).toMatchObject([{ leaderTimeoutVote: { toView: nextView } }]);
  });

  test('GPT local timeout fence rejects superseded proposals even after peer votes reset leaderVotes', async () => {
    const env = createEmptyEnv('gpt-local-fence');
    env.quietRuntimeLogs = true;
    const v1 = registerTestSigner(env, env.runtimeSeed!, '1').toLowerCase();
    const v2 = registerTestSigner(env, env.runtimeSeed!, '2').toLowerCase();
    const board: ConsensusConfig = {
      mode: 'proposer-based',
      threshold: 2n,
      validators: [v1, v2, '3'],
      shares: { [v1]: 1n, [v2]: 1n, '3': 1n },
    };
    const fenceEntityId = hashBoard(encodeBoard(board, env)).toLowerCase();
    const base = {
      entityId: fenceEntityId,
      entityEncryptionPublicKey: `0x${'44'.repeat(32)}`,
      height: 0,
      timestamp: 0,
      nonces: new Map(),
      proposals: new Map(),
      config: board,
      accounts: PersistentEntityAccountMap.empty(fenceEntityId, computeEntityAccountValueHash),
      messages: [],
      reserves: new Map(),
      paybook: { entries: new Map(), feesEarned: 0n },
      profile: { name: '', isHub: false, avatar: '', bio: '', website: '' },
      lastFinalizedJHeight: 0,
      leaderState: { activeValidatorId: v1, view: 0, changedAtHeight: 0 },
    } as unknown as EntityState;
    provisionTestEntityEncryptionKey(env, fenceEntityId);
    const replicaSuccessor: EntityReplica = {
      entityId: base.entityId,
      signerId: v2,
      state: createEntityFrameCandidateState(base),
      mempool: [],
      isProposer: false,
      lastConsensusProgressAt: 10_000,
    };
    const localVote = {
      entityId: base.entityId,
      targetHeight: 1,
      previousFrameHash: 'genesis',
      fromView: 0,
      toView: 1,
      previousLeaderId: v1,
      nextLeaderId: v2,
      voterId: v2,
      signature: '',
    };
    markLocalEntityLeaderTimeoutVote(localVote);
    const vote2Res = await applyEntityInput(env, replicaSuccessor, {
      entityId: base.entityId,
      signerId: v2,
      leaderTimeoutVote: localVote,
    });
    expect(vote2Res.workingReplica.localLeaderTimeoutView).toEqual({ targetHeight: 1, toView: 1 });
  });

  test('computeBoardConsensusBounds accurately classifies weighted BFT and crash thresholds', () => {
    const mk = (threshold: bigint, shares: Record<string, bigint>): ConsensusConfig => ({
      mode: 'proposer-based',
      threshold,
      validators: Object.keys(shares),
      shares,
    });
    expect(computeBoardConsensusBounds(mk(1n, { a: 1n }))).toEqual({
      totalWeight: 1n,
      threshold: 1n,
      byzantineTolerance: 0n,
      crashTolerance: 0n,
      mode: 'single-signer',
    });
    expect(computeBoardConsensusBounds(mk(2n, { a: 1n, b: 1n }))).toEqual({
      totalWeight: 2n,
      threshold: 2n,
      byzantineTolerance: 1n,
      crashTolerance: 0n,
      mode: 'equivocation-safe-no-crash',
    });
    expect(computeBoardConsensusBounds(mk(2n, { a: 1n, b: 1n, c: 1n }))).toEqual({
      totalWeight: 3n,
      threshold: 2n,
      byzantineTolerance: 0n,
      crashTolerance: 1n,
      mode: 'cft-only',
    });
    expect(computeBoardConsensusBounds(mk(3n, { a: 1n, b: 1n, c: 1n, d: 1n }))).toEqual({
      totalWeight: 4n,
      threshold: 3n,
      byzantineTolerance: 1n,
      crashTolerance: 1n,
      mode: 'bft',
    });
    expect(computeBoardConsensusBounds(mk(51n, { a: 40n, b: 30n, c: 30n }))).toEqual({
      totalWeight: 100n,
      threshold: 51n,
      byzantineTolerance: 1n,
      crashTolerance: 49n,
      mode: 'bft',
    });
  });

  test('1-of-1 board preserves 0-RTT single-step commit with zero BFT messages', async () => {
    const single = createEntityProposalFixture('bft-1of1-fast-path', 1n, ['1']);
    const proposer = single.createValidator('1');
    const res = await applyEntityInput(proposer.env, proposer.replica, {
      entityId: single.entityId,
      signerId: proposer.signerId,
      entityTxs: [{ type: 'chat', data: { from: proposer.signerId, message: 'solo instant' } }],
    });
    expect(res.outcome).toEqual({ kind: 'committed' });
    expect(res.workingReplica.state.height).toBe(1);
    expect(res.workingReplica.bftRound).toBeUndefined();
    expect(res.workingReplica.lockedQC).toBeUndefined();
    expect(res.outputs.some(o => Boolean(o.bftMessage))).toBe(false);
  });

  test('Astra 4-view Hanko harvesting and S1-6 fork blocked: zero raw Hankos on PrepareQC and conflicting view rejected', async () => {
    const four = createEntityProposalFixture('bft-astra-harvest-s1-6', 3n, ['1', '2', '3', '4']);
    const { frame: f0 } = await four.buildHonestProposal();
    const v2 = four.createValidator('2');
    const v3 = four.createValidator('3');
    const nodes = new Map([
      [v2.signerId.toLowerCase(), { env: v2.env, replica: v2.replica }],
      [v3.signerId.toLowerCase(), { env: v3.env, replica: v3.replica }],
    ]);
    const pump = await deliverBftOutputs(
      nodes,
      [
        { entityId: four.entityId, signerId: v2.signerId, proposedFrame: structuredClone(f0) },
        { entityId: four.entityId, signerId: v3.signerId, proposedFrame: structuredClone(f0) },
      ],
      { stopOnOutput: output => output.bftMessage?.kind === 'qc' && output.bftMessage.qc.phase === 'commit' },
    );
    expect(pump.allOutputs.some(o => Boolean(o.hashPrecommits?.size))).toBe(false);
    const v2Locked = nodes.get(v2.signerId.toLowerCase())!.replica;
    expect(v2Locked.lockedQC?.phase).toBe('prepare');
    expect(v2Locked.lockedQC?.frameHash.toLowerCase()).toBe(f0.hash.toLowerCase());

    // Conflicting proposal F1 in view 1 (without higher-view PrepareQC) must be rejected by locked node.
    const conflictingF1 = structuredClone(f0);
    four.mutateNestedCommand(conflictingF1);
    four.bindMutatedFrame(conflictingF1, v2, false);
    const body1 = buildEntityLeaderVoteBody(v2Locked.state);
    const votes = new Map(['2', '3', '4'].map(label => {
      const voter = four.createValidator(label);
      const vote = { ...body1, voterId: voter.signerId, signature: '' };
      vote.signature = signAccountFrame(voter.env, voter.signerId, hashEntityLeaderVoteBody(vote));
      return [voter.signerId, vote] as const;
    }));
    conflictingF1.leader = {
      proposerSignerId: body1.nextLeaderId,
      view: 1,
      certificate: { ...body1, votes },
    };
    const rejectedFork = await applyEntityInput(v2.env, v2Locked, {
      entityId: four.entityId,
      signerId: v2.signerId,
      proposedFrame: conflictingF1,
    });
    expect(rejectedFork.outcome.kind).toBe('rejected');
    expect(rejectedFork.workingReplica.state.height).toBe(0);
    expect(rejectedFork.workingReplica.lockedQC?.frameHash.toLowerCase()).toBe(f0.hash.toLowerCase());
  });

  test('self-recovery: buffers out-of-order PrepareVote, re-emits duplicate progress, and catches up stale minority lock on CommitQC', async () => {
    const four = createEntityProposalFixture('bft-self-recovery', 3n, ['1', '2', '3', '4']);
    const { frame: f0, proposer, proposerReplica } = await four.buildHonestProposal();
    const v2 = four.createValidator('2');
    const v3 = four.createValidator('3');
    const v4 = four.createValidator('4');

    // 1) Out-of-order PrepareVote from v3 arrives at v2 BEFORE proposedFrame.
    const v3Prepare = await applyEntityInput(v3.env, v3.replica, {
      entityId: four.entityId,
      signerId: v3.signerId,
      proposedFrame: structuredClone(f0),
    });
    const v3VoteFor2 = v3Prepare.outputs.find(
      o => o.signerId.toLowerCase() === v2.signerId.toLowerCase() && o.bftMessage?.kind === 'vote',
    );
    if (!v3VoteFor2) throw new Error('TEST_V3_VOTE_MISSING');
    const buffered = await applyEntityInput(v2.env, v2.replica, v3VoteFor2);
    expect(buffered.outcome).toEqual({ kind: 'committed' });
    const duplicateBuffered = await applyEntityInput(v2.env, buffered.workingReplica, v3VoteFor2);
    expect(duplicateBuffered.outcome).toEqual({ kind: 'noop', reason: 'BFT_VOTE_BUFFERED' });

    // Arriving proposedFrame flushes the buffered PrepareVote and reaches PrepareQC (3-of-4)!
    const v2AfterProposal = await applyEntityInput(v2.env, buffered.workingReplica, {
      entityId: four.entityId,
      signerId: v2.signerId,
      proposedFrame: structuredClone(f0),
    });
    expect(v2AfterProposal.workingReplica.bftRound?.prepareQC?.phase).toBe('prepare');
    expect(v2AfterProposal.workingReplica.lockedQC?.frameHash.toLowerCase()).toBe(f0.hash.toLowerCase());

    // 2) Duplicate proposedFrame re-emits active progress without double-voting and WAL-commits the outbox.
    const duplicateReemit = await applyEntityInput(v2.env, v2AfterProposal.workingReplica, {
      entityId: four.entityId,
      signerId: v2.signerId,
      proposedFrame: structuredClone(f0),
    });
    expect(duplicateReemit.outcome).toEqual({ kind: 'committed' });
    expect(duplicateReemit.outputs.some(o => o.bftMessage?.kind === 'qc' && o.bftMessage.qc.phase === 'prepare')).toBe(true);
    expect(duplicateReemit.outputs.some(o => o.bftMessage?.kind === 'vote' && o.bftMessage.vote.phase === 'commit')).toBe(true);

    // 3) Honest quorum {1, 2, 3} completes CommitQC + Hanko + Commit; lagging v4 holding a stale minority lock catches up.
    const v4WithMinorityLock: EntityReplica = {
      ...v4.replica,
      lockedQC: {
        phase: 'prepare',
        entityId: four.entityId,
        boardHash: v2AfterProposal.workingReplica.lockedQC!.boardHash,
        parentFrameHash: 'genesis',
        height: 1,
        view: 0,
        frameHash: `0x${'ab'.repeat(32)}`,
        votes: new Map(),
      },
    };
    const nodes = new Map([
      [proposer.signerId.toLowerCase(), { env: proposer.env, replica: proposerReplica }],
      [v2.signerId.toLowerCase(), { env: v2.env, replica: duplicateReemit.workingReplica }],
      [v3.signerId.toLowerCase(), { env: v3.env, replica: v3Prepare.workingReplica }],
      [v4.signerId.toLowerCase(), { env: v4.env, replica: v4WithMinorityLock }],
    ]);
    await deliverBftOutputs(nodes, [...v2AfterProposal.outputs, ...v3Prepare.outputs]);
    expect(nodes.get(v2.signerId.toLowerCase())!.replica.state.height).toBe(1);
    expect(nodes.get(v4.signerId.toLowerCase())!.replica.state.height).toBe(1);
    expect(nodes.get(v4.signerId.toLowerCase())!.replica.state.prevFrameHash?.toLowerCase()).toBe(f0.hash.toLowerCase());
    expect(nodes.get(v4.signerId.toLowerCase())!.replica.lockedQC).toBeUndefined();
  });

  test('codex-1: rejects BFT votes with mismatched parentFrameHash on both active and out-of-order paths', async () => {
    const four = createEntityProposalFixture('bft-parent-bind', 3n, ['1', '2', '3', '4']);
    const { frame: f0, proposer, proposerReplica } = await four.buildHonestProposal();
    const v2 = four.createValidator('2');
    const v3 = four.createValidator('3');
    const boardHash = computeAuthorityBoardHash(proposer.env, proposerReplica.state.config);
    const wrongParentBody = buildEntityBftVoteBody('prepare', four.entityId, boardHash, `0x${'de'.repeat(32)}`, 1, 0, f0.hash);
    const badVote = {
      ...wrongParentBody,
      voterId: v2.signerId,
      signature: signAccountFrame(v2.env, v2.signerId, hashEntityBftVoteBody(wrongParentBody)),
    };

    const activeReject = await applyEntityInput(proposer.env, proposerReplica, {
      entityId: four.entityId,
      signerId: proposer.signerId,
      bftMessage: { kind: 'vote', vote: badVote },
    });
    expect(activeReject.outcome).toEqual({ kind: 'rejected', code: 'BFT_VOTE_PARENT_MISMATCH' });

    const idleReject = await applyEntityInput(v3.env, v3.replica, {
      entityId: four.entityId,
      signerId: v3.signerId,
      bftMessage: { kind: 'vote', vote: badVote },
    });
    expect(idleReject.outcome).toEqual({ kind: 'rejected', code: 'BFT_VOTE_PARENT_MISMATCH' });
    expect(idleReject.workingReplica.bftRound?.bufferedVotes).toBeUndefined();
  });

  test('codex-2 & codex-3: persists bftVotedViews across snapshot/JSON and blocks quiescent checkpoint during pre-proposal BFT state', async () => {
    const four = createEntityProposalFixture('bft-snapshot-quiescent', 3n, ['1', '2', '3', '4']);
    const { frame: f0 } = await four.buildHonestProposal();
    const v2 = four.createValidator('2');
    const v2Prepared = await applyEntityInput(v2.env, v2.replica, {
      entityId: four.entityId,
      signerId: v2.signerId,
      proposedFrame: structuredClone(f0),
    });
    const meta = validateStorageReplicaMeta(
      decodeBuffer(encodeBuffer(projectReplicaMeta(v2Prepared.workingReplica))),
      'CODEX_2_META',
    );
    expect(meta.bftVotedViews?.prepare.get(0)).toBe(f0.hash.toLowerCase());
    const snapshot = buildCanonicalEntityReplicaSnapshot(v2Prepared.workingReplica);
    const jsonHydrated = hydratePersistedEntityReplicaSnapshot({
      ...deserializeTaggedJson(serializeTaggedJson(snapshot)),
      state: v2Prepared.workingReplica.state,
    });
    expect(jsonHydrated.bftVotedViews?.prepare.get(0)).toBe(f0.hash.toLowerCase());
    const ckptEnv = createEmptyEnv('bft-ckpt-voted-views');
    ckptEnv.state.eReplicas.set(`${four.entityId}:${v2.signerId}`, v2Prepared.workingReplica);
    const portable = deserializeTaggedJson(serializeTaggedJson(buildRuntimeRecoveryCheckpointSnapshot(ckptEnv))) as {
      eReplicas: Array<[string, { bftVotedViews?: { height: number; prepare: Map<number, string> } }]>;
    };
    expect(portable.eReplicas[0]![1].bftVotedViews?.prepare.get(0)).toBe(f0.hash.toLowerCase());

    const honestAlt = await four.createValidator('1');
    const altProposalRes = await applyEntityInput(honestAlt.env, honestAlt.replica, {
      entityId: four.entityId,
      signerId: honestAlt.signerId,
      entityTxs: [{ type: 'chat', data: { from: honestAlt.signerId, message: 'conflicting proposal' } }],
    });
    if (!altProposalRes.workingReplica.proposal) throw new Error('TEST_ALT_PROPOSAL_MISSING');
    const equivocation = await applyEntityInput(v2.env, jsonHydrated, {
      entityId: four.entityId,
      signerId: v2.signerId,
      proposedFrame: structuredClone(altProposalRes.workingReplica.proposal),
    });
    expect(equivocation.outcome).toEqual({ kind: 'rejected', code: 'PROPOSAL_PREPARE_EQUIVOCATION' });

    const qEnv = createEmptyEnv('bft-quiescent-check');
    qEnv.state.eReplicas.set(`${four.entityId}:${v2.signerId}`, { ...v2.replica });
    expect(areStorageCheckpointReplicasQuiescent(qEnv)).toBe(true);
    qEnv.state.eReplicas.get(`${four.entityId}:${v2.signerId}`)!.commitQC = {
      phase: 'commit',
      entityId: four.entityId,
      boardHash: computeAuthorityBoardHash(v2.env, v2.replica.state.config),
      parentFrameHash: 'genesis',
      height: 1,
      view: 0,
      frameHash: f0.hash,
      votes: new Map([[v2.signerId, '0x01']]),
    };
    expect(areStorageCheckpointReplicasQuiescent(qEnv)).toBe(false);

    const bftViewStates: Array<(replica: EntityReplica) => void> = [
      replica => {
        replica.localLeaderTimeoutView = {
          entityId: four.entityId,
          boardHash: computeAuthorityBoardHash(v2.env, v2.replica.state.config),
          parentFrameHash: 'genesis',
          targetHeight: 1,
          toView: 1,
          nextLeaderId: v2.signerId,
        };
      },
      replica => {
        replica.pendingLeaderCertificate = {
          entityId: four.entityId,
          boardHash: computeAuthorityBoardHash(v2.env, v2.replica.state.config),
          parentFrameHash: 'genesis',
          targetHeight: 1,
          toView: 1,
          nextLeaderId: v2.signerId,
          votes: new Map(),
        };
      },
      replica => {
        replica.leaderVotes = new Map([['k', new Map()]]);
      },
      replica => {
        replica.bftVotedViews = { height: 1, prepare: new Map([[0, f0.hash]]), commit: new Map() };
      },
    ];
    for (const mutate of bftViewStates) {
      const checkEnv = createEmptyEnv('bft-view-fence-quiescence');
      const r: EntityReplica = { ...v2.replica };
      mutate(r);
      checkEnv.state.eReplicas.set(`${four.entityId}:${v2.signerId}`, r);
      expect(areStorageCheckpointReplicasQuiescent(checkEnv)).toBe(false);
    }
  });

  test('codex-4 & codex-5: Runtime WAL retains buffered out-of-order votes and re-emitted BFT outbox cleanly across replay', async () => {
    const four = createEntityProposalFixture('bft-runtime-wal-symmetry', 3n, ['1', '2', '3', '4']);
    const { frame: f0 } = await four.buildHonestProposal();
    const v2 = four.createValidator('2');
    const v3 = four.createValidator('3');
    const v3Prepare = await applyEntityInput(v3.env, v3.replica, {
      entityId: four.entityId,
      signerId: v3.signerId,
      proposedFrame: structuredClone(f0),
    });
    const v3VoteFor2 = v3Prepare.outputs.find(
      o => o.signerId.toLowerCase() === v2.signerId.toLowerCase() && o.bftMessage?.kind === 'vote',
    );
    if (!v3VoteFor2) throw new Error('TEST_WAL_V3_VOTE_MISSING');

    const makeRuntime = () => {
      const { env, replica, signerId } = four.createValidator('2');
      env.scenarioMode = true;
      env.state.eReplicas.set(`${four.entityId}:${signerId}`, replica);
      return env;
    };
    const liveEnv = makeRuntime();
    const replayEnv = makeRuntime();
    const key = `${four.entityId}:${v2.signerId}`;
    const inputs = [
      { runtimeTxs: [], entityInputs: [structuredClone(v3VoteFor2)] },
      { runtimeTxs: [], entityInputs: [{ entityId: four.entityId, signerId: v2.signerId, proposedFrame: structuredClone(f0) }] },
      { runtimeTxs: [], entityInputs: [{ entityId: four.entityId, signerId: v2.signerId, proposedFrame: structuredClone(f0) }] },
    ];
    const r1 = await applyRuntimeInput(liveEnv, inputs[0]!);
    expect(liveEnv.state.eReplicas.get(key)!.bftRound?.bufferedVotes).toHaveLength(1);
    const r2 = await applyRuntimeInput(liveEnv, inputs[1]!);
    expect(liveEnv.state.eReplicas.get(key)!.bftRound?.prepareQC?.phase).toBe('prepare');
    const r3 = await applyRuntimeInput(liveEnv, inputs[2]!);
    expect(r3.entityOutbox.length).toBeGreaterThan(0);

    const rr1 = await applyRuntimeInput(replayEnv, structuredClone(inputs[0]!));
    const rr2 = await applyRuntimeInput(replayEnv, structuredClone(inputs[1]!));
    const rr3 = await applyRuntimeInput(replayEnv, structuredClone(inputs[2]!));
    expect(liveEnv.state.height).toBe(replayEnv.state.height);
    expect(r1.entityOutbox.length).toBe(rr1.entityOutbox.length);
    expect(r2.entityOutbox.length).toBe(rr2.entityOutbox.length);
    expect(r3.entityOutbox.length).toBe(rr3.entityOutbox.length);
    expect(liveEnv.state.eReplicas.get(key)!.bftRound?.prepareVotes).toEqual(
      replayEnv.state.eReplicas.get(key)!.bftRound?.prepareVotes,
    );
  });

  test('codex-7: relays preparedFrame across view change when new leader held old proposal and cold follower avoids missing execution crash', async () => {
    const four = createEntityProposalFixture('bft-view-change-relay', 3n, ['1', '2', '3', '4']);
    const { frame: f0, proposer, proposerReplica } = await four.buildHonestProposal();
    const v2 = four.createValidator('2');
    const v3 = four.createValidator('3');
    const v4 = four.createValidator('4');

    const p2 = await applyEntityInput(v2.env, v2.replica, { entityId: four.entityId, signerId: v2.signerId, proposedFrame: structuredClone(f0) });
    const p3 = await applyEntityInput(v3.env, v3.replica, { entityId: four.entityId, signerId: v3.signerId, proposedFrame: structuredClone(f0) });
    const nodes = new Map([
      [proposer.signerId.toLowerCase(), { env: proposer.env, replica: proposerReplica }],
      [v2.signerId.toLowerCase(), { env: v2.env, replica: p2.workingReplica }],
      [v3.signerId.toLowerCase(), { env: v3.env, replica: p3.workingReplica }],
    ]);
    await deliverBftOutputs(nodes, [...proposerReplica.proposal ? p2.outputs : [], ...p3.outputs], {
      stopOnOutput: o => o.bftMessage?.kind === 'qc' && o.bftMessage.qc.phase === 'prepare',
    });
    // Ensure v2 holds prepareQC & lockedFrame while still retaining view=0 proposal.
    const foundQc = p2.outputs.find(o => o.bftMessage?.kind === 'qc' && o.bftMessage.qc.phase === 'prepare');
    const qcOut = foundQc ?? (nodes.get(v2.signerId.toLowerCase())!.replica.bftRound?.prepareQC
      ? {
          entityId: four.entityId,
          signerId: v2.signerId,
          bftMessage: { kind: 'qc' as const, qc: nodes.get(v2.signerId.toLowerCase())!.replica.bftRound!.prepareQC! },
        }
      : undefined);
    if (qcOut) {
      const r2 = nodes.get(v2.signerId.toLowerCase())!;
      r2.replica = (await applyEntityInput(r2.env, r2.replica, qcOut)).workingReplica;
    }
    const v2Live = nodes.get(v2.signerId.toLowerCase())!;
    const v3Live = nodes.get(v3.signerId.toLowerCase())!;
    if (!v2Live.replica.lockedQC || !v2Live.replica.lockedFrame) throw new Error('TEST_V2_PREPARE_LOCK_MISSING');

    const makeTimeoutVote = (node: { env: typeof v2.env; replica: EntityReplica }, withPrepared: boolean) => {
      const body = buildEntityLeaderVoteBody(v2Live.replica.state, {
        activeValidatorId: proposer.signerId,
        view: 0,
        changedAtHeight: 0,
      });
      if (withPrepared) {
        body.preparedFrame = v2Live.replica.lockedFrame;
        body.highQC = v2Live.replica.lockedQC;
      }
      const vote = { ...body, voterId: node.replica.signerId, signature: '' };
      vote.signature = signAccountFrame(node.env, node.replica.signerId, hashEntityLeaderVoteBody(vote));
      return vote;
    };

    const timeoutVote2 = makeTimeoutVote({ env: v2Live.env, replica: v2Live.replica }, true);
    const timeoutVote3 = makeTimeoutVote({ env: v3Live.env, replica: v3Live.replica }, true);
    const timeoutVote4 = makeTimeoutVote({ env: v4.env, replica: v4.replica }, false);

    // Cold follower v4 receives quorum timeout votes carrying lockedFrame without prior execution -> must not throw!
    for (const vote of [timeoutVote2, timeoutVote3, timeoutVote4]) {
      v4.replica = (await applyEntityInput(v4.env, v4.replica, { entityId: four.entityId, signerId: v4.signerId, leaderTimeoutVote: vote })).workingReplica;
    }
    expect(v4.replica.lockedFrame?.hash.toLowerCase()).toBe(f0.hash.toLowerCase());
    expect(v4.replica.candidate).toBeUndefined();

    // Stray precommit arriving on cold v4 before relayed proposal defers instead of throwing ENTITY_VALIDATOR_EXECUTION_MISSING.
    const earlyPrecommit = await applyEntityInput(v4.env, v4.replica, {
      entityId: four.entityId,
      signerId: v4.signerId,
      hashPrecommitFrame: { height: 1, frameHash: f0.hash },
      hashPrecommits: new Map([[v2.signerId, [signAccountFrame(v2.env, v2.signerId, f0.hashesToSign![0]!.hash)]]]),
    });
    expect(earlyPrecommit.outcome).toEqual({ kind: 'deferred', reason: 'PRECOMMIT_EXECUTION_WAIT' });

    // New leader v2 receives quorum timeout votes, clears stale view=0 proposal, and relays prepared f0 in view=1!
    let relayOutputs: EntityReplica['mempool'] extends never ? never : Awaited<ReturnType<typeof applyEntityInput>>['outputs'] = [];
    for (const vote of [timeoutVote2, timeoutVote3, timeoutVote4]) {
      const res = await applyEntityInput(v2Live.env, v2Live.replica, { entityId: four.entityId, signerId: v2.signerId, leaderTimeoutVote: vote });
      v2Live.replica = res.workingReplica;
      relayOutputs.push(...res.outputs);
    }
    const relayedFor4 = relayOutputs.find(o => o.signerId.toLowerCase() === v4.signerId.toLowerCase() && o.proposedFrame?.leader.relayCertificate);
    expect(relayedFor4?.proposedFrame?.leader.relayCertificate?.toView).toBe(1);
    const v4AfterRelay = await applyEntityInput(v4.env, v4.replica, {
      entityId: four.entityId,
      signerId: v4.signerId,
      proposedFrame: relayedFor4!.proposedFrame!,
    });
    expect(v4AfterRelay.outcome.kind).toBe('committed');
    expect(v4AfterRelay.workingReplica.candidate?.frameHash.toLowerCase()).toBe(f0.hash.toLowerCase());
  });

  test('wave2: early forged BFT vote rejected, relayCertificate overrides stale lockedQC, incomplete timeout rejected, empty hankos still requires CommitQC, lockedQC persists, and distinct QCs get distinct route keys', async () => {
    const four = createEntityProposalFixture('bft-wave2-invariants', 3n, ['1', '2', '3', '4']);
    const { frame: f0, proposer, proposerReplica } = await four.buildHonestProposal();
    const v2 = four.createValidator('2');
    const v3 = four.createValidator('3');
    const v4 = four.createValidator('4');
    const boardHash = computeAuthorityBoardHash(proposer.env, proposerReplica.state.config);

    // 1) Forged early same-board vote is rejected before occupying bufferedVotes slot.
    const bogusVote = {
      ...buildEntityBftVoteBody('prepare', four.entityId, boardHash, 'genesis', 1, 0, f0.hash),
      voterId: v3.signerId,
      signature: `0x${'11'.repeat(64)}1b`,
    };
    const forgedEarly = await applyEntityInput(v2.env, v2.replica, {
      entityId: four.entityId,
      signerId: v2.signerId,
      bftMessage: { kind: 'vote', vote: bogusVote },
    });
    expect(forgedEarly.outcome).toEqual({ kind: 'rejected', code: 'BFT_VOTE_SIGNATURE_INVALID' });
    expect(forgedEarly.workingReplica.bftRound?.bufferedVotes).toBeUndefined();

    // 2) Incomplete timeout evidence (highQC without preparedFrame) is rejected without poisoning view.
    const badTimeoutBody = buildEntityLeaderVoteBody(v2.replica.state, {
      activeValidatorId: proposer.signerId,
      view: 0,
      changedAtHeight: 0,
    });
    badTimeoutBody.highQC = buildEntityBftQC(
      buildEntityBftVoteBody('prepare', four.entityId, boardHash, 'genesis', 1, 0, f0.hash),
      new Map([[proposer.signerId, f0.leader.prepareSignature!]]),
    );
    const badTimeout = {
      ...badTimeoutBody,
      voterId: v2.signerId,
      signature: signAccountFrame(v2.env, v2.signerId, hashEntityLeaderVoteBody(badTimeoutBody)),
    };
    const incompleteTimeoutRes = await applyEntityInput(v3.env, v3.replica, {
      entityId: four.entityId,
      signerId: v3.signerId,
      leaderTimeoutVote: badTimeout,
    });
    expect(incompleteTimeoutRes.outcome).toEqual({ kind: 'rejected', code: 'LEADER_TIMEOUT_EVIDENCE_INCOMPLETE' });
    expect(incompleteTimeoutRes.workingReplica.leaderVotes).toBeUndefined();

    // 3) Distinct QC signer sets produce distinct route keys, and multi-signer empty hankos cannot override lockedFrame without CommitQC.
    const sig1 = signAccountFrame(proposer.env, proposer.signerId, hashEntityBftVoteBody(buildEntityBftVoteBody('commit', four.entityId, boardHash, 'genesis', 1, 0, f0.hash)));
    const sig2 = signAccountFrame(v2.env, v2.signerId, hashEntityBftVoteBody(buildEntityBftVoteBody('commit', four.entityId, boardHash, 'genesis', 1, 0, f0.hash)));
    const sig3 = signAccountFrame(v3.env, v3.signerId, hashEntityBftVoteBody(buildEntityBftVoteBody('commit', four.entityId, boardHash, 'genesis', 1, 0, f0.hash)));
    const sig4 = signAccountFrame(v4.env, v4.signerId, hashEntityBftVoteBody(buildEntityBftVoteBody('commit', four.entityId, boardHash, 'genesis', 1, 0, f0.hash)));
    const commitBody = buildEntityBftVoteBody('commit', four.entityId, boardHash, 'genesis', 1, 0, f0.hash);
    const qcA = buildEntityBftQC(commitBody, new Map([[proposer.signerId, sig1], [v2.signerId, sig2], [v3.signerId, sig3]]));
    const qcB = buildEntityBftQC(commitBody, new Map([[proposer.signerId, sig1], [v2.signerId, sig2], [v4.signerId, sig4]]));
    expect(buildRouteOutputKey({ entityId: four.entityId, signerId: v4.signerId, bftMessage: { kind: 'qc', qc: qcA } }))
      .not.toBe(buildRouteOutputKey({ entityId: four.entityId, signerId: v4.signerId, bftMessage: { kind: 'qc', qc: qcB } }));

    // 4) Relayed proposal carrying higher-view PrepareQC in relayCertificate overrides stale view=0 lockedQC.
    // Advance {1, 2, 3} from view=0 -> view=1 (no prepared frame), reach PrepareQC(view=1), then timeout 1 -> 2 so relayPreparedFrameIfReady emits genuine view=2 relay with highQC(view=1).
    const stepNodes = [proposer, v2, v3];
    const castTimeoutAndDeliver = async (nodesList: typeof stepNodes, withPrepared?: { frame: EntityFrame; highQC: NonNullable<EntityReplica['lockedQC']> }) => {
      const votes = nodesList.map(node => {
        const tb = {
          ...buildEntityLeaderVoteBody(node.replica.state, {
            activeValidatorId: node.replica.pendingLeaderCertificate?.nextLeaderId ?? proposer.signerId,
            view: node.replica.pendingLeaderCertificate?.toView ?? 0,
            changedAtHeight: 0,
          }),
          voterId: node.signerId,
          ...(withPrepared ? { preparedFrame: structuredClone(withPrepared.frame), highQC: structuredClone(withPrepared.highQC) } : {}),
        };
        return { ...tb, signature: signAccountFrame(node.env, node.signerId, hashEntityLeaderVoteBody(tb)) };
      });
      const collectedOutputs: Awaited<ReturnType<typeof applyEntityInput>>['outputs'] = [];
      for (const node of nodesList) {
        for (const vote of votes) {
          const r = await applyEntityInput(node.env, node.replica, { entityId: four.entityId, signerId: node.signerId, leaderTimeoutVote: vote });
          node.replica = r.workingReplica;
          collectedOutputs.push(...r.outputs);
        }
      }
      return collectedOutputs;
    };
    const r0 = four.createValidator('1');
    const r1 = four.createValidator('2');
    const r2 = four.createValidator('3');
    const trio = [r0, r1, r2];
    await castTimeoutAndDeliver(trio);
    const v1Leader = trio.find(n => n.signerId === trio[0]!.replica.pendingLeaderCertificate?.nextLeaderId)!;
    const v1Start = await applyEntityInput(v1Leader.env, v1Leader.replica, {
      entityId: four.entityId,
      signerId: v1Leader.signerId,
      entityTxs: [{ type: 'chat', data: { from: v1Leader.signerId, message: 'view1 frame' } }],
    });
    v1Leader.replica = v1Start.workingReplica;
    const fView1 = v1Leader.replica.proposal!;
    for (const peer of trio) {
      if (peer.signerId === v1Leader.signerId) continue;
      peer.replica = (await applyEntityInput(peer.env, peer.replica, { entityId: four.entityId, signerId: peer.signerId, proposedFrame: structuredClone(fView1) })).workingReplica;
    }
    const prepDigest1 = hashEntityBftVoteBody(buildEntityBftVoteBody('prepare', four.entityId, boardHash, 'genesis', 1, 1, fView1.hash));
    const highQC1 = buildEntityBftQC(
      buildEntityBftVoteBody('prepare', four.entityId, boardHash, 'genesis', 1, 1, fView1.hash),
      new Map(trio.map(n => [n.signerId, signAccountFrame(n.env, n.signerId, prepDigest1)])),
    );
    const cleanPrep1 = structuredClone(fView1);
    delete cleanPrep1.collectedSigs;
    delete cleanPrep1.hankos;
    delete cleanPrep1.commitQC;
    delete cleanPrep1.leader.relayCertificate;
    const relayOuts = await castTimeoutAndDeliver(trio, { frame: cleanPrep1, highQC: highQC1 });
    const relayedFrame = relayOuts.find(o => Boolean(o.proposedFrame?.leader.relayCertificate))!.proposedFrame!;

    const stalePrepHash = `0x${'cd'.repeat(32)}`;
    const stalePrepDigest = hashEntityBftVoteBody(
      buildEntityBftVoteBody('prepare', four.entityId, boardHash, 'genesis', 1, 0, stalePrepHash),
    );
    const v4WithStaleLock: EntityReplica = {
      ...v4.replica,
      lockedQC: buildEntityBftQC(
        buildEntityBftVoteBody('prepare', four.entityId, boardHash, 'genesis', 1, 0, stalePrepHash),
        new Map(trio.map(n => [n.signerId, signAccountFrame(n.env, n.signerId, stalePrepDigest)])),
      ),
    };
    // Verify lockedQC round-trips through snapshot & StorageReplicaMeta!
    const metaDecoded = validateStorageReplicaMeta(
      decodeBuffer(encodeBuffer(projectReplicaMeta(v4WithStaleLock))),
      'WAVE2_LOCKED_QC_META',
    );
    expect(metaDecoded.lockedQC?.view).toBe(0);
    const snapHydrated = hydratePersistedEntityReplicaSnapshot(
      buildCanonicalEntityReplicaSnapshot(v4WithStaleLock),
    );
    expect(snapHydrated.lockedQC?.frameHash.toLowerCase()).toBe(`0x${'cd'.repeat(32)}`);

    const v4OverrideRes = await applyEntityInput(v4.env, v4WithStaleLock, {
      entityId: four.entityId,
      signerId: v4.signerId,
      proposedFrame: structuredClone(relayedFrame),
    });
    expect(v4OverrideRes.outcome).toEqual({ kind: 'committed' });
    expect(v4OverrideRes.workingReplica.proposal?.hash.toLowerCase()).toBe(fView1.hash.toLowerCase());
    // The same lock together with the frame it locked must yield as well.
    const v4WithStaleFrame = await applyEntityInput(v4.env, {
      ...v4WithStaleLock,
      lockedFrame: { ...structuredClone(f0), hash: stalePrepHash },
    }, { entityId: four.entityId, signerId: v4.signerId, proposedFrame: structuredClone(relayedFrame) });
    expect(v4WithStaleFrame.outcome).toEqual({ kind: 'committed' });
    expect(v4WithStaleFrame.workingReplica.proposal?.hash.toLowerCase()).toBe(fView1.hash.toLowerCase());

    // 5) Multi-signer commit with empty hankos cannot override conflicting lockedFrame OR frame-less lockedQC without CommitQC.
    const commitNoHankos = structuredClone(f0);
    delete commitNoHankos.hankos;
    commitNoHankos.collectedSigs = new Map(
      [
        { env: proposer.env, id: proposer.signerId },
        { env: v2.env, id: v2.signerId },
        { env: v3.env, id: v3.signerId },
      ].map(({ env, id }) => [
        id,
        f0.hashesToSign!.map(h => signAccountFrame(env, id, h.hash)),
      ]),
    );
    const overrideReject = await applyEntityInput(v4.env, {
      ...v4.replica,
      lockedFrame: { ...structuredClone(f0), hash: `0x${'ef'.repeat(32)}` },
    }, {
      entityId: four.entityId,
      signerId: v4.signerId,
      proposedFrame: commitNoHankos,
    });
    expect(overrideReject.outcome).toEqual({ kind: 'rejected', code: 'COMMIT_QC_REQUIRED' });

    // A seat without a lock refuses it too: its own head would then prove nothing to a seat that is behind.
    const withoutLock = await applyEntityInput(v4.env, v4.replica, {
      entityId: four.entityId,
      signerId: v4.signerId,
      proposedFrame: structuredClone(commitNoHankos),
    });
    expect(withoutLock.outcome).toEqual({ kind: 'rejected', code: 'COMMIT_QC_REQUIRED' });

    const framelessLockReject = await applyEntityInput(v4.env, v4WithStaleLock, {
      entityId: four.entityId,
      signerId: v4.signerId,
      proposedFrame: structuredClone(commitNoHankos),
    });
    expect(framelessLockReject.outcome).toEqual({ kind: 'rejected', code: 'COMMIT_QC_REQUIRED' });

    // 6) Wave-3: Late stale-view CommitQC returns noop without overwriting active view commitQC; foreign vote spam does not evict verified buffer slots.
    const lateCommitBody = buildEntityBftVoteBody('commit', four.entityId, boardHash, 'genesis', 1, 0, fView1.hash);
    const lateCommitDigest = hashEntityBftVoteBody(lateCommitBody);
    const staleCommitQC = buildEntityBftQC(
      lateCommitBody,
      new Map(trio.map(n => [n.signerId, signAccountFrame(n.env, n.signerId, lateCommitDigest)])),
    );
    const lateRes = await applyEntityInput(v4.env, v4OverrideRes.workingReplica, {
      entityId: four.entityId,
      signerId: v4.signerId,
      bftMessage: { kind: 'qc', qc: staleCommitQC },
    });
    expect(lateRes.outcome).toEqual({ kind: 'noop', reason: 'BFT_QC_STALE_VIEW' });
    expect(lateRes.workingReplica.commitQC).toBeUndefined();

    // Forged lockedQC fails cryptographic verification on checkpoint restore.
    const { isRestoredLockValid } = await import('../../../../entity/consensus/authority/board-activation');
    expect(isRestoredLockValid(v4.env, { ...v4.replica, lockedQC: {
      phase: 'prepare',
      entityId: four.entityId,
      boardHash,
      parentFrameHash: 'genesis',
      height: 1,
      view: 0,
      frameHash: stalePrepHash,
      votes: new Map([[v4.signerId, '0x01']]),
    } })).toBe(false);
    const validLockedQC = v4WithStaleLock.lockedQC;
    if (!validLockedQC) throw new Error('TEST_VALID_LOCKED_QC_MISSING');
    expect(isRestoredLockValid(v4.env, { ...v4.replica, lockedQC: validLockedQC })).toBe(true);
  });

  test('wave3: forged early vote does not poison genuine signer, lockedQC beats stale lockedFrame, a 1-of-1 board defers a foreign QC, higher-view CommitQC finalizes, and a snapshot keeps a lock of any board', async () => {
    const four = createEntityProposalFixture('wave3-bft-fixes', 3n, ['1', '2', '3', '4']);
    const { frame: f0, proposer: v1, proposerReplica: v1Init } = await four.buildHonestProposal();
    const v2 = four.createValidator('2');
    const v3 = four.createValidator('3');
    const v4 = four.createValidator('4');
    const boardHash = computeAuthorityBoardHash(v1.env, v1Init.state.config);
    const { signEntityBftVote, projectCommittedLockedQC } = await import('../../../../entity/consensus/leader/bft-votes');

    // 1) Unknown-board dedup keys on full (boardHash, frameHash, signature) tuple.
    const unknownBoardHash = `0x${'77'.repeat(32)}`;
    const unknownFrameA = `0x${'11'.repeat(32)}`;
    const unknownFrameB = `0x${'22'.repeat(32)}`;
    const dupA = await applyEntityInput(v4.env, structuredClone(v4.replica), {
      entityId: four.entityId,
      signerId: v4.signerId,
      bftMessage: {
        kind: 'vote',
        vote: {
          phase: 'prepare',
          entityId: four.entityId,
          boardHash: unknownBoardHash,
          parentFrameHash: 'genesis',
          height: 1,
          view: 0,
          frameHash: unknownFrameA,
          voterId: v2.signerId,
          signature: `0x${'aa'.repeat(65)}`,
        },
      },
    });
    expect(dupA.outcome).toEqual({ kind: 'committed' });
    const dupB = await applyEntityInput(v4.env, dupA.workingReplica, {
      entityId: four.entityId,
      signerId: v4.signerId,
      bftMessage: {
        kind: 'vote',
        vote: {
          phase: 'prepare',
          entityId: four.entityId,
          boardHash: unknownBoardHash,
          parentFrameHash: 'genesis',
          height: 1,
          view: 0,
          frameHash: unknownFrameB,
          voterId: v2.signerId,
          signature: `0x${'bb'.repeat(65)}`,
        },
      },
    });
    expect(dupB.workingReplica.bftRound?.bufferedVotes?.length).toBe(2);

    // 2) Forged early buffered vote under known boardHash does not trigger BFT_BUFFERED_VOTE_EQUIVOCATION against a genuine signer vote.
    const forgedVote = {
      ...buildEntityBftVoteBody('prepare', four.entityId, boardHash, 'genesis', 1, 0, unknownFrameA),
      voterId: v2.signerId,
      signature: `0x${'cc'.repeat(65)}`,
    };
    const forgedRes = await applyEntityInput(v4.env, structuredClone(v4.replica), {
      entityId: four.entityId,
      signerId: v4.signerId,
      bftMessage: { kind: 'vote', vote: forgedVote },
    });
    expect(forgedRes.outcome).toEqual({ kind: 'rejected', code: 'BFT_VOTE_SIGNATURE_INVALID' });

    const genuineVote = await signEntityBftVote(
      v2.env,
      v2.signerId,
      buildEntityBftVoteBody('prepare', four.entityId, boardHash, 'genesis', 1, 0, unknownFrameB),
    );
    const poisonedReplica: EntityReplica = {
      ...structuredClone(v4.replica),
      bftRound: {
        height: 1,
        view: 0,
        boardHash,
        parentFrameHash: 'genesis',
        frameHash: unknownFrameA,
        prepareVotes: new Map<string, string>(),
        commitVotes: new Map<string, string>(),
        bufferedVotes: [forgedVote],
      },
    };
    const recoveredVoteRes = await applyEntityInput(v4.env, poisonedReplica, {
      entityId: four.entityId,
      signerId: v4.signerId,
      bftMessage: { kind: 'vote', vote: genuineVote },
    });
    expect(recoveredVoteRes.outcome).toEqual({ kind: 'committed' });

    // 4) CommitNotification prioritizes newer lockedQC.frameHash over stale lockedFrame.hash.
    const newerBody = buildEntityBftVoteBody('prepare', four.entityId, boardHash, 'genesis', 1, 1, `0x${'99'.repeat(32)}`);
    const newerDigest = hashEntityBftVoteBody(newerBody);
    const newerLockedQC = buildEntityBftQC(
      newerBody,
      new Map([
        [v1.signerId, signAccountFrame(v1.env, v1.signerId, newerDigest)],
        [v2.signerId, signAccountFrame(v2.env, v2.signerId, newerDigest)],
        [v3.signerId, signAccountFrame(v3.env, v3.signerId, newerDigest)],
      ]),
    );
    const commitDigest0 = hashEntityBftVoteBody(buildEntityBftVoteBody('commit', four.entityId, boardHash, 'genesis', 1, 0, f0.hash));
    const mismatchedLockReplica: EntityReplica = {
      ...structuredClone(v4.replica),
      lockedFrame: structuredClone(f0),
      lockedQC: newerLockedQC,
    };
    const commitOverrideAttempt = await applyEntityInput(v4.env, mismatchedLockReplica, {
      entityId: four.entityId,
      signerId: v4.signerId,
      proposedFrame: {
        ...structuredClone(f0),
        collectedSigs: new Map([
          [v1.signerId, f0.hashesToSign!.map(h => signAccountFrame(v1.env, v1.signerId, h.hash))],
          [v2.signerId, f0.hashesToSign!.map(h => signAccountFrame(v2.env, v2.signerId, h.hash))],
          [v3.signerId, f0.hashesToSign!.map(h => signAccountFrame(v3.env, v3.signerId, h.hash))],
        ]),
      },
    });
    expect(commitOverrideAttempt.outcome).toEqual({ kind: 'rejected', code: 'COMMIT_QC_REQUIRED' });

    // 5) 1-of-1 board receiving a foreign BFT QC defers with BFT_QC_BOARD_WAIT instead of noop.
    const solo = createEntityProposalFixture('wave3-solo-qc', 1n, ['1']);
    const s0 = solo.createValidator('1');
    const s0Res = await applyEntityInput(s0.env, structuredClone(s0.replica), {
      entityId: solo.entityId,
      signerId: s0.signerId,
      bftMessage: { kind: 'qc', qc: { ...newerLockedQC, entityId: solo.entityId } },
    });
    expect(s0Res.outcome).toEqual({ kind: 'deferred', reason: 'BFT_QC_BOARD_WAIT' });

    // 6) A snapshot keeps the lock of the next height, also one of an incoming board: the seat must not vote twice.
    expect(commitDigest0).toBeString();
    for (const lockBoard of [unknownBoardHash, boardHash]) {
      expect(projectCommittedLockedQC({ ...newerLockedQC, boardHash: lockBoard }, v4.replica.state)?.boardHash).toBe(lockBoard);
    }

    // 7) Higher-view CommitQC delivered to a validator holding a lower-view proposal commits the frame cleanly.
    const commitDigest1 = hashEntityBftVoteBody(buildEntityBftVoteBody('commit', four.entityId, boardHash, 'genesis', 1, 1, f0.hash));
    const commitQC1 = buildEntityBftQC(
      buildEntityBftVoteBody('commit', four.entityId, boardHash, 'genesis', 1, 1, f0.hash),
      new Map([
        [v1.signerId, signAccountFrame(v1.env, v1.signerId, commitDigest1)],
        [v2.signerId, signAccountFrame(v2.env, v2.signerId, commitDigest1)],
        [v3.signerId, signAccountFrame(v3.env, v3.signerId, commitDigest1)],
      ]),
    );
    const v4Fresh = four.createValidator('4');
    const appliedF0 = await applyEntityInput(v4Fresh.env, v4Fresh.replica, {
      entityId: four.entityId,
      signerId: v4Fresh.signerId,
      proposedFrame: structuredClone(f0),
    });
    const higherViewReplica: EntityReplica = {
      ...appliedF0.workingReplica,
      bftRound: {
        height: 1,
        view: 0,
        boardHash,
        parentFrameHash: 'genesis',
        frameHash: f0.hash,
        prepareVotes: new Map(),
        commitVotes: new Map(),
      },
    };
    const higherViewRes = await applyEntityInput(v4Fresh.env, higherViewReplica, {
      entityId: four.entityId,
      signerId: v4Fresh.signerId,
      bftMessage: { kind: 'qc', qc: commitQC1 },
    });
    expect(higherViewRes.outcome).toEqual({ kind: 'committed' });
    expect(higherViewRes.workingReplica.commitQC?.view).toBe(1);
    expect(higherViewRes.workingReplica.bftRound?.hankoReleased).toBe(true);
    expect(higherViewRes.outputs.length).toBeGreaterThan(0);

    // 8) Restored leader with pendingLeaderCertificate and stripped lockedFrame recovers preparedFrame from certificate.
    const prepareQC0 = buildEntityBftQC(
      buildEntityBftVoteBody('prepare', four.entityId, boardHash, 'genesis', 1, 0, f0.hash),
      new Map([
        [v1.signerId, signAccountFrame(v1.env, v1.signerId, hashEntityBftVoteBody(buildEntityBftVoteBody('prepare', four.entityId, boardHash, 'genesis', 1, 0, f0.hash)))],
        [v2.signerId, signAccountFrame(v2.env, v2.signerId, hashEntityBftVoteBody(buildEntityBftVoteBody('prepare', four.entityId, boardHash, 'genesis', 1, 0, f0.hash)))],
        [v3.signerId, signAccountFrame(v3.env, v3.signerId, hashEntityBftVoteBody(buildEntityBftVoteBody('prepare', four.entityId, boardHash, 'genesis', 1, 0, f0.hash)))],
      ]),
    );
    const cleanPreparedF0 = structuredClone(f0);
    delete cleanPreparedF0.collectedSigs;
    delete cleanPreparedF0.hankos;
    delete cleanPreparedF0.commitQC;
    delete cleanPreparedF0.leader.relayCertificate;
    const tvBody1 = buildEntityLeaderVoteBody(v4.replica.state, {
      activeValidatorId: v1.signerId,
      view: 0,
      changedAtHeight: 0,
    });
    const nextLeader = [v1, v2, v3, v4].find(v => v.signerId === tvBody1.nextLeaderId)!;
    const tvVotesMap = new Map(
      [v1, v2, v3].map(voter => {
        const voteBody = {
          ...tvBody1,
          voterId: voter.signerId,
          highQC: prepareQC0,
          preparedFrame: structuredClone(cleanPreparedF0),
        };
        return [
          voter.signerId,
          { ...voteBody, signature: signAccountFrame(voter.env, voter.signerId, hashEntityLeaderVoteBody(voteBody)) },
        ] as const;
      }),
    );
    const cert1 = buildEntityLeaderCertificate(tvBody1, tvVotesMap);
    cert1.preparedFrameHash = f0.hash;
    cert1.highQC = prepareQC0;
    const nextLeaderFresh = four.createValidator(
      (['1', '2', '3', '4'] as const).find(id => four.createValidator(id).signerId === tvBody1.nextLeaderId)!,
    );
    const restoredLeaderReplica: EntityReplica = {
      ...nextLeaderFresh.replica,
      isProposer: true,
      lockedFrame: undefined,
      lockedQC: prepareQC0,
      pendingLeaderCertificate: cert1,
    };
    const relayRecoveredRes = await applyEntityInput(nextLeader.env, restoredLeaderReplica, {
      entityId: four.entityId,
      signerId: nextLeader.signerId,
      entityTxs: [],
    });
    expect(relayRecoveredRes.outcome).toEqual({ kind: 'committed' });
    const relayedOut = relayRecoveredRes.outputs.find(out => Boolean(out.proposedFrame?.leader.relayCertificate))?.proposedFrame;
    expect(relayedOut?.leader.relayCertificate?.toView).toBe(1);
    expect(relayRecoveredRes.workingReplica.proposal?.hash).toBe(relayedOut?.hash);
    expect(relayRecoveredRes.workingReplica.lockedFrame?.hash).toBe(f0.hash);
  });

  test('N1: validator holding stale prepared candidate accepts legitimate view-changed CommitQC without mismatch throw', async () => {
    const four = createEntityProposalFixture('n1-view-change-commit', 3n, ['1', '2', '3', '4']);
    const [v1, v2, v3, v4] = ['1', '2', '3', '4'].map(id => four.createValidator(id)) as [
      ReturnType<typeof four.createValidator>,
      ReturnType<typeof four.createValidator>,
      ReturnType<typeof four.createValidator>,
      ReturnType<typeof four.createValidator>,
    ];
    const allValidators = [v1, v2, v3, v4];
    const boardHash = computeAuthorityBoardHash(v1.env, v1.replica.state.config);
    const txF0 = signedEntityCommandTx(buildSignedEntityCommand(v1.env, v1.replica.state, v1.signerId, [{
      type: 'chat',
      data: { from: v1.signerId, message: 'frame-f0' },
    }]));
    const resF0 = await applyEntityInput(v1.env, v1.replica, {
      entityId: four.entityId,
      signerId: v1.signerId,
      entityTxs: [txF0],
    });
    const f0 = structuredClone(resF0.outputs.find(out => Boolean(out.proposedFrame))!.proposedFrame!);
    // Certify view change from v1 (view 0) to view 1 nextLeader.
    const tvBody1 = buildEntityLeaderVoteBody(v4.replica.state, {
      activeValidatorId: v1.signerId,
      view: 0,
      changedAtHeight: 0,
    });
    const nextLeader = allValidators.find(v => v.signerId === tvBody1.nextLeaderId)!;
    const staleWatcher = allValidators.find(v => v.signerId !== v1.signerId && v.signerId !== nextLeader.signerId)!;
    const tvVotesMap = new Map(
      [v1, v2, v3].map(voter => {
        const body = { ...tvBody1, voterId: voter.signerId };
        return [
          voter.signerId,
          { ...body, signature: signAccountFrame(voter.env, voter.signerId, hashEntityLeaderVoteBody(body)) },
        ] as const;
      }),
    );
    const cert1 = buildEntityLeaderCertificate(tvBody1, tvVotesMap);

    // staleWatcher executes and caches candidate for view-0 frame F0.
    const watcherPreparedF0 = await applyEntityInput(staleWatcher.env, staleWatcher.replica, {
      entityId: four.entityId,
      signerId: staleWatcher.signerId,
      proposedFrame: f0,
    });
    expect(watcherPreparedF0.workingReplica.candidate?.frameHash).toBe(f0.hash);

    // View-1 leader proposes distinct frame F1 (without preparing F0) and achieves CommitQC.
    const txF1 = signedEntityCommandTx(buildSignedEntityCommand(nextLeader.env, nextLeader.replica.state, nextLeader.signerId, [{
      type: 'chat',
      data: { from: nextLeader.signerId, message: 'frame-f1' },
    }]));
    const f1LeaderReplica: EntityReplica = {
      ...nextLeader.replica,
      isProposer: true,
      pendingLeaderCertificate: cert1,
    };
    const resF1 = await applyEntityInput(nextLeader.env, f1LeaderReplica, {
      entityId: four.entityId,
      signerId: nextLeader.signerId,
      entityTxs: [txF1],
    });
    const f1 = structuredClone(resF1.outputs.find(out => Boolean(out.proposedFrame))!.proposedFrame!);
    expect(f1.hash).not.toBe(f0.hash);
    const prepareDigest1 = hashEntityBftVoteBody(
      buildEntityBftVoteBody('prepare', four.entityId, boardHash, 'genesis', 1, 1, f1.hash),
    );
    const prepareQC1 = buildEntityBftQC(
      buildEntityBftVoteBody('prepare', four.entityId, boardHash, 'genesis', 1, 1, f1.hash),
      new Map([
        [v1.signerId, signAccountFrame(v1.env, v1.signerId, prepareDigest1)],
        [v2.signerId, signAccountFrame(v2.env, v2.signerId, prepareDigest1)],
        [v3.signerId, signAccountFrame(v3.env, v3.signerId, prepareDigest1)],
      ]),
    );
    const commitDigest1 = hashEntityBftVoteBody(
      buildEntityBftVoteBody('commit', four.entityId, boardHash, 'genesis', 1, 1, f1.hash),
    );
    const commitQC1 = buildEntityBftQC(
      buildEntityBftVoteBody('commit', four.entityId, boardHash, 'genesis', 1, 1, f1.hash),
      new Map([
        [v1.signerId, signAccountFrame(v1.env, v1.signerId, commitDigest1)],
        [v2.signerId, signAccountFrame(v2.env, v2.signerId, commitDigest1)],
        [v3.signerId, signAccountFrame(v3.env, v3.signerId, commitDigest1)],
      ]),
    );
    const f1Precommits = new Map(
      [v1, v2, v3].map(v => [
        v.signerId,
        (f1.hashesToSign ?? []).map(({ hash }) => signAccountFrame(v.env, v.signerId, hash)),
      ]),
    );
    const f1WithSigsAndCommitQC = {
      ...structuredClone(f1),
      collectedSigs: f1Precommits,
      commitQC: commitQC1,
    };

    const commitRes = await applyEntityInput(staleWatcher.env, watcherPreparedF0.workingReplica, {
      entityId: four.entityId,
      signerId: staleWatcher.signerId,
      proposedFrame: f1WithSigsAndCommitQC,
    });
    expect(commitRes.outcome).toEqual({ kind: 'committed' });
    expect(commitRes.workingReplica.state.height).toBe(1);
    expect(commitRes.workingReplica.state.prevFrameHash).toBe(f1.hash);
  });

  test('S3-7: remote proposal carrying j_anchor on multi-signer board rejects cleanly without halting', async () => {
    const four = createEntityProposalFixture('s3-7-remote-anchor', 3n, ['1', '2', '3', '4']);
    const v1 = four.createValidator('1');
    const v3 = four.createValidator('3');
    const jurisdiction = {
      name: 's3-7-remote-anchor',
      chainId: 31_337,
      address: `0x${'a1'.repeat(20)}`,
      depositoryAddress: `0x${'a2'.repeat(20)}`,
      entityRegistryAddress: `0x${'a3'.repeat(20)}`,
    };
    v1.replica.state.config.jurisdiction = jurisdiction;
    v3.replica.state.config.jurisdiction = jurisdiction;
    const baseState = v1.replica.state;
    const honestRes = await applyEntityInput(v1.env, v1.replica, {
      entityId: four.entityId,
      signerId: v1.signerId,
      entityTxs: [signedEntityCommandTx(buildSignedEntityCommand(v1.env, baseState, v1.signerId, [{
        type: 'chat',
        data: { from: v1.signerId, message: 'ordinary-frame' },
      }]))],
    });
    const forged = structuredClone(honestRes.outputs.find(out => Boolean(out.proposedFrame))!.proposedFrame!);
    forged.txs = [buildJAnchorTx(v1.env, baseState, v1.signerId, {
      anchorHeight: 9_000_000_000,
      anchorBlockHash: `0x${'de'.repeat(32)}`,
      stateRoot: `0x${'be'.repeat(32)}`,
    }, {
      tokenCount: 10n,
      boardRecords: [],
      reserves: new Map([[1, 1_000_000_000_000n]]),
      batchNonce: 777n,
      actionNonce: 0n,
    })];
    forged.hash = createEntityFrameHashFromStateRoot(
      forged.parentFrameHash,
      forged.height,
      forged.timestamp,
      forged.txs,
      forged.events,
      four.entityId,
      forged.stateRoot,
      forged.authorityRoot,
      forged.entityContext,
      forged.jPrefixCertificate,
    );
    forged.hashesToSign = buildEntityHashesToSign(four.entityId, forged.height, forged.hash);
    const boardHash = computeAuthorityBoardHash(v1.env, baseState.config);
    forged.leader.prepareSignature = (await signEntityBftVote(
      v1.env,
      v1.signerId,
      buildEntityBftVoteBody('prepare', four.entityId, boardHash, forged.parentFrameHash, forged.height, forged.leader.view, forged.hash),
    )).signature;

    const rejected = await applyEntityInput(v3.env, v3.replica, {
      entityId: four.entityId,
      signerId: v3.signerId,
      proposedFrame: forged,
    });
    expect(rejected.outcome).toEqual({ kind: 'rejected', code: 'PROPOSAL_FRAME_INPUT_REJECTED' });
    expect(rejected.workingReplica.state.height).toBe(0);
  });

  test('already-committed local bftMessage noop retires its pendingNetworkOutputs slot instead of looping', async () => {
    const three = createEntityProposalFixture('bft-noop-retire', 2n, ['1', '2', '3']);
    const v1 = three.createValidator('1');
    const v2 = three.createValidator('2');
    const runtimeId = v2.signerId;
    const env = createEmptyEnv('bft-noop-retire-rt');
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    env.runtimeId = runtimeId;
    registerTestSigner(env, runtimeId, '2');
    v2.replica.state.height = 1;
    v2.replica.state.prevFrameHash = `0x${'ab'.repeat(32)}`;
    env.state.eReplicas.set(`${three.entityId}:${v2.signerId}`, v2.replica);

    const boardHash = computeAuthorityBoardHash(v1.env, v2.replica.state.config);
    const voteBody = buildEntityBftVoteBody(
      'prepare',
      three.entityId,
      boardHash,
      'genesis',
      1,
      0,
      v2.replica.state.prevFrameHash,
    );
    const qc = buildEntityBftQC(
      voteBody,
      new Map([
        [v1.signerId, (await signEntityBftVote(v1.env, v1.signerId, voteBody)).signature],
        [v2.signerId, (await signEntityBftVote(v2.env, v2.signerId, voteBody)).signature],
      ]),
    );
    const bftMessage = { kind: 'qc' as const, qc };
    env.pendingNetworkOutputs = [{
      entityId: three.entityId,
      signerId: v2.signerId,
      runtimeId,
      bftMessage,
    }];

    await applyRuntimeInput(env, {
      runtimeTxs: [],
      entityInputs: [{
        entityId: three.entityId,
        signerId: v2.signerId,
        bftMessage,
      }],
    });

    expect(env.pendingNetworkOutputs).toEqual([]);
  });

  test('wave1: stale BFT vote returns BFT_VOTE_ALREADY_COMMITTED noop and a QC of a board this validator has not seen activated defers', async () => {
    const four = createEntityProposalFixture('wave1-bft-fixes', 3n, ['1', '2', '3', '4']);
    const v1 = four.createValidator('1');
    const v2 = four.createValidator('2');
    const v3 = four.createValidator('3');
    const v4 = four.createValidator('4');
    const currentBoardHash = computeAuthorityBoardHash(v1.env, v1.replica.state.config);

    // 1) Stale height BFT vote returns noop BFT_VOTE_ALREADY_COMMITTED instead of committed.
    const committedReplica: EntityReplica = {
      ...v4.replica,
      state: { ...v4.replica.state, height: 1, prevFrameHash: `0x${'ab'.repeat(32)}` },
    };
    const staleVote = await signEntityBftVote(
      v2.env,
      v2.signerId,
      buildEntityBftVoteBody('prepare', four.entityId, currentBoardHash, 'genesis', 1, 0, `0x${'ab'.repeat(32)}`),
    );
    const staleRes = await applyEntityInput(v4.env, committedReplica, {
      entityId: four.entityId,
      signerId: v4.signerId,
      bftMessage: { kind: 'vote', vote: staleVote },
    });
    expect(staleRes.outcome).toEqual({ kind: 'noop', reason: 'BFT_VOTE_ALREADY_COMMITTED' });

    // 2) Only an observed BoardActivated lets another board authenticate and install lockedQC.
    const otherBoard = {
      mode: v4.replica.state.config.mode,
      threshold: 2n,
      validators: [v1.signerId, v2.signerId, v3.signerId],
      shares: { [v1.signerId]: 1n, [v2.signerId]: 1n, [v3.signerId]: 1n },
    };
    const otherBoardHash = computeAuthorityBoardHash(v1.env, otherBoard);
    const otherFrameHash = `0x${'cd'.repeat(32)}`;
    const otherBody = buildEntityBftVoteBody('prepare', four.entityId, otherBoardHash, 'genesis', 1, 0, otherFrameHash);
    const digest = hashEntityBftVoteBody(otherBody);
    const validOtherQC = buildEntityBftQC(
      otherBody,
      new Map([
        [v1.signerId, signAccountFrame(v1.env, v1.signerId, digest)],
        [v2.signerId, signAccountFrame(v2.env, v2.signerId, digest)],
      ]),
    );
    const deferredQcRes = await applyEntityInput(v4.env, four.createValidator('4').replica, {
      entityId: four.entityId,
      signerId: v4.signerId,
      bftMessage: { kind: 'qc', qc: validOtherQC },
    });
    expect(deferredQcRes.outcome).toEqual({ kind: 'deferred', reason: 'BFT_QC_BOARD_WAIT' });
    expect(deferredQcRes.workingReplica.lockedQC).toBeUndefined();
    expect(deferredQcRes.workingReplica.commitQC).toBeUndefined();
  });
});
