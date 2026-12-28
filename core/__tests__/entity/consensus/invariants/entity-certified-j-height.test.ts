import { describe, expect, test } from 'bun:test';
import { SigningKey, ZeroHash, computeAddress } from 'ethers';

import { deriveSignerKeySync, registerSignerKey } from '../../../../account/crypto';
import { handleScheduledWakeEntityTx } from '../../../../entity/tx/handlers/system/scheduled-wake';
import { handleJBroadcast } from '../../../../entity/tx/handlers/j-batch/j-broadcast';
import { handleDisputeFinalize, handleDisputeStart } from '../../../../entity/tx/handlers/dispute/index';
import { initCrontab, scheduleHook } from '../../../../entity/scheduler';
import { generateLazyEntityId } from '../../../../entity/factory';
import { computeCanonicalEntityConsensusStateHash } from '../../../../entity/consensus/state-root';
import { getEntityCertifiedJurisdictionHeight } from '../../../../jurisdiction/machine/history/height';
import { PersistentAccountStateMap } from '../../../../account/state/persistent-state-map';
import { applyJEventRange } from '../../../helpers/j-history';
import {
  buildAccountProofBody,
  createDisputeProofHashWithNonce,
} from '../../../../protocol/dispute/proof-builder';
import { createEmptyEnv } from '../../../../runtime';
import { createEntityFrameCandidateState } from '../../../../entity/state-clone';
import type { EntityState } from '../../../../entity/types';
import type { RuntimeReplica } from '../../../../runtime/types';
import type { EntityTx } from '../../../../types/entity-tx';
import { crossJCarryAfter } from '../../../../extensions/cross-j/deadlines';
import { signEntityHashes } from '../../../../hanko/signing';
import awaitedReveals from '../../../../../rscore/fixtures/dispute-end-awaits-reveal-v1.json';
import {
  addReplica,
  addr,
  entity,
  installJurisdictions,
  makeAccount,
  makeJurisdiction,
  makeState,
  openWritableEntityAccounts,
  registerTestSigner,
} from '../../../helpers/cross-j';

const hex = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString('hex')}`;

const jurisdiction = makeJurisdiction('Ethereum', 1, '11', '12');
const entityId = entity('01');
const counterpartyId = entity('02');
const signerId = addr('31');
const secondValidatorId = addr('32');

const envAt = (scannedThroughHeight: number): RuntimeReplica => {
  const env = createEmptyEnv(`certified-j-height:${scannedThroughHeight}`);
  env.state.timestamp = 1_000;
  env.quietRuntimeLogs = true;
  installJurisdictions(env, jurisdiction);
  const replica = env.state.jReplicas.get(jurisdiction.name)!;
  replica.blockNumber = BigInt(scannedThroughHeight);
  return env;
};

const baseState = (): EntityState => {
  const state = makeState(entityId, signerId, jurisdiction, counterpartyId);
  state.config.validators = [signerId, secondValidatorId];
  state.config.shares = { [signerId]: 1n, [secondValidatorId]: 1n };
  state.config.threshold = 2n;
  state.lastFinalizedJHeight = 100;
  state.timestamp = 1_000;
  return state;
};

const installDispute = (state: EntityState, timeout: number, accountId = counterpartyId): void => {
  const account = openWritableEntityAccounts(state).getForWrite(accountId)!;
  account.proofHeader.nextProofNonce = 1;
  const proof = buildAccountProofBody(account, '');
  account.activeDispute = {
    startedByLeft: true,
    initialProofbodyHash: proof.proofBodyHash,
    initialNonce: 1,
    disputeTimeout: timeout,
    jNonce: 0,
    starterInitialArguments: '0x',
    starterCounterArguments: '0x',
        starterCounterProofbodyHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
    observedOnChain: true,
    finalizeQueued: false,
  };
};

describe('two-validator replay uses Entity-certified jurisdiction height', () => {
  test('rejects disagreement between the certified anchor fields during replay', () => {
    const state = baseState();
    state.jHistoryFinality = {
      jurisdictionRef: 'ethereum',
      baseHeight: 99,
      finalizedThroughHeight: 101,
      tipBlockHash: `0x${'11'.repeat(32)}`,
      eventHistoryRoot: `0x${'22'.repeat(32)}`,
      proposerSignerId: signerId,
      proposerSignature: '0x1234',
      entityHeight: state.height,
    };
    expect(() => getEntityCertifiedJurisdictionHeight(state))
      .toThrow('ENTITY_J_FINALITY_HEIGHT_MISMATCH');
  });

  test('dispute finalize readiness is independent of validator-local scan height', async () => {
    const state = baseState();
    installDispute(state, 120);
    const tx = {
      type: 'disputeFinalize',
      data: { counterpartyEntityId: counterpartyId },
    } satisfies Extract<EntityTx, { type: 'disputeFinalize' }>;
    const lagging = await handleDisputeFinalize(createEntityFrameCandidateState(state), tx, envAt(110));
    const leading = await handleDisputeFinalize(createEntityFrameCandidateState(state), tx, envAt(130));

    expect(lagging.outputs).toEqual(leading.outputs);
    expect(lagging.newState.jBatchState?.batch.disputeFinalizations).toEqual([]);
    expect(computeCanonicalEntityConsensusStateHash(lagging.newState))
      .toBe(computeCanonicalEntityConsensusStateHash(leading.newState));
  });

  test('starter cannot use a stored peer signature to bypass the certified timeout', async () => {
    const state = baseState();
    state.timestamp = 120_001;
    installDispute(state, 120);
    const account = state.accounts.get(counterpartyId)!;
    const initialHash = account.activeDispute!.initialProofbodyHash;
    account.counterpartyDisputeProofBodyHash = initialHash;
    account.counterpartyDisputeProofNonce = 2;
    account.counterpartyDisputeProofHanko = '0x1234';
    state.lastFinalizedJHeight = 120;

    const finalized = await handleDisputeFinalize(createEntityFrameCandidateState(state), {
        type: 'disputeFinalize',
        data: { counterpartyEntityId: counterpartyId },
      }, envAt(120));
    const proof = finalized.newState.jBatchState?.batch.disputeFinalizations[0];

    expect(proof?.finalNonce).toBe(1);
    const expectedFinalBody = buildAccountProofBody(account, '').proofBodyStruct;
    expect(proof?.finalProofbody).toEqual(expectedFinalBody);
    expect(proof?.sig).toBe('0x');
    expect(proof?.initialProofbodyHash).toBe(initialHash);
    expect(proof?.submitNotBeforeTimestamp).toBe(120);
  });

  test('pull-free selected counter-proof remains locked until timeout', async () => {
    const state = baseState();
    installDispute(state, 120);
    const account = state.accounts.get(counterpartyId)!;
    const active = account.activeDispute!;
    active.startedByLeft = false;
    active.selectedCounterNonce = 2;
    active.selectedCounterProposerIsLeft = true;
    active.selectedCounterProofbodyHash = active.initialProofbodyHash;
    const tx = {
      type: 'disputeFinalize',
      data: { counterpartyEntityId: counterpartyId },
    } satisfies Extract<EntityTx, { type: 'disputeFinalize' }>;

    const early = await handleDisputeFinalize(createEntityFrameCandidateState(state), tx, envAt(120));
    expect(early.newState.jBatchState?.batch.disputeFinalizations).toEqual([]);

    state.timestamp = 120_001;
    const ready = await handleDisputeFinalize(createEntityFrameCandidateState(state), tx, envAt(120));
    expect(ready.newState.jBatchState?.batch.disputeFinalizations[0])
      .toMatchObject({ finalNonce: 2, submitNotBeforeTimestamp: 120 });
  });

  test('starter Pull-bearing initial proof waits non-starter grace in finalize and queued exit', async () => {
    const state = baseState();
    state.crontabState = initCrontab();
    const account = openWritableEntityAccounts(state).getForWrite(counterpartyId)!;
    account.state.disputeConfig = { leftResponseSeconds: 10, rightResponseSeconds: 30 };
    account.state.pulls = PersistentAccountStateMap.fromEntries('pulls', [[
      'pull-1',
      {
        pullId: 'pull-1',
        tokenId: 1,
        amount: 1n,
        fullHash: `0x${'cd'.repeat(32)}`,
        partialRoot: `0x${'ef'.repeat(32)}`,
        crossJurisdiction: {
          orderId: 'order-1',
          routeHash: `0x${'12'.repeat(32)}`,
          leg: 'source',
        },
        createdHeight: 1,
        createdTimestamp: 1,
      },
    ]]);
    account.proofHeader.nextProofNonce = 1;
    const proof = buildAccountProofBody(account, addr('99'));
    account.activeDispute = {
      startedByLeft: true,
      initialProofbodyHash: proof.proofBodyHash,
      initialNonce: 1,
      disputeStartTimestamp: 80,
      disputeTimeout: 120,
      jNonce: 0,
      starterInitialArguments: '0x',
      starterCounterArguments: '0x',
      starterCounterProofbodyHash: ZeroHash,
      observedOnChain: true,
      finalizeQueued: false,
    };

    const tx = {
      type: 'disputeFinalize',
      data: { counterpartyEntityId: counterpartyId },
    } satisfies Extract<EntityTx, { type: 'disputeFinalize' }>;

    // A Source Pull accepts evidence for one day from dispute start, then the non-starter gets 30s.
    const submitAt = 80 + 86_400 + 1 + 30;
    const submitMs = submitAt * 1_000;
    state.timestamp = submitMs - 1;
    const early = await handleDisputeFinalize(createEntityFrameCandidateState(state), tx, envAt(120));
    expect(early.newState.jBatchState?.batch.disputeFinalizations ?? []).toEqual([]);
    expect(early.newState.crontabState?.hooks.get(`dispute-deadline:${counterpartyId}`)?.triggerAt).toBe(submitMs);

    state.timestamp = submitMs;
    const ready = await handleDisputeFinalize(createEntityFrameCandidateState(state), tx, envAt(120));
    expect(ready.newState.jBatchState?.batch.disputeFinalizations[0])
      .toMatchObject({ finalNonce: 1, submitNotBeforeTimestamp: submitAt });

    // queueStartedProposalExit on observed DisputeStarted with no activeDispute must use the same clock.
    const exitEnv = envAt(1);
    const exitSigner = registerTestSigner(exitEnv, 'pull-exit-starter');
    const exitState = makeState(entityId, exitSigner, jurisdiction, counterpartyId);
    exitState.crontabState = initCrontab();
    exitState.lastFinalizedJHeight = 0;
    addReplica(exitEnv, exitState, exitSigner);
    const exitAccount = openWritableEntityAccounts(exitState).getForWrite(counterpartyId)!;
    exitAccount.state.disputeConfig = { leftResponseSeconds: 10, rightResponseSeconds: 30 };
    exitAccount.state.pulls = PersistentAccountStateMap.fromEntries('pulls', [...account.state.pulls.entries()]);
    exitAccount.pendingAccountInput = {
      kind: 'ack_frame',
      fromEntityId: entityId,
      toEntityId: counterpartyId,
      domain: exitAccount.state.domain,
      disputeConfig: exitAccount.state.disputeConfig,
      watchSeed: exitAccount.state.watchSeed,
      proposal: {
        frame: exitAccount.currentFrame,
        disputeHanko: {
          proofNonce: 1,
          proposerIsLeft: true,
          proofBodyHash: proof.proofBodyHash,
          hash: createDisputeProofHashWithNonce(
            exitAccount.state,
            proof.proofBodyHash,
            exitAccount.state.domain,
            1,
            true,
          ),
        },
      },
    };
    const event = {
      type: 'DisputeStarted' as const,
      data: {
        sender: entityId,
        counterentity: counterpartyId,
        nonce: '1',
        proposerIsLeft: true,
        proofbodyHash: proof.proofBodyHash,
        initialProofbody: proof.proofBodyStruct,
        watchSeed: proof.proofBodyStruct.watchSeed,
        starterInitialArguments: '0x',
        starterCounterArguments: '0x',
        starterCounterProofbodyHash: ZeroHash,
        disputeStartTimestamp: 80,
        disputeTimeout: 120,
        leftResponseSeconds: 10,
        rightResponseSeconds: 30,
      },
    };
    const exitResult = await applyJEventRange(
      exitState,
      {
        from: exitSigner,
        jurisdictionRef: 'ethereum',
        event,
        observedAt: 1,
        blockNumber: 1,
        blockHash: ZeroHash,
      },
      exitEnv,
    );
    expect(exitResult.newState.jBatchState?.batch.disputeFinalizations[0])
      .toMatchObject({ finalNonce: 1, submitNotBeforeTimestamp: submitAt });

    // The timeout hook must rearm for the first legal broadcast.
    const exitHook = exitResult.newState.crontabState!.hooks.get(`dispute-deadline:${counterpartyId}`)!;
    expect(exitHook).toBeDefined();
    exitResult.newState.timestamp = 120_000;
    const wakeEarly = await handleScheduledWakeEntityTx(createEntityFrameCandidateState(exitResult.newState), {
        type: 'scheduledWake',
        data: {
          version: 1,
          proposerSignerId: exitSigner,
          dueAt: 120_000,
          jobs: [{ kind: 'hook', id: exitHook.id, dueAt: 120_000 }],
        },
      }, exitEnv, { manualBroadcastInInput: false });
    expect((wakeEarly.approvedEntityTxs ?? []).filter(tx => tx.type === 'j_broadcast')).toHaveLength(0);
    const rearmedHook = wakeEarly.newState.crontabState!.hooks.get(exitHook.id)!;
    expect(rearmedHook.triggerAt).toBe(submitMs);

    wakeEarly.newState.timestamp = submitMs;
    const wakeReady = await handleScheduledWakeEntityTx(createEntityFrameCandidateState(wakeEarly.newState), {
        type: 'scheduledWake',
        data: {
          version: 1,
          proposerSignerId: exitSigner,
          dueAt: submitMs,
          jobs: [{ kind: 'hook', id: rearmedHook.id, dueAt: submitMs }],
        },
      }, exitEnv, { manualBroadcastInInput: false });
    const exitBroadcastTx = wakeReady.approvedEntityTxs?.find(tx => tx.type === 'j_broadcast');
    expect(exitBroadcastTx).toBeDefined();
    if (!exitBroadcastTx || exitBroadcastTx.type !== 'j_broadcast') {
      throw new Error('EXPECTED_EXIT_J_BROADCAST');
    }
    const broadcastResult = await handleJBroadcast(createEntityFrameCandidateState(wakeReady.newState), exitBroadcastTx, exitEnv);
    expect(broadcastResult.jOutputs).toHaveLength(1);
  });

  // An end on its way when the window of the first chain closes would keep the copy of the fill behind its nonce.
  for (const startedByLeft of [false, true]) test(`shared with Rust: an end that reads a Target Pull enters no batch before its day, started by ${startedByLeft ? 'us' : 'the hub'}`, async () => {
    const { start, timeout, leftResponseSeconds, rightResponseSeconds, carryAfter, ...ends } = awaitedReveals.queuedEnd;
    const { asked, exit } = startedByLeft ? ends.startedByUser : ends.startedByHub;
    expect([crossJCarryAfter(start), carryAfter < Math.min(asked, exit)]).toEqual([carryAfter, true]);
    const env = envAt(1);
    const signer = registerTestSigner(env, 'target-pull-end');
    const state = makeState(entityId, signer, jurisdiction, counterpartyId);
    Object.assign(state, { crontabState: initCrontab(), lastFinalizedJHeight: 0, timestamp: start * 1_000 });
    addReplica(env, state, signer);
    const account = openWritableEntityAccounts(state).getForWrite(counterpartyId)!;
    account.state.disputeConfig = { leftResponseSeconds, rightResponseSeconds };
    account.state.pulls = PersistentAccountStateMap.fromEntries('pulls', [['pull', {
      pullId: 'pull', tokenId: 1, amount: 1n, fullHash: `0x${'cd'.repeat(32)}`, partialRoot: `0x${'ef'.repeat(32)}`,
      crossJurisdiction: { orderId: 'order', routeHash: `0x${'12'.repeat(32)}`, leg: 'target' }, createdHeight: 1, createdTimestamp: 1,
    }]]);
    const { proofBodyHash, proofBodyStruct } = buildAccountProofBody(account, addr('99'));
    const [sender, counterentity] = startedByLeft ? [entityId, counterpartyId] : [counterpartyId, entityId];
    const disputed = async () => (await applyJEventRange(createEntityFrameCandidateState(state), {
      from: signer, jurisdictionRef: 'ethereum', observedAt: 1, blockNumber: 1, blockHash: ZeroHash,
      event: { type: 'DisputeStarted', data: {
        sender, counterentity, nonce: '1', proposerIsLeft: true, proofbodyHash: proofBodyHash, initialProofbody: proofBodyStruct,
        watchSeed: proofBodyStruct.watchSeed, starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofbodyHash: ZeroHash,
        disputeStartTimestamp: start, disputeTimeout: timeout, leftResponseSeconds, rightResponseSeconds,
      } },
    }, env)).newState;
    const known = await disputed();
    const askAt = async (seconds: number) => {
      const next = createEntityFrameCandidateState(known);
      next.timestamp = seconds * 1_000;
      const { newState } = await handleDisputeFinalize(createEntityFrameCandidateState(next), { type: 'disputeFinalize', data: { counterpartyEntityId: counterpartyId } }, env);
      return newState.jBatchState?.batch.disputeFinalizations.length ?? 0;
    };
    expect([await askAt(carryAfter), await askAt(asked - 1), await askAt(asked)]).toEqual([0, 0, 1]);

    // Our state is behind this body, so its exit is in the draft from the first day on. A signature takes all but that.
    openWritableEntityAccounts(state).getForWrite(counterpartyId)!.state.pulls = PersistentAccountStateMap.fromEntries('pulls', []);
    const behind = await disputed();
    expect(behind.jBatchState?.batch.disputeFinalizations).toMatchObject([{ submitNotBeforeTimestamp: exit }]);
    const signAt = async (seconds: number) => {
      const next = createEntityFrameCandidateState(behind);
      next.timestamp = seconds * 1_000;
      const { newState } = await handleJBroadcast(createEntityFrameCandidateState(next), { type: 'j_broadcast', data: {} }, env);
      return newState.jBatchState?.sentBatch?.batch.disputeFinalizations.length ?? 0;
    };
    expect([await signAt(carryAfter), await signAt(carryAfter + 1), await signAt(exit - 1), await signAt(exit)]).toEqual([0, 0, 0, 1]);
  });

  test('boundary Pull window near MAX_SAFE_INTEGER clamps wake target instead of halting runtime', async () => {
    const maxSecForMs = Math.floor(Number.MAX_SAFE_INTEGER / 1_000);
    const start = maxSecForMs - 86_400;
    const timeout = start + 10 + 30;
    const timeoutMs = timeout * 1_000;
    const state = baseState();
    state.crontabState = initCrontab();
    const account = openWritableEntityAccounts(state).getForWrite(counterpartyId)!;
    account.state.disputeConfig = { leftResponseSeconds: 10, rightResponseSeconds: 30 };
    account.state.pulls = PersistentAccountStateMap.fromEntries('pulls', [[
      'pull-boundary',
      {
        pullId: 'pull-boundary',
        tokenId: 1,
        amount: 1n,
        fullHash: `0x${'cd'.repeat(32)}`,
        partialRoot: `0x${'ef'.repeat(32)}`,
        crossJurisdiction: {
          orderId: 'order-boundary',
          routeHash: `0x${'12'.repeat(32)}`,
          leg: 'source',
        },
        createdHeight: 1,
        createdTimestamp: 1,
      },
    ]]);
    account.proofHeader.nextProofNonce = 1;
    const proof = buildAccountProofBody(account, addr('99'));
    account.activeDispute = {
      startedByLeft: true,
      initialProofbodyHash: proof.proofBodyHash,
      initialNonce: 1,
      disputeStartTimestamp: start,
      disputeTimeout: timeout,
      jNonce: 0,
      starterInitialArguments: '0x',
      starterCounterArguments: '0x',
      starterCounterProofbodyHash: ZeroHash,
      observedOnChain: true,
      finalizeQueued: false,
    };

    const tx = {
      type: 'disputeFinalize',
      data: { counterpartyEntityId: counterpartyId },
    } satisfies Extract<EntityTx, { type: 'disputeFinalize' }>;

    state.timestamp = timeoutMs;
    const early = await handleDisputeFinalize(createEntityFrameCandidateState(state), tx, envAt(120));
    expect(early.newState.jBatchState?.batch.disputeFinalizations ?? []).toEqual([]);
    expect(early.newState.crontabState?.hooks.get(`dispute-deadline:${counterpartyId}`)?.triggerAt)
      .toBe(Number.MAX_SAFE_INTEGER);

    const exitEnv = envAt(1);
    const exitSigner = registerTestSigner(exitEnv, 'pull-exit-boundary');
    const exitState = makeState(entityId, exitSigner, jurisdiction, counterpartyId);
    exitState.crontabState = initCrontab();
    exitState.lastFinalizedJHeight = 0;
    addReplica(exitEnv, exitState, exitSigner);
    const exitAccount = openWritableEntityAccounts(exitState).getForWrite(counterpartyId)!;
    exitAccount.state.disputeConfig = { leftResponseSeconds: 10, rightResponseSeconds: 30 };
    exitAccount.state.pulls = PersistentAccountStateMap.fromEntries('pulls', [...account.state.pulls.entries()]);
    exitAccount.pendingAccountInput = {
      kind: 'ack_frame',
      fromEntityId: entityId,
      toEntityId: counterpartyId,
      domain: exitAccount.state.domain,
      disputeConfig: exitAccount.state.disputeConfig,
      watchSeed: exitAccount.state.watchSeed,
      proposal: {
        frame: exitAccount.currentFrame,
        disputeHanko: {
          proofNonce: 1,
          proposerIsLeft: true,
          proofBodyHash: proof.proofBodyHash,
          hash: createDisputeProofHashWithNonce(
            exitAccount.state,
            proof.proofBodyHash,
            exitAccount.state.domain,
            1,
            true,
          ),
        },
      },
    };
    const event = {
      type: 'DisputeStarted' as const,
      data: {
        sender: entityId,
        counterentity: counterpartyId,
        nonce: '1',
        proposerIsLeft: true,
        proofbodyHash: proof.proofBodyHash,
        initialProofbody: proof.proofBodyStruct,
        watchSeed: proof.proofBodyStruct.watchSeed,
        starterInitialArguments: '0x',
        starterCounterArguments: '0x',
        starterCounterProofbodyHash: ZeroHash,
        disputeStartTimestamp: start,
        disputeTimeout: timeout,
        leftResponseSeconds: 10,
        rightResponseSeconds: 30,
      },
    };
    const exitResult = await applyJEventRange(
      exitState,
      {
        from: exitSigner,
        jurisdictionRef: 'ethereum',
        event,
        observedAt: 1,
        blockNumber: 1,
        blockHash: ZeroHash,
      },
      exitEnv,
    );
    expect(exitResult.newState.jBatchState?.batch.disputeFinalizations[0])
      .toMatchObject({ finalNonce: 1, submitNotBeforeTimestamp: maxSecForMs + 31 });

    const exitHook = exitResult.newState.crontabState!.hooks.get(`dispute-deadline:${counterpartyId}`)!;
    exitResult.newState.timestamp = timeoutMs;
    const wakeClamped = await handleScheduledWakeEntityTx(createEntityFrameCandidateState(exitResult.newState), {
        type: 'scheduledWake',
        data: {
          version: 1,
          proposerSignerId: exitSigner,
          dueAt: timeoutMs,
          jobs: [{ kind: 'hook', id: exitHook.id, dueAt: timeoutMs }],
        },
      }, exitEnv, { manualBroadcastInInput: false });
    expect((wakeClamped.approvedEntityTxs ?? []).filter(t => t.type === 'j_broadcast')).toHaveLength(0);
    expect(wakeClamped.newState.crontabState?.hooks.get(exitHook.id)?.triggerAt)
      .toBe(Number.MAX_SAFE_INTEGER);
  });

  test('scheduled dispute wake is independent of validator-local scan height', async () => {
    const state = baseState();
    installDispute(state, 120);
    state.leaderState = { view: 0, activeValidatorId: signerId, changedAtHeight: 0 };
    state.crontabState = initCrontab();
    scheduleHook(state.crontabState, {
      id: 'deadline',
      triggerAt: 1_000,
      type: 'dispute_deadline',
      data: { accountId: counterpartyId },
    });
    const tx = {
      type: 'scheduledWake',
      data: {
        version: 1,
        proposerSignerId: signerId,
        dueAt: 1_000,
        jobs: [{ kind: 'hook', id: 'deadline', dueAt: 1_000 }],
      },
    } satisfies Extract<EntityTx, { type: 'scheduledWake' }>;
    const lagging = await handleScheduledWakeEntityTx(createEntityFrameCandidateState(state), tx, envAt(110), { manualBroadcastInInput: false });
    const leading = await handleScheduledWakeEntityTx(createEntityFrameCandidateState(state), tx, envAt(130), { manualBroadcastInInput: false });

    expect(lagging.outputs).toEqual(leading.outputs);
    expect(lagging.outputs).toEqual([]);
    expect(computeCanonicalEntityConsensusStateHash(lagging.newState))
      .toBe(computeCanonicalEntityConsensusStateHash(leading.newState));
  });

  test('same-tick dispute deadlines emit one legal finalization and retain the next hook', async () => {
    const secondCounterparty = entity('03');
    const state = baseState();
    openWritableEntityAccounts(state).set(
      secondCounterparty,
      makeAccount(entityId, secondCounterparty, jurisdiction),
    );
    installDispute(state, 1, counterpartyId);
    installDispute(state, 1, secondCounterparty);
    state.leaderState = { view: 0, activeValidatorId: signerId, changedAtHeight: 0 };
    state.crontabState = initCrontab();
    for (const accountId of [counterpartyId, secondCounterparty]) {
      scheduleHook(state.crontabState, {
        id: `deadline:${accountId}`,
        triggerAt: 1_000,
        type: 'dispute_deadline',
        data: { accountId },
      });
    }
    const tx = {
      type: 'scheduledWake',
      data: {
        version: 1,
        proposerSignerId: signerId,
        dueAt: 1_000,
        jobs: [counterpartyId, secondCounterparty].map(accountId => ({
          kind: 'hook' as const,
          id: `deadline:${accountId}`,
          dueAt: 1_000,
        })),
      },
    } satisfies Extract<EntityTx, { type: 'scheduledWake' }>;

    const result = await handleScheduledWakeEntityTx(state, tx, envAt(120), { manualBroadcastInInput: false });
    expect(result.outputs).toHaveLength(0);
    expect(result.approvedEntityTxs?.map(item => item.type)).toEqual([
      'disputeFinalize',
      'j_broadcast',
    ]);
    expect([...result.newState.crontabState!.hooks.values()]).toEqual([
      {
        id: `deadline:${secondCounterparty}`,
        triggerAt: 1_001,
        type: 'dispute_deadline',
        data: { accountId: secondCounterparty },
      },
    ]);
  });

  test('dispute start placeholder is independent of validator-local scan height', async () => {
    const privateKeyA = deriveSignerKeySync('certified-j-height:start:a', '1');
    const privateKeyB = deriveSignerKeySync('certified-j-height:start:b', '1');
    const signerA = computeAddress(new SigningKey(hex(privateKeyA)).compressedPublicKey).toLowerCase();
    const signerB = computeAddress(new SigningKey(hex(privateKeyB)).compressedPublicKey).toLowerCase();
    const starterEntityId = generateLazyEntityId([signerA], 1n);
    const peerEntityId = generateLazyEntityId([signerB], 1n);
    const state = makeState(starterEntityId, signerA, jurisdiction, peerEntityId);
    state.lastFinalizedJHeight = 100;
    state.timestamp = 120_001;
    const account = openWritableEntityAccounts(state).getForWrite(peerEntityId)!;
    account.proofHeader.nextProofNonce = 1;
    const proof = buildAccountProofBody(account, '');
    account.counterpartyDisputeProofBodyHash = proof.proofBodyHash;
    account.counterpartyDisputeProofNonce = 1;
    const disputeHash = createDisputeProofHashWithNonce(account.state, proof.proofBodyHash, {
      chainId: jurisdiction.chainId!,
      depositoryAddress: jurisdiction.depositoryAddress!,
    }, 1, true);
    account.counterpartyDisputeHash = disputeHash;
    const signingEnv = createEmptyEnv('certified-j-height:start:sign');
    signingEnv.runtimeSeed = 'certified-j-height:start:runtime';
    registerSignerKey(signingEnv, signerA, privateKeyA);
    registerSignerKey(signingEnv, signerB, privateKeyB);
    account.counterpartyDisputeProofHanko = (await signEntityHashes(
      signingEnv,
      peerEntityId,
      signerB,
      [disputeHash],
    ))[0];
    const tx = {
      type: 'disputeStart',
      data: { counterpartyEntityId: peerEntityId },
    } satisfies Extract<EntityTx, { type: 'disputeStart' }>;
    const envFor = (height: number): RuntimeReplica => {
      const env = envAt(height);
      env.runtimeSeed = signingEnv.runtimeSeed;
      return env;
    };
    const lagging = await handleDisputeStart(createEntityFrameCandidateState(state), tx, envFor(110));
    const leading = await handleDisputeStart(createEntityFrameCandidateState(state), tx, envFor(130));

    expect(lagging.outputs).toEqual(leading.outputs);
    expect(lagging.newState.accounts.get(peerEntityId)?.activeDispute).toBeUndefined();
    expect(computeCanonicalEntityConsensusStateHash(lagging.newState))
      .toBe(computeCanonicalEntityConsensusStateHash(leading.newState));
  });

});
