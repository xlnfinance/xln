import { describe, expect, test } from 'bun:test';

import { signAccountFrame } from '../../../../account/crypto';
import { applyEntityInput } from '../../../../entity/consensus';
import {
  buildEntityLeaderCertificate,
  buildEntityLeaderVoteBody,
  hashEntityLeaderVoteBody,
} from '../../../../entity/consensus/leader';
import {
  buildEntityBftQC,
  buildEntityBftVoteBody,
  computeAuthorityBoardHash,
  hashEntityBftVoteBody,
  signEntityBftVote,
} from '../../../../entity/consensus/leader/bft-votes';
import { validateProposedFrameLeader } from '../../../../entity/consensus/proposal/policy';
import { isLeaderCertificateValid } from '../../../../entity/consensus/authority/board-activation';
import { encodeBoard, hashBoard } from '../../../../entity/factory';
import type { ConsensusConfig, EntityFrame, EntityLeaderTimeoutVote } from '../../../../entity/types';
import { createEntityProposalFixture } from '../../../helpers/entity-proposal-fixture';
import { registerTestSigner } from '../../../helpers/cross-j';

const fourSigner = createEntityProposalFixture(
  'module2b-bft-prepare-and-activation',
  3n,
  ['1', '2', '3', '4'],
);

describe('Board 6.1: prepareQC without proposal body stays ephemeral', () => {
  test('buffers out-of-order prepareQC in pendingPrepareQC and promotes only when matching frame arrives', async () => {
    const { frame, proposer } = await fourSigner.buildHonestProposal();
    const v2 = fourSigner.createValidator('2');
    const v3 = fourSigner.createValidator('3');
    const v4 = fourSigner.createValidator('4');
    const boardHash = computeAuthorityBoardHash(proposer.env, proposer.replica.state.config);
    const prepareBody = buildEntityBftVoteBody(
      'prepare',
      fourSigner.entityId,
      boardHash,
      frame.parentFrameHash,
      frame.height,
      frame.leader.view,
      frame.hash,
    );
    const votes = new Map<string, string>();
    for (const signer of [proposer, v2, v3]) {
      const vote = await signEntityBftVote(signer.env, signer.signerId, prepareBody);
      votes.set(signer.signerId, vote.signature);
    }
    const prepareQC = buildEntityBftQC(prepareBody, votes);

    // 1) QC arrives before the matching proposal body: must NOT set lockedQC without lockedFrame.
    const buffered = await applyEntityInput(v4.env, v4.replica, {
      entityId: fourSigner.entityId,
      signerId: v4.signerId,
      bftMessage: { kind: 'qc', qc: prepareQC },
    });
    expect(buffered.outcome.kind).not.toBe('rejected');
    expect(buffered.workingReplica.lockedQC).toBeUndefined();
    expect(buffered.workingReplica.lockedFrame).toBeUndefined();
    expect(buffered.workingReplica.pendingPrepareQC).toEqual(prepareQC);

    // 2) Matching verified proposal body arrives: promotes pendingPrepareQC into lockedQC + lockedFrame.
    const promoted = await applyEntityInput(v4.env, buffered.workingReplica, {
      entityId: fourSigner.entityId,
      signerId: v4.signerId,
      proposedFrame: structuredClone(frame),
    });
    expect(promoted.outcome.kind).not.toBe('rejected');
    expect(promoted.workingReplica.pendingPrepareQC).toBeUndefined();
    expect(promoted.workingReplica.lockedQC).toEqual(prepareQC);
    expect(promoted.workingReplica.lockedFrame?.hash).toBe(frame.hash);
  });

  test('does not delete an existing lockedFrame when an unmatched prepareQC arrives', async () => {
    const { frame, proposer } = await fourSigner.buildHonestProposal();
    const v2 = fourSigner.createValidator('2');
    const v3 = fourSigner.createValidator('3');
    const v4 = fourSigner.createValidator('4');
    v4.replica.lockedFrame = structuredClone(frame);

    const boardHash = computeAuthorityBoardHash(proposer.env, proposer.replica.state.config);
    const otherHash = `0x${'ab'.repeat(32)}`;
    const otherBody = buildEntityBftVoteBody(
      'prepare',
      fourSigner.entityId,
      boardHash,
      frame.parentFrameHash,
      frame.height,
      frame.leader.view + 1,
      otherHash,
    );
    const otherVotes = new Map<string, string>();
    for (const signer of [proposer, v2, v3]) {
      const digest = hashEntityBftVoteBody(otherBody);
      otherVotes.set(signer.signerId, signAccountFrame(signer.env, signer.signerId, digest));
    }
    const otherQC = buildEntityBftQC(otherBody, otherVotes);

    const result = await applyEntityInput(v4.env, v4.replica, {
      entityId: fourSigner.entityId,
      signerId: v4.signerId,
      bftMessage: { kind: 'qc', qc: otherQC },
    });
    expect(result.outcome.kind).not.toBe('rejected');
    expect(result.workingReplica.lockedQC).toBeUndefined();
    expect(result.workingReplica.lockedFrame?.hash).toBe(frame.hash);
    expect(result.workingReplica.pendingPrepareQC?.frameHash).toBe(otherHash);
  });

  test('installs lockedQC from matching proposal body even when candidate execution was evicted', async () => {
    const { frame, proposer } = await fourSigner.buildHonestProposal();
    const v2 = fourSigner.createValidator('2');
    const v3 = fourSigner.createValidator('3');
    const v4 = fourSigner.createValidator('4');

    const accepted = await applyEntityInput(v4.env, v4.replica, {
      entityId: fourSigner.entityId,
      signerId: v4.signerId,
      proposedFrame: structuredClone(frame),
    });
    expect(accepted.outcome.kind).not.toBe('rejected');
    expect(accepted.workingReplica.proposal?.hash).toBe(frame.hash);

    // Reproduce timeout-input clearing candidate while keeping same-view proposal body.
    const replicaWithoutCandidate = accepted.workingReplica;
    delete replicaWithoutCandidate.candidate;
    expect(replicaWithoutCandidate.lockedQC).toBeUndefined();

    const boardHash = computeAuthorityBoardHash(proposer.env, proposer.replica.state.config);
    const prepareBody = buildEntityBftVoteBody(
      'prepare',
      fourSigner.entityId,
      boardHash,
      frame.parentFrameHash,
      frame.height,
      frame.leader.view,
      frame.hash,
    );
    const votes = new Map<string, string>();
    for (const signer of [proposer, v2, v3]) {
      const vote = await signEntityBftVote(signer.env, signer.signerId, prepareBody);
      votes.set(signer.signerId, vote.signature);
    }
    const prepareQC = buildEntityBftQC(prepareBody, votes);

    const locked = await applyEntityInput(v4.env, replicaWithoutCandidate, {
      entityId: fourSigner.entityId,
      signerId: v4.signerId,
      bftMessage: { kind: 'qc', qc: prepareQC },
    });
    expect(locked.outcome.kind).not.toBe('rejected');
    expect(locked.workingReplica.lockedQC).toEqual(prepareQC);
    expect(locked.workingReplica.lockedFrame?.hash).toBe(frame.hash);
    expect(locked.workingReplica.pendingPrepareQC).toBeUndefined();

    // A higher-view conflicting proposal without a higher highQC must be rejected.
    const conflictingView = frame.leader.view + 1;
    const conflictState = {
      ...v4.replica.state,
      leaderState: {
        activeValidatorId: proposer.signerId,
        view: frame.leader.view,
        changedAtHeight: frame.height,
      },
    };
    const voteBody = buildEntityLeaderVoteBody(conflictState);
    const voteDigest = hashEntityLeaderVoteBody(voteBody);
    const timeoutVotes = new Map<string, EntityLeaderTimeoutVote>();
    for (const signer of [proposer, v2, v3]) {
      timeoutVotes.set(signer.signerId, {
        ...voteBody,
        voterId: signer.signerId,
        signature: signAccountFrame(signer.env, signer.signerId, voteDigest),
      });
    }
    const cert = buildEntityLeaderCertificate(voteBody, timeoutVotes);
    const conflictingFrame: EntityFrame = {
      ...structuredClone(frame),
      hash: `0x${'cd'.repeat(32)}`,
      leader: {
        ...frame.leader,
        proposerSignerId: cert.nextLeaderId,
        view: conflictingView,
        certificate: cert,
      },
    };
    const rejected = await applyEntityInput(v4.env, locked.workingReplica, {
      entityId: fourSigner.entityId,
      signerId: v4.signerId,
      proposedFrame: conflictingFrame,
    });
    expect(rejected.outcome.kind).toBe('rejected');
    expect(rejected.workingReplica.lockedFrame?.hash).toBe(frame.hash);
  });

  test('preserves higher-view pendingPrepareQC for the same frame hash when a lower-view prepareQC locks', async () => {
    const { frame, proposer } = await fourSigner.buildHonestProposal();
    const v2 = fourSigner.createValidator('2');
    const v3 = fourSigner.createValidator('3');
    const v4 = fourSigner.createValidator('4');
    const boardHash = computeAuthorityBoardHash(proposer.env, proposer.replica.state.config);
    const makeQC = async (view: number) => {
      const body = buildEntityBftVoteBody(
        'prepare',
        fourSigner.entityId,
        boardHash,
        frame.parentFrameHash,
        frame.height,
        view,
        frame.hash,
      );
      const votes = new Map<string, string>();
      for (const signer of [proposer, v2, v3]) {
        const vote = await signEntityBftVote(signer.env, signer.signerId, body);
        votes.set(signer.signerId, vote.signature);
      }
      return buildEntityBftQC(body, votes);
    };
    const highQC = await makeQC(frame.leader.view + 1);
    const lowQC = await makeQC(frame.leader.view);

    const accepted = await applyEntityInput(v4.env, v4.replica, {
      entityId: fourSigner.entityId,
      signerId: v4.signerId,
      proposedFrame: structuredClone(frame),
    });
    accepted.workingReplica.pendingPrepareQC = highQC;
    delete accepted.workingReplica.candidate;

    const locked = await applyEntityInput(v4.env, accepted.workingReplica, {
      entityId: fourSigner.entityId,
      signerId: v4.signerId,
      bftMessage: { kind: 'qc', qc: lowQC },
    });
    expect(locked.workingReplica.lockedQC).toEqual(highQC);
    expect(locked.workingReplica.pendingPrepareQC).toBeUndefined();
  });
});

describe('Board 6.2: activation frames allow view >= 0 with a LeaderCertificate of the new board', () => {
  const buildActivationFixture = () => {
    const { proposer } = { proposer: fourSigner.createValidator('1') };
    const env = proposer.env;
    const oldState = {
      ...proposer.replica.state,
      config: structuredClone(proposer.replica.state.config),
      ...(proposer.replica.state.leaderState
        ? { leaderState: structuredClone(proposer.replica.state.leaderState) }
        : {}),
    };
    const newSigners = ['1', '2', '3'].map(slot =>
      registerTestSigner(env, 'activation-seed', slot).toLowerCase(),
    );
    const activatedBoard: ConsensusConfig = {
      mode: oldState.config.mode,
      threshold: 2n,
      validators: newSigners,
      shares: Object.fromEntries(newSigners.map(id => [id, 1n])),
      ...(oldState.config.jurisdiction ? { jurisdiction: oldState.config.jurisdiction } : {}),
    };
    const previousBoardHash = hashBoard(encodeBoard(oldState.config, env)).toLowerCase();
    const newBoardHash = hashBoard(encodeBoard(activatedBoard, env)).toLowerCase();
    const activationTxs = [
      {
        type: 'j_event' as const,
        data: {
          blocks: [{
            events: [{
              type: 'BoardActivated' as const,
              data: {
                entityId: oldState.entityId,
                previousBoardHash,
                newBoardHash,
                encodedBoard: encodeBoard(activatedBoard, env),
              },
            }],
          }],
        },
      },
    ];
    const authorityState = {
      ...oldState,
      config: activatedBoard,
      leaderState: {
        activeValidatorId: newSigners[0]!,
        view: 0,
        changedAtHeight: oldState.height + 1,
      },
    };
    const voteBody = buildEntityLeaderVoteBody(authorityState);
    const voteDigest = hashEntityLeaderVoteBody(voteBody);
    const votes = new Map<string, EntityLeaderTimeoutVote>([
      [newSigners[0]!, { ...voteBody, voterId: newSigners[0]!, signature: signAccountFrame(env, newSigners[0]!, voteDigest) }],
      [newSigners[1]!, { ...voteBody, voterId: newSigners[1]!, signature: signAccountFrame(env, newSigners[1]!, voteDigest) }],
    ]);
    const certificate = buildEntityLeaderCertificate(voteBody, votes);
    return { env, oldState, activatedBoard, authorityState, newSigners, activationTxs, certificate };
  };

  test('accepts an activation at view 0 without cert and at view 1 with a quorum cert of the new board', () => {
    const { env, oldState, newSigners, activationTxs, certificate, authorityState } = buildActivationFixture();
    const view0Frame = {
      height: oldState.height + 1,
      parentFrameHash: 'genesis',
      hash: `0x${'10'.repeat(32)}`,
      txs: activationTxs,
      leader: { proposerSignerId: newSigners[0]!, view: 0 },
    } as unknown as EntityFrame;
    expect(validateProposedFrameLeader(env, oldState, view0Frame)).toBe(true);

    const view1WithCert = {
      ...view0Frame,
      leader: { proposerSignerId: certificate.nextLeaderId, view: certificate.toView, certificate },
    } as unknown as EntityFrame;
    expect(validateProposedFrameLeader(env, oldState, view1WithCert)).toBe(true);
    expect(isLeaderCertificateValid(env, authorityState, certificate)).toBe(true);

    const view1WithoutCert = {
      ...view0Frame,
      leader: { proposerSignerId: certificate.nextLeaderId, view: certificate.toView },
    } as unknown as EntityFrame;
    expect(validateProposedFrameLeader(env, oldState, view1WithoutCert)).toBe(false);

    const view0WithCert = {
      ...view0Frame,
      leader: { proposerSignerId: newSigners[0]!, view: 0, certificate },
    } as unknown as EntityFrame;
    expect(validateProposedFrameLeader(env, oldState, view0WithCert)).toBe(false);

    // Old-board certificate must fail validation against the new board.
    const priorFirst = fourSigner.createValidator('1');
    const priorSecond = fourSigner.createValidator('2');
    const oldVoteBody = buildEntityLeaderVoteBody(oldState);
    const oldDigest = hashEntityLeaderVoteBody(oldVoteBody);
    const oldVotes = new Map<string, EntityLeaderTimeoutVote>([
      [priorFirst.signerId, {
        ...oldVoteBody,
        voterId: priorFirst.signerId,
        signature: signAccountFrame(priorFirst.env, priorFirst.signerId, oldDigest),
      }],
      [priorSecond.signerId, {
        ...oldVoteBody,
        voterId: priorSecond.signerId,
        signature: signAccountFrame(priorSecond.env, priorSecond.signerId, oldDigest),
      }],
    ]);
    const staleOldCert = buildEntityLeaderCertificate(oldVoteBody, oldVotes);
    expect(isLeaderCertificateValid(env, authorityState, staleOldCert)).toBe(false);
  });

  test('resolves active proposer from the leaderState of the new board for disjoint and overlapping boards', async () => {
    const { resolveReplayLeaderBaseState } = await import('../../../../entity/consensus/commit/replay-verify');
    const { applyEntityFrame } = await import('../../../../entity/consensus/frame/application');
    const { materializeEntityInfraContext } = await import('../../../../entity/consensus/proposal/infra-context');
    const { getJEventJurisdictionRef } = await import('../../../../jurisdiction/machine/event-observation');
    const { buildJEventRangeData } = await import('../../../helpers/j-history');
    const { env, oldState, activatedBoard, newSigners, activationTxs, certificate } = buildActivationFixture();
    const jurisdictionRef = getJEventJurisdictionRef(oldState.config.jurisdiction);
    const makeActivationTxsWithSender = (from: string, targetBoard: ConsensusConfig) => {
      const prevHash = hashBoard(encodeBoard(oldState.config, env)).toLowerCase();
      const nextHash = hashBoard(encodeBoard(targetBoard, env)).toLowerCase();
      const rangeData = buildJEventRangeData(
        oldState,
        {
          from: newSigners[0]!,
          jurisdictionRef,
          observedAt: 1_000,
          blockNumber: oldState.lastFinalizedJHeight + 1,
          blockHash: `0x${'33'.repeat(32)}`,
          event: {
            type: 'BoardActivated',
            blockNumber: oldState.lastFinalizedJHeight + 1,
            blockHash: `0x${'33'.repeat(32)}`,
            transactionHash: `0x${'44'.repeat(32)}`,
            logIndex: 0,
            data: {
              entityId: oldState.entityId,
              previousBoardHash: prevHash,
              newBoardHash: nextHash,
              previousBoardValidUntil: '1700604800',
              boardEpoch: '1',
              encodedBoard: encodeBoard(targetBoard, env),
            },
          } as never,
        },
        env,
      );
      return [
        { type: 'j_event' as const, data: { ...rangeData, from } },
      ];
    };
    const runWithContext = async (
      baseState: typeof oldState,
      signerId: string,
      txs: readonly unknown[],
      leaderState: typeof oldState.leaderState,
    ) => {
      const entityContext = await materializeEntityInfraContext(
        env,
        { entityId: baseState.entityId, signerId, state: baseState, mempool: [], isProposer: true },
        txs as never,
        { usePersistedReplayContext: true },
      );
      return applyEntityFrame(
        env,
        baseState,
        entityContext,
        txs as never,
        1_000,
        false,
        'halt',
        leaderState,
      ).catch(error => (error instanceof Error ? error.message : String(error)));
    };

    // 1) Disjoint board activation at view 0: old active leader is absent from activatedBoard.
    const view0Frame = {
      height: oldState.height + 1,
      parentFrameHash: 'genesis',
      hash: `0x${'10'.repeat(32)}`,
      txs: activationTxs,
      leader: { proposerSignerId: newSigners[0]!, view: 0 },
    } as unknown as EntityFrame;
    const r0 = resolveReplayLeaderBaseState(env, oldState, view0Frame);
    expect(r0.activatedLeader?.activeValidatorId).toBe(newSigners[0]);
    expect(r0.replayBaseState.config).toBe(oldState.config);
    const oldActiveLeader = (oldState.leaderState?.activeValidatorId ?? oldState.config.validators[0]!).toLowerCase();
    const badSender0 = await runWithContext(
      r0.replayBaseState,
      newSigners[0]!,
      makeActivationTxsWithSender(oldActiveLeader, activatedBoard),
      r0.activatedLeader,
    );
    expect(String(badSender0)).not.toContain('ENTITY_LEADER_NOT_VALIDATOR');
    expect(String(badSender0)).toContain('J_RANGE_NOT_ACTIVE_PROPOSER');

    // Missing activatedLeader must fail loudly instead of silently defaulting to validators[0].
    const missingLeader = await runWithContext(
      r0.replayBaseState,
      newSigners[0]!,
      makeActivationTxsWithSender(newSigners[1]!, activatedBoard),
      undefined,
    );
    expect(String(missingLeader)).toContain('BOARD_ACTIVATION_LEADER_MISMATCH');

    // 2) View >= 1 activation with certificate selecting newSigners[1] (non-zero index).
    const view1Frame = {
      ...view0Frame,
      leader: { proposerSignerId: certificate.nextLeaderId, view: certificate.toView, certificate },
    } as unknown as EntityFrame;
    const r1 = resolveReplayLeaderBaseState(env, oldState, view1Frame);
    expect(r1.activatedLeader?.activeValidatorId).toBe(certificate.nextLeaderId);
    const badSender1 = await runWithContext(
      r1.replayBaseState,
      certificate.nextLeaderId,
      makeActivationTxsWithSender(newSigners[0]!, activatedBoard),
      r1.activatedLeader,
    );
    expect(String(badSender1)).not.toContain('ENTITY_LEADER_NOT_VALIDATOR');
    expect(String(badSender1)).toContain('J_RANGE_NOT_ACTIVE_PROPOSER');

    // 3) Overlapping board activation at view 0: old active leader stays at index 1, newSigners[0] leads at index 0.
    const oldLeader = oldActiveLeader;
    const overlappingSigners = [newSigners[0]!, oldLeader, newSigners[2]!];
    const overlappingBoard: ConsensusConfig = {
      mode: oldState.config.mode,
      threshold: 2n,
      validators: overlappingSigners,
      shares: Object.fromEntries(overlappingSigners.map(id => [id, 1n])),
      ...(oldState.config.jurisdiction ? { jurisdiction: oldState.config.jurisdiction } : {}),
    };
    const overlappingTxs = makeActivationTxsWithSender(oldLeader, overlappingBoard);
    const overlappingFrame = {
      ...view0Frame,
      txs: overlappingTxs,
      leader: { proposerSignerId: newSigners[0]!, view: 0 },
    } as unknown as EntityFrame;
    const rOverlap = resolveReplayLeaderBaseState(env, oldState, overlappingFrame);
    expect(rOverlap.activatedLeader?.activeValidatorId).toBe(newSigners[0]);
    const badOverlapSender = await runWithContext(
      rOverlap.replayBaseState,
      newSigners[0]!,
      overlappingTxs,
      rOverlap.activatedLeader,
    );
    expect(String(badOverlapSender)).not.toContain('ENTITY_LEADER_NOT_VALIDATOR');
    expect(String(badOverlapSender)).toContain('J_RANGE_NOT_ACTIVE_PROPOSER');
    expect(activatedBoard.validators.length).toBe(3);
  });
});
