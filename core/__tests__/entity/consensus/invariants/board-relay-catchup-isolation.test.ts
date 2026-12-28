import { expect, test } from 'bun:test';
import { replayCommitFrame } from '../../../../entity/consensus/commit/catch-up';
import { selectPreparedFrameFromCertificate } from '../../../../entity/consensus/leader/certificates';
import { relayPreparedFrameIfReady } from '../../../../entity/consensus/proposal/start';
import { materializeEntityInfraContext } from '../../../../entity/consensus/proposal/infra-context';
import { createEntityFrameCandidateState } from '../../../../entity/state-clone';
import { PersistentEntityAccountMap } from '../../../../entity/state/persistent-account-map';
import { computeEntityAccountValueHash } from '../../../../entity/consensus/state-root';
import { initCrontab } from '../../../../entity/scheduler';
import { createEmptyEnv } from '../../../../runtime';
import type { ConsensusConfig, EntityFrame, EntityLeaderCertificate, EntityReplica, EntityState } from '../../../../entity/types';
import { createEntityFrameHashFromStateRoot } from '../../../../entity/consensus/frame';
import { computeAuthorityBoardHash, buildEntityBftVoteBody, hashEntityBftVoteBody } from '../../../../entity/consensus/leader/bft-votes';
import { deriveEntityEncryptionPublicKey } from '../../../../entity/auth/crypto';
import { Wallet } from 'ethers';

const makeSigner = () => {
  const wallet = Wallet.createRandom();
  return { wallet, id: wallet.address.toLowerCase() };
};

const makeBoardReplica = (entityId: string, signerId: string, privateKey: string) => {
  const config: ConsensusConfig = {
    mode: 'proposer-based',
    threshold: 1n,
    validators: [signerId],
    shares: { [signerId]: 1n },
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
    lastFinalizedJHeight: 0,
    profile: { name: 'Board Entity', isHub: false, avatar: '', bio: '', website: '' },
    entityEncryptionPublicKey: deriveEntityEncryptionPublicKey(privateKey, entityId),
    paybook: { entries: new Map(), feesEarned: 0n },
    swapTradingPairs: [],
    crontabState: initCrontab(),
  });
  const env = createEmptyEnv();
  env.entityKeys = new Map([[`${entityId}:${signerId}`, privateKey]]);
  env.infrastructure = {
    ...env.infrastructure,
    entityEncryptionPrivateKeys: new Map([[entityId.toLowerCase(), privateKey]]),
  } as typeof env.infrastructure;
  const replica: EntityReplica = {
    entityId,
    signerId,
    state,
    mempool: [],
    isHub: false,
  } as EntityReplica;
  return { env, replica, config };
};

test('replayCommitFrame uses reject policy and rejects creditRequest to missing Account instead of halting (Neon F9)', async () => {
  const entityId = `0x${'11'.repeat(32)}`;
  const signer = makeSigner();
  const { env, replica } = makeBoardReplica(entityId, signer.id, signer.wallet.privateKey);
  const entityContext = await materializeEntityInfraContext(env, replica, [], { usePersistedReplayContext: true });
  const txs = [{
    type: 'credit_request' as const,
    data: { requestId: 'req-1', requesterEntityId: `0x${'22'.repeat(32)}`, tokenId: 1, amount: 10n },
  }];
  const frame: EntityFrame = {
    height: 1,
    timestamp: 1_000,
    parentFrameHash: 'genesis',
    txs: txs as never,
    events: [],
    stateRoot: `0x${'00'.repeat(32)}`,
    authorityRoot: `0x${'00'.repeat(32)}`,
    entityContext,
    hash: createEntityFrameHashFromStateRoot('genesis', 1, 1_000, txs as never, [], entityId, `0x${'00'.repeat(32)}`, `0x${'00'.repeat(32)}`, entityContext),
    leader: { view: 0, activeValidatorId: signer.id },
    collectedSigs: new Map(),
    hashesToSign: [],
  } as EntityFrame;

  const res = await replayCommitFrame(
    { env, workingReplica: replica, entityInput: { entityId, signerId: signer.id }, entityOutbox: [] } as never,
    frame,
    { skipJRangeCheck: true },
  );
  expect(res.kind).toBe('result');
  if (res.kind === 'result') {
    expect(res.result.outcome).toEqual({ kind: 'rejected', code: 'COMMIT_FRAME_INPUT_REJECTED' });
  }

  // Also verify a plain-throwing nested tx inside runtimeOutput is rejected cleanly (never halting Runtime).
  replica.state.pendingSelfContinuations = [];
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
    ...frame,
    txs: nestedTxs as never,
    hash: createEntityFrameHashFromStateRoot('genesis', 1, 1_000, nestedTxs as never, [], entityId, `0x${'00'.repeat(32)}`, `0x${'00'.repeat(32)}`, entityContext),
  } as EntityFrame;
  const nestedRes = await replayCommitFrame(
    { env, workingReplica: replica, entityInput: { entityId, signerId: signer.id }, entityOutbox: [] } as never,
    nestedFrame,
    { skipJRangeCheck: true },
  );
  expect(nestedRes.kind).toBe('result');
  if (nestedRes.kind === 'result') {
    expect(nestedRes.result.outcome).toEqual({ kind: 'rejected', code: 'COMMIT_FRAME_INPUT_REJECTED' });
  }
});

test('relayPreparedFrameIfReady clears invalid locked preparedFrame without halting or boot-looping (Neon F6)', async () => {
  const entityId = `0x${'11'.repeat(32)}`;
  const signer = makeSigner();
  const { env, replica, config } = makeBoardReplica(entityId, signer.id, signer.wallet.privateKey);
  const entityContext = await materializeEntityInfraContext(env, replica, [], { usePersistedReplayContext: true });
  const badTxs = [{
    type: 'accountInput',
    data: { kind: 'ack_frame', fromEntityId: `0x${'22'.repeat(32)}`, toEntityId: `0x${'33'.repeat(32)}` },
  }];
  const hash = createEntityFrameHashFromStateRoot('genesis', 1, 1_000, badTxs as never, [], entityId, `0x${'00'.repeat(32)}`, `0x${'00'.repeat(32)}`, entityContext);
  const badFrame: EntityFrame = {
    height: 1,
    timestamp: 1_000,
    parentFrameHash: 'genesis',
    txs: badTxs as never,
    events: [],
    stateRoot: `0x${'00'.repeat(32)}`,
    authorityRoot: `0x${'00'.repeat(32)}`,
    entityContext,
    hash,
    leader: { view: 0, activeValidatorId: signer.id },
    collectedSigs: new Map(),
    hashesToSign: [],
  } as EntityFrame;

  const boardHash = computeAuthorityBoardHash(env, config);
  const voteBody = buildEntityBftVoteBody('prepare', entityId, boardHash, 'genesis', 1, 0, hash);
  const sig = await signer.wallet.signMessage(hashEntityBftVoteBody(voteBody));
  const highQC = { entityId, parentFrameHash: 'genesis', height: 1, view: 0, frameHash: hash, phase: 'prepare' as const, boardHash, signatures: new Map([[signer.id, sig]]) };
  const cert: EntityLeaderCertificate = {
    targetHeight: 1,
    toView: 1,
    preparedFrameHash: hash,
    highQC,
    votes: new Map(),
  } as unknown as EntityLeaderCertificate;
  replica.lockedFrame = badFrame;
  replica.pendingLeaderCertificate = cert;

  // Must not throw, and must clear pendingLeaderCertificate + lockedFrame so subsequent ticks never boot-loop.
  await expect(relayPreparedFrameIfReady(
    { env, workingReplica: replica, entityInput: { entityId, signerId: signer.id }, entityOutbox: [] } as never,
    true,
    false,
  )).resolves.toBeUndefined();
  expect(replica.pendingLeaderCertificate).toBeUndefined();
  expect(replica.lockedFrame).toBeUndefined();

  // selectPreparedFrameFromCertificate rejects bad accountInput recipient mismatch directly.
  const badCert = {
    targetHeight: 1,
    toView: 1,
    preparedFrameHash: hash,
    votes: new Map([[signer.id, sig]]),
    preparedVotes: new Map([[signer.id, { highQC, preparedFrame: badFrame, voterId: signer.id, toView: 1, targetHeight: 1, signature: sig }]]),
  } as unknown as EntityLeaderCertificate;
  expect(() => selectPreparedFrameFromCertificate(env, replica.state, badCert)).toThrow('ENTITY_PREPARED_');
});
