import { createEntityFrameCandidateState } from '../../../../entity/state-clone';
import { describe, expect, test } from 'bun:test';
import { emptyEntityAccountMap } from '../../../helpers/entity-account-map';

import { deriveSignerAddressSync, deriveSignerKeySync, signAccountFrame } from '../../../../account/crypto';
import { deriveEntityEncryptionPublicKey, provisionEntityEncryptionKey } from '../../../../entity/auth/crypto';
import { buildSignedEntityCommand } from '../../../../entity/command';
import { signedEntityCommandTx } from '../../../../entity/command/command-codec';
import { applyEntityInput } from '../../../../entity/consensus';
import { buildEntityLeaderCertificate, buildEntityLeaderVoteBody, hashEntityLeaderVoteBody } from '../../../../entity/consensus/leader';
import { verifyEntityLeaderCertificate } from '../../../../entity/consensus/leader/certificates';
import { encodeBoard, hashBoard } from '../../../../entity/factory';
import { createEmptyEnv } from '../../../../runtime';
import type { ConsensusConfig, EntityLeaderTimeoutVote, EntityReplica, EntityState, EntityFrame } from '../../../../entity/types';
import type { EntityTx } from '../../../../types/entity-tx';
import { hexlify } from 'ethers';

const jurisdiction = {
  name: 'partial-prepared-failover',
  chainId: 31_337,
  address: `0x${'a1'.repeat(20)}`,
  depositoryAddress: `0x${'a2'.repeat(20)}`,
  entityRegistryAddress: `0x${'a3'.repeat(20)}`,
};

const makeBaseState = (
  config: ConsensusConfig,
  entityId: string,
  entityEncryptionPublicKey: string,
): EntityState => ({
  entityId,
  entityEncryptionPublicKey,
  height: 0,
  timestamp: 0,
  nonces: new Map(),
  proposals: new Map(),
  config,
  reserves: new Map(),
  accounts: emptyEntityAccountMap(entityId),
  lastFinalizedJHeight: 0,
  profile: { name: '', isHub: false, avatar: '', bio: '', website: '' },
  paybook: { entries: new Map(), feesEarned: 0n },
});

const chatCommand = (env: ReturnType<typeof createEmptyEnv>, state: EntityState, signerId: string, message: string): EntityTx =>
  signedEntityCommandTx(buildSignedEntityCommand(env, state, signerId, [{
    type: 'chat',
    data: { from: signerId, message },
  }]));

const signedTimeoutVote = (
  env: ReturnType<typeof createEmptyEnv>,
  state: EntityState,
  voterId: string,
  preparedFrame?: EntityFrame,
): EntityLeaderTimeoutVote => {
  const vote: EntityLeaderTimeoutVote = {
    ...buildEntityLeaderVoteBody(state),
    voterId,
    signature: '',
    ...(preparedFrame ? { preparedFrame: structuredClone(preparedFrame) } : {}),
  };
  vote.signature = signAccountFrame(env, voterId, hashEntityLeaderVoteBody(vote));
  return vote;
};

describe('partial prepared failover', () => {
  test('3-of-4 timeout quorum abandons a non-quorum 2-of-4 proposal without weakening the prepared lock', async () => {
    const env = createEmptyEnv('entity-partial-prepared-failover');
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    env.state.timestamp = 20_000;
    const proposerId = deriveSignerAddressSync(env.runtimeSeed!, '1').toLowerCase();
    const board: ConsensusConfig = {
      mode: 'proposer-based',
      threshold: 3n,
      validators: [proposerId, '2', '3', '4'],
      shares: { [proposerId]: 1n, '2': 1n, '3': 1n, '4': 1n },
      jurisdiction,
    };
    const entityId = hashBoard(encodeBoard(board, env)).toLowerCase();
    const entityEncryptionPrivateKey = hexlify(deriveSignerKeySync(env.runtimeSeed!, 'entity-encryption'));
    const entityEncryptionPublicKey = deriveEntityEncryptionPublicKey(entityEncryptionPrivateKey, entityId);
    provisionEntityEncryptionKey(env, entityId, entityEncryptionPrivateKey);
    const base = makeBaseState(board, entityId, entityEncryptionPublicKey);
    const oldCommand = chatCommand(env, base, proposerId, 'old proposer disappears');
    const nextCommand = chatCommand(env, base, '2', 'new leader continues');

    const proposer: EntityReplica = {
      entityId,
      signerId: proposerId,
      state: createEntityFrameCandidateState(base),
      mempool: [],
      isProposer: true,
      lastConsensusProgressAt: 0,
    };
    const proposed = await applyEntityInput(env, proposer, {
      entityId,
      signerId: proposerId,
      entityTxs: [oldCommand],
    });
    const proposalForSecondValidator = proposed.outputs.find(output => output.signerId === '2' && output.proposedFrame);
    if (!proposalForSecondValidator?.proposedFrame) throw new Error('TEST_OLD_PROPOSAL_MISSING');
    expect(proposalForSecondValidator.proposedFrame.collectedSigs?.size).toBe(1);

    const validator2: EntityReplica = {
      entityId,
      signerId: '2',
      state: createEntityFrameCandidateState(base),
      mempool: [nextCommand],
      isProposer: false,
      lastConsensusProgressAt: 0,
    };
    const preparedBySecondValidator = await applyEntityInput(env, validator2, proposalForSecondValidator);
    const partialFrame = preparedBySecondValidator.workingReplica.lockedFrame;
    if (!partialFrame) throw new Error('TEST_PARTIAL_FRAME_MISSING');
    expect(partialFrame.collectedSigs?.size).toBe(2);

    const vote2 = signedTimeoutVote(env, base, '2', partialFrame);
    const vote3 = signedTimeoutVote(env, base, '3');
    const vote4 = signedTimeoutVote(env, base, '4');
    const validator3: EntityReplica = {
      entityId,
      signerId: '3',
      state: createEntityFrameCandidateState(base),
      mempool: [],
      isProposer: false,
      lastConsensusProgressAt: 0,
    };
    const afterHigherViewVote = await applyEntityInput(env, validator3, {
      entityId,
      signerId: '3',
      leaderTimeoutVote: vote3,
    });
    const delayedOldProposal = await applyEntityInput(env, afterHigherViewVote.workingReplica, proposalForSecondValidator);
    expect(delayedOldProposal.outcome).toEqual({
      kind: 'rejected',
      code: 'PROPOSAL_SUPERSEDED_BY_LOCAL_VIEW_CHANGE',
    });
    expect(delayedOldProposal.workingReplica.lockedFrame).toBeUndefined();

    const votes = [vote2, vote3, vote4];
    let failover = preparedBySecondValidator;
    for (const vote of votes) {
      failover = await applyEntityInput(env, failover.workingReplica, {
        entityId,
        signerId: '2',
        leaderTimeoutVote: vote,
      });
    }

    expect(failover.outcome.kind).toBe('committed');
    expect(failover.workingReplica.pendingLeaderCertificate).toMatchObject({
      targetHeight: 1,
      nextLeaderId: '2',
      toView: 1,
    });
    expect(failover.workingReplica.pendingLeaderCertificate?.preparedFrameHash).toBeUndefined();
    expect(failover.workingReplica.lockedFrame).toBeUndefined();
    expect(failover.workingReplica.proposal?.leader).toMatchObject({ proposerSignerId: '2', view: 1 });
    expect(failover.workingReplica.proposal?.hash).not.toBe(partialFrame.hash);
  });

  test('B2: leader certificate carrying a prepared quorum forbids proposing a conflicting frame without relayCertificate', async () => {
    const env = createEmptyEnv('entity-b2-prepared-qc-safety');
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    env.state.timestamp = 20_000;
    const proposerId = deriveSignerAddressSync(env.runtimeSeed!, '1').toLowerCase();
    const board: ConsensusConfig = {
      mode: 'proposer-based',
      threshold: 3n,
      validators: [proposerId, '2', '3', '4'],
      shares: { [proposerId]: 1n, '2': 1n, '3': 1n, '4': 1n },
      jurisdiction,
    };
    const entityId = hashBoard(encodeBoard(board, env)).toLowerCase();
    const entityEncryptionPrivateKey = hexlify(deriveSignerKeySync(env.runtimeSeed!, 'entity-encryption'));
    const entityEncryptionPublicKey = deriveEntityEncryptionPublicKey(entityEncryptionPrivateKey, entityId);
    provisionEntityEncryptionKey(env, entityId, entityEncryptionPrivateKey);
    const base = makeBaseState(board, entityId, entityEncryptionPublicKey);
    const frame0Cmd = chatCommand(env, base, proposerId, 'prepared frame F0');

    // View 0: proposer + validator2 + validator3 all sign F0 (full 3-of-4 prepared quorum).
    const proposer: EntityReplica = {
      entityId, signerId: proposerId, state: createEntityFrameCandidateState(base),
      mempool: [], isProposer: true, lastConsensusProgressAt: 0,
    };
    const proposed = await applyEntityInput(env, proposer, { entityId, signerId: proposerId, entityTxs: [frame0Cmd] });
    const propFor2 = proposed.outputs.find(o => o.signerId === '2' && o.proposedFrame);
    const propFor3 = proposed.outputs.find(o => o.signerId === '3' && o.proposedFrame);
    if (!propFor2?.proposedFrame || !propFor3?.proposedFrame) throw new Error('TEST_F0_PROPOSAL_MISSING');

    const v2 = await applyEntityInput(env, {
      entityId, signerId: '2', state: createEntityFrameCandidateState(base),
      mempool: [], isProposer: false, lastConsensusProgressAt: 0,
    }, propFor2);
    const v3 = await applyEntityInput(env, {
      entityId, signerId: '3', state: createEntityFrameCandidateState(base),
      mempool: [], isProposer: false, lastConsensusProgressAt: 0,
    }, propFor3);
    const sig3 = v3.workingReplica.lockedFrame?.collectedSigs?.get('3');
    if (!v2.workingReplica.lockedFrame || !sig3) throw new Error('TEST_F0_PREPARED_LOCK_MISSING');
    const preparedF0 = structuredClone(v2.workingReplica.lockedFrame);
    preparedF0.collectedSigs!.set('3', [...sig3]);
    expect(preparedF0.collectedSigs!.size).toBe(3);

    // View change 0 -> 1: certificate carries F0's prepared quorum in vote2.
    const vote2 = signedTimeoutVote(env, base, '2', preparedF0);
    const vote3 = signedTimeoutVote(env, base, '3');
    const vote4 = signedTimeoutVote(env, base, '4');
    const certificate = buildEntityLeaderCertificate(vote2, new Map([['2', vote2], ['3', vote3], ['4', vote4]]));

    // Adversarial counterexample: Byzantine leader '2' attaches `certificate` to a conflicting
    // frame hash F1 != F0 (omitting `relayCertificate`). Honest validator '4' (which never saw F0)
    // MUST reject F1 rather than forking height 1.
    const conflictingF1: EntityFrame = {
      ...structuredClone(preparedF0),
      hash: `0x${'ff'.repeat(32)}`,
      leader: { proposerSignerId: '2', view: 1, certificate },
    };
    expect(verifyEntityLeaderCertificate(env, base, conflictingF1)).toBe(false);

    // Relayed F0 with the exact matching hash remains valid.
    const relayedF0: EntityFrame = {
      ...structuredClone(preparedF0),
      leader: { proposerSignerId: '2', view: 1, certificate },
    };
    expect(verifyEntityLeaderCertificate(env, base, relayedF0)).toBe(true);
  });
});
