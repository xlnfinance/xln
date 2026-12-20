import { describe, expect, test } from 'bun:test';

import { requirePersistentAccountStateMap } from '../../../account/state/persistent-state-map';
import { engineAccountValueHash } from '../../../entity/state/engine-leaf/leaf-cache';
import { peekEngineAccountLeaf } from '../../../entity/state/engine-leaf/leaf-registry';
import { RSCORE_CUTOVER_VERIFY } from '../../../entity/state/engine-leaf/verify';
import { getEntityAccountForWrite, PersistentEntityAccountMap } from '../../../entity/state/persistent-account-map';
import { createBookIntentProgram } from '../../../entity/books/book-intents';
import { runAccountAuthorityEntityStage } from '../../../entity/consensus/account/execution-stage';
import { mergeEntityInputs } from '../../../entity/consensus/input/merge';
import {
  computeCanonicalEntityConsensusStateHash,
  computeCanonicalEntityConsensusStateHashCold,
} from '../../../entity/consensus/state-root';
import { planSecretAcks } from '../../../entity/scheduler/wake/secret-ack-plan';
import { createEmptyEnv } from '../../../runtime';
import { collectDueScheduledWakeJobs } from '../../../runtime/mempool/scheduled-wake';
import { TsAccountWorkerAuthority } from '../../../runtime/workers/account';
import { createJReplica } from '../../../scenarios/harness/boot';
import { buildPreparedCrossJurisdictionRoute, buildCrossJurisdictionPullBinding } from '../../../extensions/cross-j';
import { prepareLocallyAuthoredEntityTxs } from '../../../entity/command';
import { generateLazyEntityId } from '../../../entity/factory';
import { selectCrossJOpeningAccountProposalTxs } from '../../../entity/transition/cross-j-proposer-materialization';
import type { AccountTx } from '../../../types/account';
import type { EntityTx } from '../../../types/entity-tx';
import { deliver, HASHLOCK, lockTx, openNet, propose, SECRET, START } from '../../helpers/consensus/entity-net';
import { applyEntityFrameWithMaterializedTestInfraContext } from '../../helpers/entity-frame';
import {
  addReplica,
  addr,
  entity,
  jref,
  makeAccount,
  makeJurisdiction,
  makeState,
  openWritableEntityAccounts,
  putTestAccountDelta,
  registerTestSigner,
} from '../../helpers/cross-j';

const wakeWithSecretAck = async (peerProposes = false) => {
  const net = await openNet(!peerProposes);
  const { env, hub, user } = net;
  // The worker serializes a full J snapshot. Keep the network's certified contracts.
  for (const j of env.state.jReplicas.values()) {
    if (!j.contracts?.depository) throw new Error('TEST_DEPOSITORY_REQUIRED');
    Object.assign(createJReplica(env, j.name, j.contracts.depository), j);
  }
  const lock = await lockTx([hub, user], START + 180_000, 100n);
  const reveal = await deliver(net, await propose(net, hub, user, [lock], START), START);
  if (peerProposes) {
    // Deliver the lock ACK alone. LEFT can commit the same secret in a competing proposal.
    const tx = reveal[0]?.txs[0];
    if (tx?.type !== 'accountInput' || tx.data.kind !== 'ack_frame' || !tx.data.ack) throw new Error('TEST_LOCK_ACK_REQUIRED');
    const { proposal, ...envelope } = tx.data;
    await deliver(net, [{ to: hub.id, txs: [{ type: 'accountInput', data: { ...envelope, kind: 'ack', ack: tx.data.ack } }] }], START);
  }
  const [ack] = peerProposes
    ? await propose(net, hub, user, [{ type: 'htlc_resolve', data: { lockId: HASHLOCK, outcome: 'secret', secret: SECRET } }], START)
    : await deliver(net, reveal, START);
  const state = user.replica.state;
  const dueAt = state.paybook.entries.get(HASHLOCK)?.secretAckDeadlineAt;
  if (!ack || ack.to !== user.id || !dueAt) throw new Error('TEST_SECRET_ACK_REQUIRED');
  const jobs = collectDueScheduledWakeJobs(state, dueAt, false);
  const target = { entityId: user.id, signerId: user.signer };
  const [merged] = mergeEntityInputs([
    { ...target, entityTxs: ack.txs },
    { ...target, entityTxs: [{ type: 'scheduledWake', data: { version: 1, proposerSignerId: user.signer, dueAt, jobs } }] },
  ]);
  const txs = merged?.entityTxs ?? [];
  expect(txs.map(tx => tx.type)).toEqual(['scheduledWake', 'accountInput']);
  env.state.timestamp = dueAt;
  return { env, hub, user, state, txs, dueAt };
};

test('a deferred secret timeout requires the matching Account commit before publishing Books', async () => {
  const { state, hub, user, txs } = await wakeWithSecretAck();
  const books = createBookIntentProgram(planSecretAcks(state, txs));
  const wake = books.openSlot();
  expect(wake.secretAcks?.deferTimeout(user.id, HASHLOCK)).toBe(false);
  expect(wake.secretAcks?.deferTimeout(hub.id, HASHLOCK)).toBe(true);
  books.openSlot().secretAcks?.confirm(user.id, HASHLOCK);
  expect(() => books.slots()).toThrow('HTLC_SECRET_ACK_NOT_COMMITTED');
  expect(state.paybook.entries.get(HASHLOCK)?.secretAckPending).toBe(true);
});

const applyWakeWithSecretAck = async (fixture: Awaited<ReturnType<typeof wakeWithSecretAck>>, workers: number) => {
  const { env, hub, user, state, txs, dueAt } = fixture;
  const authority = workers ? new TsAccountWorkerAuthority(env, workers) : null;
  try {
    const { newState, candidateEffects } = await runAccountAuthorityEntityStage(env, authority ? {
      ownerEntityId: user.id, ownerSignerId: user.signer, provider: authority.provider,
      occurrence: { kind: 'runtime-input', inputIndex: 0 }, deferProposal: false,
    } : null, () => applyEntityFrameWithMaterializedTestInfraContext(env, state, txs, dueAt));
    expect(newState.accounts.get(hub.id)?.state.locks.has(HASHLOCK)).toBe(false);
    expect(newState.paybook.entries.has(HASHLOCK)).toBe(false);
    expect(candidateEffects.filter(effect => effect.kind === 'runtimeEvent' && effect.eventName === 'HtlcReceived'))
      .toMatchObject([{ data: { hashlock: HASHLOCK, amount: '100', tokenId: 1 } }]);
    expect(newState.accounts.get(hub.id)?.status).toBe('active');
    expect(newState.jBatchState?.batch.disputeStarts ?? []).toEqual([]);
    return computeCanonicalEntityConsensusStateHash(newState);
  } finally {
    await authority?.close();
  }
};

test.each([false, true])('a signed HTLC secret arriving with its wake emits one receipt and identical roots (peer proposes %s)', async peerProposes => {
  const fixture = await wakeWithSecretAck(peerProposes);
  const inline = await applyWakeWithSecretAck(fixture, 0);
  expect(await applyWakeWithSecretAck(fixture, 1)).toBe(inline);
  expect(await applyWakeWithSecretAck(fixture, 4)).toBe(inline);
});

describe('TS Account worker genuine HTLC proposal rejection', () => {
  test('runs one outbound continuation and returns only the canonical upstream admission', async () => {
    const owner = entity('11');
    const downstream = entity('22');
    const upstream = entity('33');
    const signerId = `0x${'44'.repeat(20)}`;
    const jurisdiction = makeJurisdiction('worker-followup', 31_337, '55', '66');
    const state = makeState(owner, signerId, jurisdiction);
    const accounts = openWritableEntityAccounts(state);
    accounts.set(downstream, makeAccount(owner, downstream, jurisdiction));
    accounts.set(upstream, makeAccount(owner, upstream, jurisdiction));
    const hashlock = `0x${'5a'.repeat(32)}`;
    const upstreamAccount = getEntityAccountForWrite(state.accounts, upstream);
    if (!upstreamAccount) throw new Error('upstream Account missing');
    const upstreamDelta = upstreamAccount.state.deltas.get(1);
    if (!upstreamDelta) throw new Error('upstream delta missing');
    putTestAccountDelta(upstreamAccount, { ...upstreamDelta, rightHold: 10n });
    upstreamAccount.state.locks = upstreamAccount.state.locks.updated(hashlock, {
      lockId: hashlock,
      hashlock,
      timelock: 100_000n,
      revealBeforeHeight: 200,
      amount: 10n,
      tokenId: 1,
      senderIsLeft: false,
      createdHeight: 1,
      createdTimestamp: state.timestamp,
    });
    state.paybook.entries.set(hashlock, {
      hashlock,
      tokenId: 1,
      amount: 10n,
      inboundEntity: upstream,
      outboundEntity: downstream,
      pendingFee: 1n,
      createdTimestamp: state.timestamp,
    });
    const env = createEmptyEnv('ts-worker-failed-htlc-followup');
    const jReplica = createJReplica(env, jurisdiction.name, jurisdiction.depositoryAddress);
    jReplica.chainId = jurisdiction.chainId;
    jReplica.contracts = {
      ...jReplica.contracts,
      depository: jurisdiction.depositoryAddress,
      entityRegistry: jurisdiction.entityRegistryAddress,
      account: `0x${'77'.repeat(20)}`,
      clauseEvaluator: `0x${'88'.repeat(20)}`,
    };
    const authority = new TsAccountWorkerAuthority(env, 2);
    const common = {
      ownerEntityId: owner,
      ownerSignerId: signerId,
      unsupportedEntityTxTypes: [],
      occurrence: { kind: 'runtime-input' as const, inputIndex: 0 },
      deferProposal: false,
    };
    const inbound = authority.provider.executeAccountInboundBatch;
    const outbound = authority.provider.executeAccountOutboundBatch;
    if (!inbound || !outbound) throw new Error('worker batch provider missing');
    await inbound({
      ...common,
      expectedAccountsRoot: state.accounts.rootHash(),
      entityState: state,
      entityContext: undefined,
      requests: [],
    } as never);
    const downstreamAccount = getEntityAccountForWrite(state.accounts, downstream);
    if (!downstreamAccount) throw new Error('downstream Account missing');
    const expiredLock = {
      type: 'htlc_lock' as const,
      data: {
        lockId: hashlock,
        hashlock,
        timelock: BigInt(state.timestamp - 1),
        revealBeforeHeight: 200,
        amount: 10n,
        tokenId: 1,
      },
    };
    const result = await outbound({
      ...common,
      entityState: state,
      entityHeight: state.height + 1,
      accountForWrite: (accountId: string) => getEntityAccountForWrite(state.accounts, accountId),
      creates: [],
      admissions: [{
        account: downstreamAccount,
        input: { kind: 'enqueue', txs: [expiredLock] },
        entityTimestamp: state.timestamp,
        finalizedJHeight: 100,
      }],
      proposals: [{
        account: downstreamAccount,
        timestamp: state.timestamp,
        jHeight: 100,
        entityTimestamp: state.timestamp,
        finalizedJHeight: 100,
      }],
      envelopeUpdates: [],
      materializeAccountIds: [],
    } as never);
    expect(result.generatedAdmissions).toHaveLength(1);
    expect(result.generatedAdmissions[0]).toMatchObject({
      accountId: upstream,
      input: {
        kind: 'enqueue',
        txs: [{
          type: 'htlc_resolve',
          data: {
            lockId: hashlock,
            outcome: 'error',
          },
        }],
      },
      result: { ok: true, admittedAccountTxCount: 1 },
    });
    expect(result.generatedAdmissions[0]?.input.txs[0]?.data).toMatchObject({
      reason: expect.stringContaining('forward_failed:'),
    });
    expect(result.proposals.map(row => row.accountId)).toEqual([downstream, upstream]);
  });
});

const crossJWorkerFixture = (reciprocal: boolean, useRegisteredLazyHub = false) => {
  const env = createEmptyEnv('worker-cross-j-opening');
  env.quietRuntimeLogs = true;
  env.state.timestamp = 1_000;
  const sourceJ = makeJurisdiction('source-opening', 31_337, '55', '66');
  const targetJ = makeJurisdiction('target-opening', 31_338, '57', '68');
  for (const jurisdiction of [sourceJ, targetJ]) {
    const replica = createJReplica(env, jurisdiction.name, jurisdiction.depositoryAddress);
    replica.chainId = jurisdiction.chainId;
    replica.contracts = { ...replica.contracts, depository: jurisdiction.depositoryAddress,
      entityRegistry: jurisdiction.entityRegistryAddress, account: addr('77'), clauseEvaluator: addr('88') };
  }
  const sourceUser = entity('11');
  const sourceHub = entity('22');
  const targetUser = entity('44');
  const sourceSigner = addr('52');
  const signerId = useRegisteredLazyHub ? registerTestSigner(env, 'case7-lazy-hub') : addr('53');
  const targetHub = useRegisteredLazyHub ? generateLazyEntityId([signerId], 1n).toLowerCase() : entity('33');
  const state = makeState(targetHub, signerId, targetJ, targetUser);
  const sibling = makeState(sourceHub, sourceSigner, sourceJ, sourceUser);
  const account = getEntityAccountForWrite(state.accounts, targetUser);
  const siblingAccount = getEntityAccountForWrite(sibling.accounts, sourceUser);
  if (!account || !siblingAccount) throw new Error('WORKER_CROSS_J_ACCOUNT_MISSING');
  const txs: AccountTx[] = [];
  for (let index = 0; index < 9; index += 1) {
    const route = { ...buildPreparedCrossJurisdictionRoute({
      orderId: `opening-${index}`, makerEntityId: sourceUser, hubEntityId: sourceHub,
      sourceSignerId: addr('51'), sourceHubSignerId: sourceSigner,
      targetHubSignerId: signerId, targetSignerId: addr('54'),
      sourceDisputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
      targetDisputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
      source: { jurisdiction: jref(sourceJ), entityId: sourceUser,
        counterpartyEntityId: sourceHub, tokenId: 1, amount: 10n },
      target: { jurisdiction: jref(targetJ), entityId: targetHub,
        counterpartyEntityId: targetUser, tokenId: 1, amount: 9n },
      status: 'intent', createdAt: 1_000, updatedAt: 1_000, expiresAt: 61_000,
    }, { runtimeSeed: env.runtimeSeed, now: 1_000 }), status: 'resting' as const };
    for (const leg of ['source', 'target'] as const) {
      const pull = leg === 'source' ? route.sourcePull : route.targetPull;
      if (!pull) throw new Error('WORKER_CROSS_J_PULL_MISSING');
      const tx: AccountTx = { type: 'cross_pull_lock', data: {
        pullId: pull.pullId, tokenId: pull.tokenId, amount: pull.signedAmount,
        fullHash: pull.fullHash, partialRoot: pull.partialRoot, deadline: pull.deadline,
        crossJurisdiction: buildCrossJurisdictionPullBinding(route, leg), crossJurisdictionRoute: route,
      } };
      if (leg === 'target') txs.push(tx);
      else if (reciprocal) siblingAccount.mempool.push(tx);
    }
  }
  addReplica(env, sibling, sourceSigner);
  return { env, state, account, signerId, txs, accountId: targetUser };
};

describe('TS worker cross-j opening cohort', () => {
  test('failed htlc_lock continuation preserves a waiting cross_pull_lock cohort', async () => {
    const { env, state, account, signerId, txs, accountId } = crossJWorkerFixture(false);
    const downstream = entity('99');
    const jurisdiction = state.config.jurisdiction;
    if (!jurisdiction) throw new Error('WORKER_CROSS_J_JURISDICTION_MISSING');
    openWritableEntityAccounts(state).set(downstream, makeAccount(state.entityId, downstream, jurisdiction));
    const downstreamAccount = getEntityAccountForWrite(state.accounts, downstream);
    const delta = account.state.deltas.get(1);
    if (!downstreamAccount || !delta) throw new Error('WORKER_CROSS_J_FOLLOWUP_ACCOUNT_MISSING');
    const hashlock = `0x${'5a'.repeat(32)}`;
    putTestAccountDelta(account, { ...delta, rightHold: 10n });
    account.state.locks = account.state.locks.updated(hashlock, { lockId: hashlock, hashlock,
      timelock: 100_000n, revealBeforeHeight: 200, amount: 10n, tokenId: 1,
      senderIsLeft: false, createdHeight: 1, createdTimestamp: state.timestamp });
    state.paybook.entries.set(hashlock, { hashlock, tokenId: 1, amount: 10n,
      inboundEntity: accountId, outboundEntity: downstream, pendingFee: 1n, createdTimestamp: state.timestamp });
    const authority = new TsAccountWorkerAuthority(env, 1);
    const common = { ownerEntityId: state.entityId, ownerSignerId: signerId,
      unsupportedEntityTxTypes: [], occurrence: { kind: 'runtime-input' as const, inputIndex: 0 }, deferProposal: false };
    try {
      await authority.provider.executeAccountInboundBatch({ ...common,
        expectedAccountsRoot: state.accounts.rootHash(), entityState: state, entityContext: undefined, requests: [] });
      const expired: AccountTx = { type: 'htlc_lock', data: { lockId: hashlock, hashlock,
        timelock: 999n, revealBeforeHeight: 200, amount: 10n, tokenId: 1 } };
      const result = await authority.provider.executeAccountOutboundBatch({ ...common,
        entityState: state, entityHeight: 1, accountForWrite: id => getEntityAccountForWrite(state.accounts, id),
        admissions: [{ account, txs }, { account: downstreamAccount, txs: [expired] }].map(row => ({
          account: row.account, input: { kind: 'enqueue' as const, txs: row.txs },
          entityTimestamp: 1_000, finalizedJHeight: 0 })),
        proposals: [account, downstreamAccount].map(account => ({
          account, timestamp: 1_000, jHeight: 0, entityTimestamp: 1_000, finalizedJHeight: 0,
        })), envelopeUpdates: [], materializeAccountIds: [] });
      expect(result.generatedAdmissions).toHaveLength(1);
      expect(result.proposals.map(row => row.accountId)).toEqual([downstream, accountId]);
      // The refund does not wait for the opening's reciprocal leg.
      expect(account.pendingFrame?.accountTxs.map(tx => tx.type)).toEqual(['htlc_resolve']);
      expect(account.mempool).toEqual(txs);
    } finally {
      await authority.close();
    }
  });

  for (const workers of [1, 4]) {
    for (const reciprocal of [false, true]) {
      test(`W${workers} cross_pull_lock ${reciprocal ? 'selects one of nine admitted orders' : 'waits for reciprocal opening'}`, async () => {
        const fixture = crossJWorkerFixture(reciprocal);
        const { env, state, account, signerId, txs, accountId } = fixture;
        const authority = new TsAccountWorkerAuthority(env, workers);
        const common = { ownerEntityId: state.entityId, ownerSignerId: signerId,
          unsupportedEntityTxTypes: [], occurrence: { kind: 'runtime-input' as const, inputIndex: 0 },
          deferProposal: false };
        try {
          await authority.provider.executeAccountInboundBatch({ ...common,
            expectedAccountsRoot: state.accounts.rootHash(), entityState: state,
            entityContext: undefined, requests: [] });
          const result = await authority.provider.executeAccountOutboundBatch({ ...common,
            entityState: state, entityHeight: 1,
            accountForWrite: id => getEntityAccountForWrite(state.accounts, id),
            admissions: [{ account,
              input: { kind: 'enqueue', txs }, entityTimestamp: 1_000, finalizedJHeight: 0 }],
            proposals: [{ account, timestamp: 1_000,
              jHeight: 0, entityTimestamp: 1_000, finalizedJHeight: 0 }],
            envelopeUpdates: [], materializeAccountIds: [] });
          if (!reciprocal) {
            expect(result.proposals).toHaveLength(0);
            expect(account.pendingFrame).toBeUndefined();
            expect(account.mempool).toHaveLength(9);
            expect(selectCrossJOpeningAccountProposalTxs(env, state, account)).toBeNull();
          } else {
            const proposal = result.proposals[0]?.result;
            expect(proposal?.ok && proposal.outcome).toBe('proposed');
            expect(account.pendingFrame?.accountTxs).toEqual([txs[0]]);
            expect(account.mempool).toEqual(txs.slice(1));
            expect(result.proposals.map(row => row.accountId)).toEqual([accountId]);
          }
        } finally {
          await authority.close();
        }
      });
    }
  }
});

describe('W0 vs W1 vs W4 authority parity on failed HTLC continuations', () => {
  const seedInboundHtlc = (
    state: ReturnType<typeof makeState>,
    inboundId: string,
    outboundId: string,
    hashlock: string,
  ) => {
    const inbound = getEntityAccountForWrite(state.accounts, inboundId);
    const delta = inbound?.state.deltas.get(1);
    if (!inbound || !delta) throw new Error(`INBOUND_ACCOUNT_MISSING:${inboundId}`);
    putTestAccountDelta(inbound, { ...delta, rightHold: delta.rightHold + 10n });
    inbound.state.locks = inbound.state.locks.updated(hashlock, {
      lockId: hashlock, hashlock, timelock: 100_000n, revealBeforeHeight: 200,
      amount: 10n, tokenId: 1, senderIsLeft: false, createdHeight: 1, createdTimestamp: state.timestamp,
    });
    state.paybook.entries.set(hashlock, {
      hashlock, tokenId: 1, amount: 10n, inboundEntity: inboundId, outboundEntity: outboundId,
      pendingFee: 1n, createdTimestamp: state.timestamp,
    });
  };

  const expiredLockTx = (hashlock: string): AccountTx => ({
    type: 'htlc_lock',
    data: { lockId: hashlock, hashlock, timelock: 999n, revealBeforeHeight: 200, amount: 10n, tokenId: 1 },
  });

  const makeDepositTx = (tokenId = 1): AccountTx => ({
    type: 'htlc_lock',
    data: {
      lockId: `0x${'cc'.repeat(32)}`, hashlock: `0x${'cc'.repeat(32)}`,
      timelock: 100_000n, revealBeforeHeight: 200, amount: 1n, tokenId,
    },
  });

  const runEntityFrameWithWorkers = async (
    build: () => {
      env: ReturnType<typeof createEmptyEnv>;
      state: ReturnType<typeof makeState>;
      signerId: string;
      entityTxs?: EntityTx[];
      timestamp?: number;
    },
    workers: number,
  ) => {
    const { env, state, signerId, entityTxs = [], timestamp = 1_000 } = build();
    const authority = workers > 0 ? new TsAccountWorkerAuthority(env, workers) : null;
    try {
      const applied = await runAccountAuthorityEntityStage(
        env,
        authority
          ? {
              ownerEntityId: state.entityId,
              ownerSignerId: signerId,
              provider: authority.provider,
              occurrence: { kind: 'runtime-input', inputIndex: 0 },
              deferProposal: false,
            }
          : null,
        () => applyEntityFrameWithMaterializedTestInfraContext(env, state, entityTxs, timestamp),
      );
      return {
        root: computeCanonicalEntityConsensusStateHash(applied.newState),
        outputs: applied.outputs.map(out => ({
          entityId: out.entityId,
          types: out.entityTxs.map(tx => tx.type === 'accountInput'
            ? (tx.data.proposal ? tx.data.proposal.frame.accountTxs.map(t => t.type) : tx.data.kind)
            : tx.type),
        })),
        applied,
      };
    } finally {
      await authority?.close();
    }
  };

  test('W4 reuses a locally verified proposal until the next Account write', async () => {
    const build = () => {
      const f = crossJWorkerFixture(false);
      putTestAccountDelta(f.account, { ...f.account.state.deltas.get(1)!, collateral: 100n });
      f.account.mempool.push(makeDepositTx());
      return f;
    };
    const inline = await runEntityFrameWithWorkers(build, 0);
    const f = build();
    const hash = engineAccountValueHash(f.state.entityId);
    let proposedLeafReads = 0;
    f.state.accounts = PersistentEntityAccountMap.fromEntries(f.state.accounts, f.state.entityId, account => {
      if (account.pendingFrame) proposedLeafReads++;
      return hash(account);
    });
    const { applied, root } = await runEntityFrameWithWorkers(() => f, 4);
    const state = applied.newState;
    expect(state.accounts.get(f.accountId)?.pendingFrame?.accountTxs).toEqual([makeDepositTx()]);
    expect(state.accounts.get(f.accountId)?.mempool).toEqual([]);
    expect(applied.outputs).toEqual(inline.applied.outputs);
    expect(applied.storageChanges).toEqual(inline.applied.storageChanges);
    expect(root).toBe(inline.root);
    expect(root).toBe(computeCanonicalEntityConsensusStateHashCold(state));
    expect(peekEngineAccountLeaf(state.entityId, f.accountId)).toBeUndefined();
    expect(proposedLeafReads).toBe(RSCORE_CUTOVER_VERIFY ? 1 : 2);

    const { rebalance } = getEntityAccountForWrite(state.accounts, f.accountId)!.shadow;
    rebalance.submittedAtByToken = requirePersistentAccountStateMap(
      rebalance.submittedAtByToken, 'rebalanceShadowSubmitted',
    ).updated(1, 900);
    const updated = computeCanonicalEntityConsensusStateHash(state);
    expect(updated).not.toBe(root);
    expect(updated).toBe(computeCanonicalEntityConsensusStateHashCold(state));
  });

  test('case 1: [waitingAccount, downstream] unblocks waitingAccount at tail with W0===W1===W4', async () => {
    const build = () => {
      const f = crossJWorkerFixture(false);
      const downstream = entity('99');
      const j = f.state.config.jurisdiction!;
      openWritableEntityAccounts(f.state).set(downstream, makeAccount(f.state.entityId, downstream, j));
      const hashlock = `0x${'5a'.repeat(32)}`;
      seedInboundHtlc(f.state, f.accountId, downstream, hashlock);
      f.account.mempool.push(...f.txs);
      getEntityAccountForWrite(f.state.accounts, downstream)!.mempool.push(expiredLockTx(hashlock));
      return { env: f.env, state: f.state, signerId: f.signerId };
    };
    const w0 = await runEntityFrameWithWorkers(build, 0);
    const w1 = await runEntityFrameWithWorkers(build, 1);
    const w4 = await runEntityFrameWithWorkers(build, 4);
    expect(w0.outputs.length).toBeGreaterThanOrEqual(1);
    expect(w0.outputs.some(out => out.types.some(t => Array.isArray(t) && t.includes('htlc_resolve')))).toBe(true);
    expect(w1.outputs).toEqual(w0.outputs);
    expect(w4.outputs).toEqual(w0.outputs);
    expect(w1.root).toBe(w0.root);
    expect(w4.root).toBe(w0.root);
  });

  test('case 2: [A0 fails -> A1, A1 has T1] bundles [T1, followup] in one frame (W0===W1===W4)', async () => {
    const build = () => {
      const env = createEmptyEnv('parity-case-2');
      env.quietRuntimeLogs = true;
      env.state.timestamp = 1_000;
      const j = makeJurisdiction('p2', 31_337, '55', '66');
      const jr = createJReplica(env, j.name, j.depositoryAddress);
      jr.chainId = j.chainId;
      jr.contracts = { ...jr.contracts, depository: j.depositoryAddress, entityRegistry: j.entityRegistryAddress,
        account: addr('77'), clauseEvaluator: addr('88') };
      const owner = entity('01');
      const a0 = entity('11');
      const a1 = entity('22');
      const signerId = addr('53');
      const state = makeState(owner, signerId, j, a0);
      openWritableEntityAccounts(state).set(a1, makeAccount(owner, a1, j));
      const h = `0x${'6b'.repeat(32)}`;
      seedInboundHtlc(state, a1, a0, h);
      getEntityAccountForWrite(state.accounts, a0)!.mempool.push(expiredLockTx(h));
      const a1Acc = getEntityAccountForWrite(state.accounts, a1)!;
      const d1 = a1Acc.state.deltas.get(1)!;
      putTestAccountDelta(a1Acc, { ...d1, collateral: 100n });
      a1Acc.mempool.push(makeDepositTx(1));
      return { env, state, signerId };
    };
    const w0 = await runEntityFrameWithWorkers(build, 0);
    const w1 = await runEntityFrameWithWorkers(build, 1);
    const w4 = await runEntityFrameWithWorkers(build, 4);
    expect(w0.outputs.map(o => o.entityId)).toEqual([entity('22')]);
    expect(w0.outputs[0]?.types[0]).toContain('htlc_resolve');
    expect(w1.outputs).toEqual(w0.outputs);
    expect(w4.outputs).toEqual(w0.outputs);
    expect(w1.root).toBe(w0.root);
    expect(w4.root).toBe(w0.root);
  });

  test('case 3: [A0 fails -> A1(waiting), A1, A2] proposes [A0, A1, A2] inline (W0===W1===W4)', async () => {
    const build = () => {
      const f = crossJWorkerFixture(false);
      const a0 = entity('10');
      const a2 = entity('99');
      const j = f.state.config.jurisdiction!;
      const accounts = openWritableEntityAccounts(f.state);
      accounts.set(a0, makeAccount(f.state.entityId, a0, j));
      accounts.set(a2, makeAccount(f.state.entityId, a2, j));
      const h = `0x${'7c'.repeat(32)}`;
      seedInboundHtlc(f.state, f.accountId, a0, h);
      getEntityAccountForWrite(f.state.accounts, a0)!.mempool.push(expiredLockTx(h));
      f.account.mempool.push(...f.txs);
      const a2Acc = getEntityAccountForWrite(f.state.accounts, a2)!;
      putTestAccountDelta(a2Acc, { ...a2Acc.state.deltas.get(1)!, collateral: 100n });
      a2Acc.mempool.push(makeDepositTx(1));
      return { env: f.env, state: f.state, signerId: f.signerId };
    };
    const w0 = await runEntityFrameWithWorkers(build, 0);
    const w1 = await runEntityFrameWithWorkers(build, 1);
    const w4 = await runEntityFrameWithWorkers(build, 4);
    expect(w0.outputs.length).toBeGreaterThanOrEqual(1);
    expect(w0.outputs.some(out => out.types.some(t => Array.isArray(t) && t.includes('htlc_resolve')))).toBe(true);
    expect(w1.outputs).toEqual(w0.outputs);
    expect(w4.outputs).toEqual(w0.outputs);
    expect(w1.root).toBe(w0.root);
    expect(w4.root).toBe(w0.root);
  });

  test('case 4: [A0 fails -> A1, A1(waiting), A2 fails -> A1] emits followup0 and defers followup2 (W0===W1===W4)', async () => {
    const build = () => {
      const f = crossJWorkerFixture(false);
      const a0 = entity('10');
      const a2 = entity('99');
      const j = f.state.config.jurisdiction!;
      const accounts = openWritableEntityAccounts(f.state);
      accounts.set(a0, makeAccount(f.state.entityId, a0, j));
      accounts.set(a2, makeAccount(f.state.entityId, a2, j));
      const h0 = `0x${'8d'.repeat(32)}`;
      const h2 = `0x${'9e'.repeat(32)}`;
      seedInboundHtlc(f.state, f.accountId, a0, h0);
      seedInboundHtlc(f.state, f.accountId, a2, h2);
      getEntityAccountForWrite(f.state.accounts, a0)!.mempool.push(expiredLockTx(h0));
      f.account.mempool.push(...f.txs);
      getEntityAccountForWrite(f.state.accounts, a2)!.mempool.push(expiredLockTx(h2));
      return { env: f.env, state: f.state, signerId: f.signerId };
    };
    const w0 = await runEntityFrameWithWorkers(build, 0);
    const w1 = await runEntityFrameWithWorkers(build, 1);
    const w4 = await runEntityFrameWithWorkers(build, 4);
    expect(w0.outputs.length).toBeGreaterThanOrEqual(1);
    expect(w1.outputs).toEqual(w0.outputs);
    expect(w4.outputs).toEqual(w0.outputs);
    expect(w1.root).toBe(w0.root);
    expect(w4.root).toBe(w0.root);
    const a1MempoolW0 = w0.applied.newState.accounts.get(entity('44'))?.mempool.map(tx => tx.type) ?? [];
    const a1MempoolW1 = w1.applied.newState.accounts.get(entity('44'))?.mempool.map(tx => tx.type) ?? [];
    const a1MempoolW4 = w4.applied.newState.accounts.get(entity('44'))?.mempool.map(tx => tx.type) ?? [];
    expect(a1MempoolW1).toEqual(a1MempoolW0);
    expect(a1MempoolW4).toEqual(a1MempoolW0);
    expect(a1MempoolW0).toContain('htlc_resolve');
  });

  test('case 5: multi-hop failure [P0(waiting + expired h2 -> P1), P1, P2(fails h1 -> P0)] matches W0===W1===W4', async () => {
    const build = () => {
      const f = crossJWorkerFixture(false);
      const p1 = entity('50');
      const p2 = entity('99');
      const j = f.state.config.jurisdiction!;
      const accounts = openWritableEntityAccounts(f.state);
      accounts.set(p1, makeAccount(f.state.entityId, p1, j));
      accounts.set(p2, makeAccount(f.state.entityId, p2, j));
      const h1 = `0x${'a1'.repeat(32)}`;
      const h2 = `0x${'b2'.repeat(32)}`;
      seedInboundHtlc(f.state, f.accountId, p2, h1);
      seedInboundHtlc(f.state, p1, f.accountId, h2);
      f.account.mempool.push(...f.txs, expiredLockTx(h2));
      getEntityAccountForWrite(f.state.accounts, p2)!.mempool.push(expiredLockTx(h1));
      return { env: f.env, state: f.state, signerId: f.signerId };
    };
    const w0 = await runEntityFrameWithWorkers(build, 0);
    const w1 = await runEntityFrameWithWorkers(build, 1);
    const w4 = await runEntityFrameWithWorkers(build, 4);
    expect(w0.outputs.map(o => o.entityId)).toEqual([entity('50')]);
    expect(w0.outputs[0]?.types[0]).toEqual(['htlc_resolve']);
    expect(w1.outputs).toEqual(w0.outputs);
    expect(w4.outputs).toEqual(w0.outputs);
    expect(w1.root).toBe(w0.root);
    expect(w4.root).toBe(w0.root);
  });

  test('case 6: duplicate hashlock failure emits one follow-up with W0===W1===W4', async () => {
    const build = () => {
      const f = crossJWorkerFixture(false);
      const downstream = entity('99');
      const j = f.state.config.jurisdiction!;
      openWritableEntityAccounts(f.state).set(downstream, makeAccount(f.state.entityId, downstream, j));
      const h = `0x${'d4'.repeat(32)}`;
      seedInboundHtlc(f.state, f.accountId, downstream, h);
      getEntityAccountForWrite(f.state.accounts, downstream)!.mempool.push(expiredLockTx(h), expiredLockTx(h));
      return { env: f.env, state: f.state, signerId: f.signerId };
    };
    const w0 = await runEntityFrameWithWorkers(build, 0);
    const w1 = await runEntityFrameWithWorkers(build, 1);
    const w4 = await runEntityFrameWithWorkers(build, 4);
    expect(w0.outputs.map(o => o.entityId)).toEqual([entity('44')]);
    expect(w0.outputs[0]?.types[0]).toEqual(['htlc_resolve']);
    expect(w1.outputs).toEqual(w0.outputs);
    expect(w4.outputs).toEqual(w0.outputs);
    expect(w1.root).toBe(w0.root);
    expect(w4.root).toBe(w0.root);
  });

  test('case 7: fast-path outbound admission onto waiting cross_pull_lock account is never deferred', async () => {
    for (const workers of [1, 4]) {
      const f = crossJWorkerFixture(false);
      f.account.mempool.push(...f.txs);
      const delta = f.account.state.deltas.get(1)!;
      putTestAccountDelta(f.account, { ...delta, collateral: 100n });
      const depositTx = makeDepositTx(1);
      const authority = new TsAccountWorkerAuthority(f.env, workers);
      const common = {
        ownerEntityId: f.state.entityId, ownerSignerId: f.signerId,
        unsupportedEntityTxTypes: [], occurrence: { kind: 'runtime-input' as const, inputIndex: 0 },
        deferProposal: false,
      };
      try {
        await authority.provider.executeAccountInboundBatch({
          ...common, expectedAccountsRoot: f.state.accounts.rootHash(),
          entityState: f.state, entityContext: undefined, requests: [],
        });
        const result = await authority.provider.executeAccountOutboundBatch({
          ...common, entityState: f.state, entityHeight: 1,
          accountForWrite: id => getEntityAccountForWrite(f.state.accounts, id),
          admissions: [{ account: f.account, input: { kind: 'enqueue', txs: [depositTx] },
            entityTimestamp: 1_000, finalizedJHeight: 0 }],
          proposals: [{ account: f.account, timestamp: 1_000,
            jHeight: 0, entityTimestamp: 1_000, finalizedJHeight: 0 }],
          envelopeUpdates: [], materializeAccountIds: [],
        });
        expect(result.deferredWave1AccountIds).toBeUndefined();
        expect(result.proposals).toHaveLength(1);
        const prop = result.proposals[0]?.result;
        expect(prop?.ok && prop.outcome).toBe('proposed');
        expect(f.account.pendingFrame?.accountTxs).toEqual([depositTx]);
        expect(f.account.mempool).toEqual(f.txs);
      } finally {
        await authority.close();
      }
    }

    const buildEntity = () => {
      const f = crossJWorkerFixture(false, true);
      const h = `0x${'e5'.repeat(32)}`;
      const delta = f.account.state.deltas.get(1)!;
      putTestAccountDelta(f.account, { ...delta, rightHold: delta.rightHold + 10n });
      f.account.state.locks = f.account.state.locks.updated(h, {
        lockId: h, hashlock: h, timelock: 1_500n, revealBeforeHeight: 200,
        amount: 10n, tokenId: 1, senderIsLeft: false, createdHeight: 1, createdTimestamp: f.state.timestamp,
      });
      f.account.mempool.push(...f.txs);
      const entityTxs = prepareLocallyAuthoredEntityTxs(f.env, f.state, f.signerId, [{
        type: 'processHtlcTimeouts',
        data: { expiredLocks: [{ accountId: f.accountId, lockId: h }] },
      }]);
      return { env: f.env, state: f.state, signerId: f.signerId, entityTxs, timestamp: 2_000 };
    };
    const w0 = await runEntityFrameWithWorkers(buildEntity, 0);
    const w1 = await runEntityFrameWithWorkers(buildEntity, 1);
    const w4 = await runEntityFrameWithWorkers(buildEntity, 4);
    expect(w0.outputs.map(o => o.entityId)).toEqual([entity('44')]);
    expect(w0.outputs[0]?.types[0]).toEqual(['htlc_resolve']);
    expect(w1.outputs).toEqual(w0.outputs);
    expect(w4.outputs).toEqual(w0.outputs);
    expect(w1.root).toBe(w0.root);
    expect(w4.root).toBe(w0.root);
  });

  test('case 8: force:true waiting cross_pull_lock account records deferral before peer failure mutates mempool', async () => {
    for (const workers of [1, 4]) {
      const f = crossJWorkerFixture(false);
      const downstream = entity('99');
      const j = f.state.config.jurisdiction!;
      openWritableEntityAccounts(f.state).set(downstream, makeAccount(f.state.entityId, downstream, j));
      const downstreamAccount = getEntityAccountForWrite(f.state.accounts, downstream)!;
      const hashlock = `0x${'f6'.repeat(32)}`;
      seedInboundHtlc(f.state, f.accountId, downstream, hashlock);
      f.account.mempool.push(...f.txs);
      const authority = new TsAccountWorkerAuthority(f.env, workers);
      const common = {
        ownerEntityId: f.state.entityId, ownerSignerId: f.signerId,
        unsupportedEntityTxTypes: [], occurrence: { kind: 'runtime-input' as const, inputIndex: 0 },
        deferProposal: false,
      };
      try {
        await authority.provider.executeAccountInboundBatch({
          ...common, expectedAccountsRoot: f.state.accounts.rootHash(),
          entityState: f.state, entityContext: undefined, requests: [],
        });
        const result = await authority.provider.executeAccountOutboundBatch({
          ...common, entityState: f.state, entityHeight: 1,
          accountForWrite: id => getEntityAccountForWrite(f.state.accounts, id),
          admissions: [{ account: downstreamAccount, input: { kind: 'enqueue', txs: [expiredLockTx(hashlock)] },
            entityTimestamp: 1_000, finalizedJHeight: 0 }],
          proposals: [
            { account: f.account, force: true, timestamp: 1_000,
              jHeight: 0, entityTimestamp: 1_000, finalizedJHeight: 0 },
            { account: downstreamAccount, timestamp: 1_000,
              jHeight: 0, entityTimestamp: 1_000, finalizedJHeight: 0 },
          ],
          envelopeUpdates: [], materializeAccountIds: [],
        });
        expect(result.deferredWave1AccountIds).toEqual([f.accountId]);
        expect(result.proposals.map(r => r.accountId)).toEqual([downstream]);
        expect(f.account.pendingFrame).toBeUndefined();
        expect(f.account.mempool.map(tx => tx.type)).toEqual([...f.txs.map(tx => tx.type), 'htlc_resolve']);
      } finally {
        await authority.close();
      }
    }
  });
});
