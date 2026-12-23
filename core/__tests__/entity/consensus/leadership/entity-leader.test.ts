import { collectBoardHashes } from '../../../../entity/consensus/authority/account-envelopes';
import { describe, expect, test } from 'bun:test';
import { PersistentEntityAccountMap } from '../../../../entity/state/persistent-account-map';
import { createEntityFrameCandidateState } from '../../../../entity/state-clone';
import { forkEntityReplicaForInput } from '../../../../entity/replica/replica-clone';
import { provisionTestEntityEncryptionKey } from '../../../helpers/cross-j';
import { deriveEntityEncryptionPublicKey, provisionEntityEncryptionKey } from '../../../../entity/auth/crypto';
import { hexlify } from 'ethers';

import {
  buildEntityLeaderCertificate,
  buildEntityLeaderVoteBody,
  buildPreparedFrameEvidence,
  buildReplicaLeaderVoteBody,
  hashEntityLeaderVoteBody,
  getEntityLeaderOrder,
  getEntityLeaderState,
  getEntityLeaderTimeoutMs,
  getEntityQuorumSafetyWarning,
  getNextEntityFailoverLeader,
  getReplicaProposalLeader,
  markLocalEntityLeaderTimeoutVote,
} from '../../../../entity/consensus/leader';
import {
  buildEntityBftQC,
  buildEntityBftVoteBody,
  computeAuthorityBoardHash,
  hashEntityBftVoteBody,
} from '../../../../entity/consensus/leader/bft-votes';
import { deliverBftOutputs } from '../../../helpers/entity-proposal-fixture';
import {
  deriveSignerAddressSync,
  deriveSignerKeySync,
  registerSignerKey,
  signAccountFrame,
  verifyAccountSignature,
} from '../../../../account/crypto';
import { applyEntityInput } from '../../../../entity/consensus';
import { applyEntityFrame } from '../../../../entity/consensus/frame/application';
import { materializeEntityInfraContext } from '../../../../entity/consensus/proposal/infra-context';
import { applyEntityFrameWithMaterializedTestInfraContext } from '../../../helpers/entity-frame';
import { buildSignedEntityCommand } from '../../../../entity/command';
import { signedEntityCommandTx } from '../../../../entity/command/command-codec';
import { createEntityFrameHash, createEntityFrameHashFromStateRoot } from '../../../../entity/consensus/frame';
import { buildEntityHashesToSign } from '../../../../entity/consensus/input/hanko-witness';
import {
  buildEntityFrameAuthority,
  computeEntityAccountValueHash,
  computeCanonicalEntityConsensusStateHash,
  computeEntityFrameAuthorityRoot,
} from '../../../../entity/consensus/state-root';
import { buildJEventRangeData } from '../../../helpers/j-history';
import { encodeBoard, hashBoard } from '../../../../entity/factory';
import { canonicalJurisdictionEventsHash } from '../../../../jurisdiction/machine/event-observation';
import { EMPTY_J_HISTORY_ROOT } from '../../../../jurisdiction/machine/history-consensus';
import {
  buildCertifiedJPrefixTx,
  buildJPrefixCertificate,
  buildLocalJPrefixAttestation,
  mergeJPrefixAttestations,
} from '../../../../jurisdiction/machine/history/j-prefix-consensus';
import { recordValidatorJHistory } from '../../../../jurisdiction/machine/local-history';
import {
  createDueScheduledWakeInputs,
  getNextScheduledWakeTimestamp,
  refreshScheduledWakeIndex,
} from '../../../../runtime/mempool/scheduled-wake';
import { applyRuntimeInput, createEmptyEnv } from '../../../../runtime';
import type { ConsensusConfig, EntityBftQC, EntityReplica, EntityState, EntityFrame } from '../../../../entity/types';
import type { RuntimeReplica } from '../../../../runtime/types';
import type { EntityTx } from '../../../../types/entity-tx';
import type { JurisdictionEvent, ValidatorJHistory } from '../../../../types/jurisdiction-events';
import { validateConsensusConfig } from '../../../../entity/consensus/config-validation';
import {
  decodeEntityOutput,
  decodeRoutedEntityInput,
} from '../../../../runtime/delivery/topology/routing-validation';
import { validateEntityReplica } from '../../../../entity/replica/replica-validation';

const leaderTestJurisdiction = {
  name: 'entity-leader-test',
  chainId: 31_337,
  address: `0x${'a1'.repeat(20)}`,
  depositoryAddress: `0x${'a2'.repeat(20)}`,
  entityRegistryAddress: `0x${'a3'.repeat(20)}`,
};

const buildTestPrepareQC = (
  envForBoard: RuntimeReplica,
  getSignerEnv: (signerId: string) => RuntimeReplica,
  consensusState: EntityState,
  frame: EntityFrame,
  signerIds: readonly string[],
  view = 0,
): EntityBftQC => {
  const boardHash = computeAuthorityBoardHash(envForBoard, consensusState.config);
  const body = buildEntityBftVoteBody(
    'prepare',
    consensusState.entityId,
    boardHash,
    frame.parentFrameHash,
    frame.height,
    view,
    frame.hash,
  );
  const digest = hashEntityBftVoteBody(body);
  return buildEntityBftQC(
    body,
    new Map(signerIds.map(signerId => [
      signerId,
      signAccountFrame(getSignerEnv(signerId), signerId, digest),
    ])),
  );
};

const config = (threshold = 10n): ConsensusConfig => ({
  mode: 'proposer-based',
  threshold,
  validators: ['ceo', 'alice', 'bob', 'carol'],
  shares: { ceo: 1n, alice: 3n, bob: 5n, carol: 5n },
});

const state = (leaderState?: EntityState['leaderState']): EntityState => ({
  entityId: 'entity',
  entityEncryptionPublicKey: `0x${'44'.repeat(32)}`,
  height: 7,
  timestamp: 1_000,
  nonces: new Map(),
  proposals: new Map(),
  config: config(),
  prevFrameHash: '0xframe7',
  ...(leaderState ? { leaderState } : {}),
  reserves: new Map(),
  accounts: PersistentEntityAccountMap.empty('entity', computeEntityAccountValueHash),
  lastFinalizedJHeight: 0,
  profile: { name: '', isHub: false, avatar: '', bio: '', website: '' },
  paybook: { entries: new Map(), feesEarned: 0n },
});

describe('entity leader policy', () => {
  test('keeps validators[0] as CEO and sorts only successor validators by stake', () => {
    expect(getEntityLeaderOrder(config())).toEqual(['ceo', 'bob', 'carol', 'alice']);
    expect(getEntityLeaderState(state()).activeValidatorId).toBe('ceo');
    expect(getNextEntityFailoverLeader(state())).toBe('bob');
  });

  test('never returns automatically to CEO after failover', () => {
    expect(getNextEntityFailoverLeader(state({ activeValidatorId: 'bob', view: 1, changedAtHeight: 8 }))).toBe('carol');
    expect(getNextEntityFailoverLeader(state({ activeValidatorId: 'alice', view: 3, changedAtHeight: 10 }))).toBe('bob');
  });

  test('builds the exact next-height view-change vote body', () => {
    expect(buildEntityLeaderVoteBody(state())).toEqual({
      entityId: 'entity',
      targetHeight: 8,
      previousFrameHash: '0xframe7',
      fromView: 0,
      toView: 1,
      previousLeaderId: 'ceo',
      nextLeaderId: 'bob',
    });
  });

  test('accepts a leader-timeout vote as a standalone routed entity input', () => {
    const routedState = { ...state(), entityId: `0x${'12'.repeat(32)}` };
    const vote = {
      ...buildEntityLeaderVoteBody(routedState),
      voterId: 'alice',
      signature: '',
    };
    const route = { entityId: routedState.entityId, signerId: 'alice' };
    expect(() => decodeRoutedEntityInput({ ...route, leaderTimeoutVote: vote })).toThrow('signature');
    // Only the scheduler's in-process intent may still wait for its signature.
    markLocalEntityLeaderTimeoutVote(vote);
    expect(decodeRoutedEntityInput({ ...route, leaderTimeoutVote: vote }).leaderTimeoutVote).toEqual(vote);
  });

  test('separates Entity-addressed output from Runtime-routed input', () => {
    const output = {
      entityId: 'destination',
      entityTxs: [{ type: 'scheduledWake' as const, data: { reason: 'test' } }],
    };
    expect(decodeEntityOutput(output)).toEqual(output);
    expect(() => decodeRoutedEntityInput(output)).toThrow(
      'signerId is missing',
    );
    expect(() => decodeEntityOutput({
      ...output,
      runtimeId: 'transport-without-signer',
    })).toThrow('cannot contain Runtime transport routing');
  });

  test('uses linear timeout backoff capped at sixty seconds', () => {
    expect([1, 2, 3, 8].map(getEntityLeaderTimeoutMs)).toEqual([10_000, 20_000, 30_000, 60_000]);
  });

  test('warns about weak boards without overriding the configured threshold', () => {
    expect(getEntityQuorumSafetyWarning(config(7n))).toContain('ENTITY_BOARD_LOW_QUORUM_SAFETY');
    expect(getEntityQuorumSafetyWarning(config(10n))).toBeNull();
    expect(validateConsensusConfig(config(7n)).threshold).toBe(7n);
  });

  test('rejects malformed persisted leader certificates at the decode boundary', () => {
    const replica: EntityReplica = {
      entityId: 'entity',
      signerId: 'ceo',
      entityEncPubKey: '',
      state: state(),
      mempool: [],
      isProposer: true,
      pendingLeaderCertificate: {
        ...buildEntityLeaderVoteBody(state()),
        votes: new Map(),
      },
    };
    expect(() => validateEntityReplica(replica)).toThrow('votes cannot be empty');
  });

  test('certifies failover leader from signed timeout votes and lets it propose', async () => {
    const env = createEmptyEnv('entity-leader-failover');
    env.scenarioMode = true;
    env.state.timestamp = 10_000;
    const proposerId = deriveSignerAddressSync(env.runtimeSeed!, '1').toLowerCase();
    const board: ConsensusConfig = {
      mode: 'proposer-based',
      threshold: 3n,
      validators: [proposerId, '2', '3', '4'],
      shares: { [proposerId]: 1n, '2': 1n, '3': 1n, '4': 1n },
      jurisdiction: leaderTestJurisdiction,
    };
    const base = state();
    base.entityId = hashBoard(encodeBoard(board, env)).toLowerCase();
    base.entityEncryptionPublicKey = provisionTestEntityEncryptionKey(env, base.entityId);
    base.height = 0;
    base.timestamp = 0;
    base.prevFrameHash = undefined;
    base.config = board;
    const command = signedEntityCommandTx(buildSignedEntityCommand(env, base, '2', [{
      type: 'chat' as const,
      data: { from: '2', message: 'failover leader command' },
    }]));
    const replicas = new Map<string, EntityReplica>();
    for (const signerId of board.validators) {
      replicas.set(signerId, {
        entityId: base.entityId,
        signerId,
        entityEncPubKey: '',
        state: createEntityFrameCandidateState(base),
        mempool: signerId === proposerId ? [] : [command],
        isProposer: signerId === proposerId,
        lastConsensusProgressAt: 0,
      });
    }
    env.state.eReplicas = new Map(Array.from(replicas.entries()).map(([signerId, replica]) => [
      `${base.entityId}:${signerId}`,
      replica,
    ]));
    refreshScheduledWakeIndex(env);

    const timeoutInputs = createDueScheduledWakeInputs(env, env.state.timestamp);
    const vote2 = timeoutInputs.find(input => input.signerId === '2');
    const vote3 = timeoutInputs.find(input => input.signerId === '3');
    const vote4 = timeoutInputs.find(input => input.signerId === '4');
    expect(vote2?.leaderTimeoutVote?.nextLeaderId).toBe('2');
    expect(vote3?.leaderTimeoutVote?.nextLeaderId).toBe('2');

    const preReplayReplica = forkEntityReplicaForInput(replicas.get('2')!);
    const liveCopyReplica = forkEntityReplicaForInput(replicas.get('2')!);
    const ownVoteResult = await applyRuntimeInput(env, { runtimeTxs: [], entityInputs: [vote2!] });
    const replayEnv = createEmptyEnv('entity-leader-failover');
    replayEnv.scenarioMode = true;
    replayEnv.state.timestamp = env.state.timestamp;
    const liveDirect = await applyEntityInput(replayEnv, liveCopyReplica, vote2!);
    const replayDirect = await applyEntityInput(replayEnv, preReplayReplica, ownVoteResult.appliedRuntimeInput.entityInputs[0]!);
    expect(replayDirect.outputs).toEqual(liveDirect.outputs);
    expect(replayDirect.outputs.filter(o => o.leaderTimeoutVote)).toHaveLength(3);
    expect(replayDirect.workingReplica.lastConsensusProgressAt).toBe(env.state.timestamp);
    const voteFrom3 = await applyEntityInput(env, replicas.get('3')!, vote3!);
    const voteFrom4 = await applyEntityInput(env, replicas.get('4')!, vote4!);
    const canonicalOwnVote = ownVoteResult.appliedRuntimeInput.entityInputs[0]?.leaderTimeoutVote;
    expect(canonicalOwnVote?.signature).toMatch(/^0x[0-9a-f]+$/i);
    expect(verifyAccountSignature(
      env,
      '2',
      hashEntityLeaderVoteBody(canonicalOwnVote!),
      canonicalOwnVote!.signature,
    )).toBe(true);
    expect(voteFrom3.outcome.kind).toBe('committed');
    const deliveredVote3 = voteFrom3.outputs.find(output => output.signerId === '2');
    expect(deliveredVote3?.leaderTimeoutVote?.signature).toMatch(/^0x[0-9a-f]+$/i);
    expect(verifyAccountSignature(
      env,
      '3',
      hashEntityLeaderVoteBody(deliveredVote3!.leaderTimeoutVote!),
      deliveredVote3!.leaderTimeoutVote!.signature,
    )).toBe(true);

    const ownVoteReplica = env.state.eReplicas.get(`${base.entityId}:2`);
    if (!ownVoteReplica) throw new Error('TEST_LOCAL_LEADER_VOTE_REPLICA_MISSING');
    const withTwoVotes = await applyEntityInput(env, ownVoteReplica, deliveredVote3!);
    const deliveredVote4 = voteFrom4.outputs.find(output => output.signerId === '2');
    const certified = await applyEntityInput(env, withTwoVotes.workingReplica, deliveredVote4!);
    expect(certified.outcome.kind).toBe('committed');
    expect(certified.workingReplica.leaderVotes?.size).toBe(3);
    expect(certified.workingReplica.pendingLeaderCertificate?.nextLeaderId).toBe('2');
    expect(certified.workingReplica.proposal?.leader).toMatchObject({ proposerSignerId: '2', view: 1 });
    expect(certified.workingReplica.candidate?.state.leaderState).toEqual({
      activeValidatorId: '2',
      view: 1,
      changedAtHeight: 1,
    });
  });

  test('ignores a delayed committed proposal without replacing the next proposal', async () => {
    const env = createEmptyEnv('entity-stale-proposal');
    env.scenarioMode = true;
    env.state.timestamp = 2_000;
    const committedState = state();
    committedState.entityId = `0x${'09'.repeat(32)}`;
    committedState.height = 1;
    const committedContext = {
      version: 1 as const,
      proposerReplicaId: `${committedState.entityId}:ceo`,
      entityId: committedState.entityId,
      proposerSignerId: 'ceo',
      parentFrameHash: 'genesis',
      height: 1,
      gossipProfiles: [],
      peerAssertions: [],
      htlc: { version: 1 as const, entries: [], originated: [] },
    };
    const committedStateRoot = computeCanonicalEntityConsensusStateHash(committedState);
    const committedAuthorityRoot = computeEntityFrameAuthorityRoot(buildEntityFrameAuthority(committedState));
    const committedHash = createEntityFrameHashFromStateRoot(
      'genesis',
      1,
      committedState.timestamp,
      [],
      [],
      committedState.entityId,
      committedStateRoot,
      committedAuthorityRoot,
      committedContext,
    );
    committedState.prevFrameHash = committedHash;
    const nextState = { ...committedState, height: 2 };
    const nextStateRoot = computeCanonicalEntityConsensusStateHash(nextState);
    const nextAuthorityRoot = computeEntityFrameAuthorityRoot(buildEntityFrameAuthority(nextState));
    const nextContext = { ...committedContext, parentFrameHash: committedHash, height: 2 };
    const nextHash = createEntityFrameHashFromStateRoot(
      committedHash,
      2,
      committedState.timestamp,
      [],
      [],
      committedState.entityId,
      nextStateRoot,
      nextAuthorityRoot,
      nextContext,
    );
    const staleFrame: EntityFrame = {
      height: 1,
      parentFrameHash: 'genesis',
      stateRoot: committedStateRoot,
      authorityRoot: committedAuthorityRoot,
      timestamp: committedState.timestamp,
      txs: [],
      events: [],
      entityContext: committedContext,
      hash: committedHash,
      leader: { proposerSignerId: 'ceo', view: 0 },
      hashesToSign: buildEntityHashesToSign(
        committedState.entityId,
        1,
        committedHash,
        [],
      ),
    };
    const nextFrame: EntityFrame = {
      height: 2,
      parentFrameHash: committedHash,
      stateRoot: nextStateRoot,
      authorityRoot: nextAuthorityRoot,
      timestamp: committedState.timestamp,
      txs: [],
      events: [],
      entityContext: nextContext,
      hash: nextHash,
      leader: { proposerSignerId: 'ceo', view: 0 },
      hashesToSign: buildEntityHashesToSign(
        committedState.entityId,
        2,
        nextHash,
        [],
      ),
    };
    const replica: EntityReplica = {
      entityId: committedState.entityId,
      signerId: 'ceo',
      entityEncPubKey: '',
      state: committedState,
      mempool: [],
      proposal: nextFrame,
      isProposer: true,
    };

    const result = await applyEntityInput(env, replica, {
      entityId: committedState.entityId,
      signerId: 'ceo',
      proposedFrame: staleFrame,
    });

    expect(result.outcome).toEqual({ kind: 'noop', reason: 'PROPOSAL_ALREADY_COMMITTED' });
    expect(result.workingReplica.state.height).toBe(1);
    expect(result.workingReplica.proposal?.hash).toBe(nextHash);
  });

  test('failover relays an exact prepared J-certified frame and rejects catch-up drift', async () => {
    const proposerEnv = createEmptyEnv('entity-j-prepared-proposer');
    const failoverEnv = createEmptyEnv('entity-j-prepared-failover');
    const validatorEnv = createEmptyEnv('entity-j-prepared-validator');
    const observerEnv = createEmptyEnv('entity-j-prepared-observer');
    for (const env of [proposerEnv, failoverEnv, validatorEnv, observerEnv]) {
      env.scenarioMode = true;
      env.quietRuntimeLogs = true;
      env.state.timestamp = 20_000;
    }
    const installKey = (env: RuntimeReplica, label: string): string => {
      const signerId = deriveSignerAddressSync(env.runtimeSeed!, label).toLowerCase();
      registerSignerKey(env, signerId, deriveSignerKeySync(env.runtimeSeed!, label));
      return signerId;
    };
    const proposerId = installKey(proposerEnv, 'proposer');
    const failoverId = installKey(failoverEnv, 'failover');
    const validatorId = installKey(validatorEnv, 'validator');
    const observerId = installKey(observerEnv, 'observer');
    const validators = [proposerId, failoverId, validatorId, observerId];
    const depositoryAddress = `0x${'a1'.repeat(20)}`;
    const jurisdictionRef = `stack:31337:${depositoryAddress}`;
    const jBlockHash = (height: number): string => `0x${height.toString(16).padStart(64, '0')}`;
    const board: ConsensusConfig = {
      mode: 'proposer-based',
      threshold: 3n,
      validators,
      shares: Object.fromEntries(validators.map((signerId) => [signerId, 1n])),
      jurisdiction: {
        name: 'PreparedFailoverJ',
        address: 'http://127.0.0.1:8545',
        chainId: 31337,
        depositoryAddress,
        entityRegistryAddress: `0x${'a2'.repeat(20)}`,
        registrationBlock: 1,
      },
    };
    const base = state();
    base.entityId = hashBoard(encodeBoard(board, proposerEnv)).toLowerCase();
    const sharedEncPriv = hexlify(deriveSignerKeySync(proposerEnv.runtimeSeed!, `entity-enc:${base.entityId}`));
    base.entityEncryptionPublicKey = deriveEntityEncryptionPublicKey(sharedEncPriv, base.entityId);
    for (const targetEnv of [proposerEnv, failoverEnv, validatorEnv, observerEnv]) {
      provisionEntityEncryptionKey(targetEnv, base.entityId, sharedEncPriv);
    }
    base.height = 0;
    base.timestamp = 0;
    base.prevFrameHash = undefined;
    base.config = board;
    base.lastFinalizedJHeight = 10;
    base.jBlockChain = [];
    base.jHistoryFinality = {
      jurisdictionRef,
      baseHeight: 0,
      finalizedThroughHeight: 10,
      tipBlockHash: jBlockHash(10),
      eventHistoryRoot: EMPTY_J_HISTORY_ROOT,
      proposerSignerId: proposerId,
      proposerSignature: '0xgenesis',
      entityHeight: 0,
    };
    const reserveEvent: JurisdictionEvent = {
      blockNumber: 11,
      blockHash: jBlockHash(11),
      transactionHash: `0x${'a3'.repeat(32)}`,
      logIndex: 0,
      type: 'ReserveUpdated',
      data: { entity: base.entityId, tokenId: 1, newBalance: '111' },
    };
    const history = (): ValidatorJHistory => recordValidatorJHistory(undefined, {
      jurisdictionRef,
      scannedThroughHeight: 11,
      tipBlockHash: jBlockHash(11),
      headers: [10, 11].map((jHeight) => ({ jHeight, jBlockHash: jBlockHash(jHeight) })),
      blocks: [{
        jurisdictionRef,
        jHeight: 11,
        jBlockHash: jBlockHash(11),
        eventsHash: canonicalJurisdictionEventsHash([reserveEvent]),
        events: [reserveEvent],
      }],
    });
    const replicaFor = (signerId: string): EntityReplica => ({
      entityId: base.entityId,
      signerId,
      entityEncPubKey: '',
      state: createEntityFrameCandidateState(base),
      mempool: [],
      isProposer: signerId === proposerId,
      jHistory: history(),
    });
    const signerEnvs = new Map<string, RuntimeReplica>([
      [proposerId, proposerEnv],
      [failoverId, failoverEnv],
      [validatorId, validatorEnv],
      [observerId, observerEnv],
    ]);
    const heads = new Map(validators.map((signerId) => {
      const head = buildLocalJPrefixAttestation(signerEnvs.get(signerId)!, replicaFor(signerId));
      if (!head) throw new Error(`TEST_J_PREPARED_HEAD_MISSING:${signerId}`);
      return [signerId, head];
    }));
    const certificate = buildJPrefixCertificate(base, heads);
    if (!certificate) throw new Error('TEST_J_PREPARED_CERTIFICATE_MISSING');
    const proposerReplica = replicaFor(proposerId);
    proposerReplica.jPrefixRound = mergeJPrefixAttestations(proposerEnv, base, undefined, heads);
    const preparedTxs: EntityTx[] = [
      buildCertifiedJPrefixTx(proposerEnv, proposerReplica, certificate, proposerId),
    ];
    const preparedTimestamp = 10_000;
    const replay = await applyEntityFrameWithMaterializedTestInfraContext(proposerEnv, base, preparedTxs, preparedTimestamp);
    const preparedState: EntityState = {
      ...replay.newState,
      entityId: base.entityId,
      height: 1,
      timestamp: preparedTimestamp,
      leaderState: getEntityLeaderState(base),
    };
    const preparedHash = await createEntityFrameHash(
      'genesis',
      1,
      preparedTimestamp,
      preparedTxs,
      preparedState,
      replay.entityContext,
      certificate,
      replay.events,
    );
    const hashesToSign = buildEntityHashesToSign(
      base.entityId, 1, preparedHash, collectBoardHashes(preparedState, preparedHash, replay.collectedHashes));
    const prepared: EntityFrame = {
      height: 1,
      parentFrameHash: 'genesis',
      stateRoot: computeCanonicalEntityConsensusStateHash(preparedState),
      authorityRoot: computeEntityFrameAuthorityRoot(buildEntityFrameAuthority(preparedState)),
      timestamp: preparedTimestamp,
      txs: structuredClone(preparedTxs),
      events: structuredClone(replay.events),
      entityContext: replay.entityContext,
      hash: preparedHash,
      leader: { proposerSignerId: proposerId, view: 0 },
      jPrefixCertificate: structuredClone(certificate),
      hashesToSign,
      collectedSigs: new Map(),
    };
    const prepareQC = buildTestPrepareQC(
      proposerEnv,
      signerId => signerEnvs.get(signerId)!,
      base,
      prepared,
      [proposerId, failoverId, validatorId],
      0,
    );
    const preparedEvidence = buildPreparedFrameEvidence(prepared);
    const failoverReplica = replicaFor(failoverId);
    failoverReplica.lockedFrame = structuredClone(preparedEvidence);
    failoverReplica.lockedQC = structuredClone(prepareQC);
    failoverReplica.candidate = {
      frameHash: preparedHash,
      height: 1,
      state: createEntityFrameCandidateState(preparedState),
      outputs: structuredClone(replay.outputs),
      jOutputs: structuredClone(replay.jOutputs),
      hashesToSign: structuredClone(hashesToSign),
      candidateEffects: structuredClone(replay.candidateEffects),
      storageChanges: structuredClone(replay.storageChanges),
    };
    failoverReplica.jPrefixRound = mergeJPrefixAttestations(failoverEnv, base, undefined, heads);
    failoverReplica.lastConsensusProgressAt = 0;
    const voteBody = buildEntityLeaderVoteBody(base);
    let failover = { workingReplica: failoverReplica, outputs: [] as EntityInput[] };
    for (const voterId of [failoverId, validatorId, observerId]) {
      const vote = {
        ...voteBody,
        voterId,
        ...(voterId === failoverId
          ? { preparedFrame: structuredClone(preparedEvidence), highQC: structuredClone(prepareQC) }
          : {}),
        signature: '',
      };
      vote.signature = signAccountFrame(
        signerEnvs.get(voterId)!,
        voterId,
        hashEntityLeaderVoteBody(vote),
      );
      failover = await applyEntityInput(failoverEnv, failover.workingReplica, {
        entityId: base.entityId,
        signerId: failoverId,
        leaderTimeoutVote: vote,
      });
    }
    // The same certificate on a leader whose watcher has not reached block 11.
    const lagging = await applyEntityInput(failoverEnv, {
      ...forkEntityReplicaForInput(failoverReplica),
      pendingLeaderCertificate: structuredClone(failover.workingReplica.pendingLeaderCertificate!),
      jHistory: recordValidatorJHistory(undefined, {
        jurisdictionRef, scannedThroughHeight: 10, tipBlockHash: jBlockHash(10),
        headers: [{ jHeight: 10, jBlockHash: jBlockHash(10) }], blocks: [],
      }),
    }, { entityId: base.entityId, signerId: failoverId, entityTxs: [] });
    expect(lagging.outcome).toEqual({ kind: 'committed' });
    expect(lagging.outputs.some(output => output.proposedFrame)).toBe(false);
    expect(lagging.workingReplica.pendingLeaderCertificate?.preparedFrameHash).toBe(preparedHash);

    const relayed = failover.outputs.find((output) =>
      output.signerId === validatorId && output.proposedFrame?.hash === preparedHash
    );
    if (!relayed?.proposedFrame) throw new Error('TEST_J_PREPARED_RELAY_MISSING');
    expect(relayed.proposedFrame.jPrefixCertificate).toEqual(certificate);
    expect(relayed.proposedFrame.txs).toEqual(preparedTxs);

    const nodes = new Map([
      [failoverId.toLowerCase(), { env: failoverEnv, replica: failover.workingReplica }],
      [validatorId.toLowerCase(), { env: validatorEnv, replica: replicaFor(validatorId) }],
      [observerId.toLowerCase(), { env: observerEnv, replica: replicaFor(observerId) }],
    ]);
    await deliverBftOutputs(nodes, failover.outputs);
    const committedFailover = nodes.get(failoverId.toLowerCase())!.replica;
    const committedValidator = nodes.get(validatorId.toLowerCase())!.replica;
    expect(committedFailover.state.height).toBe(1);
    expect(committedFailover.state.lastFinalizedJHeight).toBe(11);
    expect(committedFailover.state.reserves.get(1)).toBe(111n);
    expect(committedValidator.state.height).toBe(1);
    expect(committedValidator.state.lastFinalizedJHeight).toBe(11);
    expect(committedValidator.state.reserves.get(1)).toBe(111n);

    const assertRelayRejected = async (frame: EntityFrame): Promise<void> => {
      const result = await applyEntityInput(observerEnv, replicaFor(observerId), {
        entityId: base.entityId,
        signerId: observerId,
        proposedFrame: frame,
      });
      expect(result.outcome.kind).toBe('rejected');
      expect(result.workingReplica.state.height).toBe(0);
      expect(result.workingReplica.lockedFrame).toBeUndefined();
    };
    const missingCertificate = structuredClone(relayed.proposedFrame);
    delete missingCertificate.jPrefixCertificate;
    await assertRelayRejected(missingCertificate);
    const differentCertificate = structuredClone(relayed.proposedFrame);
    differentCertificate.jPrefixCertificate!.selected.tipBlockHash = `0x${'ff'.repeat(32)}`;
    await assertRelayRejected(differentCertificate);
    const differentEvents = structuredClone(relayed.proposedFrame);
    differentEvents.events.push({ type: 'status', message: 'unsigned display forgery' });
    await assertRelayRejected(differentEvents);
    const differentRange = structuredClone(relayed.proposedFrame);
    const rangeTx = differentRange.txs.find((tx) => tx.type === 'j_event');
    if (!rangeTx || rangeTx.type !== 'j_event') throw new Error('TEST_J_PREPARED_RANGE_MISSING');
    const rangeEvent = rangeTx.data.blocks[0]?.events[0];
    if (!rangeEvent || rangeEvent.type !== 'ReserveUpdated') throw new Error('TEST_J_PREPARED_EVENT_MISSING');
    rangeEvent.data.newBalance = '999';
    await assertRelayRejected(differentRange);
  });

  test('re-proposes the locked prepared frame instead of signing a conflicting failover frame', async () => {
    const env = createEmptyEnv('entity-prepared-failover');
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    env.state.timestamp = 20_000;
    const proposerId = deriveSignerAddressSync(env.runtimeSeed!, '1').toLowerCase();
    const board: ConsensusConfig = {
      mode: 'proposer-based',
      threshold: 3n,
      validators: [proposerId, '2', '3', '4'],
      shares: { [proposerId]: 1n, '2': 1n, '3': 1n, '4': 1n },
      jurisdiction: leaderTestJurisdiction,
    };
    const base = state();
    base.entityId = hashBoard(encodeBoard(board, env)).toLowerCase();
    base.entityEncryptionPublicKey = provisionTestEntityEncryptionKey(env, base.entityId);
    base.height = 0;
    base.timestamp = 0;
    base.prevFrameHash = undefined;
    base.config = board;
    const preparedTimestamp = 10_000;
    const preparedUserTxs: EntityTx[] = [{
      type: 'chat',
      data: {
        from: proposerId,
        message: 'prepared payload alpha',
      },
    }];
    const preparedTxs: EntityTx[] = [signedEntityCommandTx(
      buildSignedEntityCommand(env, base, proposerId, preparedUserTxs),
    )];
    const preparedResult = await applyEntityFrameWithMaterializedTestInfraContext(env, base, preparedTxs, preparedTimestamp);
    const preparedState: EntityState = {
      ...preparedResult.newState,
      entityId: base.entityId,
      height: 1,
      timestamp: preparedTimestamp,
      leaderState: getEntityLeaderState(base),
    };
    const preparedStateRoot = computeCanonicalEntityConsensusStateHash(preparedState);
    const preparedAuthorityRoot = computeEntityFrameAuthorityRoot(buildEntityFrameAuthority(preparedState));
    const preparedHash = await createEntityFrameHash(
      'genesis',
      1,
      preparedTimestamp,
      preparedTxs,
      preparedState,
      preparedResult.entityContext,
      undefined,
      preparedResult.events,
    );
    const preparedManifest = buildEntityHashesToSign(
      base.entityId,
      1,
      preparedHash,
      collectBoardHashes(preparedState, preparedHash, preparedResult.collectedHashes),
    );
    const prepared: EntityFrame = {
      height: 1,
      parentFrameHash: 'genesis',
      stateRoot: preparedStateRoot,
      authorityRoot: preparedAuthorityRoot,
      timestamp: preparedTimestamp,
      txs: structuredClone(preparedTxs),
      events: structuredClone(preparedResult.events),
      entityContext: preparedResult.entityContext,
      hash: preparedHash,
      leader: { proposerSignerId: proposerId, view: 0 },
      hashesToSign: preparedManifest,
      collectedSigs: new Map(),
    };
    const preparedEvidence = buildPreparedFrameEvidence(prepared);
    const prepareQC = buildTestPrepareQC(env, () => env, base, prepared, [proposerId, '2', '3'], 0);
    const replica: EntityReplica = {
      entityId: base.entityId,
      signerId: '2',
      entityEncPubKey: '',
      state: createEntityFrameCandidateState(base),
      mempool: [signedEntityCommandTx(buildSignedEntityCommand(env, base, '2', [{
        type: 'chat',
        data: { from: '2', message: 'must not create F1' },
      }]))],
      lockedFrame: structuredClone(preparedEvidence),
      lockedQC: structuredClone(prepareQC),
      candidate: {
        frameHash: preparedHash,
        height: 1,
        state: createEntityFrameCandidateState(preparedState),
        outputs: structuredClone(preparedResult.outputs),
        jOutputs: structuredClone(preparedResult.jOutputs),
        hashesToSign: structuredClone(preparedManifest),
        candidateEffects: structuredClone(preparedResult.candidateEffects),
        storageChanges: structuredClone(preparedResult.storageChanges),
      },
      isProposer: false,
      lastConsensusProgressAt: 0,
    };
    env.state.eReplicas.set(`${base.entityId}:2`, replica);
    refreshScheduledWakeIndex(env);
    const preparedTimeout = createDueScheduledWakeInputs(env, env.state.timestamp)
      .find(input => input.signerId === '2');
    expect(preparedTimeout?.leaderTimeoutVote?.preparedFrame?.hash).toBe(preparedHash);
    expect(preparedTimeout?.leaderTimeoutVote?.highQC?.frameHash).toBe(preparedHash);
    expect(preparedTimeout?.leaderTimeoutVote?.highQC?.votes.size).toBe(3);
    const commonVote = buildEntityLeaderVoteBody(base);
    const vote2 = {
      ...commonVote,
      voterId: '2',
      preparedFrame: structuredClone(preparedEvidence),
      highQC: structuredClone(prepareQC),
      signature: '',
    };
    vote2.signature = signAccountFrame(env, '2', hashEntityLeaderVoteBody(vote2));
    const providerMutatedVote = structuredClone(vote2);
    const providerMutatedCommand = providerMutatedVote.preparedFrame?.txs[0];
    const providerMutatedTx = providerMutatedCommand?.type === 'entityCommand'
      ? providerMutatedCommand.data.txs[0]
      : undefined;
    if (providerMutatedTx?.type !== 'chat') {
      throw new Error('TEST_PREPARED_CHAT_MISSING');
    }
    providerMutatedTx.data.message = 'prepared payload beta';
    expect(hashEntityLeaderVoteBody(providerMutatedVote)).not.toBe(hashEntityLeaderVoteBody(vote2));
    expect(verifyAccountSignature(
      env,
      '2',
      hashEntityLeaderVoteBody(providerMutatedVote),
      vote2.signature,
    )).toBe(false);
    const vote3 = {
      ...commonVote,
      voterId: '3',
      signature: '',
    };
    vote3.signature = signAccountFrame(env, '3', hashEntityLeaderVoteBody(vote3));
    const vote4 = {
      ...commonVote,
      voterId: '4',
      signature: '',
    };
    vote4.signature = signAccountFrame(env, '4', hashEntityLeaderVoteBody(vote4));

    const conflictingTimestamp = preparedTimestamp + 1;
    const conflictingResult = await applyEntityFrameWithMaterializedTestInfraContext(env, base, [], conflictingTimestamp);
    const conflictingState: EntityState = {
      ...conflictingResult.newState,
      entityId: base.entityId,
      height: 1,
      timestamp: conflictingTimestamp,
      leaderState: getEntityLeaderState(base),
    };
    const conflictingStateRoot = computeCanonicalEntityConsensusStateHash(conflictingState);
    const conflictingAuthorityRoot = computeEntityFrameAuthorityRoot(buildEntityFrameAuthority(conflictingState));
    const conflictingHash = await createEntityFrameHash(
      'genesis',
      1,
      conflictingTimestamp,
      [],
      conflictingState,
      conflictingResult.entityContext,
    );
    const conflictingManifest = buildEntityHashesToSign(
      base.entityId,
      1,
      conflictingHash,
      collectBoardHashes(conflictingState, conflictingHash, conflictingResult.collectedHashes),
    );
    const conflictingPrepared: EntityFrame = {
      height: 1,
      parentFrameHash: 'genesis',
      stateRoot: conflictingStateRoot,
      authorityRoot: conflictingAuthorityRoot,
      timestamp: conflictingTimestamp,
      txs: [],
      events: [],
      entityContext: conflictingResult.entityContext,
      hash: conflictingHash,
      leader: { proposerSignerId: proposerId, view: 0 },
      hashesToSign: conflictingManifest,
      collectedSigs: new Map(),
    };
    const conflictingEvidence = buildPreparedFrameEvidence(conflictingPrepared);
    const conflictingPrepareQC = buildTestPrepareQC(
      env,
      () => env,
      base,
      conflictingPrepared,
      [proposerId, '2', '3'],
      0,
    );
    const conflictVotes = [
      {
        ...commonVote,
        voterId: '2',
        preparedFrame: structuredClone(preparedEvidence),
        highQC: structuredClone(prepareQC),
        signature: '',
      },
      {
        ...commonVote,
        voterId: '3',
        preparedFrame: conflictingEvidence,
        highQC: conflictingPrepareQC,
        signature: '',
      },
      { ...commonVote, voterId: '4', signature: '' },
    ];
    for (const conflictVote of conflictVotes) {
      conflictVote.signature = signAccountFrame(
        env,
        conflictVote.voterId,
        hashEntityLeaderVoteBody(conflictVote),
      );
    }
    let conflictAttempt = { workingReplica: forkEntityReplicaForInput(replica) };
    for (const conflictVote of conflictVotes) {
      conflictAttempt = await applyEntityInput(env, conflictAttempt.workingReplica, {
        entityId: base.entityId,
        signerId: '2',
        leaderTimeoutVote: conflictVote,
      });
    }
    expect(conflictAttempt.outcome).toEqual({
      kind: 'rejected',
      code: 'LEADER_PREPARED_CERTIFICATE_REJECTED',
    });
    expect(conflictAttempt.workingReplica.state.height).toBe(0);
    expect(conflictAttempt.workingReplica.pendingLeaderCertificate).toBeUndefined();

    const forgedQC = structuredClone(prepareQC);
    forgedQC.votes.set('2', forgedQC.votes.get('3')!);
    const forgedVote = {
      ...commonVote, voterId: '3', preparedFrame: structuredClone(preparedEvidence), highQC: forgedQC, signature: '',
    };
    forgedVote.signature = signAccountFrame(env, '3', hashEntityLeaderVoteBody(forgedVote));
    // One validator's forged evidence or far-future view costs only its own vote:
    // the honest votes for the next view still certify it.
    const farView = { ...commonVote, fromView: 99_999_999, toView: 100_000_000 };
    const farVote = {
      ...farView,
      previousLeaderId: ['2', '3', '4'][(farView.fromView - 1) % 3]!,
      nextLeaderId: ['2', '3', '4'][(farView.toView - 1) % 3]!,
      voterId: '3',
      signature: '',
    };
    farVote.signature = signAccountFrame(env, '3', hashEntityLeaderVoteBody(farVote));
    const proposerVote = { ...commonVote, voterId: proposerId, signature: '' };
    proposerVote.signature = signAccountFrame(env, proposerId, hashEntityLeaderVoteBody(proposerVote));
    for (const [hostile, outcome] of [
      [forgedVote, { kind: 'rejected', code: 'LEADER_TIMEOUT_EVIDENCE_INVALID' }],
      [farVote, { kind: 'committed' }],
    ] as const) {
      let attempt = await applyEntityInput(env, forkEntityReplicaForInput(replica), {
        entityId: base.entityId, signerId: '2', leaderTimeoutVote: hostile,
      });
      expect(attempt.outcome).toEqual(outcome);
      for (const honest of [vote2, vote4, proposerVote]) {
        attempt = await applyEntityInput(env, attempt.workingReplica, {
          entityId: base.entityId, signerId: '2', leaderTimeoutVote: structuredClone(honest),
        });
        expect(attempt.outcome).toEqual({ kind: 'committed' });
      }
      expect(attempt.workingReplica.pendingLeaderCertificate?.toView).toBe(1);
      expect([...attempt.workingReplica.pendingLeaderCertificate?.votes.keys() ?? []])
        .toEqual([proposerId, '2', '4'].sort());
    }

    const first = await applyEntityInput(env, replica, {
      entityId: base.entityId,
      signerId: '2',
      leaderTimeoutVote: vote2,
    });
    const duplicate = await applyEntityInput(env, first.workingReplica, {
      entityId: base.entityId,
      signerId: '2',
      leaderTimeoutVote: structuredClone(vote2),
    });
    expect(duplicate.workingReplica.leaderVotes?.size).toBe(1);
    const second = await applyEntityInput(env, duplicate.workingReplica, {
      entityId: base.entityId,
      signerId: '2',
      leaderTimeoutVote: vote3,
    });
    const certified = await applyEntityInput(env, second.workingReplica, {
      entityId: base.entityId,
      signerId: '2',
      leaderTimeoutVote: vote4,
    });

    expect(certified.workingReplica.pendingLeaderCertificate?.preparedFrameHash).toBe(preparedHash);
    expect(certified.outputs.some(output => output.proposedFrame?.hash === preparedHash)).toBe(true);
    expect(Array.from(certified.workingReplica.pendingLeaderCertificate?.votes.keys() ?? []))
      .toEqual(['2', '3', '4']);

    const replicaAt = (signerId: string): EntityReplica => ({
      entityId: base.entityId,
      signerId,
      entityEncPubKey: '',
      state: createEntityFrameCandidateState(base),
      mempool: [],
      isProposer: signerId === proposerId,
    });
    const bftNodes = new Map([
      ['2', { env, replica: certified.workingReplica }],
      ['3', { env, replica: replicaAt('3') }],
      ['4', { env, replica: replicaAt('4') }],
    ]);
    const relayPump = await deliverBftOutputs(bftNodes, certified.outputs);
    const committedTwo = bftNodes.get('2')!.replica;
    expect(committedTwo.state.height).toBe(1);
    expect(committedTwo.state.prevFrameHash).toBe(preparedHash);
    expect(committedTwo.pendingLeaderCertificate?.preparedFrameHash).toBe(preparedHash);
    expect(committedTwo.state.leaderState).toEqual(getEntityLeaderState(base));
    expect(await createEntityFrameHash(
      'genesis',
      1,
      preparedTimestamp,
      preparedTxs,
      committedTwo.state,
      preparedResult.entityContext,
    )).toBe(preparedHash);

    // Every watcher sees a deposit after F0 got its PrepareQC. F0 must still be
    // relayed and committed, or no later frame can ever carry the deposit.
    const jurisdictionRef = `stack:${leaderTestJurisdiction.chainId}:${leaderTestJurisdiction.depositoryAddress}`;
    const depositHeight = base.lastFinalizedJHeight + 1;
    const depositHash = `0x${'d7'.repeat(32)}`;
    const deposit: JurisdictionEvent = {
      blockNumber: depositHeight, blockHash: depositHash, transactionHash: `0x${'d8'.repeat(32)}`, logIndex: 0,
      type: 'ReserveUpdated', data: { entity: base.entityId, tokenId: 1, newBalance: '111' },
    };
    const sawDeposit = (observer: EntityReplica): EntityReplica => ({
      ...observer,
      jHistory: recordValidatorJHistory(undefined, {
        jurisdictionRef, scannedThroughHeight: depositHeight, tipBlockHash: depositHash,
        headers: [{ jHeight: depositHeight, jBlockHash: depositHash }],
        blocks: [{
          jurisdictionRef, jHeight: depositHeight, jBlockHash: depositHash,
          eventsHash: canonicalJurisdictionEventsHash([deposit]), events: [deposit],
        }],
      }),
    });
    let ahead = { workingReplica: sawDeposit(forkEntityReplicaForInput(replica)), outputs: [] as EntityInput[] };
    for (const vote of [vote2, vote3, vote4]) {
      ahead = await applyEntityInput(env, ahead.workingReplica, {
        entityId: base.entityId, signerId: '2', leaderTimeoutVote: structuredClone(vote),
      });
    }
    const aheadNodes = new Map([
      ['2', { env, replica: ahead.workingReplica }],
      ['3', { env, replica: sawDeposit(replicaAt('3')) }],
      ['4', { env, replica: sawDeposit(replicaAt('4')) }],
    ]);
    await deliverBftOutputs(aheadNodes, ahead.outputs);
    for (const node of aheadNodes.values()) expect(node.replica.state.prevFrameHash).toBe(preparedHash);

    let reordered = { workingReplica: forkEntityReplicaForInput(replica) };
    for (const vote of [vote4, vote2, vote3]) {
      reordered = await applyEntityInput(env, reordered.workingReplica, {
        entityId: base.entityId,
        signerId: '2',
        leaderTimeoutVote: structuredClone(vote),
      });
    }
    expect(reordered.workingReplica.pendingLeaderCertificate?.preparedFrameHash).toBe(preparedHash);
    expect(Array.from(reordered.workingReplica.pendingLeaderCertificate?.votes.keys() ?? []))
      .toEqual(['2', '3', '4']);

    const restored = validateEntityReplica(forkEntityReplicaForInput(committedTwo));
    expect(restored.pendingLeaderCertificate?.preparedFrameHash).toBe(preparedHash);
    const transitionBody = buildEntityLeaderVoteBody(restored.state);
    let transition = { ...certified, workingReplica: restored };
    for (const voterId of ['2', '3', '4']) {
      const transitionVote = {
        ...transitionBody,
        voterId,
        signature: '',
      };
      transitionVote.signature = signAccountFrame(env, voterId, hashEntityLeaderVoteBody(transitionVote));
      transition = await applyEntityInput(env, transition.workingReplica, {
        entityId: base.entityId,
        signerId: '2',
        leaderTimeoutVote: transitionVote,
      });
    }
    const transitionProposal = transition.workingReplica.proposal;
    if (!transitionProposal?.hashesToSign) throw new Error('TEST_LEADER_TRANSITION_PROPOSAL_MISSING');
    expect(transitionProposal.height).toBe(2);
    expect(transition.workingReplica.candidate?.state.leaderState).toEqual({
      activeValidatorId: '2',
      view: 1,
      changedAtHeight: 2,
    });
    const height2Nodes = new Map([
      ['2', { env, replica: transition.workingReplica }],
      ['3', { env, replica: bftNodes.get('3')!.replica }],
      ['4', { env, replica: bftNodes.get('4')!.replica }],
    ]);
    await deliverBftOutputs(height2Nodes, transition.outputs);
    const committedHeight2 = height2Nodes.get('2')!.replica;
    expect(committedHeight2.state.height).toBe(2);
    expect(committedHeight2.state.leaderState?.activeValidatorId).toBe('2');
    const heightTwoHash = committedHeight2.state.prevFrameHash;
    const certifiedHeight1Commit = relayPump.allOutputs.find(
      output => output.proposedFrame?.hash === preparedHash && Boolean(output.proposedFrame.hankos?.length),
    );
    if (!certifiedHeight1Commit?.proposedFrame) throw new Error('TEST_HEIGHT1_COMMIT_MISSING');
    const delayedOldCommit = await applyEntityInput(env, committedHeight2, {
      entityId: base.entityId,
      signerId: '2',
      proposedFrame: structuredClone(certifiedHeight1Commit.proposedFrame),
    });
    expect(delayedOldCommit.outcome).toEqual({ kind: 'noop', reason: 'COMMIT_STALE' });
    expect(delayedOldCommit.workingReplica.state.height).toBe(2);
    expect(delayedOldCommit.workingReplica.state.prevFrameHash).toBe(heightTwoHash);
    expect(delayedOldCommit.workingReplica.state.leaderState?.activeValidatorId).toBe('2');

    // The relay keeps the committed CEO in office and leaves it holding the
    // height-1 relay certificate. Its height-2 frame must not carry that
    // certificate, or every validator rejects the frame as a leader change.
    const commitRelayed = async (signerId: string) => {
      const relayed = relayPump.allOutputs.find(output =>
        output.proposedFrame?.hash === preparedHash && output.proposedFrame.hankos?.length
      );
      if (!relayed) throw new Error(`TEST_RELAYED_FRAME_MISSING:${signerId}`);
      const committed = await applyEntityInput(env, replicaAt(signerId), {
        ...structuredClone(relayed),
        signerId,
      });
      expect(committed.workingReplica.state.height).toBe(1);
      return committed.workingReplica;
    };
    const ceo = await commitRelayed(proposerId);
    expect(ceo.pendingLeaderCertificate?.targetHeight).toBe(1);
    expect(ceo.state.leaderState).toEqual(getEntityLeaderState(base));
    const ceoProposal = await applyEntityInput(env, ceo, {
      entityId: base.entityId,
      signerId: proposerId,
      entityTxs: [signedEntityCommandTx(buildSignedEntityCommand(env, ceo.state, proposerId, [{
        type: 'chat',
        data: { from: proposerId, message: 'first frame after the relay' },
      }]))],
    });
    const heightTwo = ceoProposal.workingReplica.proposal;
    if (!heightTwo) throw new Error('TEST_POST_RELAY_PROPOSAL_MISSING');
    expect(heightTwo.height).toBe(2);
    expect(heightTwo.leader).toMatchObject({ proposerSignerId: proposerId, view: 0 });
    expect(heightTwo.leader.certificate).toBeUndefined();
    expect(heightTwo.leader.relayCertificate).toBeUndefined();
    expect(ceoProposal.workingReplica.candidate?.state.leaderState).toEqual(ceo.state.leaderState);
    const sentToValidator = ceoProposal.outputs.find(output =>
      output.signerId === '3' && output.proposedFrame?.hash === heightTwo.hash
    );
    if (!sentToValidator) throw new Error('TEST_POST_RELAY_PROPOSAL_NOT_SENT');
    const validatorVote = await applyEntityInput(env, await commitRelayed('3'), sentToValidator);
    expect(validatorVote.outcome.kind).toBe('committed');
    expect(validatorVote.workingReplica.bftRound?.frameHash).toBe(heightTwo.hash);
  });

  test('elects a second successor and commits after two consecutive leader failures (B2)', async () => {
    const env = createEmptyEnv('entity-leader-double-failover');
    env.scenarioMode = true;
    env.state.timestamp = 1_000;
    const v1 = deriveSignerAddressSync(env.runtimeSeed!, '1').toLowerCase();
    const validators = [v1, '2', '3', '4', '5', '6', '7'] as const;
    const [, v2, v3, v4, v5, v6, v7] = validators;
    const quorum = [v3, v4, v5, v6, v7];
    expect(v2).toBe('2');
    const baseConfig: ConsensusConfig = {
      mode: 'proposer-based',
      threshold: 5n,
      validators: [...validators],
      shares: Object.fromEntries(validators.map(v => [v, 1n])),
      jurisdiction: leaderTestJurisdiction,
    };
    const boardHash = hashBoard(encodeBoard(baseConfig, env)).toLowerCase();
    const base: EntityState = {
      entityId: boardHash,
      entityEncryptionPublicKey: provisionTestEntityEncryptionKey(env, boardHash),
      height: 0,
      timestamp: 1_000,
      nonces: new Map(),
      proposals: new Map(),
      config: baseConfig,
      reserves: new Map(),
      accounts: PersistentEntityAccountMap.empty(boardHash, computeEntityAccountValueHash),
      lastFinalizedJHeight: 0,
      profile: { name: '', isHub: false, avatar: '', bio: '', website: '' },
      paybook: { entries: new Map(), feesEarned: 0n },
    };
    const pendingTx = signedEntityCommandTx(
      buildSignedEntityCommand(env, base, v3, [{ type: 'chat', data: { from: v3, message: 'recover twice' } }]),
    );
    const replicaFor = (signerId: string): EntityReplica => ({
      entityId: base.entityId,
      signerId,
      entityEncPubKey: '',
      state: createEntityFrameCandidateState(base),
      mempool: [structuredClone(pendingTx)],
      isProposer: signerId === v1,
      lastConsensusProgressAt: 1_000,
    });
    const replicas = new Map(validators.map(signerId => [signerId, replicaFor(signerId)]));
    for (const [signerId, replica] of replicas) {
      env.state.eReplicas.set(`${base.entityId}:${signerId}`, replica);
    }

    // View 0 -> 1 failover (v1 offline): quorum {v3..v7} elects v2.
    refreshScheduledWakeIndex(env);
    expect(getNextScheduledWakeTimestamp(env)).toBe(11_000);
    const view1TimeoutInputs = createDueScheduledWakeInputs(env, 11_000).filter(input =>
      quorum.includes(input.signerId),
    );
    expect(view1TimeoutInputs.map(i => i.signerId).sort()).toEqual([...quorum].sort());
    const view1Votes = [];
    for (const input of view1TimeoutInputs) {
      const voter = replicas.get(input.signerId)!;
      const res = await applyEntityInput(env, voter, input);
      replicas.set(input.signerId, res.workingReplica);
      const outVote = res.outputs.find(o => o.leaderTimeoutVote)?.leaderTimeoutVote;
      if (!outVote) throw new Error(`VIEW1_VOTE_MISSING:${input.signerId}`);
      expect(outVote.fromView).toBe(0);
      expect(outVote.toView).toBe(1);
      expect(outVote.previousLeaderId).toBe(v1);
      expect(outVote.nextLeaderId).toBe(v2);
      view1Votes.push(outVote);
    }
    for (const voterId of quorum) {
      let cur = replicas.get(voterId)!;
      for (const vote of view1Votes) {
        if (vote.voterId === voterId) continue;
        cur = (await applyEntityInput(env, cur, { entityId: base.entityId, signerId: voterId, leaderTimeoutVote: vote })).workingReplica;
      }
      expect(cur.pendingLeaderCertificate?.toView).toBe(1);
      expect(cur.pendingLeaderCertificate?.nextLeaderId).toBe(v2);
      replicas.set(voterId, cur);
      env.state.eReplicas.set(`${base.entityId}:${voterId}`, cur);
    }

    // View 1 -> 2 failover (v1 and v2 offline): scheduler MUST advance from view 1 to view 2 (v3).
    env.state.eReplicas.delete(`${base.entityId}:${v1}`);
    env.state.eReplicas.delete(`${base.entityId}:${v2}`);
    refreshScheduledWakeIndex(env);
    expect(getNextScheduledWakeTimestamp(env)).toBe(21_000);
    const view2Inputs = createDueScheduledWakeInputs(env, 21_000).filter(input => quorum.includes(input.signerId));
    expect(view2Inputs.map(i => i.signerId).sort()).toEqual([...quorum].sort());
    const view2Votes = [];
    for (const input of view2Inputs) {
      const voter = replicas.get(input.signerId)!;
      expect(buildReplicaLeaderVoteBody(voter).toView).toBe(2);
      const res = await applyEntityInput(env, voter, input);
      replicas.set(input.signerId, res.workingReplica);
      const outVote = res.outputs.find(o => o.leaderTimeoutVote)?.leaderTimeoutVote;
      if (!outVote) throw new Error(`VIEW2_VOTE_MISSING:${input.signerId}`);
      expect(outVote.fromView).toBe(1);
      expect(outVote.toView).toBe(2);
      expect(outVote.previousLeaderId).toBe(v2);
      expect(outVote.nextLeaderId).toBe(v3);
      view2Votes.push(outVote);
    }
    for (const voterId of quorum) {
      let cur = replicas.get(voterId)!;
      for (const vote of view2Votes) {
        if (vote.voterId === voterId) continue;
        cur = (await applyEntityInput(env, cur, { entityId: base.entityId, signerId: voterId, leaderTimeoutVote: vote })).workingReplica;
      }
      expect(cur.pendingLeaderCertificate?.toView).toBe(2);
      expect(cur.pendingLeaderCertificate?.nextLeaderId).toBe(v3);
      expect(getReplicaProposalLeader(cur).activeValidatorId).toBe(v3);
      replicas.set(voterId, cur);
    }

    // Lagging validator v7 only holds view 0 (no view-1 cert) and still must accept v3's view-2 proposal and commit.
    let v3Replica = replicas.get(v3)!;
    const proposeRes = await applyEntityInput(env, v3Replica, {
      entityId: base.entityId,
      signerId: v3,
      entityTxs: [],
    });
    v3Replica = proposeRes.workingReplica;
    const proposal = v3Replica.proposal;
    if (!proposal) throw new Error('VIEW2_PROPOSAL_MISSING');
    expect(proposal.leader.view).toBe(2);
    expect(proposal.leader.certificate?.toView).toBe(2);
    expect(proposal.leader.proposerSignerId).toBe(v3);

    const laggingValidator7 = replicaFor(v7);
    const v7Sign = await applyEntityInput(env, laggingValidator7, {
      entityId: base.entityId,
      signerId: v7,
      proposedFrame: structuredClone(proposal),
    });
    expect(v7Sign.outcome.kind).not.toBe('rejected');

    const bftNodes = new Map([
      [v3.toLowerCase(), { env, replica: v3Replica }],
      [v4.toLowerCase(), { env, replica: replicas.get(v4)! }],
      [v5.toLowerCase(), { env, replica: replicas.get(v5)! }],
      [v6.toLowerCase(), { env, replica: replicas.get(v6)! }],
      [v7.toLowerCase(), { env, replica: v7Sign.workingReplica }],
    ]);
    const initialView2Feeds = [
      { entityId: base.entityId, signerId: v3, proposedFrame: structuredClone(proposal) },
      ...[v4, v5, v6].map(signerId => ({
        entityId: base.entityId,
        signerId,
        proposedFrame: structuredClone(proposal),
      })),
    ];
    await deliverBftOutputs(bftNodes, [...initialView2Feeds, ...v7Sign.outputs]);
    v3Replica = bftNodes.get(v3.toLowerCase())!.replica;
    expect(v3Replica.state.height).toBe(1);
    expect(v3Replica.state.leaderState).toEqual({
      activeValidatorId: v3,
      view: 2,
      changedAtHeight: 1,
    });
    expect(v2).toBe('2');
  });

  test('preserves BFT prepared-frame lock across two consecutive failovers and rejects conflicting fork', async () => {
    const env = createEmptyEnv('entity-leader-b2-prepared-lock');
    env.scenarioMode = true;
    env.state.timestamp = 1_000;
    const v1 = deriveSignerAddressSync(env.runtimeSeed!, '1').toLowerCase();
    const validators = [v1, '2', '3', '4', '5', '6', '7'] as const;
    const [, v2, v3, v4, v5, v6, v7] = validators;
    const baseConfig: ConsensusConfig = {
      mode: 'proposer-based',
      threshold: 5n,
      validators: [...validators],
      shares: Object.fromEntries(validators.map(v => [v, 1n])),
      jurisdiction: leaderTestJurisdiction,
    };
    const boardHash = hashBoard(encodeBoard(baseConfig, env)).toLowerCase();
    const base: EntityState = {
      entityId: boardHash,
      entityEncryptionPublicKey: provisionTestEntityEncryptionKey(env, boardHash),
      height: 0,
      timestamp: 1_000,
      nonces: new Map(),
      proposals: new Map(),
      config: baseConfig,
      reserves: new Map(),
      accounts: PersistentEntityAccountMap.empty(boardHash, computeEntityAccountValueHash),
      lastFinalizedJHeight: 0,
      profile: { name: '', isHub: false, avatar: '', bio: '', website: '' },
      paybook: { entries: new Map(), feesEarned: 0n },
    };
    const tx0 = signedEntityCommandTx(
      buildSignedEntityCommand(env, base, v1, [{ type: 'chat', data: { from: v1, message: 'prepared F0' } }]),
    );
    const prepResult = await applyEntityFrameWithMaterializedTestInfraContext(env, base, [tx0], 1_500);
    const prepState: EntityState = { ...prepResult.newState, entityId: base.entityId, height: 1, timestamp: 1_500, leaderState: getEntityLeaderState(base) };
    const f0Hash = await createEntityFrameHash(
      'genesis',
      1,
      1_500,
      [tx0],
      prepState,
      prepResult.entityContext,
      undefined,
      prepResult.events,
    );
    const f0Manifest = buildEntityHashesToSign(base.entityId, 1, f0Hash, collectBoardHashes(prepState, f0Hash, prepResult.collectedHashes));
    const f0Locked: EntityFrame = {
      height: 1,
      parentFrameHash: 'genesis',
      stateRoot: computeCanonicalEntityConsensusStateHash(prepState),
      authorityRoot: computeEntityFrameAuthorityRoot(buildEntityFrameAuthority(prepState)),
      timestamp: 1_500,
      txs: [tx0],
      events: structuredClone(prepResult.events),
      entityContext: prepResult.entityContext,
      hash: f0Hash,
      leader: { proposerSignerId: v1, view: 0 },
      hashesToSign: f0Manifest,
      collectedSigs: new Map(),
    };
    const f0Evidence = buildPreparedFrameEvidence(f0Locked);
    const f0PrepareQC = buildTestPrepareQC(env, () => env, base, f0Locked, [v1, v3, v4, v5, v6], 0);

    const quorum = [v3, v4, v5, v6, v7];
    expect(v2).toBe('2');
    const body1 = buildEntityLeaderVoteBody(base);
    const cert1Votes = new Map(quorum.map(signerId => {
      const vote = {
        ...body1,
        voterId: signerId,
        ...(signerId === v3
          ? { preparedFrame: structuredClone(f0Evidence), highQC: structuredClone(f0PrepareQC) }
          : {}),
        signature: '',
      };
      vote.signature = signAccountFrame(env, signerId, hashEntityLeaderVoteBody(vote));
      return [signerId, vote] as const;
    }));
    const cert1 = buildEntityLeaderCertificate(body1, cert1Votes);

    // Starting already in view 1 (with locked prepared F0), view 1 -> 2 must keep F0 and relay it.
    let v3Replica: EntityReplica = {
      entityId: base.entityId,
      signerId: v3,
      entityEncPubKey: '',
      state: createEntityFrameCandidateState(base),
      mempool: [],
      lockedFrame: { ...structuredClone(f0Evidence), leader: { ...f0Evidence.leader, relayCertificate: cert1 } },
      lockedQC: structuredClone(f0PrepareQC),
      candidate: {
        frameHash: f0Hash,
        height: 1,
        state: createEntityFrameCandidateState(prepState),
        outputs: structuredClone(prepResult.outputs),
        jOutputs: structuredClone(prepResult.jOutputs),
        hashesToSign: structuredClone(f0Manifest),
        candidateEffects: structuredClone(prepResult.candidateEffects),
        storageChanges: structuredClone(prepResult.storageChanges),
      },
      pendingLeaderCertificate: cert1,
      isProposer: false,
      lastConsensusProgressAt: 10_000,
    };
    const body2 = buildReplicaLeaderVoteBody(v3Replica);
    expect(body2.fromView).toBe(1);
    expect(body2.toView).toBe(2);
    expect(body2.nextLeaderId).toBe(v3);

    const view2Votes = quorum.map(signerId => {
      const vote = {
        ...body2,
        voterId: signerId,
        ...(signerId === v3
          ? { preparedFrame: structuredClone(f0Evidence), highQC: structuredClone(f0PrepareQC) }
          : {}),
        signature: '',
      };
      vote.signature = signAccountFrame(env, signerId, hashEntityLeaderVoteBody(vote));
      return vote;
    });
    let lastRes: Awaited<ReturnType<typeof applyEntityInput>> | null = null;
    for (const vote of view2Votes) {
      lastRes = await applyEntityInput(env, v3Replica, { entityId: base.entityId, signerId: v3, leaderTimeoutVote: vote });
      v3Replica = lastRes.workingReplica;
    }
    expect(v3Replica.pendingLeaderCertificate?.toView).toBe(2);
    expect(v3Replica.pendingLeaderCertificate?.preparedFrameHash).toBe(f0Hash);

    const relayedF0 = lastRes?.outputs.find(o => o.proposedFrame?.hash === f0Hash)?.proposedFrame;
    if (!relayedF0) throw new Error('RELAYED_F0_MISSING');
    expect(relayedF0.hash).toBe(f0Hash);
    expect(relayedF0.leader.relayCertificate?.toView).toBe(2);

    const makeFreshReplica = (signerId: string): EntityReplica => ({
      entityId: base.entityId,
      signerId,
      entityEncPubKey: '',
      state: createEntityFrameCandidateState(base),
      mempool: [],
      isProposer: false,
    });
    const bftNodes = new Map([
      [v3.toLowerCase(), { env, replica: v3Replica }],
      [v4.toLowerCase(), { env, replica: makeFreshReplica(v4) }],
      [v5.toLowerCase(), { env, replica: makeFreshReplica(v5) }],
      [v6.toLowerCase(), { env, replica: makeFreshReplica(v6) }],
      [v7.toLowerCase(), { env, replica: makeFreshReplica(v7) }],
    ]);
    const pump = await deliverBftOutputs(bftNodes, lastRes?.outputs ?? []);
    v3Replica = bftNodes.get(v3.toLowerCase())!.replica;
    expect(v3Replica.state.height).toBe(1);
    expect(v3Replica.state.prevFrameHash).toBe(f0Hash);

    const certifiedCommitForValidator7 = pump.allOutputs.find(
      o => o.proposedFrame?.hash === f0Hash && Boolean(o.proposedFrame.hankos?.length),
    );
    if (!certifiedCommitForValidator7) throw new Error('CERTIFIED_COMMIT_FOR_VALIDATOR7_MISSING');
    // Lagging validator 7 at view 0 accepts certified commit F0 (with view-2 relayCertificate), and rejects a forged F1 !== F0.
    const acceptF0 = await applyEntityInput(env, makeFreshReplica(v7), {
      ...structuredClone(certifiedCommitForValidator7),
      signerId: v7,
    });
    expect(acceptF0.workingReplica.state.height).toBe(1);

    const f1State: EntityState = { ...prepState, timestamp: 1_501, leaderState: { activeValidatorId: v3, view: 2, changedAtHeight: 1 } };
    const f1Hash = await createEntityFrameHash('genesis', 1, 1_501, [], f1State, prepResult.entityContext);
    const cert2 = v3Replica.pendingLeaderCertificate!;
    const forgedF1: EntityFrame = {
      ...structuredClone(relayedF0),
      timestamp: 1_501,
      txs: [],
      stateRoot: computeCanonicalEntityConsensusStateHash(f1State),
      authorityRoot: computeEntityFrameAuthorityRoot(buildEntityFrameAuthority(f1State)),
      hash: f1Hash,
      leader: { proposerSignerId: v3, view: 2, certificate: cert2 },
    };
    const rejectF1 = await applyEntityInput(env, makeFreshReplica(v7), { entityId: base.entityId, signerId: v7, proposedFrame: forgedF1 });
    expect(rejectF1.outcome.kind).toBe('rejected');
  });

  test('catch-up accepts quorum j_event frame proposed by new leader after view-change and rejects uncertified entityContext', async () => {
    const seed = 'b3-catchup-j-event-view-change';
    const env = createEmptyEnv(seed);
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    env.state.timestamp = 2_000;
    const registerNode = (label: string): string => {
      const signerId = deriveSignerAddressSync(seed, label).toLowerCase();
      registerSignerKey(env, signerId, deriveSignerKeySync(seed, label));
      return signerId;
    };
    const v1 = registerNode('v1');
    const v2 = registerNode('v2');
    const v3 = registerNode('v3');
    const v4 = registerNode('v4');
    const validators = [v1, v2, v3, v4];
    const config: ConsensusConfig = {
      mode: 'proposer-based',
      threshold: 3n,
      validators,
      shares: Object.fromEntries(validators.map(v => [v, 1n])),
      jurisdiction: leaderTestJurisdiction,
    };
    const entityId = hashBoard(encodeBoard(config, env)).toLowerCase();
    const jHeight = 1;
    const jBlockHash = `0x${'11'.repeat(32)}`;
    const jEvent: JurisdictionEvent = {
      type: 'ReserveUpdated',
      data: { entity: entityId, tokenId: 1, newBalance: '777' },
    };
    const base: EntityState = {
      entityId,
      entityEncryptionPublicKey: provisionTestEntityEncryptionKey(env, entityId),
      height: 0,
      timestamp: 1_000,
      nonces: new Map(),
      proposals: new Map(),
      config,
      reserves: new Map(),
      accounts: PersistentEntityAccountMap.empty(entityId, computeEntityAccountValueHash),
      lastFinalizedJHeight: 0,
      profile: { name: '', isHub: false, avatar: '', bio: '', website: '' },
      paybook: { entries: new Map(), feesEarned: 0n },
    };
    const jurisdictionRef = `stack:${config.jurisdiction.chainId}:${config.jurisdiction.depositoryAddress.toLowerCase()}`;
    const jEventTx: EntityTx = {
      type: 'j_event',
      data: buildJEventRangeData(base, {
        from: v2,
        jurisdictionRef,
        observedAt: 1_500,
        blockNumber: jHeight,
        blockHash: jBlockHash,
        transactionHash: `0x${'22'.repeat(32)}`,
        event: jEvent,
      }, env),
    };
    const recordedBlock = jEventTx.data.blocks[0]!;
    const history = (): ValidatorJHistory => recordValidatorJHistory(undefined, {
      jurisdictionRef,
      scannedThroughHeight: jHeight,
      tipBlockHash: jBlockHash,
      headers: [{ jHeight, jBlockHash }],
      blocks: [{
        jurisdictionRef,
        jHeight,
        jBlockHash,
        eventsHash: recordedBlock.eventsHash,
        events: recordedBlock.events,
      }],
    });
    const stateInView1: EntityState = {
      ...base,
      leaderState: { activeValidatorId: v2, view: 1, changedAtHeight: 1 },
    };
    const v2Replica: EntityReplica = {
      entityId,
      signerId: v2,
      entityEncPubKey: '',
      state: stateInView1,
      mempool: [],
      isProposer: true,
      jHistory: history(),
    };
    const replayedInfraContext = await materializeEntityInfraContext(env, v2Replica, [jEventTx], {
      usePersistedReplayContext: true,
    });
    const replayedResult = await applyEntityFrame(env, stateInView1, replayedInfraContext, [jEventTx], 1_500);
    const replayed = { ...replayedResult, entityContext: replayedInfraContext };
    const frameState: EntityState = {
      ...replayed.newState,
      entityId,
      height: 1,
      timestamp: 1_500,
      leaderState: { activeValidatorId: v2, view: 1, changedAtHeight: 1 },
    };
    const freshReplica = (signerId: string): EntityReplica => ({
      entityId,
      signerId,
      entityEncPubKey: '',
      state: createEntityFrameCandidateState(base),
      mempool: [],
      isProposer: signerId === v1,
      jHistory: history(),
    });
    const jPrefixHeads = new Map(validators.map(signerId => {
      const head = buildLocalJPrefixAttestation(env, freshReplica(signerId));
      if (!head) throw new Error(`TEST_B3_J_PREFIX_HEAD_MISSING:${signerId}`);
      return [signerId, head] as const;
    }));
    const jPrefixCertificate = buildJPrefixCertificate(stateInView1, jPrefixHeads);
    if (!jPrefixCertificate) throw new Error('TEST_B3_J_PREFIX_CERT_MISSING');
    const frameHash = await createEntityFrameHash(
      'genesis',
      1,
      1_500,
      [jEventTx],
      frameState,
      replayed.entityContext,
      jPrefixCertificate,
      replayed.events,
    );
    const body1 = buildEntityLeaderVoteBody(base);
    expect(body1.nextLeaderId).toBe(v2);
    const timeoutVotes = new Map([v2, v3, v4].map(signerId => {
      const vote = { ...body1, voterId: signerId, signature: '' };
      vote.signature = signAccountFrame(env, signerId, hashEntityLeaderVoteBody(vote));
      return [signerId, vote] as const;
    }));
    const cert1 = buildEntityLeaderCertificate(body1, timeoutVotes);
    const hashesToSign = buildEntityHashesToSign(entityId, 1, frameHash, collectBoardHashes(frameState, frameHash, replayed.collectedHashes));
    const collectedSigs = new Map(
      [v2, v3, v1].map(signerId => [
        signerId,
        hashesToSign.map(entry => signAccountFrame(env, signerId, entry.hash)),
      ]),
    );
    const boardHash = computeAuthorityBoardHash(env, config);
    const commitVoteBody = buildEntityBftVoteBody('commit', entityId, boardHash, 'genesis', 1, 1, frameHash);
    const commitVoteDigest = hashEntityBftVoteBody(commitVoteBody);
    const commitQC = buildEntityBftQC(
      commitVoteBody,
      new Map([v2, v3, v1].map(signerId => [signerId, signAccountFrame(env, signerId, commitVoteDigest)])),
    );
    const certifiedCommitFrame: EntityFrame = {
      height: 1,
      parentFrameHash: 'genesis',
      stateRoot: computeCanonicalEntityConsensusStateHash(frameState),
      authorityRoot: computeEntityFrameAuthorityRoot(buildEntityFrameAuthority(frameState)),
      timestamp: 1_500,
      txs: [jEventTx],
      events: structuredClone(replayed.events),
      entityContext: replayed.entityContext,
      jPrefixCertificate,
      hash: frameHash,
      leader: { proposerSignerId: v2, view: 1, certificate: cert1 },
      commitQC,
      hashesToSign,
      collectedSigs,
    };

    // Lagging v4 still has leaderState=view 0 (v1), yet accepts v2's quorum j_event commit in view 1.
    const caughtUp = await applyEntityInput(env, freshReplica(v4), {
      entityId,
      signerId: v4,
      proposedFrame: structuredClone(certifiedCommitFrame),
    });
    expect(caughtUp.outcome).toEqual({ kind: 'committed' });
    expect(caughtUp.workingReplica.state.height).toBe(1);
    expect(caughtUp.workingReplica.state.lastFinalizedJHeight).toBe(jHeight);
    expect(caughtUp.workingReplica.state.reserves.get(1)).toBe(777n);

    // Corrupted infra context on a catch-up frame must still be rejected.
    const badContextFrame = structuredClone(certifiedCommitFrame);
    badContextFrame.entityContext = {
      ...replayed.entityContext,
      peerAssertions: [{ entityId: v2, online: true }],
    };
    const badResult = await applyEntityInput(env, freshReplica(v4), {
      entityId,
      signerId: v4,
      proposedFrame: badContextFrame,
    });
    expect(badResult.outcome.kind).toBe('rejected');
  });
});
