import { expect, test } from 'bun:test';
import { createEmptyEnv } from '../../../runtime';
import { initCrontab, scheduleHook } from '../../../entity/scheduler';
import { awaitsOnChainReveal } from '../../../entity/scheduler/derived-deadlines';
import { admitDisputeFinalize } from '../../../entity/tx/handlers/dispute/finalize-admission';
import { createBookIntentProgram } from '../../../entity/books/book-intents';
import { PersistentAccountStateMap } from '../../../account/state/persistent-state-map';
import { handleScheduledWakeEntityTx } from '../../../entity/tx/handlers/system/scheduled-wake';
import { initJBatch } from '../../../jurisdiction/machine/batch';
import { buildAccountProofBodyFromJurisdictions } from '../../../account/consensus/helpers';
import awaitedReveals from '../../../../rscore/fixtures/dispute-end-awaits-reveal-v1.json';
import { addr, entity, installJurisdictions, makeJurisdiction, makeState, markPeerSigned, openWritableEntityAccounts } from '../../helpers/cross-j';

// Mirrors scheduler_runtime::execute::tests::mixed_dispute_deadlines_*.
// The ids, rather than Account iteration order, decide same-timestamp prepares.
const owner = entity('01');
const pullPeer = entity('02');
const ackPeer = entity('03');
const hashlock = entity('04');
const signer = addr('31');
const jurisdiction = makeJurisdiction('mixed-deadlines', 31337, '21', '22');

const finalizePeer = entity('06');

async function runMixedWake(queuedStarts: number, hookAt = 1000, ackAt = 1000, { finalize = false, sentPending = false, held = false } = {}) {
  const env = createEmptyEnv('mixed-deadlines');
  installJurisdictions(env, jurisdiction);
  const state = makeState(owner, signer, jurisdiction, pullPeer);
  const accounts = openWritableEntityAccounts(state);
  const pullAccount = accounts.getForWrite(pullPeer)!;
  pullAccount.status = 'dispute_preparing';
  pullAccount.disputePrepare = { startedAt: 1, readyAfter: 1, reason: 'pull-retry' };
  const ackAccount = openWritableEntityAccounts(makeState(owner, signer, jurisdiction, ackPeer)).getForWrite(ackPeer)!;
  markPeerSigned(ackAccount);
  ackAccount.state.locks = PersistentAccountStateMap.fromEntries('locks', [[hashlock, {
    lockId: hashlock, hashlock, tokenId: 1, amount: 1n, timelock: 300_000n,
    revealBeforeHeight: 1, senderIsLeft: true, createdHeight: 1, createdTimestamp: 1,
  }]]);
  accounts.set(ackPeer, ackAccount);
  state.paybook.entries.set(hashlock, {
    hashlock, tokenId: 1, amount: 1n, inboundEntity: ackPeer, createdTimestamp: 1,
    secret: entity('05'), secretAckPending: true, secretAckStartedAt: 1, secretAckDeadlineAt: ackAt,
  });
  state.timestamp = 1000;
  state.leaderState = { view: 0, activeValidatorId: signer, changedAtHeight: 0 };
  state.crontabState = initCrontab();
  scheduleHook(state.crontabState, { id: `dispute-deadline:${pullPeer}`, triggerAt: hookAt,
    type: 'dispute_deadline', data: { accountId: pullPeer } });
  state.jBatchState = initJBatch();
  const proof = buildAccountProofBodyFromJurisdictions(env.state, pullAccount);
  for (let i = 0; i < queuedStarts; i++) state.jBatchState.batch.disputeStarts.push({
    counterentity: entity((0x10 + i).toString(16)), nonce: 1, proposerIsLeft: true,
    proofbodyHash: proof.proofBodyHash, initialProofbody: proof.proofBodyStruct,
    watchSeed: proof.proofBodyStruct.watchSeed, sig: '0x', starterInitialArguments: '0x',
    starterCounterArguments: '0x', starterCounterProofbodyHash: entity('00'),
  });
  if (finalize) {
    const account = openWritableEntityAccounts(makeState(owner, signer, jurisdiction, finalizePeer)).getForWrite(finalizePeer)!;
    account.status = 'disputed';
    account.activeDispute = {
      startedByLeft: true, initialProofbodyHash: entity('07'), initialNonce: 1, initialProposerIsLeft: true,
      disputeTimeout: 1, observedOnChain: true, starterInitialArguments: '0x', starterCounterArguments: '0x',
    } as NonNullable<typeof account.activeDispute>;
    accounts.set(finalizePeer, account);
    scheduleHook(state.crontabState, { id: `dispute-deadline:${finalizePeer}`, triggerAt: hookAt,
      type: 'dispute_deadline', data: { accountId: finalizePeer } });
  }
  if (sentPending) state.jBatchState.sentBatch = {
    batch: initJBatch().batch, encodedBatch: '0x', batchHash: entity('08'),
    entityNonce: 1, firstSubmittedAt: 1, lastSubmittedAt: 1, submitAttempts: 1,
  };
  const book = createBookIntentProgram().openSlot();
  const result = await handleScheduledWakeEntityTx(env, state, {
    type: 'scheduledWake', data: { version: 1, proposerSignerId: signer,
      dueAt: Math.min(hookAt, ackAt), jobs: [{ kind: 'hook', id: ackAt < hookAt ? `htlc-secret-ack:${hashlock}` : `dispute-deadline:${pullPeer}`, dueAt: Math.min(hookAt, ackAt) },
        ...finalize ? [{ kind: 'hook' as const, id: `dispute-deadline:${finalizePeer}${held ? awaitedReveals.heldJobSuffix : ''}`, dueAt: hookAt }] : []] },
  }, false, book);
  const peers = result.approvedEntityTxs?.flatMap(tx => tx.type === 'prepareDispute' ? [tx.data.counterpartyEntityId] : []) ?? [];
  return { peers, txTypes: result.approvedEntityTxs?.map(tx => tx.type) ?? [],
    finalizeAgainAt: state.crontabState.hooks.get(`dispute-deadline:${finalizePeer}`)?.triggerAt,
    resumesAfterReceipt: state.jBatchState.autoBroadcastDraft === true,
    deadline: book.getPaybookEntry(state, hashlock)!.secretAckDeadlineAt };
}

test('mixed dispute deadlines use (triggerAt, id) for one wake', async () => {
  expect((await runMixedWake(0)).peers).toEqual([pullPeer, ackPeer]);
  expect((await runMixedWake(0, 1000, 999)).peers).toEqual([ackPeer, pullPeer]);
  expect((await runMixedWake(0, 999, 1000)).peers).toEqual([pullPeer, ackPeer]);
});

test('mixed dispute deadlines count the hook prepare before deferring a secret ACK', async () => {
  // R2B-1: disputeStartsFull advances both secretAckStartedAt and secretAckDeadlineAt by 1_000 ms (timestamp 1000 -> 2000).
  expect(await runMixedWake(7)).toMatchObject({ peers: [pullPeer], deadline: 2000 });
});

test('a start and a finalization due in one wake share one trailing broadcast', async () => {
  const { txTypes } = await runMixedWake(0, 1000, 1000, { finalize: true });
  expect(txTypes).toEqual(['prepareDispute', 'prepareDispute', 'disputeFinalize', 'j_broadcast']);
});

// The Runtime of the leader says in the signed wake that the end would pay this Entity too little now.
test('a held end is not asked for, and everything else that is due leaves', async () => {
  const { txTypes, finalizeAgainAt } = await runMixedWake(0, 1000, 1000, { finalize: true, held: true });
  expect(txTypes).toEqual(['prepareDispute', 'prepareDispute', 'j_broadcast']);
  expect(finalizeAgainAt).toBe(1000 + awaitedReveals.heldRetryMs);
});

test('a dispute start due behind a pending batch waits for its receipt instead of rejecting the wake', async () => {
  const wake = await runMixedWake(0, 1000, 1000, { sentPending: true });
  expect(wake.txTypes).toEqual(['prepareDispute', 'prepareDispute']);
  expect(wake.resumesAfterReceipt).toBe(true);
});

test('awaitsOnChainReveal uses inclusive sub-second revealedUntilTimestamp cutoff', () => {
  const state = makeState(owner, signer, jurisdiction, ackPeer);
  const account = openWritableEntityAccounts(state).getForWrite(ackPeer)!;
  account.activeDispute = {
    startedByLeft: true,
    initialNonce: 1,
    initialProposerIsLeft: true,
    initialProofbodyHash: `0x${'01'.repeat(32)}`,
    starterInitialArguments: '0x',
    starterCounterArguments: '0x',
    disputeStartTimestamp: 10,
    disputeTimeout: 20,
    leftResponseSeconds: 5,
    rightResponseSeconds: 5,
    observedOnChain: false,
  };
  account.state.locks = new Map([[hashlock, {
    lockId: 'lock-1',
    hashlock,
    timelock: 15_500n,
    revealBeforeHeight: 100,
    amount: 10n,
    tokenId: 1,
    senderIsLeft: true,
    createdHeight: 1,
  }]]);
  const entry = {
    hashlock,
    secret: `0x${'42'.repeat(32)}`,
    inboundEntity: ackPeer,
    outboundEntity: owner,
    secretAckPending: true,
    secretAckStartedAt: 10_000,
    secretAckDeadlineAt: 12_000,
    createdTimestamp: 10_000,
  };
  // (15_500 - 1) / 1000 = 15s: eligible at 15_999ms (15s), expired at 16_000ms (16s).
  state.timestamp = 15_999;
  expect(awaitsOnChainReveal(state, account, entry)).toBe(true);
  state.timestamp = 16_000;
  expect(awaitsOnChainReveal(state, account, entry)).toBe(false);
});

test('admitDisputeFinalize re-arms dispute-deadline when readinessIssues block finalization', () => {
  const env = createEmptyEnv('readiness-rearm');
  installJurisdictions(env, jurisdiction);
  const state = makeState(owner, signer, jurisdiction, finalizePeer);
  state.timestamp = 10_000;
  state.crontabState = initCrontab();
  const accounts = openWritableEntityAccounts(state);
  const account = accounts.getForWrite(finalizePeer)!;
  account.status = 'disputed';
  account.disputePrepare = {
    startedAt: 9_000,
    readyAfter: 12_000,
    reason: 'pending-cooldown',
  };
  account.activeDispute = {
    startedByLeft: true,
    initialNonce: 1,
    initialProposerIsLeft: true,
    initialProofbodyHash: `0x${'01'.repeat(32)}`,
    starterInitialArguments: '0x',
    starterCounterArguments: '0x',
    disputeStartTimestamp: 9,
    disputeTimeout: 20,
    leftResponseSeconds: 5,
    rightResponseSeconds: 5,
    observedOnChain: true,
    observedBlockNumber: 1,
  };

  expect(admitDisputeFinalize(env, state, {
    type: 'disputeFinalize',
    data: { counterpartyEntityId: finalizePeer },
  })).toBeNull();
  const hook = state.crontabState.hooks.get(`dispute-deadline:${finalizePeer.toLowerCase()}`);
  expect(hook?.triggerAt).toBe(11_000);
});
