import { collectBoardHashes } from '../../../entity/consensus/authority/account-envelopes';
import { refillSigningBoundaries } from '../../../jurisdiction/adapter/rpc/watcher/rpc-watcher-checkpoints';
import { requireRuntimeMempool } from '../../../runtime/mempool/input-queue';
import { describe, expect, test } from 'bun:test';

import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey, signAccountFrame } from '../../../account/crypto';
import { applyEntityInput } from '../../../entity/consensus';
import { applyEntityFrameWithMaterializedTestInfraContext } from '../../helpers/entity-frame';
import { cloneEntityState, emptyEntityAccountMap } from '../../helpers/entity-account-map';
import { buildSignedEntityCommand } from '../../../entity/command';
import { signedEntityCommandTx } from '../../../entity/command/command-codec';
import { createEntityFrameHash } from '../../../entity/consensus/frame';
import { buildEntityHashesToSign } from '../../../entity/consensus/input/hanko-witness';
import {
  buildEntityBftVoteBody,
  computeAuthorityBoardHash,
  hashEntityBftVoteBody,
} from '../../../entity/consensus/leader/bft-votes';
import { generateLazyEntityId } from '../../../entity/factory';
import { provisionTestEntityEncryptionKey } from '../../../qa/entity-creation-fixture';
import { makeAccount } from '../../helpers/cross-j';
import { createEntityProposalFixture, deliverBftOutputs } from '../../helpers/entity-proposal-fixture';
import { createDueScheduledWakeInputs } from '../../../runtime/mempool/scheduled-wake';
import { createTestJReplica } from '../../helpers/j-replica';
import { hasEntityLeaderWork } from '../../../entity/consensus/leader';
import {
  buildEntityFrameAuthority,
  computeCanonicalEntityConsensusStateHash,
  computeEntityFrameAuthorityRoot,
} from '../../../entity/consensus/state-root';
import { canonicalJurisdictionEventsHash } from '../../../jurisdiction/machine/event-observation';
import { EMPTY_J_HISTORY_ROOT } from '../../../jurisdiction/machine/history-consensus';
import {
  assertFrameJPrefix,
  buildJPrefixCertificate,
  buildCertifiedJPrefixTx,
  buildLocalJPrefixAttestation,
  getLocalJPrefixAttestableHeight,
  hashJPrefixAttestation,
  mergeJPrefixAttestations,
  restoreJPrefixRound,
  selectHighestWeightedCommonJPrefix,
  verifyJPrefixCertificate,
} from '../../../jurisdiction/machine/history/j-prefix-consensus';
import { recordValidatorJHistory } from '../../../jurisdiction/machine/local-history';
import { buildJHistoryRangeRuntimeInput } from '../../../jurisdiction/adapter/events/history-ingress';
import { getMinimumCommittedSignerJHeight, getMinimumScannedSignerJHeight } from '../../../jurisdiction/adapter/watcher';
import { replicaDrainStatus } from '../../../jurisdiction/adapter/operations/backlog-drain-status';
import { createEmptyEnv, hasRuntimeWork } from '../../../runtime';
import { collectReplicaMempoolWakeInputs } from '../../../runtime/mempool/work';
import { buildStorageLiveReplicaMetaCommitment } from '../../../node/storage/replica/replicas';
import type { EntityLeaderCertificate, EntityReplica, EntityState, EntityFrame } from '../../../entity/types';
import type { RuntimeReplica } from '../../../runtime/types';
import type { EntityTx } from '../../../types/entity-tx';
import type { JurisdictionEvent, ValidatorJHistory } from '../../../types/jurisdiction-events';
import { hashProofBodyStruct } from '../../../protocol/dispute/proof-builder';

let entityId = `0x${'91'.repeat(32)}`;
const depositoryAddress = `0x${'92'.repeat(20)}`;
const jurisdictionRef = `stack:31337:${depositoryAddress}`;
const blockHash = (height: number): string => `0x${height.toString(16).padStart(64, '0')}`;
const disputeProofbody = {
  watchSeed: `0x${'96'.repeat(32)}`,
  leftResponseSeconds: 10,
  rightResponseSeconds: 10,
  offdeltas: [],
  tokenIds: [],
  transformers: [],
};

const makeState = (validators: string[]): EntityState => ({
  entityId,
  entityEncryptionPublicKey: `0x${'44'.repeat(32)}`,
  height: 0,
  prevFrameHash: 'genesis',
  timestamp: 1_000,
  nonces: new Map(),
  proposals: new Map(),
  config: {
    mode: 'proposer-based',
    // Runtime rejects 2-of-3 because two such quorums can intersect only in a
    // Byzantine signer. Three unit shares therefore require threshold 3.
    threshold: 3n,
    validators,
    shares: Object.fromEntries(validators.map(validator => [validator, 1n])),
    jurisdiction: {
      name: 'JPrefixTestnet',
      address: 'http://127.0.0.1:8545',
      chainId: 31337,
      depositoryAddress,
      entityRegistryAddress: `0x${'97'.repeat(20)}`,
      registrationBlock: 10,
    },
  },
  reserves: new Map(),
  accounts: emptyEntityAccountMap(entityId),
  lastFinalizedJHeight: 10,
  jHistoryFinality: {
    jurisdictionRef,
    baseHeight: 0,
    finalizedThroughHeight: 10,
    tipBlockHash: blockHash(10),
    eventHistoryRoot: EMPTY_J_HISTORY_ROOT,
    proposerSignerId: validators[0]!,
    proposerSignature: '0xgenesis',
    entityHeight: 0,
  },
  profile: { name: 'J prefix', isHub: false, avatar: '', bio: '', website: '' },
  paybook: { entries: new Map(), feesEarned: 0n },
});

const disputeStarted = (): JurisdictionEvent => ({
  blockNumber: 11,
  blockHash: blockHash(11),
  transactionHash: `0x${'93'.repeat(32)}`,
  logIndex: 0,
  type: 'DisputeStarted',
  data: {
    sender: entityId,
    counterentity: `0x${'94'.repeat(32)}`,
    nonce: '1',
    proposerIsLeft: true,
    proofbodyHash: hashProofBodyStruct(disputeProofbody),
    initialProofbody: disputeProofbody,
    watchSeed: `0x${'96'.repeat(32)}`,
    starterInitialArguments: '0x',
    starterCounterArguments: '0x',
        starterCounterProofbodyHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
    disputeTimeout: 1_700_000_020,
    disputeStartTimestamp: 1_700_000_000,
    leftResponseSeconds: 10,
    rightResponseSeconds: 10,
  },
});

const reserveUpdatedAt = (height: number, amount: bigint): JurisdictionEvent => ({
  blockNumber: height,
  blockHash: blockHash(height),
  transactionHash: `0x${'a4'.repeat(32)}`,
  logIndex: 0,
  type: 'ReserveUpdated',
  data: { entity: entityId, tokenId: 1, newBalance: amount.toString() },
});

const hubConfigTx = (routingFeePPM: number): EntityTx => ({
  type: 'setHubConfig',
  data: { routingFeePPM, baseFee: 123n },
});

const observedThrough = (height: number, includeDispute: boolean): ValidatorJHistory => {
  const event = disputeStarted();
  return recordValidatorJHistory(undefined, {
    jurisdictionRef,
    scannedThroughHeight: height,
    tipBlockHash: blockHash(height),
    headers: Array.from({ length: Math.max(0, height - 9) }, (_, index) => {
      const jHeight = 10 + index;
      return { jHeight, jBlockHash: blockHash(jHeight) };
    }),
    blocks: includeDispute
      ? [
          {
            jurisdictionRef,
            jHeight: 11,
            jBlockHash: blockHash(11),
            eventsHash: canonicalJurisdictionEventsHash([event]),
            events: [event],
          },
        ]
      : [],
  });
};

const installOwnKey = (env: RuntimeReplica, label: string): string => {
  const signerId = deriveSignerAddressSync(env.runtimeSeed!, label).toLowerCase();
  registerSignerKey(env, signerId, deriveSignerKeySync(env.runtimeSeed!, label));
  return signerId;
};

const buildOrdinaryProposal = async (
  env: RuntimeReplica,
  state: EntityState,
  proposerSignerId: string,
  timestamp: number,
): Promise<EntityFrame> => {
  const userTxs: EntityTx[] = [
    {
      type: 'chat',
      data: { from: proposerSignerId, message: `ordinary-${timestamp}` },
    },
  ];
  const txs: EntityTx[] = [signedEntityCommandTx(buildSignedEntityCommand(env, state, proposerSignerId, userTxs))];
  const replay = await applyEntityFrameWithMaterializedTestInfraContext(env, state, txs, timestamp);
  const postState: EntityState = {
    ...replay.newState,
    entityId: state.entityId,
    height: state.height + 1,
    timestamp,
    leaderState: {
      activeValidatorId: proposerSignerId,
      view: 0,
      changedAtHeight: 0,
    },
  };
  const hash = await createEntityFrameHash(
    state.prevFrameHash ?? 'genesis',
    postState.height,
    timestamp,
    txs,
    postState,
    replay.entityContext,
    undefined,
    replay.events,
  );
  const hashesToSign = buildEntityHashesToSign(entityId, postState.height, hash, collectBoardHashes(postState, hash));
  const prepareSignature = signAccountFrame(
    env,
    proposerSignerId,
    hashEntityBftVoteBody(
      buildEntityBftVoteBody(
        'prepare',
        entityId,
        computeAuthorityBoardHash(env, state.config),
        state.prevFrameHash ?? 'genesis',
        postState.height,
        0,
        hash,
      ),
    ),
  );
  return {
    height: postState.height,
    parentFrameHash: state.prevFrameHash ?? 'genesis',
    stateRoot: computeCanonicalEntityConsensusStateHash(postState),
    authorityRoot: computeEntityFrameAuthorityRoot(buildEntityFrameAuthority(postState)),
    timestamp,
    txs,
    events: structuredClone(replay.events),
    entityContext: replay.entityContext,
    hash,
    leader: { proposerSignerId, view: 0, prepareSignature },
    hashesToSign,
    collectedSigs: new Map([
      [proposerSignerId, hashesToSign.map(({ hash: digest }) => signAccountFrame(env, proposerSignerId, digest))],
    ]),
  };
};

describe('validator J-prefix consensus', () => {
  const sharedBoard = (...later: Array<Pick<JurisdictionEvent, 'type' | 'data'>>) => {
    const env = createEmptyEnv('shared-board-drain');
    const peer = createEmptyEnv('shared-board-peer');
    const local = installOwnKey(env, 'local');
    const remote = installOwnKey(peer, 'remote');
    const state = makeState([local, remote]);
    state.entityId = blockHash(42);
    state.accounts = emptyEntityAccountMap(state.entityId);
    state.config.threshold = 2n;
    state.config.jurisdiction!.entityRegistryDeploymentBlock = 11;
    state.config.jurisdiction!.registrationBlock = 12;
    delete state.jHistoryFinality;
    const events = [
      { type: 'FoundationBootstrapped',
        data: { recipient: local, boardHash: blockHash(2), controlTokenId: '2', dividendTokenId: '3' } },
      { type: 'EntityRegistered', data: { entityId: state.entityId, entityNumber: '42', boardHash: blockHash(1) } },
      ...later,
    ].map((event, i) => ({
      blockNumber: 11 + i, blockHash: blockHash(11 + i), transactionHash: blockHash(85 + i), logIndex: 0, ...event,
    }) as JurisdictionEvent);
    const tip = 10 + events.length;
    const jHistory = recordValidatorJHistory(undefined, {
      jurisdictionRef, scannedThroughHeight: tip, tipBlockHash: blockHash(tip),
      headers: Array.from({ length: tip - 9 }, (_, i) => ({ jHeight: 10 + i, jBlockHash: blockHash(10 + i) })),
      blocks: events.map((event, i) => ({
        jurisdictionRef, jHeight: 11 + i, jBlockHash: blockHash(11 + i),
        eventsHash: canonicalJurisdictionEventsHash([event]), events: [event],
      })),
    });
    const replica: EntityReplica = {
      entityId: state.entityId, signerId: local, state, mempool: [], isProposer: true, jHistory,
    };
    const key = `${state.entityId}:${local}`;
    env.state.eReplicas.set(key, replica);
    const waits = () => replicaDrainStatus(key, replica, env).pendingDueFinality;
    return { env, peer, state, replica, remote, local, waits };
  };

  test.each<[string, Pick<JurisdictionEvent, 'type' | 'data'>]>([
    ['a secret revealed in somebody else\'s dispute', {
      type: 'SecretRevealed', data: { hashlock: blockHash(70), revealer: blockHash(71), secret: blockHash(72) },
    }],
    ['a board change of another Entity', {
      type: 'BoardActivated', data: {
        entityId: blockHash(7), previousBoardHash: blockHash(73), newBoardHash: blockHash(74),
        previousBoardValidUntil: '9999999999', boardEpoch: '1', encodedBoard: '0x',
      },
    }],
    ['a stranger\'s deposit to the board', {
      type: 'ReserveUpdated', data: { entity: blockHash(42), tokenId: 1, newBalance: '1' },
    }],
  ])('a board without its other device never holds the wallet: %s', (_name, event) => {
    const { state, replica, waits } = sharedBoard(event);
    expect(waits()).toBe(false);
    // Nothing is skipped: the whole history stays due for the first joint frame.
    expect(state.lastFinalizedJHeight).toBe(10);
    expect([...replica.jHistory!.eventBlocks.keys()]).toEqual([11, 12, 13]);
  });

  test('neither a queued command nor a certified prefix makes a board hold the wallet while it needs another device', () => {
    const { env, peer, state, replica, local, remote, waits } = sharedBoard();
    replica.mempool.push(hubConfigTx(123));
    expect(waits()).toBe(false);
    const second = { ...replica, signerId: remote, isProposer: false };
    replica.jPrefixRound = mergeJPrefixAttestations(env, state, undefined, new Map([
      [local, buildLocalJPrefixAttestation(env, replica)!],
      [remote, buildLocalJPrefixAttestation(peer, second)!],
    ]));
    // The certified prefix still needs the absent signature before it becomes a frame.
    expect(replica.jPrefixRound.certificate?.selected.scannedThroughHeight).toBe(12);
    expect(waits()).toBe(false);
    // A board with joint frames behind it needs the same absent signature, so it cannot hold the wallet either.
    state.height = 1;
    expect(waits()).toBe(false);
    delete replica.jPrefixRound;
    expect(waits()).toBe(false);
  });

  test('a shared chain scan leaves an offline board pending while a neighboring Entity commits', async () => {
    const { env, state: joint, replica: board, waits } = sharedBoard();
    env.state.timestamp = 2_000;
    env.quietRuntimeLogs = true;
    const signerId = installOwnKey(env, 'independent-seat');
    entityId = generateLazyEntityId([signerId], 1n);
    const state = makeState([signerId]);
    state.entityEncryptionPublicKey = provisionTestEntityEncryptionKey(env, entityId).publicKey;
    state.config.threshold = 1n;
    state.config.shares = { [signerId]: 1n };
    delete state.config.jurisdiction!.registrationBlock;
    delete state.jHistoryFinality;
    state.lastFinalizedJHeight = 0;
    state.jBlockChain = [];
    const events = [reserveUpdatedAt(12, 100n)];
    const jHistory = recordValidatorJHistory(undefined, {
      jurisdictionRef, scannedThroughHeight: 12, tipBlockHash: blockHash(12),
      headers: Array.from({ length: 12 }, (_, i) => ({ jHeight: i + 1, jBlockHash: blockHash(i + 1) })),
      blocks: [{
        jurisdictionRef, jHeight: 12, jBlockHash: blockHash(12),
        eventsHash: canonicalJurisdictionEventsHash(events), events,
      }],
    }, state);
    const key = `${entityId}:${signerId}`;
    const seat: EntityReplica = { entityId, signerId, state, jHistory, isProposer: true, mempool: [] };
    env.state.eReplicas.set(key, seat);
    expect(getMinimumScannedSignerJHeight(env)).toBe(12);
    expect(waits()).toBe(false);
    const result = await applyEntityInput(env, seat, { entityId, signerId, entityTxs: [hubConfigTx(777)] });
    expect(result.outcome).toEqual({ kind: 'committed' });
    env.state.eReplicas.set(key, result.workingReplica);
    expect(result.workingReplica.state.lastFinalizedJHeight).toBe(12);
    expect(result.workingReplica.state.reserves.get(1)).toBe(100n);
    expect(joint.lastFinalizedJHeight).toBe(10);
    expect(board.jHistory?.eventBlocks.has(12)).toBe(true);
    expect(getMinimumCommittedSignerJHeight(env)).toBe(10);
    expect(getMinimumScannedSignerJHeight(env)).toBe(12);
  });

  test('the wallet waits for a board only when its leader and quorum are on this device', () => {
    const { env, replica, state, local, remote, waits } = sharedBoard();
    const leaderChange = (nextLeaderId: string) => ({ targetHeight: 1, nextLeaderId, toView: 1 }) as EntityLeaderCertificate;
    state.config.shares[local] = 2n;
    expect(waits()).toBe(true);
    replica.pendingLeaderCertificate = leaderChange(remote);
    expect(waits()).toBe(false);
    state.config.validators = [remote, local];
    replica.pendingLeaderCertificate = leaderChange(local);
    expect(waits()).toBe(false);
    delete replica.pendingLeaderCertificate;
    expect(waits()).toBe(false);
    const second = { ...replica, signerId: remote };
    const secondKey = `${state.entityId}:${remote}`;
    const bothWait = () => [waits(), replicaDrainStatus(secondKey, second, env).pendingDueFinality];
    env.state.eReplicas.set(secondKey, second);
    state.config.shares[local] = 1n;
    expect(bothWait()).toEqual([true, true]);
    // Only one seat may have recorded the leader change; neither can finalize until it settles.
    replica.pendingLeaderCertificate = leaderChange(local);
    expect(bothWait()).toEqual([false, false]);
    delete replica.pendingLeaderCertificate;
    env.state.eReplicas.delete(secondKey);
    state.config.validators = [local];
    state.config.shares = { [local]: 1n };
    state.config.threshold = 1n;
    expect(waits()).toBe(true);
    // That wait ends by itself: the next watcher range signs the event again, with nothing queued.
    const range = buildJHistoryRangeRuntimeInput(env, [], 13, blockHash(13), undefined, [{ jHeight: 13, jBlockHash: blockHash(13) }]);
    expect(range?.input.entityInputs.map(input => [...input.jPrefixAttestations!.keys()])).toEqual([[local]]);
  });

  test('numbered bootstrap waits for registration beyond the first RPC history chunk', () => {
    const state = makeState(['0x' + '11'.repeat(20)]);
    state.config.jurisdiction!.registrationBlock = 4098;
    state.config.jurisdiction!.entityRegistryDeploymentBlock = 11;
    delete state.jHistoryFinality;
    expect(getLocalJPrefixAttestableHeight(state, observedThrough(2058, false))).toBeNull();
    expect(getLocalJPrefixAttestableHeight(state, observedThrough(4097, false))).toBeNull();
    expect(getLocalJPrefixAttestableHeight(state, observedThrough(4098, false))).toBe(4098);
    // Lazy entities still advance the same complete prefix without a registration prerequisite.
    delete state.config.jurisdiction!.registrationBlock;
    expect(getLocalJPrefixAttestableHeight(state, observedThrough(2058, false))).toBe(2058);
  });

  test('locally derives a pending-event prefix before finalizing a lazy single-validator collective action', async () => {
    const env = createEmptyEnv('j-prefix-on-demand-lazy-event');
    env.state.timestamp = 2_000;
    env.quietRuntimeLogs = true;
    const validatorId = installOwnKey(env, 'on-demand-lazy-validator');
    entityId = generateLazyEntityId([validatorId], 1n);
    const state = makeState([validatorId]);
    state.entityEncryptionPublicKey = provisionTestEntityEncryptionKey(env, entityId).publicKey;
    state.config.threshold = 1n;
    state.config.shares = { [validatorId]: 1n };
    delete state.config.jurisdiction!.registrationBlock;
    delete state.jHistoryFinality;
    state.lastFinalizedJHeight = 0;
    state.jBlockChain = [];

    const event = reserveUpdatedAt(1, 100n);
    const history = recordValidatorJHistory(
      undefined,
      {
        jurisdictionRef,
        scannedThroughHeight: 1,
        tipBlockHash: blockHash(1),
        headers: [{ jHeight: 1, jBlockHash: blockHash(1) }],
        blocks: [
          {
            jurisdictionRef,
            jHeight: 1,
            jBlockHash: blockHash(1),
            eventsHash: canonicalJurisdictionEventsHash([event]),
            events: [event],
          },
        ],
      },
      state,
    );
    const replica: EntityReplica = {
      entityId,
      signerId: validatorId,
      entityEncPubKey: '',
      state,
      mempool: [],
      isProposer: true,
      jHistory: history,
    };

    const result = await applyEntityInput(env, replica, {
      entityId,
      signerId: validatorId,
      entityTxs: [hubConfigTx(777)],
    });

    expect(result.outcome).toEqual({ kind: 'committed' });
    expect(result.workingReplica.mempool.some(tx => tx.type === 'entityCommand')).toBe(false);
    expect(result.workingReplica.state.height).toBe(1);
    expect(result.workingReplica.state.lastFinalizedJHeight).toBe(1);
    expect(result.workingReplica.state.reserves.get(1)).toBe(100n);
    expect(result.workingReplica.state.hubRebalanceConfig?.routingFeePPM).toBe(777);
    const frame = result.workingReplica.certifiedFrameHead?.frame;
    expect(frame?.jPrefixCertificate?.attestations.has(validatorId)).toBe(true);
    expect(frame?.jPrefixCertificate?.selected.scannedThroughHeight).toBe(1);
  });

  test('locally derives an empty prefix before finalizing a registered single-validator collective action', async () => {
    const env = createEmptyEnv('j-prefix-on-demand-registered-empty');
    env.state.timestamp = 2_000;
    env.quietRuntimeLogs = true;
    const validatorId = installOwnKey(env, 'on-demand-registered-validator');
    entityId = generateLazyEntityId([validatorId], 1n);
    const state = makeState([validatorId]);
    state.entityEncryptionPublicKey = provisionTestEntityEncryptionKey(env, entityId).publicKey;
    state.config.threshold = 1n;
    state.config.shares = { [validatorId]: 1n };
    const history = recordValidatorJHistory(
      undefined,
      {
        jurisdictionRef,
        scannedThroughHeight: 11,
        tipBlockHash: blockHash(11),
        headers: [10, 11].map(jHeight => ({ jHeight, jBlockHash: blockHash(jHeight) })),
        blocks: [],
      },
      state,
    );
    const replica: EntityReplica = {
      entityId,
      signerId: validatorId,
      entityEncPubKey: '',
      state,
      mempool: [],
      isProposer: true,
      jHistory: history,
    };

    const result = await applyEntityInput(env, replica, {
      entityId,
      signerId: validatorId,
      entityTxs: [hubConfigTx(888)],
    });

    expect(result.outcome).toEqual({ kind: 'committed' });
    expect(result.workingReplica.mempool.some(tx => tx.type === 'entityCommand')).toBe(false);
    expect(result.workingReplica.state.height).toBe(1);
    expect(result.workingReplica.state.lastFinalizedJHeight).toBe(11);
    expect(result.workingReplica.state.hubRebalanceConfig?.routingFeePPM).toBe(888);
    const frame = result.workingReplica.certifiedFrameHead?.frame;
    expect(frame?.jPrefixCertificate?.attestations.has(validatorId)).toBe(true);
    expect(frame?.jPrefixCertificate?.selected.scannedThroughHeight).toBe(11);
    expect(frame?.jPrefixCertificate?.selected.blocks).toEqual([]);
  });

  test('does not spin empty Runtime frames while a parked command waits for missing authenticated headers', () => {
    const env = createEmptyEnv('j-prefix-incomplete-history-no-spin');
    env.quietRuntimeLogs = true;
    const validatorId = installOwnKey(env, 'incomplete-history-validator');
    entityId = generateLazyEntityId([validatorId], 1n);
    const state = makeState([validatorId]);
    state.entityEncryptionPublicKey = provisionTestEntityEncryptionKey(env, entityId).publicKey;
    state.config.threshold = 1n;
    state.config.shares = { [validatorId]: 1n };
    delete state.config.jurisdiction!.registrationBlock;
    delete state.jHistoryFinality;
    state.lastFinalizedJHeight = 0;
    state.jBlockChain = [];
    const event = reserveUpdatedAt(100, 100n);
    const history = recordValidatorJHistory(
      undefined,
      {
        jurisdictionRef,
        scannedThroughHeight: 100,
        tipBlockHash: blockHash(100),
        headers: [{ jHeight: 100, jBlockHash: blockHash(100) }],
        blocks: [
          {
            jurisdictionRef,
            jHeight: 100,
            jBlockHash: blockHash(100),
            eventsHash: canonicalJurisdictionEventsHash([event]),
            events: [event],
          },
        ],
      },
      state,
    );
    const replica: EntityReplica = {
      entityId,
      signerId: validatorId,
      entityEncPubKey: '',
      state,
      mempool: [hubConfigTx(999)],
      isProposer: true,
      jHistory: history,
    };
    env.state.eReplicas.set(`${entityId}:${validatorId}`, replica);

    expect(hasEntityLeaderWork(replica)).toBe(true);
    expect(hasRuntimeWork(env)).toBe(false);
  });

  test('certifies the highest contiguous prefix while a sparse later event remains pending', async () => {
    const env = createEmptyEnv('j-prefix-sparse-event-contiguous-catch-up');
    env.state.timestamp = 2_000;
    env.quietRuntimeLogs = true;
    const validatorId = installOwnKey(env, 'sparse-event-contiguous-validator');
    entityId = generateLazyEntityId([validatorId], 1n);
    const state = makeState([validatorId]);
    state.entityEncryptionPublicKey = provisionTestEntityEncryptionKey(env, entityId).publicKey;
    state.config.threshold = 1n;
    state.config.shares = { [validatorId]: 1n };
    delete state.config.jurisdiction!.registrationBlock;
    delete state.jHistoryFinality;
    state.lastFinalizedJHeight = 0;
    state.jBlockChain = [];

    const laterEvent = reserveUpdatedAt(100, 100n);
    const sparseHistory = recordValidatorJHistory(
      undefined,
      {
        jurisdictionRef,
        scannedThroughHeight: 100,
        tipBlockHash: blockHash(100),
        headers: [{ jHeight: 100, jBlockHash: blockHash(100) }],
        blocks: [
          {
            jurisdictionRef,
            jHeight: 100,
            jBlockHash: blockHash(100),
            eventsHash: canonicalJurisdictionEventsHash([laterEvent]),
            events: [laterEvent],
          },
        ],
      },
      state,
    );
    const caughtUpHistory = recordValidatorJHistory(
      sparseHistory,
      {
        jurisdictionRef,
        scannedThroughHeight: 25,
        tipBlockHash: blockHash(25),
        headers: Array.from({ length: 25 }, (_, index) => ({
          jHeight: index + 1,
          jBlockHash: blockHash(index + 1),
        })),
        blocks: [],
      },
      state,
    );
    const replica: EntityReplica = {
      entityId,
      signerId: validatorId,
      entityEncPubKey: '',
      state,
      mempool: [],
      isProposer: true,
      jHistory: caughtUpHistory,
    };
    const status = replicaDrainStatus(`${entityId}:${validatorId}`, replica, env);
    expect(status.localScannedThrough).toBe(25);
    expect(status.authenticatedThrough).toBe(25);
    expect(status.entityFinalizedThrough).toBe(0);

    const result = await applyEntityInput(env, replica, {
      entityId,
      signerId: validatorId,
      entityTxs: [hubConfigTx(999)],
    });

    expect(result.outcome).toEqual({ kind: 'committed' });
    expect(result.workingReplica.state.lastFinalizedJHeight).toBe(25);
    expect(result.workingReplica.state.hubRebalanceConfig?.routingFeePPM).toBe(999);
    expect(result.workingReplica.state.reserves.has(1)).toBe(false);
    expect(result.workingReplica.jHistory?.scannedThroughHeight).toBe(100);
    expect(result.workingReplica.jHistory?.eventBlocks.has(100)).toBe(true);
    const frame = result.workingReplica.certifiedFrameHead?.frame;
    expect(frame?.jPrefixCertificate?.selected.scannedThroughHeight).toBe(25);
  });

  test('waits for an authenticated successor before the first certified anchor and then forms quorum', () => {
    const proposerEnv = createEmptyEnv('j-prefix-first-anchor-proposer');
    const validatorEnv = createEmptyEnv('j-prefix-first-anchor-validator');
    const thirdEnv = createEmptyEnv('j-prefix-first-anchor-third');
    const proposerId = installOwnKey(proposerEnv, 'first-anchor-proposer');
    const validatorId = installOwnKey(validatorEnv, 'first-anchor-validator');
    const thirdId = installOwnKey(thirdEnv, 'first-anchor-third');
    const validators = [proposerId, validatorId, thirdId];
    entityId = generateLazyEntityId(validators, 3n);
    const state = makeState(validators);
    state.config.jurisdiction!.entityRegistryDeploymentBlock = 11;
    delete state.jHistoryFinality;

    const historyAt = (scannedThroughHeight: number): ValidatorJHistory =>
      recordValidatorJHistory(
        undefined,
        {
          jurisdictionRef,
          scannedThroughHeight,
          tipBlockHash: blockHash(scannedThroughHeight),
          headers: Array.from({ length: scannedThroughHeight - state.lastFinalizedJHeight + 1 }, (_, index) => {
            const jHeight = state.lastFinalizedJHeight + index;
            return { jHeight, jBlockHash: blockHash(jHeight) };
          }),
          blocks: [],
        },
        state,
      );
    const makeReplica = (signerId: string, history: ValidatorJHistory, isProposer: boolean): EntityReplica => ({
      entityId,
      signerId,
      entityEncPubKey: '',
      state: cloneEntityState(state),
      mempool: [],
      isProposer,
      jHistory: history,
    });

    expect(buildLocalJPrefixAttestation(proposerEnv, makeReplica(proposerId, historyAt(10), true))).toBeNull();

    const heads = [
      [proposerId, buildLocalJPrefixAttestation(proposerEnv, makeReplica(proposerId, historyAt(11), true))!],
      [validatorId, buildLocalJPrefixAttestation(validatorEnv, makeReplica(validatorId, historyAt(11), false))!],
      [thirdId, buildLocalJPrefixAttestation(thirdEnv, makeReplica(thirdId, historyAt(11), false))!],
    ] as const;
    let round: EntityReplica['jPrefixRound'];
    for (const [index, [signerId, head]] of heads.entries()) {
      round = mergeJPrefixAttestations(proposerEnv, state, round, new Map([[signerId, head]]));
      expect(Boolean(round.certificate)).toBe(index === heads.length - 1);
    }
    expect(round?.certificate?.selected.scannedThroughHeight).toBe(11);
    expect(round?.certificate?.attestations.size).toBe(3);
  });

  test('tips H14/H12/H10 select the highest weighted exact quorum-common prefix H12', () => {
    const proposerEnv = createEmptyEnv('j-prefix-h14-runtime');
    const validatorEnv = createEmptyEnv('j-prefix-h12-runtime');
    const laggingEnv = createEmptyEnv('j-prefix-h10-runtime');
    const proposerId = installOwnKey(proposerEnv, 'proposer-2');
    const validatorId = installOwnKey(validatorEnv, 'validator-2');
    const laggingId = installOwnKey(laggingEnv, 'lagging-1');
    const validators = [proposerId, validatorId, laggingId];
    entityId = generateLazyEntityId(
      [
        { name: proposerId, weight: 2 },
        { name: validatorId, weight: 2 },
        { name: laggingId, weight: 1 },
      ],
      4n,
    );
    const baseState = makeState(validators);
    baseState.config.threshold = 4n;
    baseState.config.shares = { [proposerId]: 2n, [validatorId]: 2n, [laggingId]: 1n };
    const makeReplica = (signerId: string, history: ValidatorJHistory, isProposer: boolean): EntityReplica => ({
      entityId,
      signerId,
      entityEncPubKey: '',
      state: cloneEntityState(baseState),
      mempool: [],
      isProposer,
      jHistory: history,
    });
    const proposerHead = buildLocalJPrefixAttestation(
      proposerEnv,
      makeReplica(proposerId, observedThrough(14, true), true),
    )!;
    const validatorHead = buildLocalJPrefixAttestation(
      validatorEnv,
      makeReplica(validatorId, observedThrough(12, true), false),
    )!;
    const laggingHead = buildLocalJPrefixAttestation(
      laggingEnv,
      makeReplica(laggingId, observedThrough(10, false), false),
    )!;
    const heads = new Map([
      [proposerId, proposerHead],
      [validatorId, validatorHead],
      [laggingId, laggingHead],
    ]);

    const selection = selectHighestWeightedCommonJPrefix(baseState, heads);
    expect(selection?.claim.scannedThroughHeight).toBe(12);
    expect(selection?.signerIds).toEqual([proposerId, validatorId].sort());
    expect(selection?.claim.tipBlockHash).toBe(blockHash(12));
    const certificate = buildJPrefixCertificate(baseState, heads);
    expect(certificate).not.toBeNull();
    expect(verifyJPrefixCertificate(proposerEnv, baseState, certificate!).selected.scannedThroughHeight).toBe(12);
  });

  test('skewed sparse votes advance without an offline signer and a third device can verify an interior tip', async () => {
    const env = createEmptyEnv('sparse-multisig');
    const ids = ['leader', 'second', 'offline'].map(label => installOwnKey(env, label));
    entityId = generateLazyEntityId(ids.map((name, i) => ({ name, weight: i === 2 ? 1 : 2 })), 4n);
    const state = makeState(ids);
    state.config.threshold = 4n;
    state.config.shares = Object.fromEntries(ids.map((id, i) => [id, i === 2 ? 1n : 2n]));
    const replica = (signerId: string, scannedThroughHeight: number, checkpoints: number[]): EntityReplica => ({
      entityId, signerId, entityEncPubKey: '', state, mempool: [], isProposer: signerId === ids[0],
      jHistory: recordValidatorJHistory(undefined, {
        jurisdictionRef, coveredFrom: 11, scannedThroughHeight, tipBlockHash: blockHash(scannedThroughHeight),
        headers: checkpoints.map(jHeight => ({ jHeight, jBlockHash: blockHash(jHeight) })),
        blocks: [],
      }, state),
    });
    const split = replica(ids[0]!, 995, []);
    expect(buildLocalJPrefixAttestation(env, split)).toBeNull();
    const watcher = createTestJReplica({
      name: 'JPrefixTestnet', chainId: 31337,
      contracts: {
        depository: depositoryAddress, entityRegistry: `0x${'97'.repeat(20)}`,
        account: `0x${'98'.repeat(20)}`, clauseEvaluator: `0x${'99'.repeat(20)}`,
      },
    });
    env.state.eReplicas.set(`${entityId}:${split.signerId}`, split);
    const refill = () => refillSigningBoundaries(env, watcher, {
      readBlockHeaders: async heights => heights.map(jHeight => ({ jHeight, jBlockHash: blockHash(jHeight) })),
    }, () => false);
    // Only a board of several seats needs signing boundaries.
    split.state = makeState([split.signerId]);
    split.state.config.threshold = 1n;
    expect(await refill()).toBe(false);
    split.state = state;
    expect(await refill()).toBe(true);
    const points = requireRuntimeMempool(env).runtimeTxs;
    expect(points).toHaveLength(2);
    for (const tx of points) {
      if (tx.type !== 'observeJRange') throw new Error('unexpected refill');
      split.jHistory = recordValidatorJHistory(split.jHistory, tx.data, state);
    }
    expect(split.jHistory!.contiguousThroughHeight).toBe(995);
    expect(await refill()).toBe(false);
    const refilled = split.jHistory!;
    const ready = buildLocalJPrefixAttestation(env, split, refilled)!;
    const across = buildLocalJPrefixAttestation(env, replica(ids[1]!, 1002, [11, 1000]))!;
    const common = buildJPrefixCertificate(state, new Map([[ids[0]!, ready], [ids[1]!, across]]))!;
    expect(common.selected.scannedThroughHeight).toBe(11);
    const frozen = mergeJPrefixAttestations(env, state, undefined, common.attestations);
    const restored = restoreJPrefixRound(env, state, structuredClone(frozen));
    expect(restored?.attestations.get(ids[0]!)).toEqual(ready);
    const obsolete = { ...ready, headers: [] };
    expect(() => mergeJPrefixAttestations(env, state, undefined, new Map([[ids[0]!, obsolete]])))
      .toThrow('J_PREFIX_OBSOLETE_HEADERS');
    const proposer = replica(ids[0]!, 2_000_000, [11, 110]);
    const second = replica(ids[1]!, 900, [11, 110]);
    const votes = new Map([proposer, second].map(member =>
      [member.signerId, buildLocalJPrefixAttestation(env, member)!] as const));
    expect(votes.get(ids[0]!)).not.toHaveProperty('headers');
    const certificate = buildJPrefixCertificate(state, votes)!;
    expect(certificate.selected.scannedThroughHeight).toBe(110);
    const third = replica(ids[2]!, 777, [11]);
    const tx = buildCertifiedJPrefixTx(env, third, certificate, ids[0]!);
    expect(tx.data.tipBlockHash).toBe(blockHash(110));
    expect(third.jHistory!.blockHashes.has(110)).toBe(false);
    third.jHistory!.blockHashes.set(110, blockHash(111));
    expect(() => buildCertifiedJPrefixTx(env, third, certificate, ids[0]!)).toThrow('J_PREFIX_LOCAL_PREFIX_MISMATCH');
    third.jHistory!.blockHashes.delete(110);
    third.jHistory!.contiguousThroughHeight = state.lastFinalizedJHeight;
    expect(() => buildCertifiedJPrefixTx(env, third, certificate, ids[0]!)).toThrow('J_PREFIX_LOCAL_HISTORY_BEHIND');
    const tampered = structuredClone(certificate);
    tampered.attestations.get(ids[0]!)!.heartbeatHash = blockHash(111);
    expect(() => verifyJPrefixCertificate(env, state, tampered)).toThrow();
  });

  test('one validator\'s fabricated far tip never makes selection scan every height above the quorum', () => {
    // Selection walked every height from the highest attested tip down,
    // re-clipping the far attestation at each one: one Byzantine validator
    // could stall the Runtime loop for minutes.
    const proposerEnv = createEmptyEnv('j-prefix-far-tip-runtime');
    const validatorEnv = createEmptyEnv('j-prefix-far-tip-validator');
    const laggingEnv = createEmptyEnv('j-prefix-far-tip-lagging');
    const proposerId = installOwnKey(proposerEnv, 'proposer-far');
    const validatorId = installOwnKey(validatorEnv, 'validator-far');
    const laggingId = installOwnKey(laggingEnv, 'lagging-far');
    entityId = generateLazyEntityId(
      [
        { name: proposerId, weight: 2 },
        { name: validatorId, weight: 2 },
        { name: laggingId, weight: 1 },
      ],
      4n,
    );
    const baseState = makeState([proposerId, validatorId, laggingId]);
    baseState.config.threshold = 4n;
    baseState.config.shares = { [proposerId]: 2n, [validatorId]: 2n, [laggingId]: 1n };
    const head = (env: RuntimeReplica, signerId: string, tip: number, isProposer: boolean) =>
      buildLocalJPrefixAttestation(env, {
        entityId,
        signerId,
        entityEncPubKey: '',
        state: cloneEntityState(baseState),
        mempool: [],
        isProposer,
        jHistory: observedThrough(tip, tip > 10),
      })!;
    const heads = new Map([
      [proposerId, head(proposerEnv, proposerId, 20_000, true)],
      [validatorId, head(validatorEnv, validatorId, 12, false)],
      [laggingId, head(laggingEnv, laggingId, 10, false)],
    ]);

    const startedAt = performance.now();
    const selection = selectHighestWeightedCommonJPrefix(baseState, heads);
    expect(performance.now() - startedAt).toBeLessThan(2_000);
    expect(selection?.claim.scannedThroughHeight).toBe(12);
    expect(selection?.signerIds).toEqual([proposerId, validatorId].sort());
  }, 10_000);

  test('a pivotal validator on another fork with dense event blocks never makes selection cost heights x blocks', () => {
    // All three shares are required. A validator on another fork disagrees at
    // every height, so selection scans down to the certified base. Re-clipping
    // its 790 event blocks at each of 800 heights took about 30 s.
    const envs = [
      createEmptyEnv('j-prefix-fork-a'),
      createEmptyEnv('j-prefix-fork-b'),
      createEmptyEnv('j-prefix-fork-c'),
    ];
    const signerIds = envs.map((env, index) => installOwnKey(env, `fork-${index}`));
    entityId = generateLazyEntityId(signerIds.map(name => ({ name, weight: 1 })), 3n);
    const baseState = makeState(signerIds);
    const tip = 800;
    const forkHash = (height: number): string => height === 10 ? blockHash(10) : `0x${'f'.repeat(24)}${height.toString(16).padStart(40, '0')}`;
    const forkBlocks = Array.from({ length: tip - 10 }, (_, index) => {
      const height = 11 + index;
      const event = { ...reserveUpdatedAt(height, BigInt(height)), blockHash: forkHash(height) };
      return {
        jurisdictionRef,
        jHeight: height,
        jBlockHash: forkHash(height),
        eventsHash: canonicalJurisdictionEventsHash([event]),
        events: [event],
      };
    });
    const forked = recordValidatorJHistory(undefined, {
      jurisdictionRef,
      scannedThroughHeight: tip,
      tipBlockHash: forkHash(tip),
      headers: Array.from({ length: tip - 9 }, (_, index) => ({ jHeight: 10 + index, jBlockHash: forkHash(10 + index) })),
      blocks: forkBlocks,
    });
    const heads = new Map(signerIds.map((signerId, index) => [signerId, buildLocalJPrefixAttestation(envs[index]!, {
      entityId,
      signerId,
      entityEncPubKey: '',
      state: cloneEntityState(baseState),
      mempool: [],
      isProposer: index === 0,
      jHistory: index === 2 ? forked : observedThrough(tip, true),
    })!] as const));

    const startedAt = performance.now();
    const selection = selectHighestWeightedCommonJPrefix(baseState, heads);
    expect(performance.now() - startedAt).toBeLessThan(2_000);
    expect(selection?.claim.scannedThroughHeight).toBe(10);
    expect(selection?.signerIds).toEqual([...signerIds].sort());
  }, 10_000);

  test('three isolated validators independently sign and route one J-prefix head into a real quorum certificate', async () => {
    const proposerEnv = createEmptyEnv('j-prefix-isolated-proposer');
    const validatorEnv = createEmptyEnv('j-prefix-isolated-validator');
    const thirdEnv = createEmptyEnv('j-prefix-isolated-third');
    for (const env of [proposerEnv, validatorEnv, thirdEnv]) {
      env.state.timestamp = 2_000;
      env.quietRuntimeLogs = true;
    }
    const proposerId = installOwnKey(proposerEnv, 'isolated-proposer');
    const validatorId = installOwnKey(validatorEnv, 'isolated-validator');
    const thirdId = installOwnKey(thirdEnv, 'isolated-third');
    const validators = [proposerId, validatorId, thirdId];
    expect(new Set(validators).size).toBe(3);

    entityId = generateLazyEntityId(validators, 3n);
    const baseState = makeState(validators);
    baseState.entityEncryptionPublicKey = provisionTestEntityEncryptionKey(proposerEnv, entityId).publicKey;
    provisionTestEntityEncryptionKey(validatorEnv, entityId);
    provisionTestEntityEncryptionKey(thirdEnv, entityId);
    const makeReplica = (signerId: string, isProposer: boolean): EntityReplica => ({
      entityId,
      signerId,
      entityEncPubKey: '',
      state: cloneEntityState(baseState),
      mempool: [],
      isProposer,
      jHistory: observedThrough(11, true),
    });
    let proposerReplica = makeReplica(proposerId, true);
    const validatorReplica = makeReplica(validatorId, false);
    const thirdReplica = makeReplica(thirdId, false);

    const started = await applyEntityInput(proposerEnv, proposerReplica, {
      entityId,
      signerId: proposerId,
      entityTxs: [
        {
          type: 'chat',
          data: { from: proposerId, message: 'independent-j-prefix-signing' },
        },
      ],
    });
    expect(started.outcome).toEqual({ kind: 'committed' });
    proposerReplica = started.workingReplica;
    expect([...proposerReplica.jPrefixRound!.attestations.keys()]).toEqual([proposerId]);
    expect(proposerReplica.proposal).toBeUndefined();

    const proposerHead = proposerReplica.jPrefixRound!.attestations.get(proposerId)!;
    const watcherIngress = await applyEntityInput(
      proposerEnv,
      makeReplica(proposerId, true),
      {
        entityId,
        signerId: proposerId,
        jPrefixAttestations: new Map([[proposerId, proposerHead]]),
      },
    );
    expect(
      watcherIngress.outputs.filter(output =>
        output.jPrefixAttestations?.has(proposerId),
      ).map(output => output.signerId).sort(),
    ).toEqual([thirdId, validatorId].sort());
    const { signature: _proposerSignature, ...proposerUnsigned } = proposerHead;
    const proposerDigest = hashJPrefixAttestation(proposerUnsigned);
    expect(() => signAccountFrame(proposerEnv, validatorId, proposerDigest)).toThrow('MISSING_SIGNER_KEY');
    expect(() => signAccountFrame(proposerEnv, thirdId, proposerDigest)).toThrow('MISSING_SIGNER_KEY');

    const routedHead = (outputs: typeof started.outputs, targetSignerId: string, sourceSignerId: string) =>
      outputs.find(
        output =>
          output.signerId === targetSignerId &&
          output.jPrefixAttestations?.size === 1 &&
          output.jPrefixAttestations.has(sourceSignerId),
      );
    const toValidator = routedHead(started.outputs, validatorId, proposerId);
    const toThird = routedHead(started.outputs, thirdId, proposerId);
    expect(toValidator).toBeDefined();
    expect(toThird).toBeDefined();

    const validatorSigned = await applyEntityInput(validatorEnv, validatorReplica, toValidator!);
    const thirdSigned = await applyEntityInput(thirdEnv, thirdReplica, toThird!);
    expect(validatorSigned.outcome).toEqual({ kind: 'committed' });
    expect(thirdSigned.outcome).toEqual({ kind: 'committed' });
    expect([...validatorSigned.workingReplica.jPrefixRound!.attestations.keys()].sort()).toEqual(
      [proposerId, validatorId].sort(),
    );
    expect([...thirdSigned.workingReplica.jPrefixRound!.attestations.keys()].sort()).toEqual(
      [proposerId, thirdId].sort(),
    );

    const validatorHead = validatorSigned.workingReplica.jPrefixRound!.attestations.get(validatorId)!;
    const thirdHead = thirdSigned.workingReplica.jPrefixRound!.attestations.get(thirdId)!;
    const claimWithoutSigner = ({ validatorId: _validatorId, signature: _signature, ...claim }: typeof proposerHead) =>
      claim;
    expect(claimWithoutSigner(validatorHead)).toEqual(claimWithoutSigner(proposerHead));
    expect(claimWithoutSigner(thirdHead)).toEqual(claimWithoutSigner(proposerHead));
    expect(
      buildJPrefixCertificate(
        baseState,
        new Map([
          [proposerId, proposerHead],
          [validatorId, validatorHead],
        ]),
      ),
    ).toBeNull();

    const validatorToProposer = routedHead(validatorSigned.outputs, proposerId, validatorId);
    const thirdToProposer = routedHead(thirdSigned.outputs, proposerId, thirdId);
    expect(validatorToProposer).toBeDefined();
    expect(thirdToProposer).toBeDefined();

    const mergedValidator = await applyEntityInput(proposerEnv, proposerReplica, validatorToProposer!);
    expect(mergedValidator.workingReplica.proposal).toBeUndefined();
    const completed = await applyEntityInput(proposerEnv, mergedValidator.workingReplica, thirdToProposer!);
    const certificate = completed.workingReplica.proposal?.jPrefixCertificate;
    expect(certificate).toBeDefined();
    expect([...certificate!.attestations.keys()].sort()).toEqual([...validators].sort());
    expect(verifyJPrefixCertificate(proposerEnv, baseState, certificate!).selected).toMatchObject({
      scannedThroughHeight: 11,
      tipBlockHash: blockHash(11),
    });
  });

  test('finds a common H12 below divergent H14/H13 tips instead of stalling at tip candidates', () => {
    const leftEnv = createEmptyEnv('j-prefix-fork-left');
    const rightEnv = createEmptyEnv('j-prefix-fork-right');
    const observerEnv = createEmptyEnv('j-prefix-fork-observer');
    const leftId = installOwnKey(leftEnv, 'fork-left');
    const rightId = installOwnKey(rightEnv, 'fork-right');
    const observerId = installOwnKey(observerEnv, 'fork-observer');
    const validators = [leftId, rightId, observerId];
    entityId = generateLazyEntityId(
      [
        { name: leftId, weight: 2 },
        { name: rightId, weight: 2 },
        { name: observerId, weight: 1 },
      ],
      4n,
    );
    const baseState = makeState(validators);
    baseState.config.threshold = 4n;
    baseState.config.shares = { [leftId]: 2n, [rightId]: 2n, [observerId]: 1n };
    const forkHash = `0x${'f3'.repeat(32)}`;
    const rightHistory = recordValidatorJHistory(undefined, {
      jurisdictionRef,
      scannedThroughHeight: 13,
      tipBlockHash: forkHash,
      headers: [10, 11, 12]
        .map(jHeight => ({ jHeight, jBlockHash: blockHash(jHeight) }))
        .concat([{ jHeight: 13, jBlockHash: forkHash }]),
      blocks: [
        {
          jurisdictionRef,
          jHeight: 11,
          jBlockHash: blockHash(11),
          eventsHash: canonicalJurisdictionEventsHash([disputeStarted()]),
          events: [disputeStarted()],
        },
      ],
    });
    const replica = (signerId: string, history: ValidatorJHistory): EntityReplica => ({
      entityId,
      signerId,
      entityEncPubKey: '',
      state: cloneEntityState(baseState),
      mempool: [],
      isProposer: signerId === leftId,
      jHistory: history,
    });
    const left = buildLocalJPrefixAttestation(leftEnv, replica(leftId, observedThrough(14, true)))!;
    const right = buildLocalJPrefixAttestation(rightEnv, replica(rightId, rightHistory))!;

    const selected = selectHighestWeightedCommonJPrefix(
      baseState,
      new Map([
        [leftId, left],
        [rightId, right],
      ]),
    );
    expect(selected?.claim.scannedThroughHeight).toBe(12);
    expect(selected?.claim.tipBlockHash).toBe(blockHash(12));
  });

  test('forked empty heads sharing only the certified base authorize zero J events', () => {
    const leftEnv = createEmptyEnv('j-prefix-base-left');
    const rightEnv = createEmptyEnv('j-prefix-base-right');
    const observerEnv = createEmptyEnv('j-prefix-base-observer');
    const leftId = installOwnKey(leftEnv, 'base-left');
    const rightId = installOwnKey(rightEnv, 'base-right');
    const observerId = installOwnKey(observerEnv, 'base-observer');
    const validators = [leftId, rightId, observerId];
    entityId = generateLazyEntityId(
      [
        { name: leftId, weight: 2 },
        { name: rightId, weight: 2 },
        { name: observerId, weight: 1 },
      ],
      4n,
    );
    const baseState = makeState(validators);
    baseState.config.threshold = 4n;
    baseState.config.shares = { [leftId]: 2n, [rightId]: 2n, [observerId]: 1n };
    const history = (tipBlockHash: string): ValidatorJHistory =>
      recordValidatorJHistory(undefined, {
        jurisdictionRef,
        scannedThroughHeight: 11,
        tipBlockHash,
        headers: [
          { jHeight: 10, jBlockHash: blockHash(10) },
          { jHeight: 11, jBlockHash: tipBlockHash },
        ],
        blocks: [],
      });
    const leftReplica: EntityReplica = {
      entityId,
      signerId: leftId,
      entityEncPubKey: '',
      state: cloneEntityState(baseState),
      mempool: [],
      isProposer: true,
      jHistory: history(`0x${'a1'.repeat(32)}`),
    };
    const rightReplica: EntityReplica = {
      entityId,
      signerId: rightId,
      entityEncPubKey: '',
      state: cloneEntityState(baseState),
      mempool: [],
      isProposer: false,
      jHistory: history(`0x${'b2'.repeat(32)}`),
    };
    const heads = new Map([
      [leftId, buildLocalJPrefixAttestation(leftEnv, leftReplica)!],
      [rightId, buildLocalJPrefixAttestation(rightEnv, rightReplica)!],
    ]);
    const certificate = buildJPrefixCertificate(baseState, heads)!;
    expect(certificate.selected.scannedThroughHeight).toBe(10);
    expect(certificate.selected.tipBlockHash).toBe(blockHash(10));
    const frame = {
      height: 1,
      parentFrameHash: 'genesis',
      leader: { proposerSignerId: leftId, view: 0 },
      txs: [],
      jPrefixCertificate: certificate,
    };
    expect(() =>
      assertFrameJPrefix(leftEnv, leftReplica, {
        ...frame,
        jPrefixCertificate: undefined,
      }),
    ).toThrow('J_PREFIX_CERTIFICATE_REQUIRED_FOR_REGISTERED_ENTITY');
    expect(() => assertFrameJPrefix(leftEnv, leftReplica, frame)).not.toThrow();
    expect(() =>
      assertFrameJPrefix(leftEnv, leftReplica, {
        ...frame,
        txs: [{ type: 'j_event', data: {} } as never],
      }),
    ).toThrow('J_PREFIX_RANGE_COUNT_INVALID:1');

    const unregisteredState = cloneEntityState(baseState);
    delete unregisteredState.jHistoryFinality;
    delete unregisteredState.config.jurisdiction;
    unregisteredState.lastFinalizedJHeight = 0;
    const unregisteredReplica = {
      ...leftReplica,
      state: unregisteredState,
      jHistory: undefined,
      jPrefixRound: undefined,
    };
    expect(() =>
      assertFrameJPrefix(leftEnv, unregisteredReplica, {
        ...frame,
        txs: [],
        jPrefixCertificate: undefined,
      }),
    ).not.toThrow();
  });

  test('rejects a validator-signed base claim that conflicts with the Entity-certified anchor', () => {
    const env = createEmptyEnv('j-prefix-corrupt-base');
    const validatorId = installOwnKey(env, 'corrupt-base-validator');
    entityId = generateLazyEntityId([validatorId], 1n);
    const state = makeState([validatorId]);
    state.config.threshold = 1n;
    const replica: EntityReplica = {
      entityId,
      signerId: validatorId,
      entityEncPubKey: '',
      state,
      mempool: [],
      isProposer: true,
      jHistory: observedThrough(10, false),
    };
    const honest = buildLocalJPrefixAttestation(env, replica)!;
    const { signature: _signature, ...unsigned } = honest;
    const conflictingUnsigned = { ...unsigned, tipBlockHash: `0x${'fe'.repeat(32)}` };
    const conflicting = {
      ...conflictingUnsigned,
      signature: signAccountFrame(env, validatorId, hashJPrefixAttestation(conflictingUnsigned)),
    };

    expect(() => mergeJPrefixAttestations(env, state, undefined, new Map([[validatorId, conflicting]]))).toThrow(
      'J_PREFIX_BASE_ATTESTATION_CONFLICT',
    );
  });

  test.each(['missing', 'zero', 'case-duplicate'] as const)(
    'rejects malformed local J-prefix config with %s shares by its explicit invariant code',
    corruption => {
      const env = createEmptyEnv(`j-prefix-invalid-shares-${corruption}`);
      const validatorId = installOwnKey(env, 'invalid-shares-validator');
      entityId = generateLazyEntityId([validatorId], 1n);
      const state = makeState([validatorId]);
      state.config.threshold = 1n;
      const replica: EntityReplica = {
        entityId,
        signerId: validatorId,
        entityEncPubKey: '',
        state,
        mempool: [],
        isProposer: true,
        jHistory: observedThrough(10, false),
      };
      const honest = buildLocalJPrefixAttestation(env, replica)!;
      const attestations = new Map([[validatorId, honest]]);
      expect(selectHighestWeightedCommonJPrefix(state, attestations)?.claim.scannedThroughHeight).toBe(10);

      // Corrupt local configuration only; this is not peer-admissible input.
      if (corruption === 'missing') delete state.config.shares[validatorId];
      else if (corruption === 'zero') state.config.shares[validatorId] = 0n;
      else state.config.shares[validatorId.toUpperCase()] = 1n;
      expect(() => selectHighestWeightedCommonJPrefix(state, attestations)).toThrow(
        `J_PREFIX_INVALID_VALIDATOR_SHARES:${validatorId}`,
      );
    },
  );

  test.each(['off-board signer', 'case-duplicate signer'] as const)(
    'rejects current J-prefix input with %s without poisoning the next valid input',
    async attack => {
      const env = createEmptyEnv(`j-prefix-signer-reject-${attack}`);
      env.quietRuntimeLogs = true;
      const sourceId = installOwnKey(env, 'signer-reject-source');
      const thirdId = installOwnKey(env, 'signer-reject-third');
      const receiverId = installOwnKey(env, 'signer-reject-receiver');
      const outsiderId = installOwnKey(env, 'signer-reject-outsider');
      const validators = [sourceId, thirdId, receiverId];
      entityId = generateLazyEntityId(validators, 3n);
      const state = makeState(validators);
      const replica: EntityReplica = {
        entityId,
        signerId: receiverId,
        entityEncPubKey: '',
        state,
        mempool: [],
        isProposer: false,
        jHistory: observedThrough(10, false),
      };
      const honest = buildLocalJPrefixAttestation(env, { ...replica, signerId: sourceId })!;
      const incoming = new Map([[sourceId, honest]]);
      if (attack === 'off-board signer') {
        const { signature: _signature, ...unsigned } = honest;
        const outsiderVote = { ...unsigned, validatorId: outsiderId };
        incoming.clear();
        // The attacker owns this key and signs valid bytes; authorization must
        // reject the current-round outsider before quorum shares are read.
        incoming.set(outsiderId, {
          ...outsiderVote,
          signature: signAccountFrame(env, outsiderId, hashJPrefixAttestation(outsiderVote)),
        });
      } else {
        incoming.set(sourceId.toUpperCase(), honest);
      }
      expect(() => selectHighestWeightedCommonJPrefix(state, incoming)).toThrow(
        attack === 'off-board signer' ? 'J_PREFIX_UNKNOWN_OR_DUPLICATE_VALIDATOR' : 'J_PREFIX_DUPLICATE_SIGNER',
      );

      const rejected = await applyEntityInput(env, replica, {
        entityId,
        signerId: receiverId,
        jPrefixAttestations: incoming,
      });
      expect(rejected.outcome).toEqual({
        kind: 'rejected',
        code: attack === 'off-board signer' ? 'J_PREFIX_ATTESTATION_REJECTED' : 'ENTITY_INPUT_INVALID',
      });
      expect(rejected.workingReplica.state).toEqual(state);
      expect(rejected.workingReplica.jPrefixRound).toBeUndefined();
      expect(rejected.outputs).toEqual([]);
      expect(rejected.candidateEffects).toEqual([]);

      const accepted = await applyEntityInput(env, rejected.workingReplica, {
        entityId,
        signerId: receiverId,
        jPrefixAttestations: new Map([[sourceId, honest]]),
      });
      expect(accepted.outcome).toEqual({ kind: 'committed' });
      expect([...accepted.workingReplica.jPrefixRound!.attestations.keys()].sort()).toEqual(
        [sourceId, receiverId].sort(),
      );
      expect(accepted.workingReplica.jPrefixRound!.certificate).toBeUndefined();
      expect(accepted.workingReplica.state).toEqual(state);
    },
  );

  test('authenticates stale votes as terminal no-ops, rejects forged stale votes, and defers future votes', async () => {
    const env = createEmptyEnv('j-prefix-stale-terminal');
    env.quietRuntimeLogs = true;
    const receiverId = installOwnKey(env, 'stale-receiver');
    const sourceId = installOwnKey(env, 'stale-source');
    entityId = generateLazyEntityId([receiverId, sourceId], 1n);
    const preState = makeState([receiverId, sourceId]);
    preState.config.threshold = 1n;
    preState.config.shares = { [receiverId]: 1n, [sourceId]: 1n };
    const history = observedThrough(10, false);
    const sourceReplica: EntityReplica = {
      entityId,
      signerId: sourceId,
      entityEncPubKey: '',
      state: preState,
      mempool: [],
      isProposer: false,
      jHistory: history,
    };
    const stale = buildLocalJPrefixAttestation(env, sourceReplica)!;
    const committedState = {
      ...cloneEntityState(preState),
      height: 1,
      prevFrameHash: `0x${'a7'.repeat(32)}`,
      config: {
        ...structuredClone(preState.config),
        validators: [receiverId],
        shares: { [receiverId]: 1n },
      },
    };
    const receiverReplica: EntityReplica = {
      entityId,
      signerId: receiverId,
      entityEncPubKey: '',
      state: committedState,
      mempool: [],
      isProposer: true,
      jHistory: history,
    };

    const staleResult = await applyEntityInput(env, receiverReplica, {
      entityId,
      signerId: receiverId,
      jPrefixAttestations: new Map([[sourceId, stale]]),
    });
    expect(staleResult.outcome).toEqual({ kind: 'committed' });
    expect(staleResult.workingReplica.state).toEqual(committedState);
    expect(staleResult.workingReplica.jPrefixRound).toBeUndefined();
    expect(staleResult.outputs).toEqual([]);

    const replacement = stale.signature.endsWith('ff') ? '00' : 'ff';
    const forged = { ...stale, signature: `${stale.signature.slice(0, -2)}${replacement}` };
    const forgedResult = await applyEntityInput(env, receiverReplica, {
      entityId,
      signerId: receiverId,
      jPrefixAttestations: new Map([[sourceId, forged]]),
    });
    expect(forgedResult.outcome).toEqual({ kind: 'rejected', code: 'J_PREFIX_ATTESTATION_REJECTED' });
    expect(forgedResult.workingReplica.state).toEqual(committedState);

    const { signature: _signature, ...staleUnsigned } = stale;
    const futureUnsigned = {
      ...staleUnsigned,
      validatorId: receiverId,
      targetEntityHeight: 3,
      parentFrameHash: `0x${'b8'.repeat(32)}`,
    };
    const future = {
      ...futureUnsigned,
      signature: signAccountFrame(env, receiverId, hashJPrefixAttestation(futureUnsigned)),
    };
    const futureResult = await applyEntityInput(env, receiverReplica, {
      entityId,
      signerId: receiverId,
      jPrefixAttestations: new Map([[receiverId, future]]),
    });
    expect(futureResult.outcome).toEqual({ kind: 'deferred', reason: 'J_PREFIX_FUTURE_HEIGHT' });
    expect(futureResult.workingReplica.state).toEqual(committedState);
  });

  test('rolls one frozen base round, keeps a scheduled wake first while finalizing the J suffix, then stops', async () => {
    const env = createEmptyEnv('j-prefix-frozen-base-roll');
    env.state.timestamp = 2_000;
    env.quietRuntimeLogs = true;
    const validatorId = installOwnKey(env, 'frozen-base-validator');
    entityId = generateLazyEntityId([validatorId], 1n);
    const baseState = makeState([validatorId]);
    baseState.entityEncryptionPublicKey = provisionTestEntityEncryptionKey(env, entityId).publicKey;
    baseState.config.threshold = 1n;
    baseState.config.shares = { [validatorId]: 1n };
    const replica: EntityReplica = {
      entityId,
      signerId: validatorId,
      entityEncPubKey: '',
      state: baseState,
      mempool: [],
      isProposer: true,
      jHistory: observedThrough(10, false),
    };
    const frozenBaseHead = buildLocalJPrefixAttestation(env, replica)!;
    replica.jPrefixRound = mergeJPrefixAttestations(
      env,
      baseState,
      undefined,
      new Map([[validatorId, frozenBaseHead]]),
    );

    const reserveEvent: JurisdictionEvent = {
      blockNumber: 11,
      blockHash: blockHash(11),
      transactionHash: `0x${'a8'.repeat(32)}`,
      logIndex: 0,
      type: 'ReserveUpdated',
      data: { entity: entityId, tokenId: 1, newBalance: '100' },
    };
    replica.jHistory = recordValidatorJHistory(undefined, {
      jurisdictionRef,
      scannedThroughHeight: 11,
      tipBlockHash: blockHash(11),
      headers: [10, 11].map(jHeight => ({ jHeight, jBlockHash: blockHash(jHeight) })),
      blocks: [
        {
          jurisdictionRef,
          jHeight: 11,
          jBlockHash: blockHash(11),
          eventsHash: canonicalJurisdictionEventsHash([reserveEvent]),
          events: [reserveEvent],
        },
      ],
    });
    env.state.eReplicas.set(`${entityId}:${validatorId}`, replica);
    expect(replica.mempool).toEqual([]);
    expect(hasEntityLeaderWork(replica)).toBe(true);
    expect(hasRuntimeWork(env)).toBe(true);

    const rolled = await applyEntityInput(env, replica, {
      entityId,
      signerId: validatorId,
      entityTxs: [],
    });
    expect(rolled.outcome).toEqual({ kind: 'committed' });
    expect(rolled.workingReplica.state.height).toBe(1);
    expect(rolled.workingReplica.state.lastFinalizedJHeight).toBe(10);
    expect(rolled.workingReplica.certifiedFrameHead?.frame.txs).toEqual([]);
    expect(rolled.workingReplica.jPrefixRound?.targetEntityHeight).toBe(2);
    expect(rolled.workingReplica.jPrefixRound?.certificate?.selected.scannedThroughHeight).toBe(11);

    env.state.timestamp = 3_000;
    rolled.workingReplica.mempool.push({
      type: 'scheduledWake',
      data: {
        version: 1,
        proposerSignerId: validatorId,
        dueAt: 2_500,
        jobs: [{ kind: 'task', id: 'j-prefix-order-regression', dueAt: 2_500 }],
      },
    });
    const finalized = await applyEntityInput(env, rolled.workingReplica, {
      entityId,
      signerId: validatorId,
      entityTxs: [],
    });
    expect(finalized.outcome).toEqual({ kind: 'committed' });
    expect(finalized.workingReplica.state.height).toBe(2);
    expect(finalized.workingReplica.state.lastFinalizedJHeight).toBe(11);
    expect(finalized.workingReplica.state.reserves.get(1)).toBe(100n);
    expect(finalized.workingReplica.certifiedFrameHead?.frame.txs.map(tx => tx.type)).toEqual([
      'scheduledWake',
      'j_event',
    ]);

    env.state.timestamp = 4_000;
    const idle = await applyEntityInput(env, finalized.workingReplica, {
      entityId,
      signerId: validatorId,
      entityTxs: [],
    });
    expect(idle.workingReplica.state.height).toBe(2);
    expect(idle.workingReplica.state.prevFrameHash).toBe(finalized.workingReplica.state.prevFrameHash);
    expect(idle.outputs).toEqual([]);
    env.state.eReplicas.set(`${entityId}:${validatorId}`, idle.workingReplica);
    expect(hasEntityLeaderWork(idle.workingReplica)).toBe(false);
    expect(hasRuntimeWork(env)).toBe(false);
  });

  test('a certified leader change obtains the registered board prefix even without a queued command', async () => {
    const board = createEntityProposalFixture('settlement-prefix-after-timeout', 3n, ['1', '2', '3', '4']);
    entityId = board.entityId;
    const peer = blockHash(77);
    // The first seat is offline. The others have the same registered state and no new J event.
    const seats = ['2', '3', '4'].map(label => board.createValidator(label));
    const nodes = new Map(seats.map(seat => [seat.signerId, seat]));
    const outputs = [];
    for (const seat of seats) {
      const { env, replica, signerId } = seat;
      env.state.timestamp = 100_000;
      const state = makeState(board.validators);
      state.entityEncryptionPublicKey = replica.state.entityEncryptionPublicKey;
      state.accounts = state.accounts.updated(peer, makeAccount(entityId, peer, { chainId: 31337, depositoryAddress }));
      // The workspace went away. The signed intent still needs one frame to clear it.
      state.settlementContinuations = new Map([[peer, { workspaceHash: blockHash(99), actions: [], broadcast: false }]]);
      replica.state = state;
      replica.jHistory = observedThrough(10, false);
      env.state.eReplicas.set(`${entityId}:${signerId}`, replica);
      const vote = createDueScheduledWakeInputs(env, env.state.timestamp).find(input => input.leaderTimeoutVote);
      expect(vote?.leaderTimeoutVote?.nextLeaderId).toBe(seats[0]!.signerId);
      const sent = await applyEntityInput(env, replica, vote!);
      seat.replica = sent.workingReplica;
      outputs.push(...sent.outputs);
    }
    const { allOutputs, results } = await deliverBftOutputs(nodes, outputs);
    expect(results.some(result => result.workingReplica.pendingLeaderCertificate?.toView === 1)).toBe(true);
    expect(allOutputs.some(output => output.jPrefixAttestations?.size)).toBe(true);
    for (const { replica } of seats) {
      expect(replica.state.height).toBe(1);
      expect(replica.state.leaderState?.view).toBe(1);
      expect(replica.state.lastFinalizedJHeight).toBe(10);
      expect(replica.state.settlementContinuations?.size).toBe(0);
    }
  });

  const accountWorkFixture = (seed: string, validators: number) => {
    const env = createEmptyEnv(seed);
    env.state.timestamp = 2_000;
    env.quietRuntimeLogs = true;
    const signers = Array.from({ length: validators }, (_, index) => installOwnKey(env, `${seed}-${index}`));
    const signerId = signers[0]!;
    entityId = generateLazyEntityId(signers, BigInt(validators)).toLowerCase();
    const peerId = `0x${'ff'.repeat(32)}`;
    const state = makeState(signers);
    state.entityEncryptionPublicKey = provisionTestEntityEncryptionKey(env, entityId).publicKey;
    state.config.threshold = BigInt(validators);
    env.state.jReplicas.set('JPrefixTestnet', createTestJReplica({
      name: 'JPrefixTestnet', chainId: 31337,
      contracts: {
        depository: depositoryAddress, entityRegistry: `0x${'97'.repeat(20)}`,
        account: `0x${'98'.repeat(20)}`, clauseEvaluator: `0x${'99'.repeat(20)}`,
      },
    }));
    const account = makeAccount(entityId, peerId, { chainId: 31337, depositoryAddress });
    account.mempool.push({ type: 'direct_payment', data: {
      tokenId: 1, amount: 1n, route: [peerId], deliveryMode: 'direct', fromEntityId: entityId, toEntityId: peerId,
    } });
    state.accounts = state.accounts.updated(peerId, account);
    const key = `${entityId}:${signerId}`;
    env.state.eReplicas.set(key, {
      entityId, signerId, state, mempool: [], isProposer: true, jHistory: observedThrough(11, true),
    });
    const wake = { entityId, signerId, entityTxs: [] };
    // Asks the way a sibling Entity's commit does, then keeps the returned replica as the Runtime does.
    const ask = async () => {
      const asked = await applyEntityInput(env, env.state.eReplicas.get(key)!, wake, { trustedLocalRuntimeProtocol: 'account-work' });
      env.state.eReplicas.set(key, asked.workingReplica);
      return asked;
    };
    const ordinary = () => applyEntityInput(env, env.state.eReplicas.get(key)!, wake);
    return { env, key, signers, peerId, wake, ask, ordinary, digest: () => buildStorageLiveReplicaMetaCommitment(env).digest };
  };

  test('Account-only work waits for a newer certified J range without a trace, and one ordinary frame carries both', async () => {
    const { env, peerId, wake, ask, ordinary, digest } = accountWorkFixture('j-prefix-account-work', 1);
    const before = digest();
    const asked = await ask();
    expect(asked.outcome).toEqual({ kind: 'committed' });
    expect(asked.outputs).toEqual([]);
    expect(asked.workingReplica.state.height).toBe(0);
    expect(digest()).toBe(before);

    expect(collectReplicaMempoolWakeInputs(env)).toEqual({ entityInputs: [], accountInputs: [wake] });
    const woken = await ordinary();
    expect(woken.workingReplica.state.height).toBe(1);
    expect(woken.workingReplica.certifiedFrameHead?.frame.txs.map(tx => tx.type)).toEqual(['j_event']);
    expect(woken.workingReplica.state.lastFinalizedJHeight).toBe(11);
    expect(woken.workingReplica.state.accounts.get(peerId)?.pendingFrame?.accountTxs.map(tx => tx.type))
      .toEqual(['direct_payment']);
  });

  test('a multi-signer Account-only attempt sends no vote, and the ordinary wake sends it to every validator', async () => {
    const { env, key, signers, wake, ask, ordinary, digest } = accountWorkFixture('j-prefix-account-work-board', 3);
    const before = digest();
    const asked = await ask();
    expect(asked.outputs).toEqual([]);
    expect(asked.workingReplica.jPrefixRound).toBeUndefined();
    expect(digest()).toBe(before);

    expect(collectReplicaMempoolWakeInputs(env)).toEqual({ entityInputs: [], accountInputs: [wake] });
    const woken = await ordinary();
    expect(woken.outputs.map(output => output.signerId)).toEqual(signers.slice(1));
    for (const output of woken.outputs) {
      expect(output.jPrefixAttestations?.get(signers[0]!)?.scannedThroughHeight).toBe(11);
    }
    // A seat that missed the vote asks for it. Nobody outside the board gets an answer.
    const sync = (seat: string) => applyEntityInput(env, woken.workingReplica, {
      entityId, signerId: signers[0]!, bftMessage: { kind: 'sync', signerId: seat, height: 0, frameHash: 'genesis', askedAt: 1 },
    });
    const answer = (await sync(signers[1]!)).outputs;
    expect(answer.map(output => output.signerId)).toEqual([signers[1], signers[1]]);
    expect(answer[1]?.bftMessage).toEqual({
      kind: 'synced', signerId: signers[0]!, height: 0, askedAt: 1, watchedTo: 11, sameFrame: true,
    });
    expect(answer[0]?.jPrefixAttestations?.get(signers[0]!)?.scannedThroughHeight).toBe(11);
    expect((await sync(`0x${'66'.repeat(20)}`)).outputs).toEqual([]);
    expect((await sync(signers[0]!)).outputs).toEqual([]);
    // Its own vote is out. Until another vote arrives the Runtime must rest, or it never reads the network.
    env.state.eReplicas.set(key, woken.workingReplica);
    expect(hasRuntimeWork(env)).toBe(false);
  });

  test('a multi-signer Account-only attempt that made a proposal keeps it and sends it', async () => {
    const { env, key, signers, ask } = accountWorkFixture('account-work-board-proposal', 3);
    // An Entity without chain history proposes without a J certificate.
    const replica = env.state.eReplicas.get(key)!;
    delete replica.jHistory;
    delete replica.state.jHistoryFinality;
    delete replica.state.config.jurisdiction!.registrationBlock;
    const asked = await ask();
    expect(asked.workingReplica.proposal?.height).toBe(1);
    expect(asked.entityContext).toBeDefined();
    expect(asked.outputs.map(output => output.signerId)).toEqual(expect.arrayContaining(signers.slice(1)));
    // The Account work stays queued until the board commits. Neither the waiting leader nor a follower may spin on it.
    expect(hasRuntimeWork(env)).toBe(false);
    env.state.eReplicas.clear();
    env.state.eReplicas.set(`${entityId}:${signers[1]!}`, {
      ...asked.workingReplica, signerId: signers[1]!, isProposer: false, proposal: undefined, lockedFrame: undefined,
    } as EntityReplica);
    expect(hasRuntimeWork(env)).toBe(false);
  });

  test('accepts only an empty common-base roll when its local round already has a stronger prefix', () => {
    const signerEnvs = [
      createEmptyEnv('j-prefix-exact-base-1'),
      createEmptyEnv('j-prefix-exact-base-2'),
      createEmptyEnv('j-prefix-exact-base-3'),
      createEmptyEnv('j-prefix-event-ahead-4'),
    ];
    const validators = signerEnvs.map((env, index) => installOwnKey(env, `exact-base-${index + 1}`));
    entityId = generateLazyEntityId(validators, 3n);
    const state = makeState(validators);
    const heads = new Map(
      validators.map((signerId, index) => {
        const history = index === 0 ? observedThrough(10, false) : observedThrough(11, true);
        const attestation = buildLocalJPrefixAttestation(signerEnvs[index]!, {
          entityId,
          signerId,
          entityEncPubKey: '',
          state: cloneEntityState(state),
          mempool: [],
          isProposer: index === 0,
          jHistory: history,
        })!;
        return [signerId, attestation] as const;
      }),
    );
    const incomingRound = mergeJPrefixAttestations(
      signerEnvs[0]!,
      state,
      undefined,
      new Map(Array.from(heads.entries()).slice(0, 3)),
    );
    expect(incomingRound.certificate?.selected.scannedThroughHeight).toBe(10);
    const localRound = mergeJPrefixAttestations(signerEnvs[0]!, state, undefined, heads);
    expect(localRound.certificate?.selected.scannedThroughHeight).toBe(11);
    const aheadReplica: EntityReplica = {
      entityId,
      signerId: validators[3]!,
      state,
      mempool: [],
      isProposer: false,
      jHistory: observedThrough(11, true),
      jPrefixRound: localRound,
    };
    const emptyRoll = {
      height: 1,
      parentFrameHash: 'genesis',
      leader: { proposerSignerId: validators[0]!, view: 0 },
      txs: [],
      jPrefixCertificate: incomingRound.certificate,
    };

    expect(() => assertFrameJPrefix(signerEnvs[0]!, aheadReplica, emptyRoll)).not.toThrow();
    expect(() =>
      assertFrameJPrefix(signerEnvs[0]!, aheadReplica, {
        ...emptyRoll,
        txs: [{ type: 'chat', data: { from: validators[0]!, message: 'must wait for J prefix' } }],
      }),
    ).toThrow('J_PREFIX_STRONGER_LOCAL_CERTIFICATE');
  });

  test('does not roll a frozen base round for an authenticated empty suffix at any distance', async () => {
    const env = createEmptyEnv('j-prefix-frozen-empty-liveness-roll');
    env.state.timestamp = 2_000;
    env.quietRuntimeLogs = true;
    const validatorId = installOwnKey(env, 'frozen-empty-validator');
    entityId = generateLazyEntityId([validatorId], 1n);
    const baseState = makeState([validatorId]);
    baseState.config.threshold = 1n;
    baseState.config.shares = { [validatorId]: 1n };
    const replica: EntityReplica = {
      entityId,
      signerId: validatorId,
      entityEncPubKey: '',
      state: baseState,
      mempool: [],
      isProposer: true,
      jHistory: observedThrough(10, false),
    };
    const frozenBaseHead = buildLocalJPrefixAttestation(env, replica)!;
    replica.jPrefixRound = mergeJPrefixAttestations(
      env,
      baseState,
      undefined,
      new Map([[validatorId, frozenBaseHead]]),
    );

    replica.jHistory = observedThrough(110, false);
    env.state.eReplicas.set(`${entityId}:${validatorId}`, replica);

    expect(hasEntityLeaderWork(replica)).toBe(false);
    expect(hasRuntimeWork(env)).toBe(false);
    expect(replica.state.lastFinalizedJHeight).toBe(10);
    expect(replica.jHistory.scannedThroughHeight).toBe(110);
  });

  test('freezes H11 vote, preserves a semantic H12 event, then automatically finalizes H12 next round', async () => {
    const env = createEmptyEnv('j-prefix-next-round-carry');
    env.state.timestamp = 2_000;
    env.quietRuntimeLogs = true;
    const validatorId = installOwnKey(env, 'next-round-validator');
    entityId = generateLazyEntityId([validatorId], 1n);
    const state = makeState([validatorId]);
    state.entityEncryptionPublicKey = provisionTestEntityEncryptionKey(env, entityId).publicKey;
    state.config.threshold = 1n;
    state.config.shares = { [validatorId]: 1n };
    const replica: EntityReplica = {
      entityId,
      signerId: validatorId,
      entityEncPubKey: '',
      state,
      mempool: [],
      isProposer: true,
      jHistory: observedThrough(11, false),
    };
    const head11 = buildLocalJPrefixAttestation(env, replica)!;
    replica.jPrefixRound = mergeJPrefixAttestations(env, state, undefined, new Map([[validatorId, head11]]));

    const reserveEvent = reserveUpdatedAt(12, 120n);
    replica.jHistory = recordValidatorJHistory(undefined, {
      jurisdictionRef,
      scannedThroughHeight: 12,
      tipBlockHash: blockHash(12),
      headers: [10, 11, 12].map(jHeight => ({ jHeight, jBlockHash: blockHash(jHeight) })),
      blocks: [{
        jurisdictionRef,
        jHeight: 12,
        jBlockHash: blockHash(12),
        eventsHash: canonicalJurisdictionEventsHash([reserveEvent]),
        events: [reserveEvent],
      }],
    });
    const sameRoundHead12 = buildLocalJPrefixAttestation(env, replica)!;
    expect(() =>
      mergeJPrefixAttestations(env, state, replica.jPrefixRound, new Map([[validatorId, sameRoundHead12]])),
    ).toThrow('J_PREFIX_ATTESTATION_EQUIVOCATION');
    expect(replica.jPrefixRound.attestations.get(validatorId)?.scannedThroughHeight).toBe(11);
    expect(replica.jHistory.scannedThroughHeight).toBe(12);

    const first = await applyEntityInput(env, replica, {
      entityId,
      signerId: validatorId,
      entityTxs: [],
    });
    expect(first.outcome).toEqual({ kind: 'committed' });
    expect(first.workingReplica.state.lastFinalizedJHeight).toBe(11);
    expect(first.workingReplica.jPrefixRound?.targetEntityHeight).toBe(2);
    expect(first.workingReplica.jPrefixRound?.attestations.get(validatorId)?.scannedThroughHeight).toBe(12);
    expect(
      first.outputs.some(
        output => output.entityId === entityId && output.signerId === validatorId && output.entityTxs?.length === 0,
      ),
    ).toBe(true);

    const restoredRound = restoreJPrefixRound(
      env,
      first.workingReplica.state,
      structuredClone(first.workingReplica.jPrefixRound!),
    );
    expect(restoredRound).toEqual(first.workingReplica.jPrefixRound!);

    env.state.timestamp = 3_000;
    const second = await applyEntityInput(env, first.workingReplica, {
      entityId,
      signerId: validatorId,
      entityTxs: [],
    });
    expect(second.outcome).toEqual({ kind: 'committed' });
    expect(second.workingReplica.state.lastFinalizedJHeight).toBe(12);
    expect(second.workingReplica.state.reserves.get(1)).toBe(120n);
    expect(second.workingReplica.jPrefixRound).toBeUndefined();

    env.state.timestamp = 4_000;
    const third = await applyEntityInput(env, second.workingReplica, {
      entityId,
      signerId: validatorId,
      entityTxs: [
        {
          type: 'profile-update',
          data: { profile: { entityId, name: 'unchanged-J-height' } },
        },
      ],
    });
    expect(third.outcome).toEqual({ kind: 'committed' });
    expect(third.workingReplica.state.height).toBe(3);
    expect(third.workingReplica.state.lastFinalizedJHeight).toBe(12);
    expect(third.workingReplica.jPrefixRound).toBeUndefined();
    expect(
      third.workingReplica.certifiedFrameHead?.frame.jPrefixCertificate?.selected.scannedThroughHeight,
    ).toBe(12);
  });

  test('does not auto-roll a header-only head observed after the current vote before liveness is due', async () => {
    const env = createEmptyEnv('j-prefix-header-only-no-post-commit-roll');
    env.state.timestamp = 2_000;
    env.quietRuntimeLogs = true;
    const validatorId = installOwnKey(env, 'header-only-no-post-commit-roll-validator');
    entityId = generateLazyEntityId([validatorId], 1n);
    const state = makeState([validatorId]);
    state.entityEncryptionPublicKey = provisionTestEntityEncryptionKey(env, entityId).publicKey;
    state.config.threshold = 1n;
    state.config.shares = { [validatorId]: 1n };
    const replica: EntityReplica = {
      entityId,
      signerId: validatorId,
      entityEncPubKey: '',
      state,
      mempool: [],
      isProposer: true,
      jHistory: observedThrough(11, false),
    };
    const signedHead11 = buildLocalJPrefixAttestation(env, replica)!;
    replica.jPrefixRound = mergeJPrefixAttestations(
      env,
      state,
      undefined,
      new Map([[validatorId, signedHead11]]),
    );

    // The watcher learns one more authenticated empty block after this round's
    // immutable vote. That local evidence must remain available for the next
    // real Entity frame, but must not manufacture an otherwise-empty frame.
    replica.jHistory = observedThrough(12, false);
    const committed = await applyEntityInput(env, replica, {
      entityId,
      signerId: validatorId,
      entityTxs: [],
    });

    expect(committed.outcome).toEqual({ kind: 'committed' });
    expect(committed.workingReplica.state.height).toBe(1);
    expect(committed.workingReplica.state.lastFinalizedJHeight).toBe(11);
    expect(committed.workingReplica.jPrefixRound).toBeUndefined();
    expect(
      committed.outputs.some(
        output => output.entityId === entityId && output.signerId === validatorId && output.entityTxs?.length === 0,
      ),
    ).toBe(false);

    env.state.eReplicas.set(`${entityId}:${validatorId}`, committed.workingReplica);
    expect(hasEntityLeaderWork(committed.workingReplica)).toBe(false);
    expect(hasRuntimeWork(env)).toBe(false);
  });

  test.each([5_783, 150_000])('single signer finalizes an empty J-prefix through %i without a timer wake', async (headHeight) => {
    const env = createEmptyEnv('j-prefix-budgeted-empty-catch-up');
    env.state.timestamp = 2_000;
    env.quietRuntimeLogs = true;
    const validatorId = installOwnKey(env, 'budgeted-empty-validator');
    entityId = generateLazyEntityId([validatorId], 1n);
    const state = makeState([validatorId]);
    state.entityEncryptionPublicKey = provisionTestEntityEncryptionKey(env, entityId).publicKey;
    state.config.threshold = 1n;
    state.config.shares = { [validatorId]: 1n };
    let replica: EntityReplica = {
      entityId,
      signerId: validatorId,
      entityEncPubKey: '',
      state,
      mempool: [],
      isProposer: true,
      jHistory: observedThrough(headHeight, false),
    };
    const firstHead = buildLocalJPrefixAttestation(env, replica)!;
    replica.jPrefixRound = mergeJPrefixAttestations(
      env,
      state,
      undefined,
      new Map([[validatorId, firstHead]]),
    );

    let frames = 0;
    while (replica.state.lastFinalizedJHeight < headHeight && frames < 10) {
      const result = await applyEntityInput(env, replica, {
        entityId,
        signerId: validatorId,
        entityTxs: [],
      });
      expect(result.outcome).toEqual({ kind: 'committed' });
      replica = result.workingReplica;
      frames += 1;
      if (replica.state.lastFinalizedJHeight < headHeight) {
        expect(result.outputs.some((output) =>
          output.entityId === entityId && output.signerId === validatorId && output.entityTxs?.length === 0
        )).toBe(true);
      }
      env.state.timestamp += 1;
    }

    expect(replica.state.lastFinalizedJHeight).toBe(headHeight);
    expect(frames).toBe(1);
    expect(replica.jPrefixRound).toBeUndefined();
  }, 30_000);

  test('an active proposer cannot censor an observed DisputeStarted before or after timeout', async () => {
    // Three runtimes intentionally own only their validator key. A single
    // process holding every private key would hide proposer-controlled signing.
    const proposerEnv = createEmptyEnv('j-prefix-proposer-runtime');
    const validatorEnv = createEmptyEnv('j-prefix-validator-runtime');
    const laggingEnv = createEmptyEnv('j-prefix-lagging-runtime');
    const proposerId = installOwnKey(proposerEnv, 'proposer');
    const validatorId = installOwnKey(validatorEnv, 'validator');
    const laggingId = installOwnKey(laggingEnv, 'lagging');
    const validators = [proposerId, validatorId, laggingId];
    entityId = generateLazyEntityId(validators, 3n);
    const baseState = makeState(validators);
    baseState.entityEncryptionPublicKey = provisionTestEntityEncryptionKey(proposerEnv, entityId).publicKey;
    provisionTestEntityEncryptionKey(validatorEnv, entityId);
    provisionTestEntityEncryptionKey(laggingEnv, entityId);

    const proposerReplica: EntityReplica = {
      entityId,
      signerId: proposerId,
      entityEncPubKey: '',
      state: cloneEntityState(baseState),
      mempool: [],
      isProposer: true,
      jHistory: observedThrough(11, true),
    };
    const validatorReplica: EntityReplica = {
      entityId,
      signerId: validatorId,
      entityEncPubKey: '',
      state: cloneEntityState(baseState),
      mempool: [],
      isProposer: false,
      jHistory: observedThrough(11, true),
    };
    const laggingReplica: EntityReplica = {
      entityId,
      signerId: laggingId,
      entityEncPubKey: '',
      state: cloneEntityState(baseState),
      mempool: [],
      isProposer: false,
      jHistory: observedThrough(10, false),
    };
    proposerEnv.state.eReplicas.set(`${entityId}:${proposerId}`, proposerReplica);
    validatorEnv.state.eReplicas.set(`${entityId}:${validatorId}`, validatorReplica);
    laggingEnv.state.eReplicas.set(`${entityId}:${laggingId}`, laggingReplica);

    for (const timestamp of [2_000, 62_001]) {
      proposerEnv.state.timestamp = timestamp;
      validatorEnv.state.timestamp = timestamp;
      const proposal = await buildOrdinaryProposal(proposerEnv, proposerReplica.state, proposerId, timestamp);
      const result = await applyEntityInput(validatorEnv, validatorReplica, {
        entityId,
        signerId: validatorId,
        proposedFrame: proposal,
      });

      expect(result.outcome).toEqual({ kind: 'rejected', code: 'PROPOSAL_J_RANGE_MISMATCH' });
      expect(result.outputs).toHaveLength(0);
      expect(result.workingReplica.lockedFrame).toBeUndefined();
    }
  });

  // Watchers read the chain at their own pace. Two validators certify block 11
  // while the leader's watcher is still at block 10: the leader cannot sign the
  // range yet, and an ordinary delay must not throw out of its Entity step.
  test('a leader whose watcher is behind the certified prefix waits and proposes after catching up', async () => {
    const envs = ['leader', 'second', 'third'].map(name => createEmptyEnv(`j-prefix-lagging-leader-${name}`));
    envs.forEach(env => { env.state.timestamp = 2_000; });
    const signers = envs.map((env, index) => installOwnKey(env, `lagging-leader-${index}`));
    entityId = generateLazyEntityId(signers, 2n);
    const state = makeState(signers);
    state.config.threshold = 2n;
    envs.forEach(env => {
      state.entityEncryptionPublicKey = provisionTestEntityEncryptionKey(env, entityId).publicKey;
    });
    const replicaAt = (index: number, height: number, hasEvent: boolean): EntityReplica => ({
      entityId, signerId: signers[index]!, state: cloneEntityState(state), mempool: [],
      isProposer: index === 0, jHistory: observedThrough(height, hasEvent),
    });
    const [leaderEnv, leaderId] = [envs[0]!, signers[0]!];
    let leader = replicaAt(0, 10, false);
    for (const index of [1, 2]) {
      const ahead = replicaAt(index, 11, true);
      const head = buildLocalJPrefixAttestation(envs[index]!, ahead, ahead.jHistory!)!;
      const waiting = await applyEntityInput(leaderEnv, leader, {
        entityId, signerId: leaderId, jPrefixAttestations: new Map([[signers[index]!, head]]),
      });
      expect(waiting.outcome).toEqual({ kind: 'committed' });
      expect(waiting.workingReplica.proposal).toBeUndefined();
      leader = waiting.workingReplica;
    }

    // The Runtime must not spin on a wait, and must wake once the scan arrives.
    leaderEnv.state.eReplicas.set(`${entityId}:${leaderId}`, leader);
    expect(collectReplicaMempoolWakeInputs(leaderEnv).entityInputs).toEqual([]);
    leader.jHistory = observedThrough(11, true);
    expect(collectReplicaMempoolWakeInputs(leaderEnv).entityInputs).toHaveLength(1);
    const caughtUp = await applyEntityInput(leaderEnv, leader, {
      entityId, signerId: leaderId, entityTxs: [],
    });
    expect(caughtUp.workingReplica.proposal?.jPrefixCertificate?.selected.scannedThroughHeight).toBe(11);
  });

  test('wave3: projectCommittedJPrefixRound drops under-threshold pending cert and duplicate attestation admits companion entityTxs', async () => {
    const { projectCommittedJPrefixRound } = await import('../../../entity/consensus/j-prefix/prefix-round');
    const envs = [
      createEmptyEnv('wave3-jp-0'),
      createEmptyEnv('wave3-jp-1'),
      createEmptyEnv('wave3-jp-2'),
    ];
    envs.forEach(e => { e.state.timestamp = 2_000; });
    const signers = envs.map((e, index) => installOwnKey(e, `wave3-${index}`));
    const committedEntityId = generateLazyEntityId(signers, 3n);
    entityId = committedEntityId;
    const committedState = makeState(signers);
    const history = observedThrough(10, false);
    const a0 = buildLocalJPrefixAttestation(envs[0]!, {
      entityId: committedEntityId,
      signerId: signers[0]!,
      entityEncPubKey: '',
      state: cloneEntityState(committedState),
      mempool: [],
      isProposer: true,
      jHistory: history,
    }, history)!;
    const a1 = buildLocalJPrefixAttestation(envs[1]!, {
      entityId: committedEntityId,
      signerId: signers[1]!,
      entityEncPubKey: '',
      state: cloneEntityState(committedState),
      mempool: [],
      isProposer: false,
      jHistory: history,
    }, history)!;
    // Pending 2-of-3 cert built under a 2/3 pending board cannot survive projection onto a 3/3 committed board.
    const pendingState: EntityState = {
      ...committedState,
      config: { ...committedState.config, threshold: 2n },
    };
    const twoOfThreeAttestations = new Map([[signers[0]!, a0], [signers[1]!, a1]]);
    const pendingCert = buildJPrefixCertificate(pendingState, twoOfThreeAttestations)!;
    expect(pendingCert).not.toBeNull();
    const projected = projectCommittedJPrefixRound(
      {
        targetEntityHeight: 1,
        parentFrameHash: 'genesis',
        jurisdictionRef: pendingCert.jurisdictionRef,
        baseHeight: 0,
        attestations: twoOfThreeAttestations,
        certificate: pendingCert,
      },
      committedState,
    );
    expect(projected?.certificate).toBeUndefined();

    // Duplicate local attestation accompanied by entityTxs must admit companion txs instead of returning early.
    const proposerEnv = envs[0]!;
    const proposerReplica: EntityReplica = {
      entityId: committedEntityId,
      signerId: signers[0]!,
      entityEncPubKey: '',
      state: cloneEntityState(committedState),
      mempool: [],
      isProposer: true,
      jHistory: history,
      jPrefixRound: {
        targetEntityHeight: 1,
        parentFrameHash: 'genesis',
        jurisdictionRef: a0.jurisdictionRef,
        baseHeight: a0.baseHeight,
        attestations: new Map([[signers[0]!, a0]]),
      },
    };
    const res = await applyEntityInput(proposerEnv, proposerReplica, {
      entityId: committedEntityId,
      signerId: signers[0]!,
      jPrefixAttestations: new Map([[signers[0]!, a0]]),
      entityTxs: [{ type: 'chat', data: { from: signers[0]!, message: 'alongside-dup-jprefix' } }],
    });
    expect(res.outcome).toEqual({ kind: 'committed' });
    expect(res.workingReplica.mempool.map(tx => tx.type)).toEqual(['entityCommand']);
  });
});
