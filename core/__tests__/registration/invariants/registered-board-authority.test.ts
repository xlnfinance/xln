import { afterEach, describe, expect, test } from 'bun:test';
import { SigningKey, computeAddress, zeroPadValue } from 'ethers';

import {
  clearSignerKeys,
  deriveSignerKeySync,
  registerSignerKey,
  signAccountFrame,
  signDigestBytesWithPrivateKey,
} from '../../../account/crypto';
import { encodeBoard, generateLazyEntityId, generateNumberedEntityId, hashBoard } from '../../../entity/factory';
import { applyEntityInput, selectProposableEntityTxs } from '../../../entity/consensus';
import {
  getBoardHandoverFrameConfig,
  getPendingBoardHandoverConfig,
  withBoardAuthority,
} from '../../../entity/consensus/authority/board-handover';
import { applyEntityTx } from '../../../entity/tx/apply';
import { buildQuorumHanko, verifyHankoForHash } from '../../../hanko/signing';
import { encodeSignedHanko } from '../../../hanko/codec';
import { hashHankoBoardClaim, resolveHankoBoardDelays } from '../../../hanko/claims';
import {
  applyCertifiedBoardRegistryEvent,
  cacheCertifiedBoardNodes,
  createCertifiedBoardProof,
  getCertifiedBoardNodeStore,
  getCertifiedBoardStackKey,
  getCertifiedBoardEntityKey,
  hashCertifiedBoardNode,
  hashCertifiedBoardRecord,
  lookupCertifiedBoardRecord,
  EMPTY_CERTIFIED_BOARD_ROOT,
  putCertifiedBoardRecord,
  resolveObserverCertifiedBoardHash,
  resolveObserverCertifiedBoardRecord,
  resolveUniqueCertifiedRegisteredBoardRecord,
  verifyCertifiedBoardProof,
} from '../../../jurisdiction/machine/board-registry';
import { deriveEncryptionKeyPair, pubKeyToHex } from '../../../protocol/crypto/p2p-crypto';
import { computeProfileHash, signProfileRuntimeRoute, verifyProfileSignature } from '../../../entity/profile/profile-signing';
import type { Profile } from '../../../entity/profile';
import { buildLocalEntityProfile } from '../../../node/network/p2p/gossip/helper';
import { announceCertifiedLocalProfiles } from '../../../node/network/p2p/gossip/local-profile-lifecycle';
import { canonicalJurisdictionEventsHash , getJEventJurisdictionRef } from '../../../jurisdiction/machine/event-observation';
import { foldJHistoryRoot, EMPTY_J_HISTORY_ROOT } from '../../../jurisdiction/machine/history-consensus';
import { buildLocalJPrefixAttestation } from '../../../jurisdiction/machine/history/j-prefix-consensus';
import { deliverBftOutputs } from '../../helpers/entity-proposal-fixture';
import { recordValidatorJHistory } from '../../../jurisdiction/machine/local-history';
import { closeInfraDb, createEmptyEnv, restoreEnvFromCheckpointSnapshot } from '../../../runtime';
import { createDueScheduledWakeInputs, refreshScheduledWakeIndex } from '../../../runtime/mempool/scheduled-wake';
import { buildRuntimeRecoveryCheckpointSnapshot } from '../../../node/storage/wal/snapshot';
import { projectReplicaMeta } from '../../../node/storage/read/projections';
import {
  commitEntityFrameCandidateState,
  createEntityFrameCandidateState,
} from '../../../entity/state-clone';
import { putEntityAccountCandidate } from '../../../entity/state/persistent-account-map';
import {
  buildEntityFrameAuthority,
  computeCanonicalEntityConsensusStateHash,
} from '../../../entity/consensus/state-root';
import type { EntityTx } from '../../../types/entity-tx';
import type { EntityReplica, EntityState, JurisdictionConfig } from '../../../entity/types';
import type { RuntimeReplica } from '../../../runtime/types';
import type { JurisdictionEvent } from '../../../types/jurisdiction-events';
import { addr, entity, makeAccount, makeState, provisionTestEntityEncryptionKey } from '../../helpers/cross-j';
import { provisionTestEntityEncryptionKey as provisionCanonicalTestEntityEncryptionKey } from '../../../qa/entity-creation-fixture';
import { buildJEventRangeData } from '../../helpers/j-history';
import { FailureDispositionError } from '../../../protocol/errors/failure-taxonomy';
import { resolveObserverCertifiedAccountCounterpartyProposer } from '../../../entity/account/account-counterparty-route';
import {
  handleGossipProfileVerification,
  PROFILE_CONTROL_BODY_MAX_BYTES,
} from '../../../node/api/server/control/gossip/profile-verification';
import {
  deriveRuntimeAdapterCapabilityToken,
  resolveRuntimeAdapterAuthSeed,
} from '../../../node/api/runtime-adapter/security/auth';
import { DaemonControlClient } from '../../../node/orchestrator/daemon-control';
import { LIMITS } from '../../../config/constants';
import { encodeBinaryPayload, encodeCanonicalConsensusBytes } from '../../../protocol/serialization/binary-codec';
import { serializeTaggedJson } from '../../../protocol/serialization';

const hex = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString('hex')}`;
const entityRegistryAddress = addr('e1');
const depositoryAddress = addr('d1');
const jurisdiction = {
  name: 'Certified registry',
  address: 'http://127.0.0.1:8545',
  chainId: 31_337,
  depositoryAddress,
  entityRegistryAddress,
  entityRegistryDeploymentBlock: 1,
  registrationBlock: 2,
} satisfies JurisdictionConfig;
const registeredEntityId = generateNumberedEntityId(2).toLowerCase();
const blockHash = (byte: string): string => `0x${byte.repeat(32)}`;

const checkpointAnchor = (state: EntityState) => ({
  entityId: state.entityId,
  height: state.height,
  frameHash: state.prevFrameHash ?? 'genesis',
  stateRoot: computeCanonicalEntityConsensusStateHash(state),
  authority: buildEntityFrameAuthority(state),
});

const event = (
  type: 'FoundationBootstrapped' | 'EntityRegistered' | 'BoardActivated',
  boardHash: string,
  options: {
    entityId?: string;
    height?: number;
    logIndex?: number;
    previousBoardHash?: string;
    previousBoardValidUntil?: number;
    boardEpoch?: number;
  } = {},
): JurisdictionEvent => {
  const height = options.height ?? (type === 'FoundationBootstrapped' ? 1 : 2);
  const logIndex = options.logIndex ?? 0;
  const common = {
    blockNumber: height,
    blockHash: blockHash(height.toString(16).padStart(2, '0')),
    transactionHash: blockHash((height + logIndex + 32).toString(16).padStart(2, '0')),
    logIndex,
  };
  if (type === 'FoundationBootstrapped') return {
    type,
    data: { recipient: addr('f1'), boardHash, controlTokenId: '2', dividendTokenId: '3' },
    ...common,
  };
  const entityId = options.entityId ?? registeredEntityId;
  if (type === 'EntityRegistered') return {
    type,
    data: { entityId, entityNumber: BigInt(entityId).toString(), boardHash },
    ...common,
  };
  return {
    type,
    data: {
      entityId,
      previousBoardHash: options.previousBoardHash ?? blockHash('32'),
      newBoardHash: boardHash,
      previousBoardValidUntil: String(options.previousBoardValidUntil ?? 1_700_604_800),
      boardEpoch: String(options.boardEpoch ?? 1),
    },
    ...common,
  };
};

const installEvents = (
  env: RuntimeReplica,
  state: EntityState,
  events: JurisdictionEvent[],
): void => {
  for (const item of events) {
    const applied = applyCertifiedBoardRegistryEvent(
      state.certifiedBoardState,
      getCertifiedBoardNodeStore(env),
      jurisdiction,
      item,
    );
    cacheCertifiedBoardNodes(env, applied.newNodes);
    state.certifiedBoardState = applied.state;
  }
};

const certifyEventPrefix = (
  state: EntityState,
  events: JurisdictionEvent[],
): void => {
  const jurisdictionRef = getJEventJurisdictionRef(state.config.jurisdiction);
  let eventHistoryRoot = EMPTY_J_HISTORY_ROOT;
  state.jBlockChain = events.map((item) => {
    const eventsHash = canonicalJurisdictionEventsHash([item]);
    const block = {
      jurisdictionRef,
      jHeight: item.blockNumber,
      jBlockHash: item.blockHash,
      eventsHash,
      events: [item],
      finalizedAt: 1,
      proposerSignerId: addr('77'),
      proposerSignature: blockHash('f1'),
    };
    eventHistoryRoot = foldJHistoryRoot(eventHistoryRoot, [block]);
    return block;
  });
  const last = events.at(-1)!;
  state.lastFinalizedJHeight = last.blockNumber;
  state.jHistoryFinality = {
    jurisdictionRef,
    baseHeight: 0,
    finalizedThroughHeight: last.blockNumber,
    tipBlockHash: last.blockHash,
    eventHistoryRoot,
    proposerSignerId: addr('77'),
    proposerSignature: blockHash('f1'),
    entityHeight: 1,
  };
  state.certifiedBoardState = {
    ...state.certifiedBoardState!,
    finalizedJHeight: last.blockNumber,
    finalizedJBlockHash: last.blockHash,
    eventHistoryRoot,
  };
};

const jRangeTx = (from: string, events: JurisdictionEvent[]): EntityTx => {
  const byHeight = new Map<number, JurisdictionEvent[]>();
  for (const item of events) {
    const blockEvents = byHeight.get(item.blockNumber) ?? [];
    blockEvents.push(item);
    byHeight.set(item.blockNumber, blockEvents);
  }
  const blocks = [...byHeight.entries()]
    .sort(([left], [right]) => left - right)
    .map(([blockNumber, blockEvents]) => ({
      blockNumber,
      blockHash: blockEvents[0]!.blockHash,
      eventsHash: canonicalJurisdictionEventsHash(blockEvents),
      events: blockEvents,
    }));
  const scannedThroughHeight = blocks.at(-1)!.blockNumber;
  return {
    type: 'j_event',
    data: {
      from,
      jurisdictionRef: blockHash('f0'),
      baseHeight: 0,
      scannedThroughHeight,
      tipBlockHash: blocks.at(-1)!.blockHash,
      eventHistoryRoot: blockHash('f2'),
      rangeHash: blockHash('f3'),
      blocks,
      observedAt: scannedThroughHeight,
      signature: blockHash('f4'),
    },
  };
};

const signDigest = (privateKey: Uint8Array, digest: string): string => {
  const signed = signDigestBytesWithPrivateKey(privateKey, Buffer.from(digest.slice(2), 'hex'));
  return `${hex(signed.signature)}${signed.recovery.toString(16).padStart(2, '0')}`;
};

const profileRuntimes: RuntimeReplica[] = [];
afterEach(async () => {
  for (const env of profileRuntimes.splice(0)) await closeInfraDb(env);
});

const buildRegisteredProfile = async (
  accountCount = 0,
): Promise<{
  profile: Profile;
  localEnv: RuntimeReplica;
  boardHash: string;
  privateKey: Uint8Array;
}> => {
  const privateKey = deriveSignerKeySync('registered-board-authority', '1');
  const publicKey = new SigningKey(hex(privateKey)).publicKey.toLowerCase();
  const signer = computeAddress(publicKey).toLowerCase();
  const encryptionPublicKey = pubKeyToHex(
    deriveEncryptionKeyPair(`${hex(privateKey)}:${registeredEntityId}:profile`).publicKey,
  );
  const config = {
    mode: 'proposer-based' as const,
    threshold: 1n,
    validators: [signer],
    shares: { [signer]: 1n },
    jurisdiction,
  };
  const state = makeState(registeredEntityId, signer, jurisdiction);
  state.config = config;
  const localEnv = createEmptyEnv('registered-board-authority:local');
  profileRuntimes.push(localEnv);
  localEnv.runtimeSeed = 'registered-board-authority:runtime';
  state.entityEncryptionPublicKey = provisionCanonicalTestEntityEncryptionKey(
    localEnv,
    registeredEntityId,
  ).publicKey;
  registerSignerKey(localEnv, signer, privateKey);
  localEnv.state.eReplicas.set(`${registeredEntityId}:${signer}`, {
    entityId: registeredEntityId,
    signerId: signer,
    state,
    mempool: [],
    isProposer: true,
  } as EntityReplica);
  const boardHash = hashBoard(encodeBoard(config)).toLowerCase();
  installEvents(localEnv, state, [event('FoundationBootstrapped', blockHash('31')), event('EntityRegistered', boardHash)]);
  const profile: Profile = {
    entityId: registeredEntityId,
    entityEncryptionPublicKey: encryptionPublicKey,
    name: 'Registered remote',
    avatar: '', bio: '', website: '', lastUpdated: 1,
    runtimeId: signer,
    runtimeEncPubKey: encryptionPublicKey,
    publicAccounts: [], wsUrl: null, relays: [],
    metadata: {
      isHub: true,
      routingFeePPM: 1,
      baseFee: 0n,
      jurisdiction: {
        name: jurisdiction.name,
        chainId: jurisdiction.chainId,
        depositoryAddress,
        entityRegistryAddress,
      },
    },
    accounts: Array.from({ length: accountCount }, (_, index) => ({
      counterpartyId: generateNumberedEntityId(index + 3).toLowerCase(),
      domain: { chainId: jurisdiction.chainId, depositoryAddress },
      tokenCapacities: Object.fromEntries(
        Array.from({ length: 16 }, (_, tokenIndex) => {
          const capacity = 340282366920938463463374607431768211455000n - BigInt(tokenIndex);
          return [String(tokenIndex + 1), { inCapacity: capacity, outCapacity: capacity - 1n }];
        }),
      ),
    })),
  };
  const profileHash = computeProfileHash(profile);
  profile.metadata.profileHanko = await buildQuorumHanko(
    localEnv,
    registeredEntityId,
    profileHash,
    [{ signerId: signer, signature: signDigest(privateKey, profileHash) }],
    config,
  );
  return { profile: await signProfileRuntimeRoute(localEnv, profile, signer), localEnv, boardHash, privateKey };
};

const remoteObserverEnv = (boardHash: string): RuntimeReplica => {
  const env = createEmptyEnv('registered-board-authority:remote');
  const signerId = addr('91');
  const state = makeState(entity('99'), signerId, jurisdiction);
  installEvents(env, state, [event('FoundationBootstrapped', blockHash('31')), event('EntityRegistered', boardHash)]);
  env.state.eReplicas.set(`${state.entityId}:${signerId}`, {
    entityId: state.entityId,
    signerId,
    entityEncPubKey: '',
    state,
    mempool: [],
    isProposer: true,
  } as EntityReplica);
  return env;
};

describe('registered Entity certified board authority', () => {
  test('replaces the previous-board Gossip route with the current-board certified profile', async () => {
    const { profile: previousProfile, localEnv, boardHash: previousBoardHash } = await buildRegisteredProfile();
    localEnv.gossip.announce(previousProfile);
    const previousReplica = [...localEnv.state.eReplicas.values()][0]!;
    const state = previousReplica.state;
    state.profile = {
      name: previousProfile.name,
      isHub: previousProfile.metadata.isHub,
      avatar: previousProfile.avatar,
      bio: previousProfile.bio,
      website: previousProfile.website,
    };
    expect((await verifyProfileSignature(previousProfile, localEnv)).valid).toBe(true);
    const previousState = createEntityFrameCandidateState(state);

    const currentPrivateKey = deriveSignerKeySync('registered-board-authority:current:2', '1');
    const currentSigner = computeAddress(new SigningKey(hex(currentPrivateKey)).publicKey).toLowerCase();
    expect(previousReplica.signerId < currentSigner).toBe(true);
    const currentConfig = {
      ...state.config,
      validators: [currentSigner],
      shares: { [currentSigner]: 1n },
    };
    const currentBoardHash = hashBoard(encodeBoard(currentConfig, localEnv)).toLowerCase();
    installEvents(localEnv, state, [event('BoardActivated', currentBoardHash, {
      height: 3,
      previousBoardHash,
    })]);
    state.config = currentConfig;
    previousReplica.state = commitEntityFrameCandidateState(previousState);
    registerSignerKey(localEnv, currentSigner, currentPrivateKey);

    const currentReplica = {
      ...previousReplica,
      signerId: currentSigner,
      state,
      hankoWitness: new Map(),
    } satisfies EntityReplica;
    localEnv.state.eReplicas.set(`${registeredEntityId}:${currentSigner}`, currentReplica);
    const currentProfile = buildLocalEntityProfile(localEnv, state);
    const currentProfileHash = computeProfileHash(currentProfile);
    currentReplica.hankoWitness.set(currentProfileHash, {
      hanko: await buildQuorumHanko(
        localEnv,
        registeredEntityId,
        currentProfileHash,
        [{ signerId: currentSigner, signature: signDigest(currentPrivateKey, currentProfileHash) }],
        currentConfig,
        state,
      ),
      type: 'profile',
      entityHeight: state.height,
      createdAt: state.timestamp,
    });

    expect(await announceCertifiedLocalProfiles(localEnv, [registeredEntityId])).toBe(1);
    const profiles = localEnv.gossip.getProfiles();
    expect(profiles).toHaveLength(1);
    expect(profiles[0]?.entityId).toBe(registeredEntityId);
    expect(profiles[0]?.lastUpdated).toBeGreaterThan(previousProfile.lastUpdated);
    expect(currentBoardHash).not.toBe(previousBoardHash);
    expect(profiles[0]?.metadata.profileHanko).not.toBe(previousProfile.metadata.profileHanko);
    expect((await verifyProfileSignature(profiles[0]!, localEnv)).valid).toBe(true);
    expect((await verifyProfileSignature(previousProfile, localEnv)).valid).toBe(false);
  });

  test('Account transport stops addressing the previous board immediately after activation', async () => {
    const { profile, boardHash } = await buildRegisteredProfile();
    const env = remoteObserverEnv(boardHash);
    const observer = [...env.state.eReplicas.values()][0]!.state;
    const frameHash = computeProfileHash(profile);
    const account = makeAccount(observer.entityId, registeredEntityId);
    account.currentHeight = 1;
    account.currentFrame = {
      ...account.currentFrame,
      height: 1,
      stateHash: frameHash,
      accountStateRoot: frameHash,
    };
    account.counterpartyFrameHanko = profile.metadata.profileHanko!;

    expect(resolveObserverCertifiedAccountCounterpartyProposer(
      getCertifiedBoardNodeStore(env),
      observer,
      account,
      registeredEntityId,
    )).toBe(profile.runtimeId);

    installEvents(env, observer, [event('BoardActivated', blockHash('66'), {
      height: 3,
      previousBoardHash: boardHash,
      previousBoardValidUntil: 1_700_604_800,
    })]);
    observer.timestamp = 1_700_000_000_000;

    expect(() => resolveObserverCertifiedAccountCounterpartyProposer(
      getCertifiedBoardNodeStore(env),
      observer,
      account,
      registeredEntityId,
    )).toThrow();
  });

  test('proposal gate requires exact registration/rotation handover before other work', async () => {
    const env = createEmptyEnv('registry-board-handover');
    env.runtimeSeed = 'registry-board-handover';
    const keyA = deriveSignerKeySync('registry-board-handover', '1');
    const keyB = deriveSignerKeySync('registry-board-handover', '2');
    const signerA = computeAddress(new SigningKey(hex(keyA)).publicKey).toLowerCase();
    const signerB = computeAddress(new SigningKey(hex(keyB)).publicKey).toLowerCase();
    registerSignerKey(env, signerA, keyA);
    registerSignerKey(env, signerB, keyB);
    const oldConfig = {
      mode: 'proposer-based' as const,
      threshold: 2n,
      validators: [signerA, signerB],
      shares: { [signerA]: 1n, [signerB]: 1n },
      jurisdiction,
    };
    const newConfig = {
      ...oldConfig,
      threshold: 3n,
      shares: { [signerA]: 2n, [signerB]: 1n },
    };
    const oldBoard = hashBoard(encodeBoard(oldConfig)).toLowerCase();
    const newBoard = hashBoard(encodeBoard(newConfig)).toLowerCase();
    const foundation = event('FoundationBootstrapped', blockHash('31'));
    const registration = event('EntityRegistered', oldBoard);
    const rotation = event('BoardActivated', newBoard, { height: 3, previousBoardHash: oldBoard });
    const profileTx = { type: 'chat', data: { from: signerA, message: 'must wait' } } satisfies EntityTx;

    const pending = makeState(registeredEntityId, signerA, jurisdiction);
    pending.config = oldConfig;
    expect(await selectProposableEntityTxs(
      env,
      pending,
      [profileTx, jRangeTx(signerA, [foundation, registration])],
    )).toMatchObject({
      txs: [expect.objectContaining({ type: 'j_event' })],
      currentAuthorityReady: false,
      reason: 'SELF_BOARD_BOOTSTRAP_PRIORITY',
    });
    expect(await selectProposableEntityTxs(env, pending, [profileTx])).toEqual({
      txs: [],
      currentAuthorityReady: false,
      reason: 'SELF_BOARD_CERTIFICATION_REQUIRED',
    });

    const oldState = makeState(registeredEntityId, signerA, jurisdiction);
    oldState.config = oldConfig;
    installEvents(env, oldState, [foundation, registration]);
    certifyEventPrefix(oldState, [foundation, registration]);
    expect(await selectProposableEntityTxs(env, oldState, [jRangeTx(signerA, [rotation])])).toEqual({
      txs: [],
      currentAuthorityReady: true,
      reason: 'SELF_BOARD_CONFIG_HANDOVER_REQUIRED',
    });

    const updatedA = createEntityFrameCandidateState(oldState);
    const updatedB = createEntityFrameCandidateState(oldState);
    updatedA.config = newConfig;
    updatedB.config = newConfig;
    for (const updated of [updatedA, updatedB]) {
      const selection = await selectProposableEntityTxs(env, updated, [jRangeTx(signerA, [rotation]), profileTx]);
      expect(selection.currentAuthorityReady).toBe(false);
      expect(selection.reason).toBe('SELF_BOARD_BOOTSTRAP_PRIORITY');
      expect(selection.txs.map((tx) => tx.type)).toEqual(['j_event']);
    }
  });

  test('board handover accepts only the exact activated board and two-transaction frame shape', () => {
    const env = createEmptyEnv('registry-board-handover-shape');
    const signerA = addr('a1');
    const signerB = addr('b1');
    const oldConfig = {
      mode: 'proposer-based' as const,
      threshold: 1n,
      validators: [signerA],
      shares: { [signerA]: 1n },
      jurisdiction,
    };
    const newConfig = {
      ...oldConfig,
      validators: [signerB],
      shares: { [signerB]: 1n },
    };
    const state = makeState(registeredEntityId, signerA, jurisdiction);
    state.config = oldConfig;
    const oldBoard = hashBoard(encodeBoard(oldConfig, env)).toLowerCase();
    const newBoard = hashBoard(encodeBoard(newConfig, env)).toLowerCase();
    const activation = event('BoardActivated', newBoard, {
      height: 3,
      previousBoardHash: oldBoard,
    });
    const handover = {
      type: 'boardHandover',
      data: {
        board: {
          mode: newConfig.mode,
          threshold: newConfig.threshold,
          validators: [...newConfig.validators],
          shares: { ...newConfig.shares },
        },
      },
    } satisfies EntityTx;
    const range = jRangeTx(signerB, [activation]);

    expect(getBoardHandoverFrameConfig(env, state, [range, handover])).toEqual(newConfig);
    expect(() => getBoardHandoverFrameConfig(env, state, [range, handover, {
      type: 'chat',
      data: { from: signerB, message: 'smuggled' },
    }])).toThrow('BOARD_HANDOVER_FRAME_SHAPE_INVALID');

    const brokenActivation = event('BoardActivated', newBoard, {
      height: 3,
      previousBoardHash: blockHash('99'),
    });
    expect(() => getBoardHandoverFrameConfig(env, state, [
      jRangeTx(signerB, [brokenActivation]),
      handover,
    ])).toThrow('BOARD_HANDOVER_ACTIVATION_CHAIN_INVALID');

    const tampered = structuredClone(handover);
    tampered.data.board.threshold = 2n;
    expect(() => getBoardHandoverFrameConfig(env, state, [range, tampered]))
      .toThrow('BOARD_HANDOVER_CONFIG');

    // A peer needs no key to reach the board hash: the activation chain only
    // has to start at the public current board. A proposer the chain could
    // never activate (not an EOA) must reject, not halt in encodeBoard.
    const entityProposer = `0x${'c3'.repeat(32)}`;
    const unencodable = structuredClone(handover);
    unencodable.data.board.validators = [entityProposer];
    unencodable.data.board.shares = { [entityProposer]: 1n };
    try {
      getBoardHandoverFrameConfig(env, state, [
        jRangeTx(signerB, [event('BoardActivated', blockHash('77'), { height: 3, previousBoardHash: oldBoard })]),
        unencodable,
      ]);
      throw new Error('TEST_EXPECTED_BOARD_HANDOVER_REJECTION');
    } catch (error) {
      expect(error).toBeInstanceOf(FailureDispositionError);
      expect((error as FailureDispositionError).disposition).toBe('reject');
      expect((error as FailureDispositionError).code).toBe('BOARD_HANDOVER_CONFIG_INVALID');
      expect((error as Error).message).toContain('BOARD_PROPOSER_EOA_REQUIRED');
    }

    try {
      getPendingBoardHandoverConfig(state, [handover, structuredClone(handover)]);
      throw new Error('TEST_EXPECTED_BOARD_HANDOVER_REJECTION');
    } catch (error) {
      expect(error).toBeInstanceOf(FailureDispositionError);
      expect((error as FailureDispositionError).disposition).toBe('reject');
      expect((error as FailureDispositionError).code).toBe('BOARD_HANDOVER_COUNT_INVALID');
    }
  });

  test('successor proposes a certified old-to-new board handover exactly once', async () => {
    const env = createEmptyEnv('registry-board-handover-proposal');
    env.runtimeSeed = 'registry-board-handover-proposal';
    env.state.timestamp = 1_001;
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    const successorKey = deriveSignerKeySync('registry-board-handover-proposal', '1');
    const successor = computeAddress(new SigningKey(hex(successorKey)).publicKey).toLowerCase();
    registerSignerKey(env, successor, successorKey);
    provisionTestEntityEncryptionKey(env, registeredEntityId);
    const validatorB = addr('b1');
    const validatorC = addr('c1');
    const oldConfig = {
      mode: 'proposer-based' as const,
      threshold: 2n,
      validators: [successor, validatorB, validatorC],
      shares: { [successor]: 1n, [validatorB]: 1n, [validatorC]: 1n },
      jurisdiction,
    };
    const newConfig = {
      ...oldConfig,
      threshold: 1n,
      validators: [successor],
      shares: { [successor]: 1n },
    };
    const oldBoard = hashBoard(encodeBoard(oldConfig, env)).toLowerCase();
    const newBoard = hashBoard(encodeBoard(newConfig, env)).toLowerCase();
    const foundation = event('FoundationBootstrapped', blockHash('31'));
    const registration = event('EntityRegistered', oldBoard);
    const activation = event('BoardActivated', newBoard, {
      height: 3,
      previousBoardHash: oldBoard,
    });
    const mutableState = makeState(registeredEntityId, successor, jurisdiction);
    mutableState.config = oldConfig;
    installEvents(env, mutableState, [foundation, registration]);
    certifyEventPrefix(mutableState, [foundation, registration]);
    const state = commitEntityFrameCandidateState(mutableState);
    const activationData = buildJEventRangeData(state, {
      from: successor,
      jurisdictionRef: getJEventJurisdictionRef(jurisdiction),
      event: activation,
      observedAt: 3,
      blockNumber: 3,
      blockHash: activation.blockHash,
    }, env);
    const activationBlock = activationData.blocks[0]!;
    const jHistory = recordValidatorJHistory(undefined, {
      jurisdictionRef: getJEventJurisdictionRef(jurisdiction),
      scannedThroughHeight: 3,
      tipBlockHash: activation.blockHash,
      headers: [{ jHeight: 3, jBlockHash: activation.blockHash }],
      blocks: [{
        jurisdictionRef: getJEventJurisdictionRef(jurisdiction),
        jHeight: 3,
        jBlockHash: activationBlock.blockHash,
        eventsHash: activationBlock.eventsHash,
        events: activationBlock.events,
      }],
    }, state);
    const handover = {
      type: 'boardHandover',
      data: {
        board: {
          mode: newConfig.mode,
          threshold: newConfig.threshold,
          validators: [...newConfig.validators],
          shares: { ...newConfig.shares },
        },
      },
    } satisfies EntityTx;
    const replica = {
      entityId: registeredEntityId,
      signerId: successor,
      entityEncPubKey: '',
      state,
      mempool: [handover],
      isProposer: true,
      jHistory,
    } as EntityReplica;
    const authorityReplica = {
      ...replica,
      state: withBoardAuthority(replica.state, newConfig),
    };
    const attestation = buildLocalJPrefixAttestation(env, authorityReplica, jHistory);
    if (!attestation) throw new Error('TEST_BOARD_HANDOVER_J_PREFIX_ATTESTATION_MISSING');

    const result = await applyEntityInput(env, replica, {
      entityId: registeredEntityId,
      signerId: successor,
      jPrefixAttestations: new Map([[successor, attestation]]),
    });

    expect(result.outcome.kind).toBe('committed');
    expect(result.workingReplica.state.height).toBe(state.height + 1);
    expect(result.workingReplica.state.config).toEqual(newConfig);
    expect(result.workingReplica.mempool).toEqual([]);
    expect(result.workingReplica.certifiedFrameHead?.frame.txs.map(tx => tx.type))
      .toEqual(['j_event', 'boardHandover']);
  });

  test('one frame applies a contiguous multi-activation board handover', async () => {
    const env = createEmptyEnv('registry-board-handover-chain');
    const signerA = addr('a1');
    const signerB = addr('b1');
    const signerC = addr('c1');
    const oldConfig = {
      mode: 'proposer-based' as const,
      threshold: 1n,
      validators: [signerA],
      shares: { [signerA]: 1n },
      jurisdiction,
    };
    const intermediateConfig = {
      ...oldConfig,
      validators: [signerB],
      shares: { [signerB]: 1n },
    };
    const finalConfig = {
      ...oldConfig,
      validators: [signerC],
      shares: { [signerC]: 1n },
    };
    const state = makeState(registeredEntityId, signerA, jurisdiction);
    state.config = oldConfig;
    const oldBoard = hashBoard(encodeBoard(oldConfig, env)).toLowerCase();
    const intermediateBoard = hashBoard(encodeBoard(intermediateConfig, env)).toLowerCase();
    const finalBoard = hashBoard(encodeBoard(finalConfig, env)).toLowerCase();
    const first = event('BoardActivated', intermediateBoard, {
      height: 3,
      logIndex: 0,
      previousBoardHash: oldBoard,
    });
    const second = event('BoardActivated', finalBoard, {
      height: 3,
      logIndex: 1,
      previousBoardHash: intermediateBoard,
      boardEpoch: 2,
    });
    const handover = {
      type: 'boardHandover',
      data: {
        board: {
          mode: finalConfig.mode,
          threshold: finalConfig.threshold,
          validators: [...finalConfig.validators],
          shares: { ...finalConfig.shares },
        },
      },
    } satisfies EntityTx;
    const txs = [jRangeTx(signerC, [first, second]), handover] satisfies EntityTx[];
    const authorizedConfig = getBoardHandoverFrameConfig(env, state, txs);
    expect(authorizedConfig).toEqual(finalConfig);
    if (!authorizedConfig) throw new Error('TEST_BOARD_HANDOVER_CONFIG_MISSING');

    installEvents(env, state, [
      event('FoundationBootstrapped', blockHash('31')),
      event('EntityRegistered', oldBoard),
      first,
      second,
    ]);
    const applied = await applyEntityTx(env, state, handover, {
      authorizedBoardHandoverConfig: authorizedConfig,
    });
    expect(applied.newState.config).toEqual(finalConfig);
    expect(applied.newState.leaderState).toEqual({
      activeValidatorId: signerC,
      view: 0,
      changedAtHeight: state.height + 1,
    });
    handover.data.board.validators[0] = signerA;
    handover.data.board.shares[signerC] = 9n;
    expect(applied.newState.config.validators).toEqual([signerC]);
    expect(applied.newState.config.shares).toEqual({ [signerC]: 1n });
  });

  test('partial board config cannot precommit rotation; synchronized validators commit it', async () => {
    const env = createEmptyEnv('registry-board-handover-consensus');
    env.runtimeSeed = 'registry-board-handover-consensus';
    env.state.timestamp = 100;
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    const keyA = deriveSignerKeySync('registry-board-handover-consensus', '1');
    const keyB = deriveSignerKeySync('registry-board-handover-consensus', '2');
    const keyC = deriveSignerKeySync('registry-board-handover-consensus', '3');
    const signerA = computeAddress(new SigningKey(hex(keyA)).publicKey).toLowerCase();
    const signerB = computeAddress(new SigningKey(hex(keyB)).publicKey).toLowerCase();
    const signerC = computeAddress(new SigningKey(hex(keyC)).publicKey).toLowerCase();
    registerSignerKey(env, signerA, keyA);
    registerSignerKey(env, signerB, keyB);
    registerSignerKey(env, signerC, keyC);
    const oldConfig = {
      mode: 'proposer-based' as const,
      threshold: 2n,
      validators: [signerA, signerB],
      shares: { [signerA]: 1n, [signerB]: 1n },
      jurisdiction,
    };
    const newConfig = {
      ...oldConfig,
      threshold: 3n,
      shares: { [signerA]: 2n, [signerB]: 1n },
    };
    const oldBoard = hashBoard(encodeBoard(oldConfig)).toLowerCase();
    const newBoard = hashBoard(encodeBoard(newConfig)).toLowerCase();
    const foundation = event('FoundationBootstrapped', blockHash('31'));
    const registration = event('EntityRegistered', oldBoard);
    const rotation = event('BoardActivated', newBoard, { height: 3, previousBoardHash: oldBoard });
    const baseState = makeState(registeredEntityId, signerA, jurisdiction);
    provisionTestEntityEncryptionKey(env, registeredEntityId);
    env.state.timestamp = baseState.timestamp;
    baseState.config = oldConfig;
    baseState.prevFrameHash = blockHash('aa');
    baseState.leaderState = { activeValidatorId: signerA, view: 0, changedAtHeight: 0 };
    installEvents(env, baseState, [foundation, registration]);
    certifyEventPrefix(baseState, [foundation, registration]);
    const counterpartyEntityId = generateLazyEntityId([signerC], 1n).toLowerCase();
    const counterpartyState = makeState(counterpartyEntityId, signerC, jurisdiction);
    provisionTestEntityEncryptionKey(env, counterpartyEntityId);
    env.state.eReplicas.set(`${counterpartyEntityId}:${signerC}`, {
      entityId: counterpartyEntityId,
      signerId: signerC,
      entityEncPubKey: '',
      state: counterpartyState,
      mempool: [],
      isProposer: true,
    });
    const certifiedFrameHash = blockHash('d1');
    const certifiedDisputeHash = blockHash('d2');
    const certifiedProofBodyHash = blockHash('d3');
    const certifiedProofNonce = 4;
    const account = makeAccount(registeredEntityId, counterpartyEntityId, jurisdiction);
    account.currentHeight = 7;
    account.currentFrame = {
      ...account.currentFrame,
      height: 7,
      timestamp: 99,
      jHeight: 2,
      prevFrameHash: blockHash('d0'),
      stateHash: certifiedFrameHash,
      accountStateRoot: certifiedFrameHash,
    };
    account.currentFrameHanko = await buildQuorumHanko(env, registeredEntityId, certifiedFrameHash, [
      { signerId: signerA, signature: await signAccountFrame(env, signerA, certifiedFrameHash) },
      { signerId: signerB, signature: await signAccountFrame(env, signerB, certifiedFrameHash) },
    ], oldConfig, baseState);
    account.counterpartyFrameHanko = await buildQuorumHanko(env, counterpartyEntityId, certifiedFrameHash, [{
      signerId: signerC,
      signature: await signAccountFrame(env, signerC, certifiedFrameHash),
    }], counterpartyState.config, counterpartyState);
    account.currentDisputeHash = certifiedDisputeHash;
    account.currentDisputeProofBodyHash = certifiedProofBodyHash;
    account.currentDisputeProofNonce = certifiedProofNonce;
    account.currentDisputeProofProposerIsLeft = true;
    account.currentDisputeProofHanko = await buildQuorumHanko(env, registeredEntityId, certifiedDisputeHash, [
      { signerId: signerA, signature: await signAccountFrame(env, signerA, certifiedDisputeHash) },
      { signerId: signerB, signature: await signAccountFrame(env, signerB, certifiedDisputeHash) },
    ], oldConfig, baseState);
    account.counterpartyDisputeHash = certifiedDisputeHash;
    account.counterpartyDisputeProofBodyHash = certifiedProofBodyHash;
    account.counterpartyDisputeProofNonce = certifiedProofNonce;
    account.counterpartyDisputeProofProposerIsLeft = true;
    account.counterpartyDisputeProofHanko = await buildQuorumHanko(
      env,
      counterpartyEntityId,
      certifiedDisputeHash,
      [{ signerId: signerC, signature: await signAccountFrame(env, signerC, certifiedDisputeHash) }],
      counterpartyState.config,
      counterpartyState,
    );
    account.state.jNonce = 3;
    putEntityAccountCandidate(baseState.accounts, counterpartyEntityId, account);
    const jurisdictionRef = getJEventJurisdictionRef(jurisdiction);
    const rotationData = buildJEventRangeData(baseState, {
      from: signerA,
      jurisdictionRef,
      event: rotation,
      observedAt: 3,
      blockNumber: 3,
      blockHash: rotation.blockHash,
    }, env);
    const rotationBlock = rotationData.blocks[0]!;
    const localHistory = recordValidatorJHistory(undefined, {
      jurisdictionRef,
      scannedThroughHeight: 3,
      tipBlockHash: rotation.blockHash,
      headers: [{ jHeight: 3, jBlockHash: rotation.blockHash }],
      blocks: [{
        jurisdictionRef,
        jHeight: 3,
        jBlockHash: rotationBlock.blockHash,
        eventsHash: rotationBlock.eventsHash,
        events: rotationBlock.events,
      }],
    }, baseState);

    const newProposerState = createEntityFrameCandidateState(baseState);
    newProposerState.config = newConfig;
    const proposerReplica = {
      entityId: registeredEntityId,
      signerId: signerA,
      entityEncPubKey: '',
      state: newProposerState,
      mempool: [],
      isProposer: true,
      certifiedFrameAnchor: checkpointAnchor(newProposerState),
      jHistory: structuredClone(localHistory),
    } as EntityReplica;
    const validatorReplica = {
      entityId: registeredEntityId,
      signerId: signerB,
      entityEncPubKey: '',
      state: commitEntityFrameCandidateState(createEntityFrameCandidateState(newProposerState)),
      mempool: [],
      isProposer: false,
      certifiedFrameAnchor: checkpointAnchor(newProposerState),
      jHistory: structuredClone(localHistory),
    } as EntityReplica;
    const proposerJPrefix = buildLocalJPrefixAttestation(env, proposerReplica, proposerReplica.jHistory);
    const validatorJPrefix = buildLocalJPrefixAttestation(env, validatorReplica, validatorReplica.jHistory);
    if (!proposerJPrefix || !validatorJPrefix) {
      throw new Error('TEST_BOARD_ROTATION_J_PREFIX_ATTESTATION_MISSING');
    }
    // Delivery carries one attestation per input lane; the proposer gathers
    // the quorum across them.
    const attested = await applyEntityInput(env, proposerReplica, {
      entityId: registeredEntityId,
      signerId: signerA,
      entityTxs: [{ type: 'j_event', data: rotationData }],
      jPrefixAttestations: new Map([[signerA, proposerJPrefix]]),
    });
    const proposed = await applyEntityInput(env, attested.workingReplica, {
      entityId: registeredEntityId,
      signerId: signerA,
      jPrefixAttestations: new Map([[signerB, validatorJPrefix]]),
    });
    const proposal = proposed.workingReplica.proposal;
    if (!proposal) throw new Error('TEST_BOARD_ROTATION_PROPOSAL_MISSING');
    expect(proposal.txs.map((tx) => tx.type)).toEqual(['j_event']);
    expect(proposal.hashesToSign.some(entry => entry.hash === certifiedFrameHash)).toBe(false);
    expect(proposal.hashesToSign.some(entry => entry.hash === certifiedDisputeHash)).toBe(false);

    const oldValidatorState = createEntityFrameCandidateState(baseState);
    oldValidatorState.config = oldConfig;
    const partialReplica = {
      entityId: registeredEntityId,
      signerId: signerB,
      entityEncPubKey: '',
      state: oldValidatorState,
      mempool: [],
      isProposer: false,
      certifiedFrameAnchor: checkpointAnchor(oldValidatorState),
      jHistory: structuredClone(localHistory),
    } as EntityReplica;
    const partial = await applyEntityInput(env, partialReplica, {
      entityId: registeredEntityId,
      signerId: signerB,
      proposedFrame: structuredClone(proposal),
    });
    expect(partial.outcome.kind).toBe('rejected');
    expect(partial.outputs.some((output) => output.hashPrecommits?.has(signerB))).toBe(false);
    expect(partial.workingReplica.state.height).toBe(baseState.height);

    const updatedValidatorState = createEntityFrameCandidateState(baseState);
    updatedValidatorState.config = newConfig;
    const updatedValidatorReplica = {
      entityId: registeredEntityId,
      signerId: signerB,
      entityEncPubKey: '',
      state: updatedValidatorState,
      mempool: [],
      isProposer: false,
      certifiedFrameAnchor: checkpointAnchor(updatedValidatorState),
      jHistory: structuredClone(localHistory),
    } as EntityReplica;
    const prepared = await applyEntityInput(env, updatedValidatorReplica, {
      entityId: registeredEntityId,
      signerId: signerB,
      proposedFrame: structuredClone(proposal),
    });
    expect(prepared.workingReplica.lockedQC?.phase).toBe('prepare');
    expect(prepared.outputs.some((output) => output.hashPrecommits?.has(signerB))).toBe(false);
    expect(prepared.outputs.some((output) => output.bftMessage?.kind === 'vote' && output.bftMessage.vote.phase === 'commit')).toBe(true);
    const nodes = new Map([
      [signerA.toLowerCase(), { env, replica: proposed.workingReplica }],
      [signerB.toLowerCase(), { env, replica: prepared.workingReplica }],
    ]);
    await deliverBftOutputs(nodes, [...proposed.outputs, ...prepared.outputs]);
    const committed = { workingReplica: nodes.get(signerA.toLowerCase())!.replica };
    expect(committed.workingReplica.state.height).toBe(baseState.height + 1);
    expect(resolveObserverCertifiedBoardHash(
      committed.workingReplica.state,
      getCertifiedBoardNodeStore(env),
      registeredEntityId,
    )).toBe(newBoard);
    const committedAccount = committed.workingReplica.state.accounts.get(counterpartyEntityId);
    if (!committedAccount) throw new Error('TEST_BOARD_ROTATION_ACCOUNT_MISSING');
    expect(committedAccount.currentHeight).toBe(7);
    expect(committedAccount.currentFrame.stateHash).toBe(certifiedFrameHash);
    expect(committedAccount.state.jNonce).toBe(3);
    expect(committedAccount.currentDisputeHash).toBe(certifiedDisputeHash);
    expect(committedAccount.currentDisputeProofBodyHash).toBe(certifiedProofBodyHash);
    expect(committedAccount.currentDisputeProofNonce).toBe(certifiedProofNonce);
    expect(committedAccount.boardHankoRefreshMigration).toEqual({
      boardEpoch: 1,
      reason: 'pending',
    });
    expect(committed.workingReplica.state.crontabState?.hooks.get('board-hanko-refresh')).toMatchObject({
      id: 'board-hanko-refresh',
      type: 'board_hanko_refresh',
      data: {
        boardEpoch: 1,
        afterCounterpartyId: '',
      },
    });

    // A real Runtime WAL commit retains exactly one current certified head;
    // the anchor records the same committed endpoint for J-prefix attestation.
    const committedHead = committed.workingReplica.certifiedFrameHead;
    if (!committedHead) throw new Error('TEST_BOARD_ROTATION_CERTIFIED_HEAD_MISSING');
    committed.workingReplica.certifiedFrameAnchor = {
      entityId: registeredEntityId,
      height: committedHead.frame.height,
      frameHash: committedHead.frame.hash,
      stateRoot: committedHead.frame.stateRoot,
      authority: committedHead.postAuthority,
    };

    env.state.eReplicas.set(`${registeredEntityId}:${signerA}`, committed.workingReplica);
    refreshScheduledWakeIndex(env, new Set([registeredEntityId]));
    const wakeValidatorReplica = {
      entityId: registeredEntityId,
      signerId: signerB,
      entityEncPubKey: '',
      state: commitEntityFrameCandidateState(
        createEntityFrameCandidateState(committed.workingReplica.state),
      ),
      mempool: [],
      isProposer: false,
      certifiedFrameAnchor: committed.workingReplica.certifiedFrameAnchor,
      certifiedFrameHead: committed.workingReplica.certifiedFrameHead,
      jHistory: structuredClone(localHistory),
    } as EntityReplica;
    const wakeProposerPrefix = buildLocalJPrefixAttestation(
      env,
      committed.workingReplica,
      committed.workingReplica.jHistory,
    );
    const wakeValidatorPrefix = buildLocalJPrefixAttestation(env, wakeValidatorReplica, wakeValidatorReplica.jHistory);
    if (!wakeProposerPrefix || !wakeValidatorPrefix) {
      throw new Error('TEST_BOARD_ROTATION_HANKO_REFRESH_J_PREFIX_MISSING');
    }
    const wakeInput = createDueScheduledWakeInputs(env, committed.workingReplica.state.timestamp)
      .find(input => input.entityId.toLowerCase() === registeredEntityId);
    if (!wakeInput) throw new Error('TEST_BOARD_ROTATION_HANKO_REFRESH_WAKE_MISSING');
    wakeInput.jPrefixAttestations = new Map([[signerA, wakeProposerPrefix]]);
    const wakeTx = wakeInput.entityTxs?.[0];
    if (!wakeTx || wakeTx.type !== 'scheduledWake') throw new Error('TEST_BOARD_HANKO_REFRESH_SCHEDULED_WAKE_TX_MISSING');
    expect(wakeTx.data.jobs.some(job => job.kind === 'hook' && job.id === 'board-hanko-refresh')).toBe(true);
    const wakeAttested = await applyEntityInput(env, committed.workingReplica, wakeInput);
    const wakeProposed = await applyEntityInput(env, wakeAttested.workingReplica, {
      entityId: registeredEntityId,
      signerId: signerA,
      jPrefixAttestations: new Map([[signerB, wakeValidatorPrefix]]),
    });
    const wakeProposal = wakeProposed.workingReplica.proposal;
    if (!wakeProposal) {
      throw new Error(
        `TEST_BOARD_ROTATION_HANKO_REFRESH_PROPOSAL_MISSING:` +
        `outcome=${wakeProposed.outcome.kind}:outputs=${wakeProposed.outputs.length}:` +
        `height=${wakeProposed.workingReplica.state.height}:` +
        `marker=${wakeProposed.workingReplica.state.accounts.get(counterpartyEntityId)?.boardHankoRefreshMigration?.reason ?? 'none'}:` +
        `hooks=${wakeProposed.workingReplica.state.crontabState?.hooks.size ?? -1}`,
      );
    }
    expect(wakeProposal.hashesToSign).toContainEqual(expect.objectContaining({
      hash: certifiedFrameHash,
      type: 'accountFrame',
    }));
    expect(wakeProposal.hashesToSign).toContainEqual(expect.objectContaining({
      hash: certifiedDisputeHash,
      type: 'dispute',
    }));
    // Validators replay the same committed Account with independent hosting
    // topologies. Recipient routing must remain derivable from its certified
    // counterparty Hanko after the target replica disappears locally.
    env.state.eReplicas.delete(`${counterpartyEntityId}:${signerC}`);
    expect([...env.state.eReplicas.values()].some(replica =>
      replica.state.entityId.toLowerCase() === counterpartyEntityId)).toBe(false);
    const wakePrepared = await applyEntityInput(env, {
      ...wakeValidatorReplica,
    }, {
      entityId: registeredEntityId,
      signerId: signerB,
      proposedFrame: structuredClone(wakeProposal),
    });
    expect(wakePrepared.outputs.some(output => output.hashPrecommits?.has(signerB))).toBe(false);
    const wakeNodes = new Map([
      [signerA.toLowerCase(), { env, replica: wakeProposed.workingReplica }],
      [signerB.toLowerCase(), { env, replica: wakePrepared.workingReplica }],
    ]);
    const wakePump = await deliverBftOutputs(wakeNodes, [...wakeProposed.outputs, ...wakePrepared.outputs]);
    const hankoRefreshCommitted = {
      workingReplica: wakeNodes.get(signerA.toLowerCase())!.replica,
      outputs: wakePump.results.flatMap(result => result.outputs),
    };
    const hankoRefreshedAccount = hankoRefreshCommitted.workingReplica.state.accounts.get(counterpartyEntityId);
    if (!hankoRefreshedAccount) throw new Error('TEST_BOARD_ROTATION_HANKO_REFRESHED_ACCOUNT_MISSING');
    expect(hankoRefreshedAccount.boardHankoRefreshMigration).toEqual({
      boardEpoch: 1,
      reason: 'issued',
      issuedFrameHeight: 7,
      issuedFrameHash: certifiedFrameHash,
    });
    const rawBoardHankoRefresh = hankoRefreshCommitted.outputs
      .flatMap(output => output.entityTxs ?? [])
      .find(tx => tx.type === 'accountInput' && tx.data.kind === 'board_hanko_refresh');
    if (!rawBoardHankoRefresh || rawBoardHankoRefresh.type !== 'accountInput' || rawBoardHankoRefresh.data.kind !== 'board_hanko_refresh') {
      throw new Error('TEST_BOARD_ROTATION_HANKO_REFRESH_INPUT_MISSING');
    }
    expect(rawBoardHankoRefresh.data.boardHankoRefresh).toEqual(expect.objectContaining({
      boardEpoch: 1,
      height: 7,
      frameHash: certifiedFrameHash,
      frameHanko: expect.any(String),
      disputeHanko: expect.objectContaining({
        hash: certifiedDisputeHash,
        proofBodyHash: certifiedProofBodyHash,
        proofNonce: certifiedProofNonce,
        hanko: expect.any(String),
      }),
    }));
    expect(hankoRefreshedAccount.currentFrameHanko).toBe(rawBoardHankoRefresh.data.boardHankoRefresh.frameHanko);
    expect(hankoRefreshedAccount.currentDisputeProofHanko).toBe(
      rawBoardHankoRefresh.data.boardHankoRefresh.disputeHanko!.hanko,
    );
    env.state.eReplicas.set(`${registeredEntityId}:${signerA}`, hankoRefreshCommitted.workingReplica);
    expect((await verifyHankoForHash(
      rawBoardHankoRefresh.data.boardHankoRefresh.frameHanko!,
      certifiedFrameHash,
      registeredEntityId,
      env,
      { registeredBoardHash: newBoard, allowPreviousBoard: false },
    )).valid).toBe(true);
    expect((await verifyHankoForHash(
      rawBoardHankoRefresh.data.boardHankoRefresh.disputeHanko!.hanko!,
      certifiedDisputeHash,
      registeredEntityId,
      env,
      { registeredBoardHash: newBoard, allowPreviousBoard: false },
    )).valid).toBe(true);
  });

  test('matches independently pinned Patricia stack/key/leaf/root vectors', () => {
    const stackKey = getCertifiedBoardStackKey({
      chainId: 31_337,
      depositoryAddress: `0x${'11'.repeat(20)}`,
      entityRegistryAddress: `0x${'22'.repeat(20)}`,
    });
    expect(EMPTY_CERTIFIED_BOARD_ROOT).toBe('0x8e5d9c40132e5ace5d28b5be7e67e734eb0169df12afe81e07f435723290baac');
    expect(stackKey).toBe('0xe9c8bfd53102077073e6891bbe77451100cda4b0a19f1336eb96aeff3e1e2251');
    const store = new Map();
    let root = EMPTY_CERTIFIED_BOARD_ROOT;
    const expected = [
      {
        key: '0x101d8743884cf0bcfb79aac20c3e58f2e38223ef22c443f130f465fcab2dfe5d',
        record: '0xdb630779884bc740fe2802f9a7393336b2489a5a0c6e78515ebc2eb4127b95bd',
        leaf: '0x44b0b6ed7c4dfda0cc0586e345fab40606b2e7e346aa4a2533046af8a8b5a780',
        root: '0x44b0b6ed7c4dfda0cc0586e345fab40606b2e7e346aa4a2533046af8a8b5a780',
      },
      {
        key: '0x6a4415fffbcfa0b81563e18f4533cef61b69e68423d73670ce00274e29b8f345',
        record: '0x31ee9018817fde55666e8ddf3a029ebcd2e9490f7204d7120a63f30b6b943325',
        leaf: '0x736c6c8ffe5808dfdb8363aedead714171009fd3d9c2156136a9bcad923f6932',
        root: '0x3db3f526792b3076d9661ea2bd0d0ac4df78914cf0f2d60408ea521c43ca3514',
      },
      {
        key: '0x995cbe426d58a56ecfe2c946c943b3e7c0737a8b5e3482da001332fee22e361f',
        record: '0x61adffc8cf7cab6a7d1322ddf745ad8d77c0878876f34361b888e134f2d052cd',
        leaf: '0xe9f1d2d396d339ec1572f7ac0972b1ef47e56180b1dc2955dbd83ec1aa471108',
        root: '0x7337208a51f804f3f572f9d949b144a89d6acb0735800c955731d5e079a757aa',
      },
    ];
    for (let index = 0; index < expected.length; index += 1) {
      const number = index + 1;
      const record = {
        stackKey,
        entityId: `0x${number.toString(16).padStart(64, '0')}`,
        boardHash: `0x${(30 + number).toString(16).repeat(32)}`,
        boardEpoch: 0,
        previousBoardHash: blockHash('00'),
        previousBoardValidUntil: 0,
        previousBoardHash2: blockHash('00'),
        previousBoardValidUntil2: 0,
        source: 'EntityRegistered' as const,
      };
      const update = putCertifiedBoardRecord(store, root, record);
      for (const [hash, node] of update.newNodes) store.set(hash, node);
      root = update.root;
      expect(getCertifiedBoardEntityKey(stackKey, record.entityId)).toBe(expected[index]!.key);
      expect(hashCertifiedBoardRecord(record)).toBe(expected[index]!.record);
      expect([...update.newNodes].find(([, node]) => node.type === 'leaf')?.[0]).toBe(expected[index]!.leaf);
      expect(root).toBe(expected[index]!.root);
    }
  });

  test('remote observer verifies without a local replica of the numbered Entity', async () => {
    const { profile, localEnv, boardHash } = await buildRegisteredProfile();
    expect((await verifyProfileSignature(profile, localEnv)).valid).toBe(true);
    expect((await verifyProfileSignature(profile, remoteObserverEnv(boardHash))).valid).toBe(true);
  });

  test.each([0, 100])(
    'managed relay verifies numbered profiles through authenticated committed registry reads (%i accounts)',
    async accountCount => {
      const { profile, boardHash } = await buildRegisteredProfile(accountCount);
      const env = remoteObserverEnv(boardHash);
      if (accountCount > 0) {
        expect(Buffer.byteLength(serializeTaggedJson(profile))).toBeGreaterThan(256 * 1024);
        expect(encodeCanonicalConsensusBytes(profile).byteLength).toBeLessThanOrEqual(LIMITS.MAX_PROFILE_BYTES);
        expect(encodeBinaryPayload(profile).subarray(1)).toEqual(encodeCanonicalConsensusBytes(profile));
        expect((await verifyProfileSignature(profile, env)).valid).toBe(true);
      }
      const previousSeed = process.env['XLN_RADAPTER_AUTH_SEED'];
      const seed = resolveRuntimeAdapterAuthSeed() ?? 'registered-profile-control-regression-seed';
      process.env['XLN_RADAPTER_AUTH_SEED'] = seed;
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        maxRequestBodySize: PROFILE_CONTROL_BODY_MAX_BYTES,
        fetch: request => handleGossipProfileVerification(request, env, { 'content-type': 'application/json' }),
      });
      try {
        const baseUrl = `http://127.0.0.1:${server.port}`;
        const authKey = deriveRuntimeAdapterCapabilityToken(seed, 'full', Date.now() + 60_000, {
          audience: env.runtimeId,
        });
        const client = new DaemonControlClient({ baseUrl, authKey });
        if (accountCount === 0) {
          const headers = { authorization: `Bearer ${authKey}` };
          await expect(
            handleGossipProfileVerification(
              new Request(baseUrl, {
                method: 'POST',
                headers,
                body: serializeTaggedJson(profile),
              }),
              env,
              {},
            ),
          ).rejects.toThrow('XLN_BINARY_CODEC_MAGIC_MISSING');
          await expect(
            handleGossipProfileVerification(
              new Request(baseUrl, {
                method: 'POST',
                headers,
                body: new Uint8Array(PROFILE_CONTROL_BODY_MAX_BYTES + 1),
              }),
              env,
              {},
            ),
          ).rejects.toThrow('CONTROL_BODY_TOO_LARGE');
        }
        // The old stateless relay rejected this exact valid numbered profile.
        expect((await verifyProfileSignature(profile)).valid).toBe(false);
        await expect(new DaemonControlClient({ baseUrl }).verifyProfile(profile)).rejects.toThrow('Unauthorized');
        expect((await client.verifyProfile(profile)).valid).toBe(true);
        expect((await client.verifyProfile({ ...profile, name: 'Forged descriptor' })).valid).toBe(false);
        const observer = [...env.state.eReplicas.values()][0]!.state;
        installEvents(env, observer, [
          event('BoardActivated', blockHash('66'), {
            height: 3,
            previousBoardHash: boardHash,
            previousBoardValidUntil: 1_700_604_800,
          }),
        ]);
        // Profile discovery must not accept the previous board's grace period.
        expect((await client.verifyProfile(profile)).valid).toBe(false);
      } finally {
        await server.stop(true);
        if (previousSeed === undefined) delete process.env['XLN_RADAPTER_AUTH_SEED'];
        else process.env['XLN_RADAPTER_AUTH_SEED'] = previousSeed;
      }
    },
  );

  test('consensus profile verification uses the exact observer root, not another replica latest root', async () => {
    const { profile, boardHash } = await buildRegisteredProfile();
    const env = remoteObserverEnv(boardHash);
    const observerState = [...env.state.eReplicas.values()][0]!.state;
    const newerObserver = makeState(entity('98'), addr('98'), jurisdiction);
    installEvents(env, newerObserver, [
      event('FoundationBootstrapped', blockHash('31')),
      event('EntityRegistered', boardHash),
      event('BoardActivated', blockHash('66'), {
        height: 3,
        previousBoardHash: boardHash,
        previousBoardValidUntil: 1_700_604_800,
      }),
    ]);
    env.state.eReplicas.set(`${newerObserver.entityId}:${addr('98')}`, {
      entityId: newerObserver.entityId,
      signerId: addr('98'),
      entityEncPubKey: '',
      state: newerObserver,
      mempool: [],
      isProposer: true,
    } as EntityReplica);

    expect((await verifyProfileSignature(profile, env)).valid).toBe(false);
    expect((await verifyProfileSignature(profile, env, observerState)).valid).toBe(true);
  });

  for (const corruption of ['missing', 'corrupt', 'cycle'] as const) {
    test(`profile verification propagates certified-board ${corruption} corruption`, async () => {
      const { profile, localEnv } = await buildRegisteredProfile();
      const state = [...localEnv.state.eReplicas.values()][0]!.state;
      if (corruption === 'cycle') {
        installEvents(localEnv, state, [event('EntityRegistered', blockHash('42'), {
          entityId: generateNumberedEntityId(3),
          height: 3,
        })]);
      }
      const root = state.certifiedBoardState!.boardRegistryRoot;
      const store = getCertifiedBoardNodeStore(localEnv);
      const rootNode = store.get(root);
      if (!rootNode) throw new Error('TEST_CERTIFIED_BOARD_ROOT_NODE_MISSING');
      if (corruption === 'missing') {
        store.delete(root);
      } else if (corruption === 'corrupt') {
        store.set(root, rootNode.type === 'branch'
          ? { ...rootNode, left: rootNode.right, right: rootNode.left }
          : {
              ...rootNode,
              record: { ...rootNode.record, transactionHash: blockHash('99') },
            });
      } else {
        if (rootNode.type !== 'branch') throw new Error('TEST_CERTIFIED_BOARD_BRANCH_REQUIRED');
        store.set(root, Object.freeze({ ...rootNode, left: root, right: root }));
      }

      await expect(verifyProfileSignature(profile, localEnv)).rejects.toThrow(
        corruption === 'missing'
          ? 'CERTIFIED_BOARD_NODE_MISSING'
          : corruption === 'corrupt'
            ? 'CERTIFIED_BOARD_NODE_CORRUPT'
            : 'CERTIFIED_BOARD_NODE_CYCLE',
      );
    });
  }

  test('canonical registration, proof, clone, and missing-node corruption are fail-closed', () => {
    const env = createEmptyEnv('registry-proof');
    const state = makeState(entity('77'), addr('77'), jurisdiction);
    const foundation = event('FoundationBootstrapped', blockHash('31'));
    const registration = event('EntityRegistered', blockHash('32'));
    expect(() => applyCertifiedBoardRegistryEvent(undefined, getCertifiedBoardNodeStore(env), jurisdiction, registration))
      .toThrow('CERTIFIED_BOARD_STACK_NOT_BOOTSTRAPPED');
    installEvents(env, state, [foundation, registration]);
    expect(() => commitEntityFrameCandidateState(createEntityFrameCandidateState(state))).not.toThrow();
    expect(resolveObserverCertifiedBoardHash(state, getCertifiedBoardNodeStore(env), registeredEntityId))
      .toBe(blockHash('32'));
    const proof = createCertifiedBoardProof(getCertifiedBoardNodeStore(env), state.certifiedBoardState!, registeredEntityId);
    expect(verifyCertifiedBoardProof(state.certifiedBoardState!.boardRegistryRoot, proof)?.boardHash).toBe(blockHash('32'));
    getCertifiedBoardNodeStore(env).delete(state.certifiedBoardState!.boardRegistryRoot);
    expect(() => resolveObserverCertifiedBoardHash(state, getCertifiedBoardNodeStore(env), registeredEntityId))
      .toThrow('CERTIFIED_BOARD_NODE_MISSING');
  });

  test('a deployment block below the bootstrap block is only a lower scan floor', () => {
    // Rust CertifiedBoardState::apply_j_event never reads the configured
    // deployment block; both engines must certify the observed bootstrap.
    const env = createEmptyEnv('registry-bootstrap-floor');
    const state = makeState(entity('77'), addr('77'), jurisdiction);
    installEvents(env, state, [
      event('FoundationBootstrapped', blockHash('31'), { height: 5 }),
      event('EntityRegistered', blockHash('32'), { height: 6 }),
    ]);
    expect(lookupCertifiedBoardRecord(
      getCertifiedBoardNodeStore(env),
      state.certifiedBoardState!.boardRegistryRoot,
      getCertifiedBoardStackKey(jurisdiction),
      registeredEntityId,
    )?.boardHash).toBe(blockHash('32'));
  });

  test('orders multiple rotations in one block by logIndex and invalidates the old proof', () => {
    const env = createEmptyEnv('registry-rotation');
    const state = makeState(entity('77'), addr('77'), jurisdiction);
    installEvents(env, state, [
      event('FoundationBootstrapped', blockHash('31')),
      event('EntityRegistered', blockHash('32'), { height: 2, logIndex: 0 }),
    ]);
    const oldRoot = state.certifiedBoardState!.boardRegistryRoot;
    const oldProof = createCertifiedBoardProof(getCertifiedBoardNodeStore(env), state.certifiedBoardState!, registeredEntityId);
    installEvents(env, state, [
      event('BoardActivated', blockHash('33'), { height: 3, logIndex: 4 }),
      event('BoardActivated', blockHash('34'), {
        height: 3,
        logIndex: 9,
        previousBoardHash: blockHash('33'),
        previousBoardValidUntil: 1_700_604_801,
        boardEpoch: 2,
      }),
    ]);
    expect(resolveObserverCertifiedBoardHash(state, getCertifiedBoardNodeStore(env), registeredEntityId)).toBe(blockHash('34'));
    expect(verifyCertifiedBoardProof(oldRoot, oldProof)?.boardHash).toBe(blockHash('32'));
    expect(() => verifyCertifiedBoardProof(state.certifiedBoardState!.boardRegistryRoot, oldProof))
      .toThrow('CERTIFIED_BOARD_PROOF_LINK_INVALID');
    expect(() => installEvents(env, state, [
      event('BoardActivated', blockHash('35'), { height: 3, logIndex: 8 }),
    ])).toThrow('CERTIFIED_BOARD_ACTIVATION_STALE');
  });

  test('reapplying an exact activation is a no-op while a same-position conflict is rejected', () => {
    const env = createEmptyEnv('registry-activation-idempotency');
    const state = makeState(entity('77'), addr('77'), jurisdiction);
    const rotation = event('BoardActivated', blockHash('33'), {
      height: 3,
      logIndex: 4,
      previousBoardHash: blockHash('32'),
    });
    installEvents(env, state, [
      event('FoundationBootstrapped', blockHash('31')),
      event('EntityRegistered', blockHash('32')),
      rotation,
    ]);
    const root = state.certifiedBoardState!.boardRegistryRoot;

    expect(() => installEvents(env, state, [rotation])).not.toThrow();
    expect(state.certifiedBoardState!.boardRegistryRoot).toBe(root);

    const conflicting = structuredClone(rotation);
    if (conflicting.type !== 'BoardActivated') throw new Error('TEST_BOARD_ACTIVATION_REQUIRED');
    conflicting.data.newBoardHash = blockHash('34');
    expect(() => installEvents(env, state, [conflicting]))
      .toThrow('CERTIFIED_BOARD_ACTIVE_CONFLICT');
    expect(state.certifiedBoardState!.boardRegistryRoot).toBe(root);
  });

  test('the emitted boardEpoch orders A->B->A activations and rejects stale and gapped epochs', () => {
    const env = createEmptyEnv('registry-activation-epoch-order');
    const state = makeState(entity('77'), addr('77'), jurisdiction);
    const toB = event('BoardActivated', blockHash('33'), { height: 3, logIndex: 4, previousBoardHash: blockHash('32') });
    const backToA = event('BoardActivated', blockHash('32'), {
      height: 4,
      logIndex: 0,
      previousBoardHash: blockHash('33'),
      boardEpoch: 2,
    });
    installEvents(env, state, [
      event('FoundationBootstrapped', blockHash('31')),
      event('EntityRegistered', blockHash('32')),
      toB,
      backToA,
    ]);
    const root = state.certifiedBoardState!.boardRegistryRoot;
    expect(lookupCertifiedBoardRecord(
      getCertifiedBoardNodeStore(env),
      root,
      getCertifiedBoardStackKey(jurisdiction),
      registeredEntityId,
    )).toMatchObject({ boardHash: blockHash('32'), boardEpoch: 2, previousBoardHash: blockHash('33') });

    expect(() => installEvents(env, state, [backToA])).not.toThrow();
    expect(state.certifiedBoardState!.boardRegistryRoot).toBe(root);
    expect(() => installEvents(env, state, [toB])).toThrow('CERTIFIED_BOARD_ACTIVATION_STALE');
    expect(() => installEvents(env, state, [
      event('BoardActivated', blockHash('34'), {
        height: 5,
        logIndex: 0,
        previousBoardHash: blockHash('32'),
        boardEpoch: 4,
      }),
    ])).toThrow('CERTIFIED_BOARD_ACTIVATION_EPOCH_GAP');
    expect(state.certifiedBoardState!.boardRegistryRoot).toBe(root);
  });

  test('unique authority resolves the latest certified epoch and rejects same-epoch conflicts', () => {
    const env = createEmptyEnv('registry-unique-full-position');
    const prefix = [
      event('FoundationBootstrapped', blockHash('31')),
      event('EntityRegistered', blockHash('32'), { height: 3, logIndex: 1 }),
    ];
    const rotations = [
      event('BoardActivated', blockHash('33'), {
        height: 3,
        logIndex: 4,
        previousBoardHash: blockHash('32'),
      }),
      event('BoardActivated', blockHash('32'), {
        height: 3,
        logIndex: 9,
        previousBoardHash: blockHash('33'),
        boardEpoch: 2,
      }),
    ];
    const stale = makeState(entity('70'), addr('70'), jurisdiction);
    const latest = makeState(entity('71'), addr('71'), jurisdiction);
    installEvents(env, stale, prefix);
    installEvents(env, latest, [...prefix, ...rotations]);
    env.state.eReplicas.set('stale', {
      entityId: stale.entityId,
      signerId: addr('70'),
      entityEncPubKey: '',
      state: stale,
      mempool: [],
    } as EntityReplica);
    env.state.eReplicas.set('latest', {
      entityId: latest.entityId,
      signerId: addr('71'),
      entityEncPubKey: '',
      state: latest,
      mempool: [],
    } as EntityReplica);

    expect(resolveUniqueCertifiedRegisteredBoardRecord(env, registeredEntityId)).toMatchObject({
      boardHash: blockHash('32'),
      boardEpoch: 2,
      previousBoardHash: blockHash('33'),
      source: 'BoardActivated',
    });

    const currentRecord = resolveObserverCertifiedBoardRecord(
      latest,
      getCertifiedBoardNodeStore(env),
      registeredEntityId,
    );
    if (!currentRecord) throw new Error('TEST_LATEST_CERTIFIED_BOARD_RECORD_MISSING');
    // EntityRegistry emits one board per epoch, so an equal epoch carrying a
    // different board is the only conflict another replica can present.
    const conflictUpdate = putCertifiedBoardRecord(
      getCertifiedBoardNodeStore(env),
      latest.certifiedBoardState!.boardRegistryRoot,
      { ...currentRecord, boardHash: blockHash('35') },
    );
    cacheCertifiedBoardNodes(env, conflictUpdate.newNodes);
    const conflict = createEntityFrameCandidateState(latest);
    conflict.certifiedBoardState = {
      ...conflict.certifiedBoardState!,
      boardRegistryRoot: conflictUpdate.root,
    };
    env.state.eReplicas.set('conflict', {
      entityId: conflict.entityId,
      signerId: addr('72'),
      entityEncPubKey: '',
      state: conflict,
      mempool: [],
    } as EntityReplica);
    expect(() => resolveUniqueCertifiedRegisteredBoardRecord(env, registeredEntityId))
      .toThrow('CERTIFIED_BOARD_AUTHORITY_AMBIGUOUS');
  });

  test('root is insertion-order independent and malformed proofs fail loudly', () => {
    const stackKey = getCertifiedBoardStackKey(jurisdiction);
    const records = [2n, 999_999n, 1_000_000n, (1n << 256n) - 1n].map((id, index) => ({
      stackKey,
      entityId: `0x${id.toString(16).padStart(64, '0')}`,
      boardHash: blockHash((60 + index).toString(16)),
      boardEpoch: 0,
      previousBoardHash: blockHash('00'),
      previousBoardValidUntil: 0,
      previousBoardHash2: blockHash('00'),
      previousBoardValidUntil2: 0,
      source: 'EntityRegistered' as const,
    }));
    const build = (ordered: typeof records) => {
      const store = new Map();
      let root = EMPTY_CERTIFIED_BOARD_ROOT;
      for (const record of ordered) {
        const update = putCertifiedBoardRecord(store, root, record);
        for (const [hash, node] of update.newNodes) store.set(hash, node);
        root = update.root;
      }
      return { root, store };
    };
    const forward = build(records);
    const reverse = build([...records].reverse());
    expect(reverse.root).toBe(forward.root);
    const state = {
      stackKey,
      boardRegistryRoot: forward.root,
      finalizedJHeight: 9,
      finalizedJBlockHash: blockHash('90'),
      eventHistoryRoot: blockHash('91'),
    };
    const proof = createCertifiedBoardProof(forward.store, state, records[0]!.entityId);
    expect(() => verifyCertifiedBoardProof(forward.root, { ...proof, nodes: [...proof.nodes, proof.nodes.at(-1)!] }))
      .toThrow('CERTIFIED_BOARD_PROOF_TRAILING_NODES');
    expect(() => verifyCertifiedBoardProof(forward.root, { ...proof, nodes: Array(258).fill(proof.nodes[0]!) }))
      .toThrow('CERTIFIED_BOARD_PROOF_LENGTH_INVALID');
    const terminal = proof.nodes.at(-1)!;
    if (terminal.type !== 'leaf') throw new Error('test proof terminal missing');
    expect(() => hashCertifiedBoardNode({ ...terminal, key: blockHash('ff') }))
      .toThrow('CERTIFIED_BOARD_NODE_KEY_MISMATCH');
  });

  test('supports unbounded uint256 Entity numbers and rejects zero', () => {
    const ids = [999_999n, 1_000_000n, (1n << 256n) - 1n];
    for (const [index, id] of ids.entries()) {
      const env = createEmptyEnv(`registry-id-${index}`);
      const state = makeState(entity('77'), addr('77'), jurisdiction);
      installEvents(env, state, [
        event('FoundationBootstrapped', blockHash('31')),
        event('EntityRegistered', blockHash('32'), { entityId: `0x${id.toString(16).padStart(64, '0')}` }),
      ]);
      expect(lookupCertifiedBoardRecord(
        getCertifiedBoardNodeStore(env),
        state.certifiedBoardState!.boardRegistryRoot,
        getCertifiedBoardStackKey(jurisdiction),
        `0x${id.toString(16).padStart(64, '0')}`,
      )?.boardHash).toBe(blockHash('32'));
    }
    const env = createEmptyEnv('registry-zero');
    const state = makeState(entity('77'), addr('77'), jurisdiction);
    installEvents(env, state, [event('FoundationBootstrapped', blockHash('31'))]);
    expect(() => installEvents(env, state, [
      event('EntityRegistered', blockHash('32'), { entityId: `0x${'00'.repeat(32)}` }),
    ])).toThrow('CERTIFIED_BOARD_ENTITY_NUMBER_MISMATCH');
  });

  test('local config without certified membership cannot authorize a numbered Hanko', async () => {
    const { profile, localEnv } = await buildRegisteredProfile();
    const localState = [...localEnv.state.eReplicas.values()][0]!.state;
    delete localState.certifiedBoardState;
    expect((await verifyProfileSignature(profile, localEnv)).valid).toBe(false);
    expect((await verifyHankoForHash(
      profile.metadata.profileHanko!, computeProfileHash(profile), registeredEntityId, localEnv,
    )).valid).toBe(false);
  });

  test('compact certified-board context preserves previous-board grace without Runtime access', async () => {
    const { profile, localEnv, boardHash: previousBoardHash } = await buildRegisteredProfile();
    const replica = [...localEnv.state.eReplicas.values()][0];
    if (!replica) throw new Error('test registered replica missing');
    const state = replica.state;
    const currentBoardHash = blockHash('66');
    const previousBoardValidUntil = 1_700_604_800;
    installEvents(localEnv, state, [event('BoardActivated', currentBoardHash, {
      height: 3,
      previousBoardHash,
      previousBoardValidUntil,
    })]);
    const certifiedBoardRecord = resolveObserverCertifiedBoardRecord(
      state,
      getCertifiedBoardNodeStore(localEnv),
      registeredEntityId,
    );
    if (!certifiedBoardRecord) throw new Error('test certified board record missing');
    const hanko = profile.metadata.profileHanko;
    if (!hanko) throw new Error('test profile Hanko missing');
    const profileHash = computeProfileHash(profile);
    expect((await verifyHankoForHash(
      hanko,
      profileHash,
      registeredEntityId,
      undefined,
      {
        registeredBoardHash: currentBoardHash,
        certifiedBoardRecord,
        observerTimestamp: previousBoardValidUntil * 1_000 - 1,
      },
    )).valid).toBe(true);
    expect((await verifyHankoForHash(
      hanko,
      profileHash,
      registeredEntityId,
      undefined,
      {
        registeredBoardHash: currentBoardHash,
        certifiedBoardRecord,
        observerTimestamp: previousBoardValidUntil * 1_000,
      },
    )).valid).toBe(false);
  });

  test('two board rotations A -> B -> C retain historical slot-2 grace and enforce expiry & currentOnly', async () => {
    const { profile, localEnv, boardHash: boardA } = await buildRegisteredProfile();
    const state = [...localEnv.state.eReplicas.values()][0]!.state;
    const boardB = blockHash('66');
    const boardC = blockHash('77');
    const validUntilA = 1_700_604_800;
    const validUntilB = 1_700_704_800;
    installEvents(localEnv, state, [
      event('BoardActivated', boardB, {
        height: 3,
        previousBoardHash: boardA,
        previousBoardValidUntil: validUntilA,
        boardEpoch: 1,
      }),
      event('BoardActivated', boardC, {
        height: 4,
        previousBoardHash: boardB,
        previousBoardValidUntil: validUntilB,
        boardEpoch: 2,
      }),
    ]);
    const record = resolveObserverCertifiedBoardRecord(state, getCertifiedBoardNodeStore(localEnv), registeredEntityId);
    expect(record?.boardHash).toBe(boardC);
    expect(record?.previousBoardHash).toBe(boardB);
    expect(record?.previousBoardHash2).toBe(boardA);
    expect(record?.previousBoardValidUntil2).toBe(validUntilA);

    const hankoA = profile.metadata.profileHanko!;
    const digest = computeProfileHash(profile);
    expect((await verifyHankoForHash(hankoA, digest, registeredEntityId, localEnv, {
      registeredBoardHash: boardC,
      observerState: { ...state, timestamp: validUntilA * 1_000 - 1 },
    })).valid).toBe(true);
    expect((await verifyHankoForHash(hankoA, digest, registeredEntityId, localEnv, {
      registeredBoardHash: boardC,
      observerState: { ...state, timestamp: validUntilA * 1_000 },
    })).valid).toBe(false);
    expect((await verifyHankoForHash(hankoA, digest, registeredEntityId, localEnv, {
      registeredBoardHash: boardC,
      observerState: { ...state, timestamp: validUntilA * 1_000 - 1 },
      allowPreviousBoard: false,
    })).valid).toBe(false);
  });

  test('previous board verifies through nested claims at the exclusive seven-day boundary and survives restore', async () => {
    const { profile, localEnv, boardHash: previousBoardHash, privateKey } = await buildRegisteredProfile();
    const state = [...localEnv.state.eReplicas.values()][0]!.state;
    const staleObserverState = createEntityFrameCandidateState(state);
    const currentBoardHash = blockHash('66');
    const previousBoardValidUntil = 1_700_604_800;
    installEvents(localEnv, state, [event('BoardActivated', currentBoardHash, {
      height: 3,
      previousBoardHash,
      previousBoardValidUntil,
    })]);
    const hanko = profile.metadata.profileHanko!;
    const profileHash = computeProfileHash(profile);
    const delays = resolveHankoBoardDelays();
    const anchor = zeroPadValue('0x1234567890123456789012345678901234567890', 32).toLowerCase() as `0x${string}`;
    const parentEntityId = hashHankoBoardClaim({
      entityId: `0x${'00'.repeat(32)}`,
      members: [
        { entityId: anchor, weight: 1n },
        { entityId: registeredEntityId as `0x${string}`, weight: 1n },
      ],
      threshold: 1n,
      delays,
    });
    const nestedHanko = encodeSignedHanko({
      digest: profileHash,
      privateKeys: [privateKey],
      placeholders: [anchor],
      claims: [
        {
          entityId: registeredEntityId as `0x${string}`,
          entityIndexes: [1n],
          weights: [1n],
          threshold: 1n,
          ...delays,
        },
        {
          entityId: parentEntityId,
          entityIndexes: [0n, 2n],
          weights: [1n, 1n],
          threshold: 1n,
          ...delays,
        },
      ],
    });

    localEnv.state.timestamp = previousBoardValidUntil * 1_000 - 1;
    expect((await verifyHankoForHash(
      hanko,
      profileHash,
      registeredEntityId,
      localEnv,
      { registeredBoardHash: currentBoardHash },
    )).valid).toBe(true);
    expect((await verifyHankoForHash(
      hanko,
      profileHash,
      registeredEntityId,
      localEnv,
      { registeredBoardHash: currentBoardHash, allowPreviousBoard: false },
    )).valid).toBe(false);
    expect((await verifyHankoForHash(
      nestedHanko,
      profileHash,
      parentEntityId,
      localEnv,
    )).valid).toBe(true);
    expect((await verifyHankoForHash(
      nestedHanko,
      profileHash,
      parentEntityId,
      localEnv,
      { allowPreviousBoard: false },
    )).valid).toBe(false);
    expect((await verifyHankoForHash(
      nestedHanko,
      profileHash,
      parentEntityId,
      localEnv,
      { allowPreviousBoard: false, observerState: staleObserverState },
    )).valid).toBe(true);
    expect((await verifyHankoForHash(
      nestedHanko,
      profileHash,
      parentEntityId,
      localEnv,
      { allowPreviousBoard: false, observerState: state },
    )).valid).toBe(false);

    state.timestamp = previousBoardValidUntil * 1_000;

    const corruptObserver = createEntityFrameCandidateState(staleObserverState);
    corruptObserver.certifiedBoardState = {
      ...corruptObserver.certifiedBoardState!,
      stackKey: blockHash('ff'),
    };
    await expect(verifyHankoForHash(
      nestedHanko,
      profileHash,
      parentEntityId,
      localEnv,
      { observerState: corruptObserver },
    )).rejects.toThrow('CERTIFIED_BOARD_STACK_MISMATCH');
    expect((await verifyHankoForHash(
      '0x01' as import('../../../types/hanko').HankoString,
      profileHash,
      parentEntityId,
      localEnv,
      { observerState: corruptObserver },
    )).valid).toBe(false);

    const restored = await restoreEnvFromCheckpointSnapshot(buildRuntimeRecoveryCheckpointSnapshot(localEnv), {
      runtimeId: addr('88'),
    });
    profileRuntimes.push(restored);
    restored.state.timestamp = localEnv.state.timestamp;
    expect((await verifyHankoForHash(
      hanko,
      profileHash,
      registeredEntityId,
      restored,
      { registeredBoardHash: currentBoardHash },
    )).valid).toBe(true);
    expect((await verifyHankoForHash(
      nestedHanko,
      profileHash,
      parentEntityId,
      restored,
    )).valid).toBe(true);

    restored.state.timestamp = previousBoardValidUntil * 1_000;
    expect((await verifyHankoForHash(
      hanko,
      profileHash,
      registeredEntityId,
      restored,
      { registeredBoardHash: currentBoardHash },
    )).valid).toBe(false);
    expect((await verifyHankoForHash(
      nestedHanko,
      profileHash,
      parentEntityId,
      restored,
    )).valid).toBe(false);
  });

  test('recovery checkpoint carries only reachable nodes into a fresh runtime', async () => {
    const { profile, localEnv, boardHash } = await buildRegisteredProfile();
    const snapshot = buildRuntimeRecoveryCheckpointSnapshot(localEnv);
    const durableState = snapshot['infrastructure'] as { certifiedBoardNodes?: Map<string, unknown> };
    expect(durableState.certifiedBoardNodes?.size).toBeGreaterThan(0);
    // A recovery checkpoint never persists private keys. Clear the in-process
    // vault cache so this restore exercises a genuinely fresh observer runtime
    // instead of accidentally inheriting ownership from the fixture builder.
    clearSignerKeys(localEnv);
    const restored = await restoreEnvFromCheckpointSnapshot(snapshot, {
      runtimeSeed: localEnv.runtimeSeed,
      runtimeId: localEnv.runtimeId,
    });
    profileRuntimes.push(restored);
    expect(resolveObserverCertifiedBoardHash(
      [...restored.state.eReplicas.values()][0]!.state,
      getCertifiedBoardNodeStore(restored),
      registeredEntityId,
    )).toBe(boardHash);
    expect((await verifyProfileSignature(profile, restored)).valid).toBe(true);
  });

  test('codex-6: 1-of-1 to 2-of-2 BoardActivated handover accepts 2-of-2 BFT messages and commits on both replicas', async () => {
    const seed = 'registry-handover-1to2-bft';
    const envA = createEmptyEnv(`${seed}:A`);
    const envB = createEmptyEnv(`${seed}:B`);
    for (const e of [envA, envB]) {
      e.runtimeSeed = seed;
      e.state.timestamp = 1_001;
      e.scenarioMode = true;
      e.quietRuntimeLogs = true;
      clearSignerKeys(e);
      provisionTestEntityEncryptionKey(e, registeredEntityId);
    }
    const keyA = deriveSignerKeySync(seed, '1');
    const keyB = deriveSignerKeySync(seed, '2');
    const signerA = computeAddress(new SigningKey(hex(keyA)).publicKey).toLowerCase();
    const signerB = computeAddress(new SigningKey(hex(keyB)).publicKey).toLowerCase();
    registerSignerKey(envA, signerA, keyA);
    registerSignerKey(envB, signerB, keyB);

    const oldConfig = {
      mode: 'proposer-based' as const,
      threshold: 1n,
      validators: [signerA],
      shares: { [signerA]: 1n },
      jurisdiction,
    };
    const newConfig = {
      ...oldConfig,
      threshold: 2n,
      validators: [signerA, signerB],
      shares: { [signerA]: 1n, [signerB]: 1n },
    };
    const oldBoard = hashBoard(encodeBoard(oldConfig, envA)).toLowerCase();
    const newBoard = hashBoard(encodeBoard(newConfig, envA)).toLowerCase();
    const foundation = event('FoundationBootstrapped', blockHash('51'));
    const registration = event('EntityRegistered', oldBoard);
    const activation = event('BoardActivated', newBoard, { height: 3, previousBoardHash: oldBoard });

    const buildBaseState = (env: typeof envA) => {
      const s = makeState(registeredEntityId, signerA, jurisdiction);
      s.config = oldConfig;
      installEvents(env, s, [foundation, registration]);
      certifyEventPrefix(s, [foundation, registration]);
      return commitEntityFrameCandidateState(s);
    };
    const stateA = buildBaseState(envA);
    const stateB = buildBaseState(envB);
    const activationData = buildJEventRangeData(stateA, {
      from: signerA,
      jurisdictionRef: getJEventJurisdictionRef(jurisdiction),
      event: activation,
      observedAt: 3,
      blockNumber: 3,
      blockHash: activation.blockHash,
    }, envA);
    const activationBlock = activationData.blocks[0]!;
    const jHistoryA = recordValidatorJHistory(undefined, {
      jurisdictionRef: getJEventJurisdictionRef(jurisdiction),
      scannedThroughHeight: 3,
      tipBlockHash: activation.blockHash,
      headers: [{ jHeight: 3, jBlockHash: activation.blockHash }],
      blocks: [{
        jurisdictionRef: getJEventJurisdictionRef(jurisdiction),
        jHeight: 3,
        jBlockHash: activationBlock.blockHash,
        eventsHash: activationBlock.eventsHash,
        events: activationBlock.events,
      }],
    }, stateA);
    const handover: EntityTx = {
      type: 'boardHandover',
      data: {
        board: {
          mode: newConfig.mode,
          threshold: newConfig.threshold,
          validators: [...newConfig.validators],
          shares: { ...newConfig.shares },
        },
      },
    };
    let replicaA: EntityReplica = {
      entityId: registeredEntityId,
      signerId: signerA,
      state: stateA,
      mempool: [handover],
      isProposer: true,
      jHistory: jHistoryA,
    };
    const replicaB: EntityReplica = {
      entityId: registeredEntityId,
      signerId: signerB,
      state: stateB,
      mempool: [],
      isProposer: false,
      jHistory: structuredClone(jHistoryA),
    };
    const authorityReplica = { ...replicaA, state: withBoardAuthority(replicaA.state, newConfig) };
    const authorityReplicaB = { ...replicaB, state: withBoardAuthority(replicaB.state, newConfig) };
    const attestationA = buildLocalJPrefixAttestation(envA, authorityReplica, jHistoryA);
    const attestationB = buildLocalJPrefixAttestation(envB, authorityReplicaB, replicaB.jHistory!);
    if (!attestationA || !attestationB) throw new Error('TEST_HANDOVER_1TO2_ATTESTATION_MISSING');

    const firstRes = await applyEntityInput(envA, replicaA, {
      entityId: registeredEntityId,
      signerId: signerA,
      jPrefixAttestations: new Map([[signerB, attestationB]]),
    });
    expect(firstRes.outcome).toEqual({ kind: 'committed' });
    replicaA = firstRes.workingReplica;
    const outputs = [...firstRes.outputs];
    if (!replicaA.proposal) {
      const startRes = await applyEntityInput(envA, replicaA, {
        entityId: registeredEntityId,
        signerId: signerA,
        jPrefixAttestations: new Map([[signerA, attestationA]]),
      });
      expect(startRes.outcome).toEqual({ kind: 'committed' });
      replicaA = startRes.workingReplica;
      outputs.push(...startRes.outputs);
    }
    expect(replicaA.proposal?.txs.map(tx => tx.type)).toEqual(['j_event', 'boardHandover']);

    // Deliver BFT prepareVote BEFORE proposedFrame to test out-of-order acceptance during 1-of-1 -> 2-of-2 handover.
    const sortedOutputs = [
      ...outputs.filter(o => o.bftMessage),
      ...outputs.filter(o => o.proposedFrame),
    ];
    const nodes = new Map([
      [signerA, { env: envA, replica: replicaA }],
      [signerB, { env: envB, replica: replicaB }],
    ]);
    await deliverBftOutputs(nodes, sortedOutputs);
    expect(nodes.get(signerA)!.replica.state.height).toBe(1);
    expect(nodes.get(signerB)!.replica.state.height).toBe(1);
    expect(nodes.get(signerA)!.replica.state.config).toEqual(newConfig);
    expect(nodes.get(signerB)!.replica.state.config).toEqual(newConfig);
  });

  test('pro-2: certified N-to-1 single-signer boardHandover overrides lockedFrame on retired validators', async () => {
    const seed = 'registry-handover-n-to-1-override';
    const envB = createEmptyEnv(`${seed}:B`);
    const envS = createEmptyEnv(`${seed}:S`);
    for (const e of [envB, envS]) {
      e.runtimeSeed = seed;
      e.state.timestamp = 1_001;
      e.scenarioMode = true;
      e.quietRuntimeLogs = true;
      clearSignerKeys(e);
      provisionTestEntityEncryptionKey(e, registeredEntityId);
    }
    const keyS = deriveSignerKeySync(seed, '1');
    const keyB = deriveSignerKeySync(seed, '2');
    const signerS = computeAddress(new SigningKey(hex(keyS)).publicKey).toLowerCase();
    const signerB = computeAddress(new SigningKey(hex(keyB)).publicKey).toLowerCase();
    const signerC = addr('c2');
    registerSignerKey(envS, signerS, keyS);
    registerSignerKey(envB, signerB, keyB);

    const oldConfig = {
      mode: 'proposer-based' as const,
      threshold: 2n,
      validators: [signerS, signerB, signerC],
      shares: { [signerS]: 1n, [signerB]: 1n, [signerC]: 1n },
      jurisdiction,
    };
    const newConfig = {
      ...oldConfig,
      threshold: 1n,
      validators: [signerS],
      shares: { [signerS]: 1n },
    };
    const oldBoard = hashBoard(encodeBoard(oldConfig, envS)).toLowerCase();
    const newBoard = hashBoard(encodeBoard(newConfig, envS)).toLowerCase();
    const foundation = event('FoundationBootstrapped', blockHash('61'));
    const registration = event('EntityRegistered', oldBoard);
    const activation = event('BoardActivated', newBoard, { height: 3, previousBoardHash: oldBoard });

    const buildBaseState = (env: typeof envS) => {
      const s = makeState(registeredEntityId, signerS, jurisdiction);
      s.config = oldConfig;
      installEvents(env, s, [foundation, registration]);
      certifyEventPrefix(s, [foundation, registration]);
      return commitEntityFrameCandidateState(s);
    };
    const stateB = buildBaseState(envB);
    const stateS = buildBaseState(envS);
    const activationData = buildJEventRangeData(stateS, {
      from: signerS,
      jurisdictionRef: getJEventJurisdictionRef(jurisdiction),
      event: activation,
      observedAt: 3,
      blockNumber: 3,
      blockHash: activation.blockHash,
    }, envS);
    const activationBlock = activationData.blocks[0]!;
    const jHistoryS = recordValidatorJHistory(undefined, {
      jurisdictionRef: getJEventJurisdictionRef(jurisdiction),
      scannedThroughHeight: 3,
      tipBlockHash: activation.blockHash,
      headers: [{ jHeight: 3, jBlockHash: activation.blockHash }],
      blocks: [{
        jurisdictionRef: getJEventJurisdictionRef(jurisdiction),
        jHeight: 3,
        jBlockHash: activationBlock.blockHash,
        eventsHash: activationBlock.eventsHash,
        events: activationBlock.events,
      }],
    }, stateS);
    const handover: EntityTx = {
      type: 'boardHandover',
      data: {
        board: {
          mode: newConfig.mode,
          threshold: newConfig.threshold,
          validators: [...newConfig.validators],
          shares: { ...newConfig.shares },
        },
      },
    };
    const replicaS: EntityReplica = {
      entityId: registeredEntityId,
      signerId: signerS,
      state: stateS,
      mempool: [handover],
      isProposer: true,
      jHistory: jHistoryS,
    };
    const attestationS = buildLocalJPrefixAttestation(
      envS,
      { ...replicaS, state: withBoardAuthority(replicaS.state, newConfig) },
      jHistoryS,
    );
    if (!attestationS) throw new Error('TEST_N1_OVERRIDE_ATTESTATION_MISSING');

    const commitS = await applyEntityInput(envS, replicaS, {
      entityId: registeredEntityId,
      signerId: signerS,
      jPrefixAttestations: new Map([[signerS, attestationS]]),
    });
    expect(commitS.outcome).toEqual({ kind: 'committed' });
    expect(commitS.workingReplica.state.height).toBe(1);
    const commitNotification = commitS.outputs.find(
      o => o.signerId.toLowerCase() === signerB && Boolean(o.proposedFrame?.collectedSigs?.size),
    );
    if (!commitNotification?.proposedFrame) throw new Error('TEST_N1_OVERRIDE_NOTIFY_MISSING');
    expect(commitNotification.proposedFrame.commitQC).toBeUndefined();

    // Give retired validator B a conflicting Phase-1 lockedFrame at height 1 before commit arrives.
    const replicaBLocked: EntityReplica = {
      entityId: registeredEntityId,
      signerId: signerB,
      state: stateB,
      mempool: [],
      isProposer: false,
      jHistory: structuredClone(jHistoryS),
      lockedFrame: {
        ...structuredClone(commitNotification.proposedFrame),
        hash: `0x${'ef'.repeat(32)}`,
      },
    };
    const notifyB = await applyEntityInput(envB, replicaBLocked, commitNotification);
    expect(notifyB.outcome).toEqual({ kind: 'committed' });
    expect(notifyB.workingReplica.state.height).toBe(1);
    expect(notifyB.workingReplica.state.config).toEqual(newConfig);
    expect(notifyB.workingReplica.lockedFrame).toBeUndefined();
  });

  test('wave2: retired validator ignores new-board handover proposal and 1->2 handover broadcasts pre-signed jPrefix without persisting future-board attestations', async () => {
    const seed = 'registry-handover-wave2';
    const envA = createEmptyEnv(`${seed}:A`);
    const envB = createEmptyEnv(`${seed}:B`);
    const envR = createEmptyEnv(`${seed}:R`);
    for (const e of [envA, envB, envR]) {
      e.runtimeSeed = seed;
      e.state.timestamp = 1_001;
      e.scenarioMode = true;
      e.quietRuntimeLogs = true;
      clearSignerKeys(e);
      provisionTestEntityEncryptionKey(e, registeredEntityId);
    }
    const keyA = deriveSignerKeySync(seed, '1');
    const keyB = deriveSignerKeySync(seed, '2');
    const keyR = deriveSignerKeySync(seed, '3');
    const signerA = computeAddress(new SigningKey(hex(keyA)).publicKey).toLowerCase();
    const signerB = computeAddress(new SigningKey(hex(keyB)).publicKey).toLowerCase();
    const signerR = computeAddress(new SigningKey(hex(keyR)).publicKey).toLowerCase();
    registerSignerKey(envA, signerA, keyA);
    registerSignerKey(envB, signerB, keyB);
    registerSignerKey(envR, signerR, keyR);

    const oldConfig = {
      mode: 'proposer-based' as const,
      threshold: 1n,
      validators: [signerA],
      shares: { [signerA]: 1n },
      jurisdiction,
    };
    const newConfig = {
      ...oldConfig,
      threshold: 2n,
      validators: [signerA, signerB],
      shares: { [signerA]: 1n, [signerB]: 1n },
    };
    const oldBoard = hashBoard(encodeBoard(oldConfig, envA)).toLowerCase();
    const newBoard = hashBoard(encodeBoard(newConfig, envA)).toLowerCase();
    const foundation = event('FoundationBootstrapped', blockHash('71'));
    const registration = event('EntityRegistered', oldBoard);
    const activation = event('BoardActivated', newBoard, { height: 3, previousBoardHash: oldBoard });

    const buildBaseState = (env: typeof envA) => {
      const s = makeState(registeredEntityId, signerA, jurisdiction);
      s.config = oldConfig;
      installEvents(env, s, [foundation, registration]);
      certifyEventPrefix(s, [foundation, registration]);
      return commitEntityFrameCandidateState(s);
    };
    const stateA = buildBaseState(envA);
    const stateB = buildBaseState(envB);
    const stateR = buildBaseState(envR);
    const activationData = buildJEventRangeData(stateA, {
      from: signerA,
      jurisdictionRef: getJEventJurisdictionRef(jurisdiction),
      event: activation,
      observedAt: 3,
      blockNumber: 3,
      blockHash: activation.blockHash,
    }, envA);
    const activationBlock = activationData.blocks[0]!;
    const jHistoryA = recordValidatorJHistory(undefined, {
      jurisdictionRef: getJEventJurisdictionRef(jurisdiction),
      scannedThroughHeight: 3,
      tipBlockHash: activation.blockHash,
      headers: [{ jHeight: 3, jBlockHash: activation.blockHash }],
      blocks: [{
        jurisdictionRef: getJEventJurisdictionRef(jurisdiction),
        jHeight: 3,
        jBlockHash: activationBlock.blockHash,
        eventsHash: activationBlock.eventsHash,
        events: activationBlock.events,
      }],
    }, stateA);
    const handover: EntityTx = {
      type: 'boardHandover',
      data: {
        board: {
          mode: newConfig.mode,
          threshold: newConfig.threshold,
          validators: [...newConfig.validators],
          shares: { ...newConfig.shares },
        },
      },
    };
    const preSignedA = buildLocalJPrefixAttestation(envA, {
      entityId: registeredEntityId,
      signerId: signerA,
      state: stateA,
      mempool: [],
      isProposer: true,
      jHistory: jHistoryA,
    }, jHistoryA);
    if (!preSignedA) throw new Error('TEST_WAVE2_PRESIGNED_A_MISSING');

    // A already signed jPrefix under 1-of-1 oldConfig; arriving handover tx must broadcast A's existing attestation to B.
    const replicaAWithPreAttestation: EntityReplica = {
      entityId: registeredEntityId,
      signerId: signerA,
      state: stateA,
      mempool: [],
      isProposer: true,
      jHistory: jHistoryA,
      jPrefixRound: {
        targetEntityHeight: 1,
        parentFrameHash: 'genesis',
        jurisdictionRef: getJEventJurisdictionRef(jurisdiction),
        baseHeight: 2,
        attestations: new Map([[signerA, preSignedA]]),
      },
    };
    const handoverAdmitRes = await applyEntityInput(envA, replicaAWithPreAttestation, {
      entityId: registeredEntityId,
      signerId: signerA,
      entityTxs: [handover],
    });
    expect(handoverAdmitRes.outputs.some(
      o => o.signerId.toLowerCase() === signerB && Boolean(o.jPrefixAttestations?.has(signerA)),
    )).toBe(true);

    // B has not scanned the activation yet: the two boards share only the base, while A alone certifies block 3.
    // A waits for B. A frame with the range of one board and the certificate of the other would halt the Runtime.
    const behindHistory = recordValidatorJHistory(undefined, {
      jurisdictionRef: getJEventJurisdictionRef(jurisdiction),
      scannedThroughHeight: 2, tipBlockHash: registration.blockHash, headers: [], blocks: [],
    }, stateB);
    const behindB = buildLocalJPrefixAttestation(envB, {
      entityId: registeredEntityId, signerId: signerB, state: withBoardAuthority(stateB, newConfig),
      mempool: [], isProposer: false, jHistory: behindHistory,
    });
    if (!behindB) throw new Error('TEST_WAVE2_BEHIND_B_MISSING');
    const withWork = createEntityFrameCandidateState(handoverAdmitRes.workingReplica.state);
    const peerAccount = makeAccount(registeredEntityId, entity('72'), jurisdiction);
    peerAccount.mempool.push({ type: 'set_credit_limit', data: { tokenId: 1, amount: 5n } });
    putEntityAccountCandidate(withWork.accounts, entity('72'), peerAccount);
    const waiting = await applyEntityInput(envA, {
      ...handoverAdmitRes.workingReplica, state: commitEntityFrameCandidateState(withWork),
    }, {
      entityId: registeredEntityId, signerId: signerA, jPrefixAttestations: new Map([[signerB, behindB]]),
    });
    expect(waiting.outcome).toEqual({ kind: 'committed' });
    expect(waiting.workingReplica.proposal).toBeUndefined();
    expect(waiting.workingReplica.state.height).toBe(0);

    // Admit B's attestation onto A -> projectReplicaMeta omits future-board signer B while proposal opens cleanly.
    const attestationB = buildLocalJPrefixAttestation(
      envB,
      { entityId: registeredEntityId, signerId: signerB, state: withBoardAuthority(stateB, newConfig), mempool: [], isProposer: false, jHistory: structuredClone(jHistoryA) },
      jHistoryA,
    );
    if (!attestationB) throw new Error('TEST_WAVE2_ATTESTATION_B_MISSING');
    const openedRes = await applyEntityInput(envA, handoverAdmitRes.workingReplica, {
      entityId: registeredEntityId,
      signerId: signerA,
      jPrefixAttestations: new Map([[signerB, attestationB]]),
    });
    expect(openedRes.workingReplica.proposal).toBeDefined();
    const projectedMetaRound = projectReplicaMeta(openedRes.workingReplica).jPrefixRound;
    expect(projectedMetaRound?.attestations.has(signerA)).toBe(true);
    expect(projectedMetaRound?.attestations.has(signerB)).toBe(false);

    // Wave-3: duplicate jPrefix delivery during handover must NOT trigger infinite rebroadcast ping-pong.
    const baseRound = handoverAdmitRes.workingReplica.jPrefixRound;
    const openedProposal = openedRes.workingReplica.proposal;
    if (!baseRound || !openedProposal) throw new Error('TEST_WAVE3_HANDOVER_STATE_MISSING');
    const dupRes = await applyEntityInput(envA, {
      ...handoverAdmitRes.workingReplica,
      jPrefixRound: {
        ...baseRound,
        attestations: new Map([
          [signerA, preSignedA],
          [signerB, attestationB],
        ]),
      },
    }, {
      entityId: registeredEntityId,
      signerId: signerA,
      jPrefixAttestations: new Map([[signerB, structuredClone(attestationB)]]),
    });
    expect(dupRes.outputs.some(o => Boolean(o.jPrefixAttestations))).toBe(false);

    // Wave-3: 1->N handover ignores old single-signer BFT messages cleanly.
    const { buildEntityBftVoteBody } = await import('../../../entity/consensus/leader/bft-votes');
    const oldSingleBoardHash = hashBoard(encodeBoard(stateA.config, envA)).toLowerCase();
    const singleVote = {
      ...buildEntityBftVoteBody('prepare', registeredEntityId, oldSingleBoardHash, 'genesis', 1, 0, openedProposal.hash),
      voterId: signerA,
      signature: '0x01',
    };
    const singleBftRes = await applyEntityInput(envA, handoverAdmitRes.workingReplica, {
      entityId: registeredEntityId,
      signerId: signerA,
      bftMessage: { kind: 'vote', vote: singleVote },
    });
    expect(singleBftRes.outcome).toEqual({ kind: 'noop', reason: 'BFT_MESSAGE_SINGLE_SIGNER_IGNORED' });

    // Retired signer receiving the new-board proposal ignores it cleanly instead of throwing ENTITY_QUORUM_UNKNOWN_SIGNER.
    const retiredRes = await applyEntityInput(envR, {
      entityId: registeredEntityId,
      signerId: signerR,
      state: stateR,
      mempool: [],
      isProposer: false,
      jHistory: structuredClone(jHistoryA),
    }, {
      entityId: registeredEntityId,
      signerId: signerR,
      proposedFrame: structuredClone(openedRes.workingReplica.proposal!),
    });
    expect(retiredRes.outcome).toEqual({ kind: 'noop', reason: 'PROPOSAL_LOCAL_SIGNER_RETIRED' });
  });
});
