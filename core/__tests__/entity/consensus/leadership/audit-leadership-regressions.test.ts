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
import { computeBoardConsensusBounds } from '../../../../entity/consensus/leader/bft-votes';
import { createEntityProposalFixture, deliverBftOutputs } from '../../../helpers/entity-proposal-fixture';
import { computeEntityAccountValueHash } from '../../../../entity/consensus/state-root';
import { encodeBoard, hashBoard } from '../../../../entity/factory';
import { PersistentEntityAccountMap } from '../../../../entity/state/persistent-account-map';
import { createEntityFrameCandidateState } from '../../../../entity/state-clone';
import { applyJAnchor, buildJAnchorTx } from '../../../../entity/tx/j-anchor/j-anchor-finality';
import type { ConsensusConfig, EntityReplica, EntityState } from '../../../../entity/types';
import { createEmptyEnv } from '../../../../runtime';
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
    expect(buffered.outcome).toEqual({ kind: 'noop', reason: 'BFT_VOTE_BUFFERED' });

    // Arriving proposedFrame flushes the buffered PrepareVote and reaches PrepareQC (3-of-4)!
    const v2AfterProposal = await applyEntityInput(v2.env, buffered.workingReplica, {
      entityId: four.entityId,
      signerId: v2.signerId,
      proposedFrame: structuredClone(f0),
    });
    expect(v2AfterProposal.workingReplica.bftRound?.prepareQC?.phase).toBe('prepare');
    expect(v2AfterProposal.workingReplica.lockedQC?.frameHash.toLowerCase()).toBe(f0.hash.toLowerCase());

    // 2) Duplicate proposedFrame re-emits active progress without changing state or double-voting.
    const duplicateReemit = await applyEntityInput(v2.env, v2AfterProposal.workingReplica, {
      entityId: four.entityId,
      signerId: v2.signerId,
      proposedFrame: structuredClone(f0),
    });
    expect(duplicateReemit.outcome).toEqual({ kind: 'noop', reason: 'PROPOSAL_BFT_ALREADY_ACTIVE' });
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
});
