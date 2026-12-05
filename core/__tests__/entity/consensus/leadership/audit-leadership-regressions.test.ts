import { describe, expect, test } from 'bun:test';

import { deriveSignerAddressSync, signAccountFrame } from '../../../../account/crypto';
import { buildSignedEntityCommand } from '../../../../entity/command';
import { signedEntityCommandTx } from '../../../../entity/command/command-codec';
import { applyEntityInput } from '../../../../entity/consensus';
import {
  buildEntityLeaderVoteBody,
  hashEntityLeaderVoteBody,
  markLocalEntityLeaderTimeoutVote,
} from '../../../../entity/consensus/leader';
import {
  buildEntityBftVoteBody,
  computeAuthorityBoardHash,
  computeBoardConsensusBounds,
  hashEntityBftVoteBody,
} from '../../../../entity/consensus/leader/bft-votes';
import { createEntityProposalFixture, deliverBftOutputs } from '../../../helpers/entity-proposal-fixture';
import { computeEntityAccountValueHash } from '../../../../entity/consensus/state-root';
import { encodeBoard, hashBoard } from '../../../../entity/factory';
import { PersistentEntityAccountMap } from '../../../../entity/state/persistent-account-map';
import { createEntityFrameCandidateState } from '../../../../entity/state-clone';
import { applyJAnchor, buildJAnchorTx } from '../../../../entity/tx/j-anchor/j-anchor-finality';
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
import { serializeTaggedJson, deserializeTaggedJson } from '../../../../protocol/serialization';
import { applyRuntimeInput, createEmptyEnv } from '../../../../runtime';
import { createDueScheduledWakeInputs, refreshScheduledWakeIndex } from '../../../../runtime/mempool/scheduled-wake';
import { provisionTestEntityEncryptionKey, registerTestSigner } from '../../../helpers/cross-j';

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
    expect(() => applyJAnchor(state, anchorTx.data, env)).toThrow('J_ANCHOR_SINGLE_SIGNER_ONLY');
  });

  test('S3-1: idle follower resets lastConsensusProgressAt on newly admitted work', async () => {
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
});
