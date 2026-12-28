import { expect, test } from 'bun:test';
import { replayReceivedFrame } from '../../../../entity/consensus/frame/replay';
import { hasVerifiedEntityCommitPrecertificate } from '../../../../entity/consensus/commit/precheck';
import { selectPreparedFrameFromCertificate, verifyEntityLeaderCertificate, verifyEntityRelayCertificate } from '../../../../entity/consensus/leader/certificates';
import { handleLeaderTimeoutVote } from '../../../../entity/consensus/leader/timeout-input';
import { buildEntityLeaderCertificate, hashEntityLeaderVoteBody } from '../../../../entity/consensus/leader';
import { relayPreparedFrameIfReady } from '../../../../entity/consensus/proposal/start';
import { materializeEntityInfraContext } from '../../../../entity/consensus/proposal/infra-context';
import { createEntityFrameCandidateState } from '../../../../entity/state-clone';
import { PersistentEntityAccountMap } from '../../../../entity/state/persistent-account-map';
import { computeEntityAccountValueHash } from '../../../../entity/consensus/state-root';
import { initCrontab } from '../../../../entity/scheduler';
import { createEmptyEnv } from '../../../../runtime';
import type { ConsensusConfig, EntityFrame, EntityLeaderCertificate, EntityReplica, EntityState } from '../../../../entity/types';
import { createEntityFrameHashFromStateRoot } from '../../../../entity/consensus/frame';
import { computeAuthorityBoardHash, buildEntityBftVoteBody, hashEntityBftVoteBody, validateEntityBftMessageShape, validateEntityBftQCShape } from '../../../../entity/consensus/leader/bft-votes';
import { buildEntityHashesToSign } from '../../../../entity/consensus/input/hanko-witness';
import { registerSignerKey, signAccountFrame } from '../../../../account/crypto';
import { applyEntityInput } from '../../../../entity/consensus';
import { validateEntityLeaderCertificate, validateEntityLeaderVote, validateProposedEntityFrame } from '../../../../entity/consensus/frame/validation';
import { validateJPrefixAttestation } from '../../../../entity/consensus/j-prefix/prefix-validation';
import { handleJPrefixAttestations } from '../../../../entity/consensus/j-prefix/prefix-input';
import { hashJPrefixAttestation } from '../../../../jurisdiction/machine/history/j-prefix-consensus';
import { EMPTY_J_HISTORY_ROOT, canonicalJEventRangeHash } from '../../../../jurisdiction/machine/history-consensus';
import { deriveEntityEncryptionPublicKey } from '../../../../entity/auth/crypto';
import { generateLazyEntityId } from '../../../../entity/factory';
import { FailureDispositionError, StorageFailureError } from '../../../../protocol/errors/failure-taxonomy';
import { Wallet, getBytes } from 'ethers';

const makeSigner = () => {
  const wallet = Wallet.createRandom();
  return { wallet, id: wallet.address.toLowerCase() };
};

const makeBoardReplica = (
  entityId: string,
  signer: { wallet: Wallet; id: string },
  validators: readonly string[],
  threshold: bigint,
) => {
  const config: ConsensusConfig = {
    mode: 'proposer-based',
    threshold,
    validators: [...validators],
    shares: Object.fromEntries(validators.map(id => [id, 1n])),
  };
  const state: EntityState = createEntityFrameCandidateState({
    entityId,
    height: 0,
    timestamp: 1_000,
    nonces: new Map(),
    proposals: new Map(),
    config,
    reserves: new Map(),
    accounts: PersistentEntityAccountMap.empty(entityId, computeEntityAccountValueHash),
    deferredAccountProposals: new Map(),
    pendingSelfContinuations: new Map(),
    lastFinalizedJHeight: 0,
    profile: { name: 'Board Entity', isHub: false, avatar: '', bio: '', website: '' },
    entityEncryptionPublicKey: deriveEntityEncryptionPublicKey(signer.wallet.privateKey, entityId),
    paybook: { entries: new Map(), feesEarned: 0n },
    swapTradingPairs: [],
    crontabState: initCrontab(),
  });
  const env = createEmptyEnv('r5-board-relay-test');
  env.entityKeys = new Map([[`${entityId}:${signer.id}`, signer.wallet.privateKey]]);
  env.infrastructure = {
    ...env.infrastructure,
    entityEncryptionPrivateKeys: new Map([[entityId.toLowerCase(), signer.wallet.privateKey]]),
  } as typeof env.infrastructure;
  const replica: EntityReplica = {
    entityId,
    signerId: signer.id,
    state,
    mempool: [],
    isHub: false,
  } as EntityReplica;
  return { env, replica, config };
};

test('replayReceivedFrame rejects invalid shape, but halts on untyped local bugs during certified commit replay (Neon F9 / Opus P2-2)', async () => {
  const entityId = `0x${'11'.repeat(32)}`;
  const signer = makeSigner();
  const { env, replica } = makeBoardReplica(entityId, signer, [signer.id], 1n);
  const entityContext = await materializeEntityInfraContext(env, replica, [], { usePersistedReplayContext: true });

  // Invalid frame shape (wrong recipient) is still rejected before execution.
  const badShapeTxs = [{
    type: 'accountInput',
    data: { kind: 'ack_frame', fromEntityId: `0x${'22'.repeat(32)}`, toEntityId: `0x${'33'.repeat(32)}` },
  }];
  const badShapeFrame: EntityFrame = {
    height: 1,
    timestamp: 1_000,
    parentFrameHash: 'genesis',
    txs: badShapeTxs as never,
    events: [],
    stateRoot: `0x${'00'.repeat(32)}`,
    authorityRoot: `0x${'00'.repeat(32)}`,
    entityContext,
    hash: createEntityFrameHashFromStateRoot('genesis', 1, 1_000, badShapeTxs as never, [], entityId, `0x${'00'.repeat(32)}`, `0x${'00'.repeat(32)}`, entityContext),
    leader: { view: 0, activeValidatorId: signer.id },
    collectedSigs: new Map(),
    hashesToSign: [],
  } as EntityFrame;
  const shapeRes = await replayReceivedFrame(
    { env, workingReplica: replica, entityInput: { entityId, signerId: signer.id }, entityOutbox: [] } as never,
    badShapeFrame,
    'COMMIT',
  );
  if (!('result' in shapeRes)) throw new Error('TEST_MALFORMED_COMMIT_FRAME_ACCEPTED');
  expect(shapeRes.result.outcome).toEqual({ kind: 'rejected', code: 'COMMIT_FRAME_INPUT_REJECTED' });

  // Plain-throwing nested tx inside a shape-valid certified commit must propagate (fail-stop),
  // never silently reject so a 1-of-2 seat cannot fork the certified height.
  const nestedTxs = [{
    type: 'runtimeOutput',
    data: {
      protocol: 'unexpected-protocol' as never,
      sourceEntityId: entityId,
      sourceSignerId: signer.id,
      targetEntityId: entityId,
      entityTxs: [{ type: 'r2c', data: null as never }],
    },
  }];
  const nestedFrame: EntityFrame = {
    ...badShapeFrame,
    txs: nestedTxs as never,
    hash: createEntityFrameHashFromStateRoot('genesis', 1, 1_000, nestedTxs as never, [], entityId, `0x${'00'.repeat(32)}`, `0x${'00'.repeat(32)}`, entityContext),
  } as EntityFrame;
  await expect(replayReceivedFrame(
    { env, workingReplica: replica, entityInput: { entityId, signerId: signer.id }, entityOutbox: [] } as never,
    nestedFrame,
    'COMMIT',
  )).rejects.toThrow('RUNTIME_OUTPUT_PROTOCOL_INVALID');
});

test('selectPreparedFrameFromCertificate rejects bad participants/context before lock, and relay preserves lockedQC/lockedFrame/pendingLeaderCertificate (Neon P0 / Opus P1-1)', async () => {
  const v1 = makeSigner();
  const v2 = makeSigner();
  const v3 = makeSigner();
  const validators = [v1.id, v2.id, v3.id];
  const entityId = generateLazyEntityId(validators, 2n).toLowerCase();
  const { env, replica, config } = makeBoardReplica(entityId, v2, validators, 2n);
  const entityContext = await materializeEntityInfraContext(env, replica, [], { usePersistedReplayContext: true });
  const boardHash = computeAuthorityBoardHash(env, config);

  const makeFrame = (txs: unknown[], ctx = entityContext): EntityFrame => {
    const hash = createEntityFrameHashFromStateRoot('genesis', 1, 1_000, txs as never, [], entityId, `0x${'00'.repeat(32)}`, `0x${'00'.repeat(32)}`, ctx);
    return {
      height: 1,
      timestamp: 1_000,
      parentFrameHash: 'genesis',
      txs: txs as never,
      events: [],
      stateRoot: `0x${'00'.repeat(32)}`,
      authorityRoot: `0x${'00'.repeat(32)}`,
      entityContext: ctx,
      hash,
      leader: { view: 0, proposerSignerId: v1.id },
      collectedSigs: new Map(),
      hashesToSign: [],
    } as EntityFrame;
  };

  // 1. selectPreparedFrameFromCertificate rejects wrong recipient, self-sender, and mismatched entityContext with typed reject disposition.
  const wrongRecipient = makeFrame([{ type: 'accountInput', data: { kind: 'ack_frame', fromEntityId: `0x${'22'.repeat(32)}`, toEntityId: `0x${'33'.repeat(32)}` } }]);
  const selfSender = makeFrame([{ type: 'accountInput', data: { kind: 'ack_frame', fromEntityId: entityId, toEntityId: entityId } }]);
  const wrongCtx = makeFrame([], { ...entityContext, height: 99 });
  for (const frame of [wrongRecipient, selfSender, wrongCtx]) {
    const body = buildEntityBftVoteBody('prepare', entityId, boardHash, 'genesis', 1, 0, frame.hash);
    const sig1 = await v1.wallet.signMessage(hashEntityBftVoteBody(body));
    const sig2 = await v2.wallet.signMessage(hashEntityBftVoteBody(body));
    const qc = {
      entityId, parentFrameHash: 'genesis', height: 1, view: 0, frameHash: frame.hash,
      phase: 'prepare' as const, boardHash, votes: new Map([[v1.id, sig1], [v2.id, sig2]]),
    };
    const cert = {
      targetHeight: 1,
      toView: 1,
      preparedFrameHash: frame.hash,
      votes: new Map([[v1.id, sig1], [v2.id, sig2]]),
      preparedVotes: new Map([
        [v1.id, { highQC: qc, preparedFrame: frame, voterId: v1.id, toView: 1, targetHeight: 1, signature: sig1 }],
        [v2.id, { highQC: qc, preparedFrame: frame, voterId: v2.id, toView: 1, targetHeight: 1, signature: sig2 }],
      ]),
    } as unknown as EntityLeaderCertificate;
    let caught: unknown;
    try {
      selectPreparedFrameFromCertificate(env, replica.state, cert);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(FailureDispositionError);
    expect((caught as FailureDispositionError).disposition).toBe('reject');
    expect((caught as FailureDispositionError).code).toMatch(/^ENTITY_PREPARED_/);
  }

  // 2. Deterministic relay rejection preserves pendingLeaderCertificate, lockedFrame, and lockedQC.
  const voteBody = buildEntityBftVoteBody('prepare', entityId, boardHash, 'genesis', 1, 0, wrongRecipient.hash);
  const sig = await v1.wallet.signMessage(hashEntityBftVoteBody(voteBody));
  const highQC = { entityId, parentFrameHash: 'genesis', height: 1, view: 0, frameHash: wrongRecipient.hash, phase: 'prepare' as const, boardHash, votes: new Map([[v1.id, sig]]) };
  const cert: EntityLeaderCertificate = {
    entityId,
    targetHeight: 1,
    previousFrameHash: 'genesis',
    fromView: 0,
    toView: 1,
    previousLeaderId: v1.id,
    nextLeaderId: v2.id,
    preparedFrameHash: wrongRecipient.hash,
    highQC,
    votes: new Map(),
  } as unknown as EntityLeaderCertificate;
  replica.lockedFrame = wrongRecipient;
  replica.lockedQC = highQC;
  replica.pendingLeaderCertificate = cert;

  await expect(relayPreparedFrameIfReady(
    { env, workingReplica: replica, entityInput: { entityId, signerId: v2.id }, entityOutbox: [] } as never,
    true,
    false,
  )).resolves.toBeUndefined();
  expect(replica.pendingLeaderCertificate).toBe(cert);
  expect(replica.lockedFrame).toBe(wrongRecipient);
  expect(replica.lockedQC).toBe(highQC);
  expect(replica.proposal).toBeUndefined();

  // 3. Post-restart missing lockedFrame does not throw or clear certificate/lockedQC.
  delete replica.lockedFrame;
  await expect(relayPreparedFrameIfReady(
    { env, workingReplica: replica, entityInput: { entityId, signerId: v2.id }, entityOutbox: [] } as never,
    true,
    false,
  )).resolves.toBeUndefined();
  expect(replica.pendingLeaderCertificate).toBe(cert);
  expect(replica.lockedQC).toBe(highQC);

  // 4. Local untyped Error (missing entity encryption private key) during relay rethrows without mutating locks.
  const cleanFrame = makeFrame([]);
  const cleanCert: EntityLeaderCertificate = {
    ...cert,
    preparedFrameHash: cleanFrame.hash,
    highQC: { ...highQC, frameHash: cleanFrame.hash },
  };
  replica.lockedFrame = cleanFrame;
  replica.lockedQC = cleanCert.highQC;
  replica.pendingLeaderCertificate = cleanCert;
  (env.infrastructure as { entityEncryptionPrivateKeys?: Map<string, string> }).entityEncryptionPrivateKeys = new Map();
  await expect(relayPreparedFrameIfReady(
    { env, workingReplica: replica, entityInput: { entityId, signerId: v2.id }, entityOutbox: [] } as never,
    true,
    false,
  )).rejects.toThrow('ENTITY_ENCRYPTION_PRIVATE_KEY_UNAVAILABLE');
  expect(replica.pendingLeaderCertificate).toBe(cleanCert);
  expect(replica.lockedFrame).toBe(cleanFrame);
  expect(replica.lockedQC).toBe(cleanCert.highQC);

  // 5. StorageFailureError inside selectPreparedFrameFromCertificate propagates instead of returning null.
  const storageErr = new StorageFailureError('STORAGE_CORRUPT', 'boom');
  const poisonCert = {
    ...cleanCert,
    preparedVotes: {
      [Symbol.iterator]: () => { throw storageErr; },
    },
  } as unknown as EntityLeaderCertificate;
  delete replica.lockedFrame;
  replica.pendingLeaderCertificate = poisonCert;
  await expect(relayPreparedFrameIfReady(
    { env, workingReplica: replica, entityInput: { entityId, signerId: v2.id }, entityOutbox: [] } as never,
    true,
    false,
  )).rejects.toBe(storageErr);

  // 6. R4 (Astra P1-1): verifyEntityRelayCertificate propagates StorageFailureError from preliminary vote collection.
  const relayFrame: EntityFrame = {
    ...cleanFrame,
    leader: { proposerSignerId: v2.id, view: 1, relayCertificate: poisonCert },
  } as EntityFrame;
  expect(() => verifyEntityRelayCertificate(env, replica.state, relayFrame)).toThrow(storageErr);

  // 6b. R7 (Astra P2-1 / Opus P3-1): selectPreparedFrameFromCertificate -> validatePreparedFrameEvidence
  // propagates StorageFailureError AFTER buildEntityLeaderCertificate has already returned.
  registerSignerKey(env, v1.id, getBytes(v1.wallet.privateKey));
  registerSignerKey(env, v2.id, getBytes(v2.wallet.privateKey));
  registerSignerKey(env, v3.id, getBytes(v3.wallet.privateKey));
  delete replica.pendingLeaderCertificate;
  const timeoutBase = {
    entityId,
    targetHeight: 1,
    previousFrameHash: 'genesis',
    fromView: 0,
    toView: 1,
    previousLeaderId: v1.id,
    nextLeaderId: v2.id,
    voterId: v1.id,
    signature: '',
    preparedFrame: cleanFrame,
    highQC: cleanCert.highQC,
  };
  const timeoutSig = await signAccountFrame(env, v1.id, hashEntityLeaderVoteBody(timeoutBase as never));
  const signedTimeoutVote = { ...timeoutBase, signature: timeoutSig };
  const builtTimeoutCert = buildEntityLeaderCertificate(timeoutBase, new Map([[v1.id, signedTimeoutVote]]));
  let entityContextReads = 0;
  const builtPrepared = builtTimeoutCert.preparedVotes!.get(v1.id)!.preparedFrame!;
  const poisonPreparedFrame = { ...builtPrepared } as EntityFrame;
  Object.defineProperty(poisonPreparedFrame, 'entityContext', {
    enumerable: true,
    get() {
      entityContextReads += 1;
      throw storageErr;
    },
  });
  const poisonTimeoutCert: EntityLeaderCertificate = {
    ...builtTimeoutCert,
    preparedVotes: new Map([[v1.id, { ...builtTimeoutCert.preparedVotes!.get(v1.id)!, preparedFrame: poisonPreparedFrame }]]),
  };
  expect(() => selectPreparedFrameFromCertificate(env, replica.state, poisonTimeoutCert)).toThrow(storageErr);
  expect(entityContextReads).toBe(1);

  // 6c. Opus R7 P3-2: handleLeaderTimeoutVote itself rethrows a StorageFailureError raised while it judges the
  // evidence (never swallows it as LEADER_TIMEOUT_EVIDENCE_INVALID). Hashing the vote reads the prepared frame
  // first; the failure starts only after those reads, so it cannot come from the signature check.
  let preparedReads = 0;
  let failAfter = Number.POSITIVE_INFINITY;
  const lateFrame = { ...signedTimeoutVote.preparedFrame } as EntityFrame;
  const { entityContext: lateContext } = lateFrame;
  Object.defineProperty(lateFrame, 'entityContext', {
    enumerable: true,
    get() {
      preparedReads += 1;
      if (preparedReads > failAfter) throw storageErr;
      return lateContext;
    },
  });
  const lateVote = { ...signedTimeoutVote, preparedFrame: lateFrame };
  hashEntityLeaderVoteBody(lateVote);
  failAfter = preparedReads;
  expect(failAfter).toBeGreaterThan(0);
  preparedReads = 0;
  await expect(handleLeaderTimeoutVote({
    env,
    workingReplica: replica,
    entityInput: { entityId, signerId: v2.id, leaderTimeoutVote: lateVote },
    entityOutbox: [],
  } as never)).rejects.toBe(storageErr);
  expect(preparedReads).toBe(failAfter + 1);

  // 7. R4 (Opus P3-3 / Astra P3-1): resolvePreparedFrameForRelay returns null (no proposal, pre-existing
  // lockedFrame untouched) when lockedQC conflicts — using valid raw-digest signatures!
  env.entityKeys?.set(`${entityId}:${v1.id}`, v1.wallet.privateKey);
  const conflictCtx = { ...entityContext, timestamp: 1_001 };
  const conflictHash = createEntityFrameHashFromStateRoot('genesis', 1, 1_001, [], [], entityId, `0x${'00'.repeat(32)}`, `0x${'00'.repeat(32)}`, conflictCtx);
  const conflictFrame: EntityFrame = {
    height: 1, timestamp: 1_001, parentFrameHash: 'genesis', txs: [], events: [],
    stateRoot: `0x${'00'.repeat(32)}`, authorityRoot: `0x${'00'.repeat(32)}`,
    entityContext: conflictCtx, hash: conflictHash,
    leader: { view: 0, proposerSignerId: v1.id }, collectedSigs: new Map(), hashesToSign: [],
  } as EntityFrame;
  const cBody = buildEntityBftVoteBody('prepare', entityId, boardHash, 'genesis', 1, 0, conflictFrame.hash);
  const cDigest = hashEntityBftVoteBody(cBody);
  const cSig1 = await signAccountFrame(env, v1.id, cDigest);
  const cSig2 = await signAccountFrame(env, v2.id, cDigest);
  const conflictQC = {
    entityId, parentFrameHash: 'genesis', height: 1, view: 0, frameHash: conflictFrame.hash,
    phase: 'prepare' as const, boardHash, votes: new Map([[v1.id, cSig1], [v2.id, cSig2]]),
  };
  const baseVote1 = {
    entityId, targetHeight: 1, previousFrameHash: 'genesis', fromView: 0, toView: 1,
    previousLeaderId: v1.id, nextLeaderId: v2.id, voterId: v1.id, signature: '',
    preparedFrame: conflictFrame, highQC: conflictQC,
  };
  const baseVote2 = { ...baseVote1, voterId: v2.id };
  const tvSig1 = await signAccountFrame(env, v1.id, hashEntityLeaderVoteBody(baseVote1 as never));
  const tvSig2 = await signAccountFrame(env, v2.id, hashEntityLeaderVoteBody(baseVote2 as never));
  const conflictCert: EntityLeaderCertificate = {
    ...cert,
    preparedFrameHash: conflictFrame.hash,
    highQC: conflictQC,
    votes: new Map([[v1.id, tvSig1], [v2.id, tvSig2]]),
    preparedVotes: new Map([
      [v1.id, { ...baseVote1, signature: tvSig1 }],
      [v2.id, { ...baseVote2, signature: tvSig2 }],
    ]),
  } as unknown as EntityLeaderCertificate;
  expect(selectPreparedFrameFromCertificate(env, replica.state, conflictCert)?.frame.hash).toBe(conflictFrame.hash);
  const existingLocked = makeFrame([]);
  replica.lockedFrame = existingLocked;
  replica.lockedQC = cleanCert.highQC;
  replica.pendingLeaderCertificate = conflictCert;
  (env.infrastructure as { entityEncryptionPrivateKeys?: Map<string, string> }).entityEncryptionPrivateKeys = new Map([
    [entityId, v2.wallet.privateKey],
  ]);
  await expect(relayPreparedFrameIfReady(
    { env, workingReplica: replica, entityInput: { entityId, signerId: v2.id }, entityOutbox: [] } as never,
    true,
    false,
  )).resolves.toBeUndefined();
  expect(replica.lockedFrame).toBe(existingLocked);
  expect(replica.proposal).toBeUndefined();
  // Also cover the early-return branch (lockedFrame.hash === certificate.preparedFrameHash while lockedQC conflicts).
  replica.lockedFrame = conflictFrame;
  await expect(relayPreparedFrameIfReady(
    { env, workingReplica: replica, entityInput: { entityId, signerId: v2.id }, entityOutbox: [] } as never,
    true,
    false,
  )).resolves.toBeUndefined();
  expect(replica.lockedFrame).toBe(conflictFrame);
  expect(replica.proposal).toBeUndefined();
});

test('R5 Opus P1-1: single board member leaderTimeoutVote with uppercase preparedFrame digests is rejected cleanly (never halts Runtime)', async () => {
  const v1 = makeSigner();
  const v2 = makeSigner();
  const v3 = makeSigner();
  const entityId = generateLazyEntityId([v1.id, v2.id, v3.id], 2n).toLowerCase();
  const { env, replica, config } = makeBoardReplica(entityId, v2, [v1.id, v2.id, v3.id], 2n);
  registerSignerKey(env, v3.id, getBytes(v3.wallet.privateKey));
  const boardHash = computeAuthorityBoardHash(env, config);
  const v1Replica = { ...replica, signerId: v1.id } as EntityReplica;
  const entityContext = await materializeEntityInfraContext(env, v1Replica, [], { usePersistedReplayContext: true });
  const zeroRoot = `0x${'00'.repeat(32)}`;
  const validHash = createEntityFrameHashFromStateRoot('genesis', 1, 1_000, [], [], entityId, zeroRoot, zeroRoot, entityContext);
  const forgedUpperRoot = `0x${'AB'.repeat(32)}`;
  const badPreparedFrame: EntityFrame = {
    height: 1,
    timestamp: 1_000,
    parentFrameHash: 'genesis',
    txs: [],
    events: [],
    stateRoot: forgedUpperRoot,
    authorityRoot: forgedUpperRoot,
    entityContext,
    hash: validHash.toUpperCase().replace(/^0X/, '0x'),
    leader: { proposerSignerId: v1.id, view: 0 },
    collectedSigs: new Map(),
    hashesToSign: buildEntityHashesToSign(entityId, 1, validHash),
  } as EntityFrame;
  const forgedQC = {
    entityId,
    parentFrameHash: 'genesis',
    height: 1,
    view: 0,
    frameHash: badPreparedFrame.hash,
    phase: 'prepare' as const,
    boardHash,
    votes: new Map([[v3.id, '0x' + '11'.repeat(65)]]),
  };
  const voteBase = {
    entityId,
    targetHeight: 1,
    previousFrameHash: 'genesis',
    fromView: 0,
    toView: 1,
    previousLeaderId: v1.id,
    nextLeaderId: v2.id,
    voterId: v3.id,
    signature: '',
    preparedFrame: badPreparedFrame,
    highQC: forgedQC,
  };
  const signature = await signAccountFrame(env, v3.id, hashEntityLeaderVoteBody(voteBase as never));
  const res = await applyEntityInput(env, replica, {
    entityId,
    signerId: v2.id,
    leaderTimeoutVote: { ...voteBase, signature },
  });
  expect(res.outcome).toEqual({ kind: 'rejected', code: 'LEADER_TIMEOUT_EVIDENCE_INVALID' });
  expect(replica.leaderVotes?.has(v3.id) ?? false).toBe(false);
});

test('R6 Neon P0-1 & P1-1: explicit undefined inside leader certificates/votes never throws XLN_BINARY_CODEC_UNSUPPORTED', async () => {
  const v1 = makeSigner();
  const v2 = makeSigner();
  const v3 = makeSigner();
  const entityId = generateLazyEntityId([v1.id, v2.id, v3.id], 2n).toLowerCase();
  const { env, replica, config } = makeBoardReplica(entityId, v2, [v1.id, v2.id, v3.id], 2n);
  registerSignerKey(env, v1.id, getBytes(v1.wallet.privateKey));
  const boardHash = computeAuthorityBoardHash(env, config);
  const v1Replica = { ...replica, signerId: v1.id } as EntityReplica;
  const entityContext = await materializeEntityInfraContext(env, v1Replica, [], { usePersistedReplayContext: true });
  const zeroRoot = `0x${'00'.repeat(32)}`;
  const validHash = createEntityFrameHashFromStateRoot('genesis', 1, 1_000, [], [], entityId, zeroRoot, zeroRoot, entityContext);
  const dummySig = `0x${'11'.repeat(65)}`;
  const poisonedPreparedFrame: EntityFrame = {
    height: 1,
    timestamp: 1_000,
    parentFrameHash: 'genesis',
    txs: [],
    events: [],
    stateRoot: zeroRoot,
    authorityRoot: zeroRoot,
    entityContext,
    hash: validHash,
    leader: { proposerSignerId: v1.id, view: 0 },
    collectedSigs: new Map(),
    hashesToSign: [{ hash: validHash, type: 'entity_frame', context: 'x', poison: undefined } as never],
  } as EntityFrame;
  const qc = {
    entityId, parentFrameHash: 'genesis', height: 1, view: 0, frameHash: validHash,
    phase: 'prepare' as const, boardHash, votes: new Map([[v1.id, dummySig]]),
  };
  const poisonedVote = {
    entityId, targetHeight: 1, previousFrameHash: 'genesis', fromView: 0, toView: 1,
    previousLeaderId: v1.id, nextLeaderId: v2.id, voterId: v1.id, signature: dummySig,
    preparedFrame: poisonedPreparedFrame, highQC: qc,
  };
  const poisonedCert = {
    entityId, targetHeight: 1, previousFrameHash: 'genesis', fromView: 0, toView: 1,
    previousLeaderId: v1.id, nextLeaderId: v2.id,
    preparedFrameHash: undefined,
    votes: new Map([[v1.id, dummySig]]),
    preparedVotes: new Map([[v1.id, poisonedVote]]),
  };
  // 1. Independent wire-validation fixtures so no earlier throw masks a later assertion.
  const validPreparedFrame: EntityFrame = {
    ...poisonedPreparedFrame,
    hashesToSign: buildEntityHashesToSign(entityId, 1, validHash),
  };
  const cleanVote = {
    entityId, targetHeight: 1, previousFrameHash: 'genesis', fromView: 0, toView: 1,
    previousLeaderId: v1.id, nextLeaderId: v2.id, voterId: v1.id, signature: dummySig,
    preparedFrame: validPreparedFrame, highQC: qc,
  };
  const cleanCert = {
    entityId, targetHeight: 1, previousFrameHash: 'genesis', fromView: 0, toView: 1,
    previousLeaderId: v1.id, nextLeaderId: v2.id,
    preparedFrameHash: validHash,
    votes: new Map([[v1.id, dummySig]]),
    preparedVotes: new Map([[v1.id, cleanVote]]),
  };
  expect(() => validateEntityLeaderCertificate({ ...cleanCert, preparedFrameHash: undefined }, 'cert')).toThrow('undefined');
  expect(() => validateEntityLeaderCertificate({
    ...cleanCert,
    preparedVotes: new Map([[v1.id, { ...cleanVote, preparedFrame: poisonedPreparedFrame }]]),
  }, 'cert')).toThrow('unexpected key');
  expect(() => validateEntityLeaderCertificate({
    ...cleanCert,
    preparedVotes: new Map([[v1.id, {
      ...cleanVote,
      preparedFrame: {
        ...validPreparedFrame,
        hashesToSign: [{ hash: validHash, type: 'entity_frame', context: undefined } as never],
      },
    }]]),
  }, 'cert')).toThrow('undefined');
  expect(() => validateProposedEntityFrame({ ...validPreparedFrame, commitQC: undefined }, 'frame')).toThrow('undefined');
  expect(() => validateEntityBftMessageShape({
    kind: 'synced',
    signerId: v1.id,
    height: 1,
    askedAt: 1,
    watchedTo: 1,
    sameFrame: undefined,
  }, 'msg')).toThrow('undefined');
  expect(() => validateEntityLeaderCertificate({
    ...cleanCert,
    highQC: { ...qc, poison: undefined },
  }, 'cert')).toThrow('unexpected key');
  expect(() => validateEntityBftQCShape({ ...qc, poison: undefined }, 'qc')).toThrow('unexpected key');
  expect(() => validateEntityBftQCShape({ ...qc, extra: 1 }, 'qc')).toThrow('unexpected key');
  expect(() => validateEntityBftMessageShape({ kind: 'qc', qc: { ...qc, poison: undefined } }, 'msg')).toThrow('unexpected key');
  expect(() => validateEntityBftMessageShape({ kind: 'qc', qc, extra: 1 }, 'msg')).toThrow('msg_FIELDS');

  // 2. Direct verifyEntityLeaderCertificate never throws XLN_BINARY_CODEC_UNSUPPORTED even if bypassed.
  const v2Frame = {
    ...validPreparedFrame,
    leader: { proposerSignerId: v2.id, view: 1, certificate: poisonedCert },
  } as unknown as EntityFrame;
  expect(() => verifyEntityLeaderCertificate(env, replica.state, v2Frame)).not.toThrow();
  expect(verifyEntityLeaderCertificate(env, replica.state, v2Frame)).toBe(false);

  // 2b. Opus R6 P1-1: precheck returns false (never throws XLN_BINARY_CODEC_UNSUPPORTED) when
  // a multi-signer validator holding proposal H receives H with arbitrary collectedSigs and highQC.poison=undefined.
  const localProposal = {
    ...validPreparedFrame,
    leader: { proposerSignerId: v2.id, view: 1 },
  } as EntityFrame;
  const precheckReplica = { ...replica, proposal: localProposal, lockedFrame: localProposal };
  env.state.eReplicas.set(`${entityId}:${v2.id}`, precheckReplica);
  const poisonedPrecheckFrame = {
    ...localProposal,
    collectedSigs: new Map([[v1.id, [dummySig]]]),
    leader: {
      proposerSignerId: v2.id,
      view: 1,
      certificate: { ...cleanCert, highQC: { ...qc, poison: undefined } },
    },
  } as unknown as EntityFrame;
  expect(() => hasVerifiedEntityCommitPrecertificate(env, {
    entityId,
    signerId: v2.id,
    proposedFrame: poisonedPrecheckFrame,
  })).not.toThrow();
  expect(hasVerifiedEntityCommitPrecertificate(env, {
    entityId,
    signerId: v2.id,
    proposedFrame: poisonedPrecheckFrame,
  })).toBe(false);

  // 3. P1-1: duplicate valid signed leaderTimeoutVote with preparedFrame: undefined uses firstRes.workingReplica.
  const voteBase = {
    entityId, targetHeight: 1, previousFrameHash: 'genesis', fromView: 0, toView: 1,
    previousLeaderId: v1.id, nextLeaderId: v2.id, voterId: v1.id, signature: '',
  };
  const sig1 = await signAccountFrame(env, v1.id, hashEntityLeaderVoteBody(voteBase as never));
  const vote1 = { ...voteBase, signature: sig1 };
  const firstRes = await applyEntityInput(env, replica, { entityId, signerId: v2.id, leaderTimeoutVote: vote1 });
  expect(firstRes.outcome.kind).not.toBe('rejected');
  expect(firstRes.workingReplica.leaderVotes?.has(v1.id)).toBe(true);
  const dupWithUndefined = { ...vote1, preparedFrame: undefined };
  expect(() => validateEntityLeaderVote(dupWithUndefined, 'vote')).toThrow('undefined');
  const directDupRes = await handleLeaderTimeoutVote({
    env,
    workingReplica: firstRes.workingReplica,
    entityInput: { entityId, signerId: v2.id, leaderTimeoutVote: dupWithUndefined },
    entityOutbox: [],
  } as never);
  expect(directDupRes === null || directDupRes.outcome?.kind === 'rejected').toBe(true);
});

test('R8 Neon P1-1: explicit undefined and unexpected keys in jPrefixAttestations are rejected and never halt Runtime', async () => {
  const v1 = makeSigner();
  const v2 = makeSigner();
  const entityId = generateLazyEntityId([v1.id, v2.id], 2n).toLowerCase();
  const { env, replica } = makeBoardReplica(entityId, v1, [v1.id, v2.id], 2n);
  registerSignerKey(env, v1.id, getBytes(v1.wallet.privateKey));
  const zeroRoot = `0x${'00'.repeat(32)}`;
  const jurisdictionRef = 'unconfigured';
  const unsignedAtt = {
    version: 1 as const,
    entityId,
    targetEntityHeight: 1,
    parentFrameHash: 'genesis',
    jurisdictionRef,
    baseHeight: 1,
    scannedThroughHeight: 1,
    tipBlockHash: zeroRoot,
    eventHistoryRoot: EMPTY_J_HISTORY_ROOT,
    rangeHash: canonicalJEventRangeHash(jurisdictionRef, []),
    blocks: [],
    validatorId: v1.id,
  };
  const signature = await signAccountFrame(env, v1.id, hashJPrefixAttestation(unsignedAtt));
  const validAtt = { ...unsignedAtt, signature };

  expect(() => validateJPrefixAttestation({ ...validAtt, firstHash: undefined }, 'att')).toThrow('undefined');
  expect(() => validateJPrefixAttestation({
    ...validAtt,
    blocks: [{ blockNumber: 1, blockHash: zeroRoot, eventsHash: zeroRoot, events: [], extra: 1 }],
  }, 'att')).toThrow('unexpected key');
  expect(() => validateJPrefixAttestation({
    ...validAtt,
    blocks: [{ blockNumber: 1, blockHash: zeroRoot, eventsHash: zeroRoot, events: [], disputeFinalizationEvidence: undefined }],
  }, 'att')).toThrow('undefined');

  const priorReplica: EntityReplica = {
    ...replica,
    state: {
      ...replica.state,
      lastFinalizedJHeight: 1,
      jHistoryFinality: {
        jurisdictionRef,
        finalizedThroughHeight: 1,
        tipBlockHash: zeroRoot,
        eventHistoryRoot: EMPTY_J_HISTORY_ROOT,
      },
    },
    jPrefixRound: {
      targetEntityHeight: 1,
      parentFrameHash: 'genesis',
      jurisdictionRef,
      baseHeight: 1,
      attestations: new Map([[v1.id, validAtt]]),
    },
  };
  const outbox: unknown[] = [];
  const res = handleJPrefixAttestations({
    env,
    workingReplica: priorReplica,
    entityInput: {
      entityId,
      signerId: v1.id,
      jPrefixAttestations: new Map([[v1.id, { ...validAtt, firstHash: undefined } as never]]),
      entityTxs: [{ type: 'chat', data: { from: v1.id, message: 'companion' } }],
    },
    entityOutbox: outbox,
  } as never);
  expect(res).toBeNull();
  expect(outbox).toHaveLength(0);
});
