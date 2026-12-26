import { describe, expect, test } from 'bun:test';

import { applyEntityInput } from '../../../../entity/consensus';
import { getWatchedTo } from '../../../../entity/consensus/authority/board-activation';
import { initBftRoundForProposal } from '../../../../entity/consensus/leader/bft-round';
import {
  buildEntityBftQC,
  buildEntityBftVoteBody,
  computeAuthorityBoardHash,
  signEntityBftVote,
} from '../../../../entity/consensus/leader/bft-votes';
import type { EntityBftPhase, EntityReplica } from '../../../../entity/types';
import { createEntityProposalFixture } from '../../../helpers/entity-proposal-fixture';
import { closeCompanies, createCompany } from '../../../helpers/jurisdiction/board-activation';

const fourSigner = createEntityProposalFixture('b04-bft-qc-self-vote', 3n, ['1', '2', '3', '4']);

const buildQC = async (
  phase: EntityBftPhase,
  frame: { parentFrameHash: string; height: number; hash: string },
  view: number,
  signers: ReturnType<typeof fourSigner.createValidator>[],
) => {
  const boardHash = computeAuthorityBoardHash(signers[0]!.env, signers[0]!.replica.state.config);
  const body = buildEntityBftVoteBody(
    phase,
    fourSigner.entityId,
    boardHash,
    frame.parentFrameHash,
    frame.height,
    view,
    frame.hash,
  );
  const votes = new Map<string, string>();
  for (const signer of signers) {
    const vote = await signEntityBftVote(signer.env, signer.signerId, body);
    votes.set(signer.signerId, vote.signature);
  }
  return buildEntityBftQC(body, votes);
};

describe('A01-01: leader cannot propose conflicting frame while holding height+1 commitQC or pendingPrepareQC', () => {
  test('shouldStartProposal refuses new proposal when holding height+1 commitQC or pendingPrepareQC', async () => {
    const { frame } = await fourSigner.buildHonestProposal();
    const v1 = fourSigner.createValidator('1');
    const v2 = fourSigner.createValidator('2');
    const v3 = fourSigner.createValidator('3');
    const prepareQC = await buildQC('prepare', frame, frame.leader.view, [v1, v2, v3]);
    const commitQC = await buildQC('commit', frame, frame.leader.view, [v1, v2, v3]);

    for (const [label, patch] of [
      ['pendingPrepareQC', { pendingPrepareQC: prepareQC }],
      ['commitQC', { commitQC }],
    ] as const) {
      const leader = fourSigner.createValidator('1');
      const replica: EntityReplica = {
        ...leader.replica,
        isProposer: true,
        ...patch,
      };
      const result = await applyEntityInput(leader.env, replica, {
        entityId: fourSigner.entityId,
        signerId: leader.signerId,
        entityTxs: [{ type: 'chat', data: { from: leader.signerId, message: `conflict-${label}` } }],
      });
      expect(result.workingReplica.proposal).toBeUndefined();
      expect(result.outputs.some(out => Boolean(out.proposedFrame))).toBe(false);
    }
  });

  test('handleIncomingBftQC commits and halts fallthrough when buffering pendingPrepareQC or storing commitQC with queued mempool work', async () => {
    const { frame } = await fourSigner.buildHonestProposal();
    const v1 = fourSigner.createValidator('1');
    const v2 = fourSigner.createValidator('2');
    const v3 = fourSigner.createValidator('3');
    const prepareQC = await buildQC('prepare', frame, frame.leader.view, [v1, v2, v3]);
    const commitQC = await buildQC('commit', frame, frame.leader.view, [v1, v2, v3]);

    const leaderForPrepare = fourSigner.createValidator('1');
    leaderForPrepare.replica.isProposer = true;
    leaderForPrepare.replica.mempool = [
      { type: 'chat', data: { from: leaderForPrepare.signerId, message: 'queued-before-prepare-qc' } },
    ];
    const prepareRes = await applyEntityInput(leaderForPrepare.env, leaderForPrepare.replica, {
      entityId: fourSigner.entityId,
      signerId: leaderForPrepare.signerId,
      bftMessage: { kind: 'qc', qc: prepareQC },
    });
    expect(prepareRes.outcome).toEqual({ kind: 'committed' });
    expect(prepareRes.workingReplica.pendingPrepareQC).toEqual(prepareQC);
    expect(prepareRes.workingReplica.proposal).toBeUndefined();
    expect(prepareRes.outputs.some(out => Boolean(out.proposedFrame))).toBe(false);

    const leaderForCommit = fourSigner.createValidator('1');
    leaderForCommit.replica.isProposer = true;
    leaderForCommit.replica.mempool = [
      { type: 'chat', data: { from: leaderForCommit.signerId, message: 'queued-before-commit-qc' } },
    ];
    const commitRes = await applyEntityInput(leaderForCommit.env, leaderForCommit.replica, {
      entityId: fourSigner.entityId,
      signerId: leaderForCommit.signerId,
      bftMessage: { kind: 'qc', qc: commitQC },
    });
    expect(commitRes.outcome).toEqual({ kind: 'committed' });
    expect(commitRes.workingReplica.commitQC).toEqual(commitQC);
    expect(commitRes.workingReplica.proposal).toBeUndefined();
    expect(commitRes.outputs.some(out => Boolean(out.proposedFrame))).toBe(false);
  });

  test('handleIncomingBftQC returns noop BFT_QC_STALE_VIEW for lower-view commitQC without falling through to proposal', async () => {
    const { frame } = await fourSigner.buildHonestProposal();
    const v1 = fourSigner.createValidator('1');
    const v2 = fourSigner.createValidator('2');
    const v3 = fourSigner.createValidator('3');
    const highCommitQC = await buildQC('commit', frame, frame.leader.view + 1, [v1, v2, v3]);
    const lowCommitQC = await buildQC('commit', frame, frame.leader.view, [v1, v2, v3]);

    const leader = fourSigner.createValidator('1');
    const replica: EntityReplica = {
      ...leader.replica,
      isProposer: true,
      commitQC: highCommitQC,
      mempool: [{ type: 'chat', data: { from: leader.signerId, message: 'queued-before-stale-commit-qc' } }],
    };
    const res = await applyEntityInput(leader.env, replica, {
      entityId: fourSigner.entityId,
      signerId: leader.signerId,
      bftMessage: { kind: 'qc', qc: lowCommitQC },
    });
    expect(res.outcome).toEqual({ kind: 'noop', reason: 'BFT_QC_STALE_VIEW' });
    expect(res.workingReplica.commitQC).toEqual(highCommitQC);
    expect(res.workingReplica.proposal).toBeUndefined();
    expect(res.outputs.some(out => Boolean(out.proposedFrame))).toBe(false);
  });
});

describe('A01-04: returned self commit votes record bftVotedViews on active-proposal and buffered-drain paths', () => {
  test('active-proposal path records returned self commit vote and clears getWatchedTo', async () => {
    const { frame } = await fourSigner.buildHonestProposal();
    const v2 = fourSigner.createValidator('2');
    const boardHash = computeAuthorityBoardHash(v2.env, v2.replica.state.config);
    const prepared = await applyEntityInput(v2.env, v2.replica, {
      entityId: fourSigner.entityId,
      signerId: v2.signerId,
      proposedFrame: structuredClone(frame),
    });
    const replica = prepared.workingReplica;
    // Simulate a seat that lost its persisted bftVotedViews before a peer returned its commit vote.
    delete replica.bftVotedViews;
    replica.state.lastFinalizedJHeight = 10;
    expect(getWatchedTo(replica)).toBe(10);

    const selfCommitVote = await signEntityBftVote(
      v2.env,
      v2.signerId,
      buildEntityBftVoteBody('commit', fourSigner.entityId, boardHash, frame.parentFrameHash, frame.height, frame.leader.view, frame.hash),
    );
    const afterVote = await applyEntityInput(v2.env, replica, {
      entityId: fourSigner.entityId,
      signerId: v2.signerId,
      bftMessage: { kind: 'vote', vote: selfCommitVote },
    });
    expect(afterVote.outcome).toEqual({ kind: 'committed' });
    expect(afterVote.workingReplica.bftVotedViews?.height).toBe(frame.height);
    expect(afterVote.workingReplica.bftVotedViews?.commit.get(frame.leader.view)).toBe(frame.hash.toLowerCase());
    expect(getWatchedTo(afterVote.workingReplica)).toBe(0);

    // Conflicting self commit vote hash recorded in bftVotedViews must reject without inserting into round.commitVotes.
    const conflictReplica = prepared.workingReplica;
    conflictReplica.bftVotedViews = {
      height: frame.height,
      prepare: new Map([[frame.leader.view, frame.hash.toLowerCase()]]),
      commit: new Map([[frame.leader.view, `0x${'ef'.repeat(32)}`]]),
    };
    const conflictRes = await applyEntityInput(v2.env, conflictReplica, {
      entityId: fourSigner.entityId,
      signerId: v2.signerId,
      bftMessage: { kind: 'vote', vote: selfCommitVote },
    });
    expect(conflictRes.outcome).toEqual({ kind: 'rejected', code: 'BFT_VOTE_EQUIVOCATION' });
    expect(conflictRes.workingReplica.bftRound?.commitVotes.has(v2.signerId.toLowerCase())).toBe(false);
  });

  test('buffered-vote drain in initBftRoundForProposal records self commit vote and skips conflicting self commit vote', async () => {
    const { frame } = await fourSigner.buildHonestProposal();
    const v2 = fourSigner.createValidator('2');
    const boardHash = computeAuthorityBoardHash(v2.env, v2.replica.state.config);
    const selfCommitVote = await signEntityBftVote(
      v2.env,
      v2.signerId,
      buildEntityBftVoteBody('commit', fourSigner.entityId, boardHash, frame.parentFrameHash, frame.height, frame.leader.view, frame.hash),
    );

    const replica: EntityReplica = {
      ...v2.replica,
      state: { ...v2.replica.state, lastFinalizedJHeight: 12 },
      bftRound: {
        height: frame.height,
        view: frame.leader.view,
        boardHash,
        parentFrameHash: frame.parentFrameHash,
        frameHash: frame.hash.toLowerCase(),
        prepareVotes: new Map(),
        commitVotes: new Map(),
        bufferedVotes: [selfCommitVote],
      },
    };
    expect(getWatchedTo(replica)).toBe(12);
    initBftRoundForProposal(v2.env, replica, frame, replica.state.config, boardHash, []);
    expect(replica.bftRound?.commitVotes.get(v2.signerId.toLowerCase())).toBe(selfCommitVote.signature);
    expect(replica.bftVotedViews?.height).toBe(frame.height);
    expect(replica.bftVotedViews?.commit.get(frame.leader.view)).toBe(frame.hash.toLowerCase());
    expect(getWatchedTo(replica)).toBe(0);

    const conflictReplica: EntityReplica = {
      ...v2.replica,
      bftVotedViews: {
        height: frame.height,
        prepare: new Map(),
        commit: new Map([[frame.leader.view, `0x${'ab'.repeat(32)}`]]),
      },
      bftRound: {
        height: frame.height,
        view: frame.leader.view,
        boardHash,
        parentFrameHash: frame.parentFrameHash,
        frameHash: frame.hash.toLowerCase(),
        prepareVotes: new Map(),
        commitVotes: new Map(),
        bufferedVotes: [selfCommitVote],
      },
    };
    initBftRoundForProposal(v2.env, conflictReplica, frame, conflictReplica.state.config, boardHash, []);
    expect(conflictReplica.bftRound?.commitVotes.has(v2.signerId.toLowerCase())).toBe(false);
    expect(conflictReplica.bftVotedViews?.commit.get(frame.leader.view)).toBe(`0x${'ab'.repeat(32)}`);
  });
});

describe('d6db10bc7 quorum regressions: CommitQC conflict and replaced-board PrepareQC via votes', () => {
  test('advanceBftRound rejects with BFT_COMMIT_QC_CONFLICT when commit votes complete a frame contradicting stored commitQC', async () => {
    const { frame } = await fourSigner.buildHonestProposal();
    const v1 = fourSigner.createValidator('1');
    const v2 = fourSigner.createValidator('2');
    const v3 = fourSigner.createValidator('3');
    const v4 = fourSigner.createValidator('4');
    const boardHash = computeAuthorityBoardHash(v2.env, v2.replica.state.config);
    const prepareQC = await buildQC('prepare', frame, frame.leader.view, [v1, v2, v3]);

    const prepared = await applyEntityInput(v2.env, v2.replica, {
      entityId: fourSigner.entityId,
      signerId: v2.signerId,
      proposedFrame: structuredClone(frame),
    });
    const replica = prepared.workingReplica;
    const conflictingHash = `0x${'cd'.repeat(32)}`;
    const conflictingCommitQC = await buildQC(
      'commit',
      { parentFrameHash: frame.parentFrameHash, height: frame.height, hash: conflictingHash },
      frame.leader.view,
      [v1, v3, v4],
    );
    replica.bftRound!.prepareQC = prepareQC;
    replica.commitQC = conflictingCommitQC;

    const vote1 = await signEntityBftVote(
      v1.env,
      v1.signerId,
      buildEntityBftVoteBody('commit', fourSigner.entityId, boardHash, frame.parentFrameHash, frame.height, frame.leader.view, frame.hash),
    );
    const vote3 = await signEntityBftVote(
      v3.env,
      v3.signerId,
      buildEntityBftVoteBody('commit', fourSigner.entityId, boardHash, frame.parentFrameHash, frame.height, frame.leader.view, frame.hash),
    );
    const vote4 = await signEntityBftVote(
      v4.env,
      v4.signerId,
      buildEntityBftVoteBody('commit', fourSigner.entityId, boardHash, frame.parentFrameHash, frame.height, frame.leader.view, frame.hash),
    );

    const mid = await applyEntityInput(v2.env, replica, {
      entityId: fourSigner.entityId,
      signerId: v2.signerId,
      bftMessage: { kind: 'vote', vote: vote1 },
    });
    const mid2 = await applyEntityInput(v2.env, mid.workingReplica, {
      entityId: fourSigner.entityId,
      signerId: v2.signerId,
      bftMessage: { kind: 'vote', vote: vote3 },
    });
    const finalRes = await applyEntityInput(v2.env, mid2.workingReplica, {
      entityId: fourSigner.entityId,
      signerId: v2.signerId,
      bftMessage: { kind: 'vote', vote: vote4 },
    });

    expect(finalRes.outcome).toEqual({ kind: 'rejected', code: 'BFT_COMMIT_QC_CONFLICT' });
    expect(finalRes.workingReplica.commitQC).toEqual(conflictingCommitQC);
    expect(finalRes.workingReplica.bftRound?.commitQC).toBeUndefined();
    expect(finalRes.outputs.some(out => Boolean(out.hashPrecommits))).toBe(false);
  });

  test('advanceBftRound returns BFT_QC_OTHER_BOARD_IGNORED on late prepare votes after BoardActivated moves authority', async () => {
    const company = createCompany('bft-other-board-prepare-vote', 2n, { A: 1n, B: 1n, C: 1n });
    try {
      const opening = [];
      for (const label of 'ABC') opening.push(...await company.observe(company.open(label), [], 4));
      await company.deliver(opening);

      const a = company.nodeOf('A');
      const b = company.nodeOf('B');
      const c = company.nodeOf('C');
      const { allOutputs } = await company.deliver(
        await company.command('A', company.chat('A', 'old board frame')),
        { stopOnOutput: () => a.replica.proposal !== undefined },
      );
      const frame = a.replica.proposal ?? allOutputs.find(out => out.proposedFrame)?.proposedFrame;
      expect(frame).toBeDefined();
      if (!frame) throw new Error('TEST_FRAME_REQUIRED');

      const oldBoardHash = computeAuthorityBoardHash(c.env, c.replica.state.config);
      const preparedC = await applyEntityInput(c.env, c.replica, {
        entityId: frame.entityContext.entityId,
        signerId: c.replica.signerId,
        proposedFrame: structuredClone(frame),
      });
      const savedProposal = preparedC.workingReplica.proposal!;
      const savedRound = preparedC.workingReplica.bftRound!;
      const savedCandidate = preparedC.workingReplica.candidate!;

      const nextBoard = company.board(2n, { B: 1n, C: 1n, D: 1n });
      const activation = company.activate(company.firstBoard, nextBoard, { height: 5 });
      await company.observe(c, [activation]);
      // Restore open old-board round without prepareQC/lockedQC/commitQC to exercise the late-vote path directly.
      c.replica.proposal = savedProposal;
      const { prepareQC: _oldPrepareQC, commitQC: _oldCommitQC, ...openRound } = savedRound;
      c.replica.bftRound = { ...openRound, prepareVotes: new Map(), commitVotes: new Map() };
      c.replica.candidate = savedCandidate;
      delete c.replica.lockedQC;
      delete c.replica.commitQC;

      const body = buildEntityBftVoteBody(
        'prepare',
        frame.entityContext.entityId,
        oldBoardHash,
        frame.parentFrameHash,
        frame.height,
        frame.leader.view,
        frame.hash,
      );
      const voteA = await signEntityBftVote(a.env, a.replica.signerId, body);
      const voteB = await signEntityBftVote(b.env, b.replica.signerId, body);

      const afterA = await applyEntityInput(c.env, c.replica, {
        entityId: frame.entityContext.entityId,
        signerId: c.replica.signerId,
        bftMessage: { kind: 'vote', vote: voteA },
      });
      expect(afterA.outcome).toEqual({ kind: 'noop', reason: 'BFT_QC_OTHER_BOARD_IGNORED' });
      const afterB = await applyEntityInput(c.env, afterA.workingReplica, {
        entityId: frame.entityContext.entityId,
        signerId: c.replica.signerId,
        bftMessage: { kind: 'vote', vote: voteB },
      });
      expect(afterB.outcome).toEqual({ kind: 'noop', reason: 'BFT_QC_OTHER_BOARD_IGNORED' });
      expect(afterB.workingReplica.lockedQC).toBeUndefined();
      expect(afterB.workingReplica.bftRound?.prepareQC).toBeUndefined();
      expect(afterB.outputs).toEqual([]);
    } finally {
      await closeCompanies();
    }
  });

  test('untrimmed pendingPrepareQC.boardHash still blocks conflicting proposal and conflicting prepareQC yields to stored commitQC', async () => {
    const { frame } = await fourSigner.buildHonestProposal();
    const v1 = fourSigner.createValidator('1');
    const v2 = fourSigner.createValidator('2');
    const v3 = fourSigner.createValidator('3');
    const v4 = fourSigner.createValidator('4');
    const prepareQC = await buildQC('prepare', frame, frame.leader.view, [v1, v2, v3]);

    const leader = fourSigner.createValidator('1');
    const untrimmedRes = await applyEntityInput(
      leader.env,
      { ...leader.replica, isProposer: true, pendingPrepareQC: { ...prepareQC, boardHash: ` ${prepareQC.boardHash} ` } },
      {
        entityId: fourSigner.entityId,
        signerId: leader.signerId,
        entityTxs: [{ type: 'chat', data: { from: leader.signerId, message: 'untrimmed-board-hash' } }],
      },
    );
    expect(untrimmedRes.workingReplica.proposal).toBeUndefined();
    expect(untrimmedRes.outputs.some(out => Boolean(out.proposedFrame))).toBe(false);

    const conflictingCommitQC = await buildQC(
      'commit',
      { parentFrameHash: frame.parentFrameHash, height: frame.height, hash: `0x${'cd'.repeat(32)}` },
      frame.leader.view + 1,
      [v1, v3, v4],
    );
    const supersededRes = await applyEntityInput(
      v2.env,
      { ...v2.replica, commitQC: conflictingCommitQC },
      {
        entityId: fourSigner.entityId,
        signerId: v2.signerId,
        bftMessage: { kind: 'qc', qc: prepareQC },
      },
    );
    expect(supersededRes.outcome).toEqual({ kind: 'noop', reason: 'BFT_PREPARE_QC_SUPERSEDED_BY_COMMIT_QC' });
    expect(supersededRes.workingReplica.lockedQC).toBeUndefined();
    expect(supersededRes.workingReplica.pendingPrepareQC).toBeUndefined();
  });
});
