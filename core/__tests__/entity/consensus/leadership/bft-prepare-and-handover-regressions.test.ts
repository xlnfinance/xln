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
import {
  isHandoverLeaderCertificateValid,
  validateProposedFrameLeader,
} from '../../../../entity/consensus/proposal/policy';
import { encodeBoard, hashBoard } from '../../../../entity/factory';
import type { ConsensusConfig, EntityFrame, EntityLeaderTimeoutVote } from '../../../../entity/types';
import { createEntityProposalFixture } from '../../../helpers/entity-proposal-fixture';
import { registerTestSigner } from '../../../helpers/cross-j';

const fourSigner = createEntityProposalFixture(
  'module2b-bft-prepare-and-handover',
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
});

describe('Board 6.2: boardHandover frames allow view >= 0 with handover-board LeaderCertificate', () => {
  const buildHandoverFixture = () => {
    const { proposer } = { proposer: fourSigner.createValidator('1') };
    const env = proposer.env;
    const oldState = structuredClone(proposer.replica.state);
    const newSigners = ['h1', 'h2', 'h3'].map(label =>
      registerTestSigner(env, `handover-seed-${label}`, label).toLowerCase(),
    );
    const handoverBoard: ConsensusConfig = {
      mode: oldState.config.mode,
      threshold: 2n,
      validators: newSigners,
      shares: Object.fromEntries(newSigners.map(id => [id, 1n])),
      ...(oldState.config.jurisdiction ? { jurisdiction: oldState.config.jurisdiction } : {}),
    };
    const previousBoardHash = hashBoard(encodeBoard(oldState.config, env)).toLowerCase();
    const newBoardHash = hashBoard(encodeBoard(handoverBoard, env)).toLowerCase();
    const handoverTxs = [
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
              },
            }],
          }],
        },
      },
      {
        type: 'boardHandover' as const,
        data: { board: handoverBoard },
      },
    ];
    const authorityState = {
      ...oldState,
      config: handoverBoard,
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
    return { env, oldState, handoverBoard, authorityState, newSigners, handoverTxs, certificate };
  };

  test('accepts handover at view 0 without cert and at view 1 with quorum cert from handoverConfig', () => {
    const { env, oldState, newSigners, handoverTxs, certificate, authorityState } = buildHandoverFixture();
    const view0Frame = {
      height: oldState.height + 1,
      parentFrameHash: 'genesis',
      hash: `0x${'10'.repeat(32)}`,
      txs: handoverTxs,
      leader: { proposerSignerId: newSigners[0]!, view: 0 },
    } as unknown as EntityFrame;
    expect(validateProposedFrameLeader(env, oldState, view0Frame)).toBe(true);

    const view1WithCert = {
      ...view0Frame,
      leader: { proposerSignerId: certificate.nextLeaderId, view: certificate.toView, certificate },
    } as unknown as EntityFrame;
    expect(validateProposedFrameLeader(env, oldState, view1WithCert)).toBe(true);
    expect(isHandoverLeaderCertificateValid(env, authorityState, certificate)).toBe(true);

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

    // Old-board certificate must fail validation against the new handover authority.
    const oldV2 = fourSigner.createValidator('2');
    const oldVoteBody = buildEntityLeaderVoteBody(oldState);
    const oldDigest = hashEntityLeaderVoteBody(oldVoteBody);
    const oldVotes = new Map<string, EntityLeaderTimeoutVote>([
      [oldState.config.validators[0]!, {
        ...oldVoteBody,
        voterId: oldState.config.validators[0]!,
        signature: signAccountFrame(env, oldState.config.validators[0]!, oldDigest),
      }],
      [oldV2.signerId, {
        ...oldVoteBody,
        voterId: oldV2.signerId,
        signature: signAccountFrame(oldV2.env, oldV2.signerId, oldDigest),
      }],
    ]);
    const staleOldCert = buildEntityLeaderCertificate(oldVoteBody, oldVotes);
    expect(isHandoverLeaderCertificateValid(env, authorityState, staleOldCert)).toBe(false);
  });
});
