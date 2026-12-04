import { createEntityFrameCandidateState } from '../../../../entity/state-clone';
import { describe, expect, test } from 'bun:test';
import { emptyEntityAccountMap } from '../../../helpers/entity-account-map';

import { deriveSignerAddressSync, deriveSignerKeySync, signAccountFrame } from '../../../../account/crypto';
import { deriveEntityEncryptionPublicKey, provisionEntityEncryptionKey } from '../../../../entity/auth/crypto';
import { buildSignedEntityCommand } from '../../../../entity/command';
import { signedEntityCommandTx } from '../../../../entity/command/command-codec';
import { applyEntityInput } from '../../../../entity/consensus';
import { buildEntityLeaderVoteBody, hashEntityLeaderVoteBody } from '../../../../entity/consensus/leader';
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
});
