import { createEntityFrameCandidateState } from '../../../../entity/state-clone';
import { expect } from 'bun:test';
import { applyAccountTxToMutableReplica } from '../../../../account/tx/apply';
import { applyEntityFrameWithMaterializedTestInfraContext } from '../../../helpers/entity-frame';
import { runAccountAuthorityEntityStage } from '../../../../entity/consensus/account/execution-stage';
import { TsAccountWorkerAuthority } from '../../../../runtime/workers/account';
import { proposeAccountFrame } from '../../../../account/consensus/proposal/propose';
import {
  assertEntityStateRootCache,
  computeCanonicalEntityConsensusStateHash,
} from '../../../../entity/consensus/state-root';
import { buildSignedEntityCommand } from '../../../../entity/command';
import { signedEntityCommandTx } from '../../../../entity/command/command-codec';
import { buildCollectiveEntityProposalTx } from '../../../../entity/auth/authorization';
import { attachHankoWitnessesToState, type HankoWitnessEntry } from '../../../../entity/consensus/input/hanko-witness';
import { signEntityHashes } from '../../../../hanko/signing';
import { generateLazyEntityId } from '../../../../entity/factory';
import {
  buildSettlementHankoDraft,
  handleSettleApprove,
  processCommittedSettlementTransitionFollowup,
} from '../../../../entity/tx/handlers/payments/settle';
import { createEmptyEnv } from '../../../../runtime';
import {
  buildPreparedCrossJurisdictionRoute,
  withCanonicalCrossJurisdictionRouteHash,
} from '../../../../extensions/cross-j';
import { createAccountConsensusContext } from '../../../../entity/account/account-consensus-context';
import { createDefaultDelta } from '../../../../account/state/delta';
import { LIMITS } from '../../../../config/constants';
import { PersistentAccountStateMap } from '../../../../account/state/persistent-state-map';
import { PersistentEntityCollectionMap } from '../../../../entity/state/persistent-collection-map';
import {
  addReplica,
  entity,
  jref,
  makeAccount,
  makeJurisdiction,
  makeState,
  openWritableEntityAccounts,
  registerTestSigner,
} from '../../../helpers/cross-j';
import {
  transition,
  writableAccount,
  applyEntityAccountTx,
  installProofStack,
  attachSettlementHankoWitness,
} from '../../../helpers/consensus/settlement-transition';
import { LEFT, RIGHT, sealWritableAccounts, upsert, upsertOnState } from './fixtures';

export function registerDeferredApproval(test: typeof import('bun:test').test): void {
  test('keeps an unsigned settlement Hanko queued until its Entity quorum Hanko exists', async () => {
    const env = createEmptyEnv('settlement-transition-two-phase-hanko');
    const jurisdiction = makeJurisdiction('settlement-transition-two-phase', 31337, 'a5', 'b6');
    const signerA = registerTestSigner(env, 'settlement-transition-two-phase-hanko', '1');
    const signerB = registerTestSigner(env, 'settlement-transition-two-phase-hanko', '2');
    const entityA = generateLazyEntityId([signerA], 1n).toLowerCase();
    const entityB = generateLazyEntityId([signerB], 1n).toLowerCase();
    const [leftEntity, rightEntity] = entityA < entityB ? [entityA, entityB] : [entityB, entityA];
    const leftSigner = leftEntity === entityA ? signerA : signerB;
    const rightSigner = rightEntity === entityA ? signerA : signerB;
    const leftState = makeState(leftEntity, leftSigner, jurisdiction, rightEntity);
    const rightState = makeState(rightEntity, rightSigner, jurisdiction, leftEntity);
    addReplica(env, leftState, leftSigner);
    addReplica(env, rightState, rightSigner);
    installProofStack(env, rightState);
    expect((await upsertOnState(rightState, leftEntity, {
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: true,
    })).ok).toBe(true);
    const account = rightState.accounts.get(leftEntity)!;
    // Prime the certified Entity's persistent Account commitment. The frame
    // candidate must fork this cache and refresh the touched Account after all
    // proposal-envelope mutations, never fall back to a cold full scan.
    computeCanonicalEntityConsensusStateHash(rightState);

    const approve = {
      type: 'settle_approve',
      data: { counterpartyEntityId: leftEntity, workspaceHash: account.state.settlementWorkspace!.workspaceHash },
    } as const;
    const proposal = buildCollectiveEntityProposalTx(rightSigner, [approve]);
    const execution = await applyEntityFrameWithMaterializedTestInfraContext(env, rightState, [
      signedEntityCommandTx(buildSignedEntityCommand(env, rightState, rightSigner, [proposal])),
    ], 2_000);
    expect(assertEntityStateRootCache(execution.newState)).toBe(
      computeCanonicalEntityConsensusStateHash(execution.newState),
    );
    const queued = execution.newState.accounts.get(leftEntity)!;

    // The genesis Entity frame also certifies its public profile. The executor's
    // proof is not pinned yet, so this side signs its own proof and nothing more.
    expect(execution.collectedHashes?.map(({ type }) => type)).toEqual(['dispute', 'profile']);
    expect(queued.mempool).toHaveLength(1);
    expect(queued.mempool[0]).toMatchObject({
      type: 'settle_transition',
      data: { kind: 'hanko' },
    });
    const hankoTx = queued.mempool[0];
    if (hankoTx?.type !== 'settle_transition' || hankoTx.data.kind !== 'hanko') {
      throw new Error('TEST_UNSIGNED_SETTLEMENT_HANKO_MISSING');
    }
    expect(hankoTx.data.postProof.hanko).toBeUndefined();
    expect(queued.pendingFrame).toBeUndefined();
    const unsignedEntityStateRoot = computeCanonicalEntityConsensusStateHash(execution.newState);

    const hashesToSign = execution.collectedHashes ?? [];
    const hankos = await signEntityHashes(
      env,
      rightEntity,
      rightSigner,
      hashesToSign.map(({ hash }) => hash),
    );
    const witness = new Map<string, HankoWitnessEntry>();
    hashesToSign.forEach((entry, index) => {
      if (entry.type !== 'settlement' && entry.type !== 'dispute' && entry.type !== 'profile') {
        throw new Error(`TEST_SETTLEMENT_HASH_TYPE_INVALID:${entry.type}`);
      }
      const hanko = hankos[index];
      if (!hanko) throw new Error(`TEST_SETTLEMENT_HANKO_MISSING:${entry.hash}`);
      witness.set(entry.hash, {
        hanko,
        type: entry.type,
        entityHeight: 1,
        createdAt: 2_000,
      });
    });
    expect(attachHankoWitnessesToState(execution.newState, witness, 1, [leftEntity])).toBe(1);
    const attached = execution.newState.accounts.get(leftEntity)?.mempool[0];
    if (attached?.type !== 'settle_transition' || attached.data.kind !== 'hanko') {
      throw new Error('TEST_ATTACHED_SETTLEMENT_HANKO_MISSING');
    }
    expect(attached.data.settlementHanko).toBeUndefined();
    expect(attached.data.postProof.hanko).toBeDefined();
    expect(computeCanonicalEntityConsensusStateHash(execution.newState)).toBe(unsignedEntityStateRoot);

    const nextExecution = await applyEntityFrameWithMaterializedTestInfraContext(env, execution.newState, [], 2_001);
    expect(assertEntityStateRootCache(nextExecution.newState)).toBe(
      computeCanonicalEntityConsensusStateHash(nextExecution.newState),
    );
    const proposed = nextExecution.newState.accounts.get(leftEntity)!;
    expect(proposed.mempool).toHaveLength(0);
    expect(proposed.pendingFrame?.accountTxs).toHaveLength(1);
    expect(proposed.pendingFrame?.accountTxs[0]).toEqual(attached);
  });

  test('materializes an exact approval only after earlier Account work drains and uses the first unused nonce', async () => {
    const env = createEmptyEnv('settlement-transition-deferred-fresh-nonce');
    const jurisdiction = makeJurisdiction('settlement-transition-deferred', 31337, 'a6', 'b7');
    const signer = registerTestSigner(env, 'settlement-transition-deferred-fresh-nonce', '1');
    const self = generateLazyEntityId([signer], 1n).toLowerCase();
    const counterparty = entity('45');
    const state = makeState(self, signer, jurisdiction, counterparty);
    addReplica(env, state, signer);
    installProofStack(env, state);
    expect((await upsertOnState(state, counterparty, {
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: true,
    })).ok).toBe(true);
    const account = writableAccount(state, counterparty);
    account.mempool.push({
      type: 'direct_payment',
      data: {
        tokenId: 1,
        amount: 1n,
        route: [self, counterparty],
        fromEntityId: self,
        toEntityId: counterparty,
        deliveryMode: 'direct',
      },
    });
    const workspaceHash = account.state.settlementWorkspace!.workspaceHash;

    const approved = await handleSettleApprove(createEntityFrameCandidateState(state), {
      type: 'settle_approve',
      data: { counterpartyEntityId: counterparty, workspaceHash },
    }, env);
    expect(approved.hashesToSign).toBeUndefined();
    expect(approved.newState.deferredAccountProposals?.get(counterparty)).toBe(workspaceHash);
    expect(approved.newState.accounts.get(counterparty)?.mempool).toHaveLength(1);

    // An opening whose sibling leg never came cannot drain, and neither can a lock past the lock limit: the approval passes both.
    const siblingHub = entity('46');
    const siblingJurisdiction = makeJurisdiction('settlement-transition-sibling', 31338, 'c6', 'd7');
    addReplica(env, makeState(siblingHub, signer, siblingJurisdiction), signer);
    const intent = withCanonicalCrossJurisdictionRouteHash({
      orderId: 'waiting-opening',
      sourceSignerId: signer, sourceHubSignerId: signer, targetHubSignerId: signer, targetSignerId: signer,
      source: { jurisdiction: jref(siblingJurisdiction), entityId: entity('47'), counterpartyEntityId: siblingHub, tokenId: 1, amount: 2n },
      target: { jurisdiction: jref(jurisdiction), entityId: self, counterpartyEntityId: counterparty, tokenId: 1, amount: 2n },
      status: 'intent', createdAt: 1_000, updatedAt: 1_000,
    });
    const route = buildPreparedCrossJurisdictionRoute(intent, { runtimeSeed: 'waiting-opening', now: 1_000 });
    const drainedAccount = writableAccount(approved.newState, counterparty);
    const lock = (index: number) => ({
      lockId: `0x${index.toString(16).padStart(64, '0')}`, hashlock: `0x${index.toString(16).padStart(64, '0')}`,
      tokenId: 1, amount: 1n, timelock: 100_000n, revealBeforeHeight: 100,
    });
    drainedAccount.state.locks = PersistentAccountStateMap.fromEntries('locks', Array.from({ length: LIMITS.MAX_ACCOUNT_HTLC_LOCKS }, (_, index) => [
      lock(index).lockId, { ...lock(index), senderIsLeft: true, createdHeight: 0, createdTimestamp: 1_000 },
    ]));
    drainedAccount.mempool = [{ type: 'htlc_lock', data: lock(LIMITS.MAX_ACCOUNT_HTLC_LOCKS) }, { type: 'cross_pull_lock', data: { leg: 'target', route } }];
    drainedAccount.proofHeader.nextProofNonce = 6;
    sealWritableAccounts(approved.newState);
    const materialized = await applyEntityFrameWithMaterializedTestInfraContext(env, approved.newState, [], 2_000);
    const hankoTx = materialized.newState.accounts.get(counterparty)?.mempool[2];
    expect(materialized.newState.deferredAccountProposals?.has(counterparty)).toBe(false);
    expect(materialized.collectedHashes?.map(({ type }) => type)).toEqual(['dispute', 'profile']);
    expect(hankoTx).toMatchObject({
      type: 'settle_transition',
      data: { kind: 'hanko', settlementNonce: 6, postProof: { nonce: 7 } },
    });

    const signedAccount = writableAccount(materialized.newState, counterparty);
    signedAccount.mempool.splice(0, 2);
    signedAccount.proofHeader.nextProofNonce = 7;
    sealWritableAccounts(materialized.newState);
    await expect(proposeAccountFrame(
      createAccountConsensusContext(env),
      materialized.newState.accounts.get(counterparty)!,
      2_001,
    )).resolves.toMatchObject({
      ok: true,
      outcome: 'idle',
      message: 'Transactions deferred until signed settlement finalizes: 1',
    });
    const refreshed = await applyEntityFrameWithMaterializedTestInfraContext(env, materialized.newState, [], 2_001);
    const refreshedAccount = refreshed.newState.accounts.get(counterparty)!;
    expect(refreshed.newState.deferredAccountProposals?.has(counterparty)).toBe(false);
    expect(refreshed.collectedHashes?.map(({ type }) => type)).toEqual(['dispute', 'profile']);
    expect(refreshedAccount.mempool).toHaveLength(1);
    expect(refreshedAccount.mempool[0]).toMatchObject({
      type: 'settle_transition',
      data: { kind: 'hanko', settlementNonce: 7, postProof: { nonce: 8 } },
    });
  });

  test('R8: capped forwarded htlc_lock does not block unsigned deferred settlement across real workers=0/2 while uncapped backpressured forwarded htlc_lock still waits', async () => {
    const runCase = async (locksCount: number, upstreamFull: boolean, workers: 0 | 2, stageUpstreamTx = false) => {
      const seed = `settlement-fwd-cap-${locksCount}-${upstreamFull}-${workers}-${stageUpstreamTx}`;
      const env = createEmptyEnv(seed);
      const jurisdiction = makeJurisdiction(seed, 31337, 'a8', 'b9');
      const signer = registerTestSigner(env, seed, '1');
      const self = generateLazyEntityId([signer], 1n).toLowerCase();
      const upstream = entity('49');
      const downstream = entity('4a');
      const state = makeState(self, signer, jurisdiction, downstream);
      openWritableEntityAccounts(state).set(
        upstream,
        makeAccount(self, upstream, { chainId: jurisdiction.chainId, depositoryAddress: jurisdiction.depositoryAddress }),
      );
      addReplica(env, state, signer);
      installProofStack(env, state);
      expect((await upsertOnState(state, downstream, {
        revision: 1,
        ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
        executorIsLeft: true,
      })).ok).toBe(true);
      const workspaceHash = state.accounts.get(downstream)!.state.settlementWorkspace!.workspaceHash;
      const approved = await handleSettleApprove(createEntityFrameCandidateState(state), {
        type: 'settle_approve',
        data: { counterpartyEntityId: downstream, workspaceHash },
      }, env);
      expect(approved.newState.deferredAccountProposals?.get(downstream)).toBe(workspaceHash);

      const fwdHash = `0x${'cc'.repeat(32)}`;
      approved.newState.paybook = {
        ...approved.newState.paybook,
        entries: PersistentEntityCollectionMap.from(new Map(approved.newState.paybook.entries).set(fwdHash, {
          hashlock: fwdHash, tokenId: 1, amount: 1n, inboundEntity: upstream, outboundEntity: downstream, pendingFee: 0n, createdTimestamp: 1_000,
        }), 'paybookHashlock'),
      };
      const upstreamAcc = writableAccount(approved.newState, upstream);
      upstreamAcc.mempool = Array.from({ length: upstreamFull ? LIMITS.ACCOUNT_MEMPOOL_SIZE - (stageUpstreamTx ? 1 : 0) : 0 }, () => ({ type: 'add_delta' as const, data: { tokenId: 1 } }));
      if (stageUpstreamTx) {
        upstreamAcc.state.deltas = upstreamAcc.state.deltas.updated(1, { ...createDefaultDelta(1), collateral: 10n, ondelta: 10n, leftCreditLimit: 10n, rightCreditLimit: 10n });
      }
      const downAcc = writableAccount(approved.newState, downstream);
      const lock = (index: number) => {
        const id = index === LIMITS.MAX_ACCOUNT_HTLC_LOCKS ? fwdHash : `0x${index.toString(16).padStart(64, '0')}`;
        return { lockId: id, hashlock: id, tokenId: 1, amount: 1n, timelock: 100_000n, revealBeforeHeight: 100 };
      };
      downAcc.state.locks = PersistentAccountStateMap.fromEntries('locks', Array.from({ length: locksCount }, (_, index) => [
        lock(index).lockId, { ...lock(index), senderIsLeft: true, createdHeight: 0, createdTimestamp: 1_000 },
      ]));
      downAcc.mempool = [{ type: 'htlc_lock', data: lock(LIMITS.MAX_ACCOUNT_HTLC_LOCKS) }];
      sealWritableAccounts(approved.newState);

      const frameTxs = stageUpstreamTx ? [signedEntityCommandTx(buildSignedEntityCommand(env, approved.newState, signer, [
        buildCollectiveEntityProposalTx(signer, [{ type: 'directPayment', data: { targetEntityId: upstream, tokenId: 1, amount: 1n, route: [self, upstream], deliveryMode: 'direct' } }]),
      ]))] : [];
      const authority = workers > 0 ? new TsAccountWorkerAuthority(env, workers) : null;
      try {
        const out = await runAccountAuthorityEntityStage(env, authority ? {
          ownerEntityId: self, ownerSignerId: signer, provider: authority.provider, occurrence: { kind: 'runtime-input', inputIndex: 0 }, deferProposal: false,
        } : null, () => applyEntityFrameWithMaterializedTestInfraContext(env, approved.newState, frameTxs, 2_000));
        return {
          stillDeferred: out.newState.deferredAccountProposals?.has(downstream) ?? false,
          hasHanko: out.newState.accounts.get(downstream)?.mempool.some(tx => tx.type === 'settle_transition' && tx.data.kind === 'hanko') ?? false,
        };
      } finally { await authority?.close(); }
    };

    for (const workers of [0, 2] as const) {
      expect(await runCase(LIMITS.MAX_ACCOUNT_HTLC_LOCKS, false, workers)).toEqual({ stillDeferred: false, hasHanko: true });
      expect(await runCase(LIMITS.MAX_ACCOUNT_HTLC_LOCKS, true, workers)).toEqual({ stillDeferred: false, hasHanko: true });
      expect(await runCase(0, true, workers)).toEqual({ stillDeferred: true, hasHanko: false });
      expect(await runCase(0, true, workers, true)).toEqual({ stillDeferred: true, hasHanko: false });
    }
  });

  test('materializes a deferred counter-Hanko beside an ordinary tx frozen by the peer-signed workspace', async () => {
    const env = createEmptyEnv('settlement-transition-frozen-counter-hanko');
    const jurisdiction = makeJurisdiction('settlement-transition-frozen-counter-hanko', 31337, 'a7', 'b8');
    const signerA = registerTestSigner(env, 'settlement-transition-frozen-counter-hanko', '1');
    const signerB = registerTestSigner(env, 'settlement-transition-frozen-counter-hanko', '2');
    const entityA = generateLazyEntityId([signerA], 1n).toLowerCase();
    const entityB = generateLazyEntityId([signerB], 1n).toLowerCase();
    const [leftEntity, rightEntity] = entityA < entityB ? [entityA, entityB] : [entityB, entityA];
    const leftSigner = leftEntity === entityA ? signerA : signerB;
    const rightSigner = rightEntity === entityA ? signerA : signerB;
    const leftState = makeState(leftEntity, leftSigner, jurisdiction, rightEntity);
    const rightState = makeState(rightEntity, rightSigner, jurisdiction, leftEntity);
    addReplica(env, leftState, leftSigner);
    addReplica(env, rightState, rightSigner);
    installProofStack(env, rightState);
    const upsertTx = transition({
      kind: 'upsert',
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: true,
    });
    expect((await applyEntityAccountTx(leftState, rightEntity, upsertTx, true, 1_000)).ok).toBe(true);
    expect((await applyEntityAccountTx(rightState, leftEntity, upsertTx, true, 1_000)).ok).toBe(true);
    const leftAccount = writableAccount(leftState, rightEntity);
    const rightAccount = writableAccount(rightState, leftEntity);

    const peerDraft = buildSettlementHankoDraft(rightAccount, rightState, leftEntity, env);
    const peerHankoTx = await attachSettlementHankoWitness(
      env,
      rightState,
      leftEntity,
      peerDraft.tx,
      peerDraft.hashesToSign,
      1,
    );
    expect((await applyEntityAccountTx(
      leftState,
      rightEntity,
      peerHankoTx,
      false,
      2_000,
      createAccountConsensusContext(env),
    )).ok).toBe(true);
    const leftAccountAfterHanko = writableAccount(leftState, rightEntity);
    expect(leftAccountAfterHanko.state.settlementWorkspace?.rightHanko).toBeUndefined();
    expect(leftAccountAfterHanko.state.settlementWorkspace?.postSettlementDisputeProof?.rightHanko).toBeDefined();

    processCommittedSettlementTransitionFollowup(
      leftAccountAfterHanko,
      peerHankoTx,
      {
        ...leftAccountAfterHanko.currentFrame,
        height: 1,
        timestamp: 2_000,
        accountTxs: [peerHankoTx],
      },
      false,
      rightEntity,
      leftState,
      env,
    );
    const workspaceHash = leftAccountAfterHanko.state.settlementWorkspace!.workspaceHash;
    expect(leftState.deferredAccountProposals?.get(rightEntity)).toBe(workspaceHash);
    leftAccountAfterHanko.mempool.push({
      type: 'direct_payment',
      data: {
        tokenId: 1,
        amount: 1n,
        route: [leftEntity, rightEntity],
        fromEntityId: leftEntity,
        toEntityId: rightEntity,
        deliveryMode: 'direct',
      },
    });

    const materialized = await applyEntityFrameWithMaterializedTestInfraContext(env, leftState, [], 3_000);
    const materializedAccount = materialized.newState.accounts.get(rightEntity)!;

    expect(materialized.newState.deferredAccountProposals?.has(rightEntity)).toBe(false);
    expect(materialized.collectedHashes?.map(({ type }) => type)).toEqual(['dispute', 'profile']);
    expect(materializedAccount.mempool.map(tx => tx.type)).toEqual([
      'direct_payment',
      'settle_transition',
    ]);
    expect(materializedAccount.mempool[1]).toMatchObject({
      type: 'settle_transition',
      data: {
        kind: 'hanko',
        workspaceHash,
        settlementNonce: 1,
        postProof: { nonce: 2 },
      },
    });
  });

  test('receiver rejects a one-slot settlement nonce tolerance before any Hanko mutation', async () => {
    const account = makeAccount(LEFT, RIGHT);
    expect((await upsert(account, {
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: false,
    })).ok).toBe(true);
    account.proofHeader.nextProofNonce = 5;
    const workspaceHash = account.state.settlementWorkspace!.workspaceHash;
    const result = await applyAccountTxToMutableReplica(account, transition({
      kind: 'hanko',
      revision: 1,
      workspaceHash,
      settlementNonce: 6,
      settlementHash: `0x${'91'.repeat(32)}`,
      postProof: {
        nonce: 7,
        proofBodyHash: `0x${'92'.repeat(32)}`,
        disputeHash: `0x${'93'.repeat(32)}`,
        hanko: '0x1234',
      },
      settlementHanko: '0x5678',
    }), true, 2_000, 0, { consensusContext: createEmptyEnv('settlement-exact-nonce-reject') });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected settlement Hanko nonce rejection');
    expect(result.rejection).toEqual({
      kind: 'settlement_hanko_nonce_mismatch',
      code: 'SETTLEMENT_HANKO_NONCE_MISMATCH',
      message: 'SETTLEMENT_HANKO_NONCE_MISMATCH:6:5:j=0:next=5:local=0:peer=0',
      suppliedNonce: 6,
      requiredNonce: 5,
      basis: 'account',
    });
    expect(account.state.settlementWorkspace?.nonceAtSign).toBeUndefined();
    expect(account.state.settlementWorkspace?.leftHanko).toBeUndefined();
    expect(account.state.settlementWorkspace?.postSettlementDisputeProof).toBeUndefined();
  });
}
