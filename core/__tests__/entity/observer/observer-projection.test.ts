import { describe, expect, test } from 'bun:test';

import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey, signAccountFrame } from '../../../account/crypto';
import { applyEntityInput } from '../../../entity/consensus';
import { encodeBoard, generateNumberedEntityId, hashBoard } from '../../../entity/factory';
import {
  applyCertifiedBoardRegistryEvent,
  cacheCertifiedBoardNodes,
  getCertifiedBoardNodeStore,
} from '../../../jurisdiction/machine/board-registry';
import { PersistentEntityAccountMap } from '../../../entity/state/persistent-account-map';
import { computeEntityAccountValueHash } from '../../../entity/consensus/state-root';
import {
  applyObservedEntityFrame,
  assertObserverIsolatedFromReplicas,
  verifyObservedEntitySnapshot,
} from '../../../entity/observer/projection';
import { createEntityProposalFixture, deliverBftOutputs } from '../../helpers/entity-proposal-fixture';
import { createEmptyEnv } from '../../../runtime';
import { addr, provisionTestEntityEncryptionKey } from '../../helpers/cross-j';

describe('Keyless Read-Only Entity Observer Projection', () => {
  test('verifies CommitQC-certified frames, rejects circular forged boards, rejects forks, and isolates from eReplicas', async () => {
    const fixture = createEntityProposalFixture('observer-projection-3of4', 3n, ['1', '2', '3', '4']);
    const { frame, proposer, proposerReplica } = await fixture.buildHonestProposal();
    const v2 = fixture.createValidator('2');
    const v3 = fixture.createValidator('3');
    const nodes = new Map([
      [proposer.signerId.toLowerCase(), { env: proposer.env, replica: proposerReplica }],
      [v2.signerId.toLowerCase(), { env: v2.env, replica: v2.replica }],
      [v3.signerId.toLowerCase(), { env: v3.env, replica: v3.replica }],
    ]);
    const pump = await deliverBftOutputs(nodes, [
      { entityId: fixture.entityId, signerId: v2.signerId, proposedFrame: structuredClone(frame) },
      { entityId: fixture.entityId, signerId: v3.signerId, proposedFrame: structuredClone(frame) },
    ]);
    const committedFrame = pump.allOutputs.find(
      (output) => output.proposedFrame?.hash === frame.hash && Boolean(output.proposedFrame.commitQC),
    )?.proposedFrame;
    if (!committedFrame) throw new Error('TEST_OBSERVER_COMMITTED_FRAME_MISSING');
    const committedState = nodes.get(proposer.signerId.toLowerCase())!.replica.state;

    // Fresh keyless observer runtime has zero validator keys and zero entries in eReplicas.
    const observerEnv = createEmptyEnv('observer-only-runtime');
    observerEnv.quietRuntimeLogs = true;
    assertObserverIsolatedFromReplicas(observerEnv.state.eReplicas, fixture.entityId);

    const authority = { kind: 'lazy' as const, expectedEntityId: fixture.entityId };
    const applied = await applyObservedEntityFrame(
      observerEnv,
      undefined,
      committedFrame,
      committedState.config,
      authority,
    );
    expect(applied.status).toBe('advanced');
    expect(applied.record.height).toBe(1);
    expect(applied.record.bounds).toMatchObject({ mode: 'bft', byzantineTolerance: 1n, crashTolerance: 1n });

    // Idempotent duplicate same-height frame is a noop.
    const duplicate = await applyObservedEntityFrame(
      observerEnv,
      applied.record,
      committedFrame,
      committedState.config,
      authority,
    );
    expect(duplicate.status).toBe('noop');

    // Circular trust attack: attacker crafts a fake self-signed config claiming to own entityId.
    const attackerSigner = deriveSignerAddressSync(observerEnv.runtimeSeed!, '99').toLowerCase();
    registerSignerKey(observerEnv, attackerSigner, deriveSignerKeySync(observerEnv.runtimeSeed!, '99'));
    const attackerConfig = {
      mode: 'proposer-based' as const,
      threshold: 1n,
      validators: [attackerSigner],
      shares: { [attackerSigner]: 1n },
    };
    const forgedFrame = structuredClone(committedFrame);
    forgedFrame.hankos = [signAccountFrame(observerEnv, attackerSigner, forgedFrame.hash)];
    delete forgedFrame.commitQC;
    await expect(
      applyObservedEntityFrame(observerEnv, undefined, forgedFrame, attackerConfig, authority),
    ).rejects.toThrow('OBSERVER_LAZY_BOARD_MISMATCH');

    // Fork at same height rejects loudly.
    const forkedFrame = structuredClone(committedFrame);
    forkedFrame.hash = `0x${'ff'.repeat(32)}`;
    await expect(
      applyObservedEntityFrame(observerEnv, applied.record, forkedFrame, committedState.config, authority),
    ).rejects.toThrow('OBSERVER_FRAME_FORK_DETECTED');

    // Snapshot verification binds canonical stateRoot against externally anchored authority.
    const snapshotRecord = await verifyObservedEntitySnapshot(observerEnv, committedState, committedFrame, authority);
    expect(snapshotRecord.height).toBe(1);
    expect(snapshotRecord.stateRoot).toBe(committedFrame.stateRoot);

    const tamperedState = { ...committedState, timestamp: committedState.timestamp + 1 };
    await expect(
      verifyObservedEntitySnapshot(observerEnv, tamperedState, committedFrame, authority),
    ).rejects.toThrow('OBSERVER_SNAPSHOT_STATE_ROOT_MISMATCH');
  });

  test('verifies single-signer 0-RTT entity frames via Hanko proof', async () => {
    const single = createEntityProposalFixture('observer-1of1', 1n, ['1']);
    const proposer = single.createValidator('1');
    const res = await applyEntityInput(proposer.env, proposer.replica, {
      entityId: single.entityId,
      signerId: proposer.signerId,
      entityTxs: [{ type: 'chat', data: { from: proposer.signerId, message: 'audited book entry' } }],
    });
    expect(res.workingReplica.state.height).toBe(1);
    const frame = res.workingReplica.certifiedFrameHead?.frame;
    if (!frame) throw new Error('TEST_SINGLE_SIGNER_FRAME_MISSING');
    const observed = await applyObservedEntityFrame(
      createEmptyEnv('observer-1of1-readonly'),
      undefined,
      frame,
      res.workingReplica.state.config,
      { kind: 'lazy', expectedEntityId: single.entityId },
    );
    expect(observed.status).toBe('advanced');
    expect(observed.record.height).toBe(1);
    expect(observed.record.bounds.mode).toBe('single-signer');
  });

  test('rejects observer frames when config.jurisdiction.chainId mismatches frame authorityRoot', async () => {
    const env = createEmptyEnv('observer-chain-binding');
    env.quietRuntimeLogs = true;
    env.state.timestamp = 1_000;
    const signerId = deriveSignerAddressSync(env.runtimeSeed!, '1').toLowerCase();
    registerSignerKey(env, signerId, deriveSignerKeySync(env.runtimeSeed!, '1'));
    const baseJurisdiction = {
      name: 'eth-main',
      chainId: 1,
      address: `0x${'a1'.repeat(20)}`,
      depositoryAddress: `0x${'a2'.repeat(20)}`,
      entityRegistryAddress: `0x${'a3'.repeat(20)}`,
    };
    const config = {
      mode: 'proposer-based' as const,
      threshold: 1n,
      validators: [signerId],
      shares: { [signerId]: 1n },
      jurisdiction: baseJurisdiction,
    };
    const entityId = hashBoard(encodeBoard(config, env)).toLowerCase();
    const entityEncryptionPublicKey = provisionTestEntityEncryptionKey(env, entityId);
    const res = await applyEntityInput(env, {
      entityId,
      signerId,
      isProposer: true,
      mempool: [],
      state: {
        entityId,
        entityEncryptionPublicKey,
        height: 0,
        timestamp: 0,
        nonces: new Map(),
        proposals: new Map(),
        config,
        reserves: new Map(),
        accounts: PersistentEntityAccountMap.empty(entityId, computeEntityAccountValueHash),
        lastFinalizedJHeight: 0,
        profile: { name: '', isHub: false, avatar: '', bio: '', website: '' },
        paybook: { entries: new Map(), feesEarned: 0n },
      },
    }, {
      entityId,
      signerId,
      entityTxs: [{ type: 'chat', data: { from: signerId, message: 'chain-bound entry' } }],
    });
    const frame = res.workingReplica.certifiedFrameHead?.frame;
    if (!frame) throw new Error('TEST_OBSERVER_CHAIN_FRAME_MISSING');
    const authority = { kind: 'lazy' as const, expectedEntityId: entityId };

    await expect(
      applyObservedEntityFrame(
        createEmptyEnv('observer-wrong-chain'),
        undefined,
        frame,
        { ...config, jurisdiction: { ...baseJurisdiction, chainId: 2 } },
        authority,
      ),
    ).rejects.toThrow('OBSERVER_AUTHORITY_ROOT_MISMATCH');

    const ok = await applyObservedEntityFrame(
      createEmptyEnv('observer-exact-chain'),
      undefined,
      frame,
      config,
      authority,
    );
    expect(ok.status).toBe('advanced');
    expect(ok.record.config.jurisdiction?.chainId).toBe(1);
  });

  test('keyless registered observer verifies Hanko-only frame without local eReplicas', async () => {
    const env = createEmptyEnv('observer-registered-signer');
    env.quietRuntimeLogs = true;
    env.state.timestamp = 1_000;
    const signerId = deriveSignerAddressSync(env.runtimeSeed!, '1').toLowerCase();
    registerSignerKey(env, signerId, deriveSignerKeySync(env.runtimeSeed!, '1'));
    const jurisdiction = {
      name: 'Certified',
      chainId: 31_337,
      address: 'http://127.0.0.1:8545',
      depositoryAddress: addr('d1'),
      entityRegistryAddress: addr('e1'),
    };
    const config = {
      mode: 'proposer-based' as const,
      threshold: 1n,
      validators: [signerId],
      shares: { [signerId]: 1n },
      jurisdiction,
    };
    const registeredId = generateNumberedEntityId(7).toLowerCase();
    const boardHash = hashBoard(encodeBoard(config, env)).toLowerCase();
    const entityEncryptionPublicKey = provisionTestEntityEncryptionKey(env, registeredId);
    let certifiedBoardState;
    for (const ev of [
      {
        type: 'FoundationBootstrapped' as const,
        data: { recipient: addr('f1'), boardHash: `0x${'11'.repeat(32)}`, controlTokenId: '2', dividendTokenId: '3' },
        blockNumber: 1,
        blockHash: `0x${'01'.repeat(32)}`,
        transactionHash: `0x${'21'.repeat(32)}`,
        logIndex: 0,
      },
      {
        type: 'EntityRegistered' as const,
        data: { entityId: registeredId, entityNumber: BigInt(registeredId).toString(), boardHash },
        blockNumber: 2,
        blockHash: `0x${'02'.repeat(32)}`,
        transactionHash: `0x${'22'.repeat(32)}`,
        logIndex: 0,
      },
    ]) {
      const applied = applyCertifiedBoardRegistryEvent(
        certifiedBoardState,
        getCertifiedBoardNodeStore(env),
        jurisdiction,
        ev,
      );
      cacheCertifiedBoardNodes(env, applied.newNodes);
      certifiedBoardState = applied.state;
    }
    const res = await applyEntityInput(env, {
      entityId: registeredId,
      signerId,
      isProposer: true,
      mempool: [],
      state: {
        entityId: registeredId,
        entityEncryptionPublicKey,
        height: 0,
        timestamp: 0,
        nonces: new Map(),
        proposals: new Map(),
        config,
        reserves: new Map(),
        accounts: PersistentEntityAccountMap.empty(registeredId, computeEntityAccountValueHash),
        lastFinalizedJHeight: 2,
        certifiedBoardState,
        profile: { name: '', isHub: false, avatar: '', bio: '', website: '' },
        paybook: { entries: new Map(), feesEarned: 0n },
      },
    }, {
      entityId: registeredId,
      signerId,
      entityTxs: [{ type: 'chat', data: { from: signerId, message: 'registered 1-of-1' } }],
    });
    const frame = res.workingReplica.certifiedFrameHead?.frame;
    if (!frame || frame.commitQC) throw new Error('TEST_REGISTERED_HANKO_FRAME_MISSING');

    const observerEnv = createEmptyEnv('keyless-registered-observer');
    assertObserverIsolatedFromReplicas(observerEnv.state.eReplicas, registeredId);
    const observed = await applyObservedEntityFrame(
      observerEnv,
      undefined,
      frame,
      config,
      { kind: 'registered', expectedEntityId: registeredId, certifiedBoardHash: boardHash, certifiedBoardEpoch: 0 },
    );
    expect(observed.status).toBe('advanced');
    expect(observed.record.height).toBe(1);
    expect(observed.record.authorityKind).toBe('registered');

    // Wave-3: registered authority must bind expectedEntityId so a lazy spoof cannot reuse the registered boardHash.
    const spoofedFrame = structuredClone(frame);
    spoofedFrame.entityContext = { ...spoofedFrame.entityContext, entityId: generateNumberedEntityId(88).toLowerCase() };
    await expect(
      applyObservedEntityFrame(observerEnv, undefined, spoofedFrame, config, {
        kind: 'registered',
        expectedEntityId: registeredId,
        certifiedBoardHash: boardHash,
        certifiedBoardEpoch: 0,
      }),
    ).rejects.toThrow('OBSERVER_REGISTERED_ENTITY_MISMATCH');

    // Wave-3: registered observer verifies nested registered-child Hanko when child board record is in env.
    const childId = generateNumberedEntityId(9).toLowerCase() as `0x${string}`;
    const seed = env.runtimeSeed ?? 'keyless-registered-observer';
    const childPrivKey = deriveSignerKeySync(seed, '2');
    const childSigner = deriveSignerAddressSync(seed, '2').toLowerCase();
    const childConfig = { mode: 'proposer-based' as const, threshold: 1n, validators: [childSigner], shares: { [childSigner]: 1n }, jurisdiction };
    const { ethers } = await import('ethers');
    const { encodeSignedHanko } = await import('../../../hanko/codec');
    const { verifyHankoForHash } = await import('../../../hanko/signing');
    const childBoardHash = hashBoard(encodeBoard(childConfig, env)).toLowerCase();
    const childBoardApp = applyCertifiedBoardRegistryEvent(certifiedBoardState, getCertifiedBoardNodeStore(env), jurisdiction, {
      type: 'EntityRegistered',
      data: { entityId: childId, entityNumber: BigInt(childId).toString(), boardHash: childBoardHash },
      blockNumber: 3,
      blockHash: `0x${'03'.repeat(32)}`,
      transactionHash: `0x${'23'.repeat(32)}`,
      logIndex: 0,
    });
    cacheCertifiedBoardNodes(env, childBoardApp.newNodes);
    const parentConfigWithChild = { ...config, validators: [signerId, childId], shares: { [signerId]: 1n, [childId]: 1n } };
    const parentBoardWithChildHash = hashBoard(encodeBoard(parentConfigWithChild, env)).toLowerCase();
    const nestedTarget = `0x${'ab'.repeat(32)}`;
    const { resolveHankoBoardDelays } = await import('../../../hanko/claims');
    const delays = resolveHankoBoardDelays(config.boardDelays);
    const recursiveHanko = encodeSignedHanko({
      digest: nestedTarget,
      privateKeys: [ethers.getBytes(childPrivKey)],
      placeholders: [ethers.zeroPadValue(signerId, 32) as `0x${string}`],
      claims: [
        { entityId: childId, entityIndexes: [1n], weights: [1n], threshold: 1n, ...delays },
        { entityId: registeredId as `0x${string}`, entityIndexes: [0n, 2n], weights: [1n, 1n], threshold: 1n, ...delays },
      ],
    });
    const nestedVerified = await verifyHankoForHash(recursiveHanko, nestedTarget, registeredId, env, {
      registeredBoardHash: parentBoardWithChildHash,
      observerState: { ...res.workingReplica.state, entityId: generateNumberedEntityId(99).toLowerCase(), certifiedBoardState: childBoardApp.state },
      certifiedBoardRecord: {
        entityId: registeredId,
        boardHash: parentBoardWithChildHash,
        boardEpoch: 0,
        previousBoardHash: `0x${'00'.repeat(32)}`,
        previousBoardValidUntil: 0,
        previousBoardHash2: `0x${'00'.repeat(32)}`,
        previousBoardValidUntil2: 0,
      },
      allowPreviousBoard: false,
    });
    expect(nestedVerified.valid).toBe(true);

    // Cross-jurisdiction isolation: child registered ONLY on foreignJurisdiction cannot satisfy registered observer on `jurisdiction`.
    const foreignJurisdiction = { ...jurisdiction, chainId: 99999 };
    const foreignVerified = await verifyHankoForHash(recursiveHanko, nestedTarget, registeredId, env, {
      registeredBoardHash: parentBoardWithChildHash,
      jurisdiction: foreignJurisdiction,
      certifiedBoardRecord: {
        entityId: registeredId,
        boardHash: parentBoardWithChildHash,
        boardEpoch: 0,
        previousBoardHash: `0x${'00'.repeat(32)}`,
        previousBoardValidUntil: 0,
        previousBoardHash2: `0x${'00'.repeat(32)}`,
        previousBoardValidUntil2: 0,
      },
      allowPreviousBoard: false,
    });
    expect(foreignVerified.valid).toBe(false);

    // Replay isolation: replaying an observed frame under a mismatched expectedEntityId must throw rather than return noop.
    await expect(
      applyObservedEntityFrame(observerEnv, observed.record, frame, config, {
        kind: 'registered',
        expectedEntityId: generateNumberedEntityId(77).toLowerCase(),
        certifiedBoardHash: boardHash,
        certifiedBoardEpoch: 0,
      }),
    ).rejects.toThrow('OBSERVER_REGISTERED_ENTITY_MISMATCH');
  });
});
