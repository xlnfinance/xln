import { describe, expect, test } from 'bun:test';

import { applyEntityTx } from '../../../entity/tx/apply';

import { createEmptyEnv } from '../../../runtime';

import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import type { AccountEnvelopeUpdate } from '../../../account/envelope/entity-update';
import type { AccountAuthorityEntityStageCapability } from '../../../entity/runtime-context';
import type { EntityState } from '../../../entity/types';
import type { JurisdictionEvent } from '../../../types/jurisdiction-events';

import { generateLazyEntityId } from '../../../entity/factory';

import {
  buildCrossJurisdictionPullBinding,
  buildCrossJurisdictionPullReveal,
  buildPreparedCrossJurisdictionRoute as buildPreparedCrossJurisdictionRouteCanonical,
  deriveCrossJurisdictionPrivateSeed,
} from '../../../extensions/cross-j/index';

const TEST_DISPUTE_CONFIG = { leftResponseSeconds: 10, rightResponseSeconds: 10 } as const;
type TestRouteInput = Omit<CrossJurisdictionSwapRoute, 'sourceDisputeConfig' | 'targetDisputeConfig'>;
// Every historical fixture in this suite models the same 10s/10s bilateral
// Account policy. Keep that explicit in one fixture constructor; production
// route construction has no default or compatibility path.
const buildPreparedCrossJurisdictionRoute = (
  route: TestRouteInput,
  options: { runtimeSeed?: string; now: number },
): CrossJurisdictionSwapRoute =>
  buildPreparedCrossJurisdictionRouteCanonical(
    {
      ...route,
      sourceDisputeConfig: TEST_DISPUTE_CONFIG,
      targetDisputeConfig: TEST_DISPUTE_CONFIG,
    } as CrossJurisdictionSwapRoute,
    options,
  );

import { createEntityFrameCandidateState } from '../../../entity/state-clone';
import { createEmptyBatch, initJBatch } from '../../../jurisdiction/machine/batch';

import { buildAccountProofBody } from '../../../protocol/dispute/proof-builder';
import { PersistentAccountStateMap } from '../../../account/state/persistent-state-map';

import {
  addReplica,
  addr,
  entity,
  installJurisdictions,
  jref,
  makeJurisdiction,
  makeState,
  openWritableEntityAccounts,
  partialBinary,
  registerTestSigner,
  registryRevealEvent,
  secret,
  prepareJEventInput,
} from '../../helpers/cross-j';

import { applyJEventRange } from '../../helpers/j-history';
import { isTargetRevealRetired } from '../../../runtime/registration/target-reveal-finality';

describe('cross-jurisdiction hashledger swap', () => {
  const applyExactTestFill = (route: CrossJurisdictionSwapRoute, ratio: number): void => {
    route.cumulativeFillRatio = ratio;
    route.fillNumerator = BigInt(ratio);
    route.fillDenominator = 65_535n;
    route.filledSourceAmount = (BigInt(route.source.amount) * BigInt(ratio)) / 65_535n;
    route.filledTargetAmount = (BigInt(route.target.amount) * BigInt(ratio)) / 65_535n;
  };

  /**
   * Install the exact initial ProofBody observed by the registry-registration
   * path. A route object alone is deliberately insufficient authorization:
   * lazy binding must prove that this Pull was in the active bilateral dispute.
   */
  const installActivePullRegistrationProof = (
    state: EntityState,
    accountCounterparty: string,
    route: CrossJurisdictionSwapRoute,
    role: 'source' | 'target',
  ) => {
    const account = openWritableEntityAccounts(state).getForWrite(accountCounterparty)!;
    const pull = role === 'source' ? route.sourcePull! : route.targetPull!;
    account.state.pulls = (account.state.pulls ?? PersistentAccountStateMap.empty('pulls')).updated(pull.pullId, {
      pullId: pull.pullId,
      tokenId: pull.tokenId,
      amount: pull.signedAmount,
      fullHash: pull.fullHash,
      partialRoot: pull.partialRoot, deadline: pull.deadline,
      crossJurisdiction: buildCrossJurisdictionPullBinding(route, role),
      createdHeight: 1,
      createdTimestamp: state.timestamp,
    });
    const proof = buildAccountProofBody(account, addr('99'));
    account.counterpartyDisputeProofBodyHash = proof.proofBodyHash;
    const startSeconds = Math.max(1, Math.floor(state.timestamp / 1_000));
    account.status = 'disputed';
    account.activeDispute = {
      startedByLeft: account.state.leftEntity !== state.entityId,
      initialProofbodyHash: proof.proofBodyHash,
      initialNonce: 1,
      disputeTimeout:
        startSeconds +
        account.state.disputeConfig.leftResponseSeconds +
        account.state.disputeConfig.rightResponseSeconds,
      disputeStartTimestamp: startSeconds,
      jNonce: 0,
      starterInitialArguments: '0x',
      starterCounterArguments: '0x',
        starterCounterProofCommitment: '0x0000000000000000000000000000000000000000000000000000000000000000',
      observedOnChain: true,
      observedBlockNumber: 1,
      finalizeQueued: false,
    };
    return account;
  };

  test('crossJurisdictionSalvage publishes one standalone target-chain registry write', async () => {
    const env = createEmptyEnv('cross-salvage-action');
    env.scenarioMode = true;
    env.state.timestamp = 40_000;
    env.quietRuntimeLogs = true;
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const base = makeJurisdiction('Base', 8453, '21', '22');
    const sourceUser = entity('41');
    const sourceHub = entity('42');
    const sourceSigner = addr('70');
    const targetHubSigner = registerTestSigner(env, 'cross-salvage-action-target-hub', '1');
    const targetHub = generateLazyEntityId([targetHubSigner], 1n).toLowerCase();
    const targetUser = entity('44');
    const signer = addr('71');
    const state = makeState(targetUser, signer, base, targetHub);
    const route = buildPreparedCrossJurisdictionRoute(
      {
      expiresAt: (env.state.timestamp) + 60_000,
        orderId: 'cross-salvage-action',
        makerEntityId: sourceUser,
        hubEntityId: sourceHub,
        sourceSignerId: sourceSigner,
        source: {
          jurisdiction: jref(eth),
          entityId: sourceUser,
          counterpartyEntityId: sourceHub,
          tokenId: 1,
          amount: 100n,
        },
        target: {
          jurisdiction: jref(base),
          entityId: targetHub,
          counterpartyEntityId: targetUser,
          tokenId: 1,
          amount: 90n,
        },
        status: 'resting' as const,
        createdAt: env.state.timestamp,
        updatedAt: env.state.timestamp,
      },
      { runtimeSeed: 'test-seed', now: env.state.timestamp },
    );
    applyExactTestFill(route, 0x1234);
    installActivePullRegistrationProof(state, targetHub, route, 'target');
    // Target is writable from its own dispute start, including this exact
    // runtime millisecond; there is no synthetic second-phase delay.
    state.timestamp = state.accounts.get(targetHub)!.activeDispute!.disputeStartTimestamp! * 1_000;
    state.crossJurisdictionSwaps?.set(route.orderId, route);
    const binary = buildCrossJurisdictionPullReveal(
      route,
      0x1234,
      deriveCrossJurisdictionPrivateSeed('test-seed', route),
    ).binary;

    const result = await applyEntityTx(env, state, {
      type: 'crossJurisdictionSalvage',
      data: {
        routeId: route.orderId,
        binary,
        fillRatio: 0x1234,
        sourceEntityId: sourceUser,
        sourceCounterpartyEntityId: sourceHub,
        observedAt: 10,
      },
    });

    // Target publication is independent of every batch, its Entity nonce and the board's signature.
    expect(result.outputs).toEqual([]);
    const queued = result.jOutputs?.flatMap(input => input.jTxs)
      .flatMap(tx => tx.type === 'hashLadderReveal' ? [tx.data.registration] : []) ?? [];
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      deadline: route.targetPull!.deadline,
      witness: { fillRatio: 0x1234 },
    });
    expect(result.hashesToSign ?? []).toEqual([]);
    expect(result.newState.jBatchState?.batch.disputeStarts ?? []).toEqual([]);
    expect(result.newState.crossJurisdictionSwaps?.get(route.orderId)?.status).toBe('target_prepared');

    // An identical or lower replay never duplicates or downgrades the write.
    const replay = await applyEntityTx(env, result.newState, {
      type: 'crossJurisdictionSalvage',
      data: {
        routeId: route.orderId,
        binary,
        fillRatio: 0x1234,
        sourceEntityId: sourceUser,
        sourceCounterpartyEntityId: sourceHub,
        observedAt: 11,
      },
    });
    expect(replay.outputs).toEqual([]);
    expect(replay.jOutputs ?? []).toEqual([]);
    expect(replay.newState.crossJurisdictionSwaps?.get(route.orderId)?.targetReveal?.fillRatio).toBe(0x1234);
  });

  test('a hub that raises its reveal step by step costs the user two transactions, and the highest one wins', async () => {
    const env = createEmptyEnv('cross-salvage-steps');
    env.scenarioMode = true;
    env.state.timestamp = 40_000;
    env.quietRuntimeLogs = true;
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const base = makeJurisdiction('Base', 8453, '21', '22');
    const sourceUser = entity('41');
    const sourceHub = entity('42');
    const targetHub = entity('43');
    const targetUser = entity('44');
    const signer = addr('71');
    const route = buildPreparedCrossJurisdictionRoute({
      expiresAt: env.state.timestamp + 60_000, orderId: 'cross-salvage-steps', makerEntityId: sourceUser,
      hubEntityId: sourceHub,
      source: { jurisdiction: jref(eth), entityId: sourceUser, counterpartyEntityId: sourceHub, tokenId: 1, amount: 100n },
      target: { jurisdiction: jref(base), entityId: targetHub, counterpartyEntityId: targetUser, tokenId: 1, amount: 90n },
      status: 'resting', createdAt: env.state.timestamp, updatedAt: env.state.timestamp,
    }, { runtimeSeed: 'test-seed', now: env.state.timestamp });
    const seed = deriveCrossJurisdictionPrivateSeed('test-seed', route);
    installJurisdictions(env, eth, base);
    let state = makeState(targetUser, signer, base, targetHub);
    state.crossJurisdictionSwaps?.set(route.orderId, route);
    addReplica(env, state, signer);
    const port = async (fillRatio: number, atSec: number) => {
      state.timestamp = atSec * 1_000;
      const result = await applyEntityTx(env, state, { type: 'crossJurisdictionSalvage', data: {
        routeId: route.orderId, binary: buildCrossJurisdictionPullReveal(route, fillRatio, seed).binary, fillRatio,
        sourceEntityId: sourceUser, sourceCounterpartyEntityId: sourceHub, observedAt: 1,
      } });
      state = result.newState;
      return result.jOutputs?.flatMap(input => input.jTxs)
        .flatMap(tx => tx.type === 'hashLadderReveal' ? [tx] : []) ?? [];
    };
    const { deadline: sourceDeadline } = route.sourcePull!;
    const { deadline: targetDeadline } = route.targetPull!;

    const [first] = await port(0x1000, sourceDeadline - 100);
    expect(first).toMatchObject({ timestamp: (sourceDeadline - 100) * 1_000, data: { registration: { witness: { fillRatio: 0x1000 } } } });
    // Every raise waits for the first second after the Source slot closes: no larger one can appear after it.
    const [second] = await port(0x2000, sourceDeadline - 50);
    const [third] = await port(0x3000, sourceDeadline);
    for (const raise of [second, third]) expect(raise!.timestamp).toBe((sourceDeadline + 1) * 1_000);
    expect(await port(0x2000, sourceDeadline)).toEqual([]);
    expect(state.crossJurisdictionSwaps?.get(route.orderId)?.targetReveal?.fillRatio).toBe(0x3000);

    const liveAt = (atSec: number, targetRegistryFillRatio?: number) => {
      env.state.timestamp = atSec * 1_000;
      const observed = createEntityFrameCandidateState(state);
      const committed = state.crossJurisdictionSwaps!.get(route.orderId)!;
      observed.crossJurisdictionSwaps!.set(route.orderId, { ...committed, targetRegistryFillRatio });
      env.state.eReplicas.get(`${targetUser}:${signer}`)!.state = observed;
      return [first, second, third].map(tx => !isTargetRevealRetired(env, base.name, tx!));
    };
    // The first is out already and may still need a resend. The second never leaves: the third carries more.
    expect(liveAt(sourceDeadline)).toEqual([true, false, true]);
    // Someone else, a watchtower or a stranger, has written the highest ratio: nothing is left to pay for.
    expect(liveAt(sourceDeadline, 0x3000)).toEqual([false, false, false]);
    // A smaller one of theirs saves nothing: the user still owes the chain the highest.
    expect(liveAt(sourceDeadline, 0x2000)).toEqual([false, false, true]);
    // The inclusive Target deadline is the last second in which a transaction can still count.
    expect(liveAt(targetDeadline)[2]).toBe(true);
    expect(liveAt(targetDeadline + 1)).toEqual([false, false, false]);
  });

  test('verified target reveal publishes before a dispute and never waits for its start', async () => {
    const env = createEmptyEnv('cross-salvage-prebinding');
    env.scenarioMode = true;
    env.state.timestamp = 40_000;
    env.quietRuntimeLogs = true;
    const sourceJ = makeJurisdiction('Ethereum', 1, '11', '12');
    const targetJ = makeJurisdiction('Base', 8453, '21', '22');
    const sourceUser = entity('41');
    const sourceHub = entity('42');
    const targetHub = entity('43');
    const targetUser = entity('44');
    const targetSigner = registerTestSigner(env, 'cross-salvage-prebinding-target', '1');
    const state = makeState(targetUser, targetSigner, targetJ, targetHub);
    installJurisdictions(env, sourceJ, targetJ);
    const route = buildPreparedCrossJurisdictionRoute(
      {
      expiresAt: (env.state.timestamp) + 60_000,
        orderId: 'cross-salvage-prebinding',
        makerEntityId: sourceUser,
        hubEntityId: sourceHub,
        sourceSignerId: addr('70'),
        source: {
          jurisdiction: jref(sourceJ),
          entityId: sourceUser,
          counterpartyEntityId: sourceHub,
          tokenId: 1,
          amount: 100n,
        },
        target: {
          jurisdiction: jref(targetJ),
          entityId: targetHub,
          counterpartyEntityId: targetUser,
          tokenId: 1,
          amount: 90n,
        },
        status: 'resting',
        createdAt: env.state.timestamp,
        updatedAt: env.state.timestamp,
      },
      { runtimeSeed: 'prebinding-seed', now: env.state.timestamp },
    );
    applyExactTestFill(route, 0x1234);
    state.crossJurisdictionSwaps?.set(route.orderId, route);
    const binary = buildCrossJurisdictionPullReveal(
      route,
      0x1234,
      deriveCrossJurisdictionPrivateSeed('prebinding-seed', route),
    ).binary;

    const buffered = await applyEntityTx(env, state, {
      type: 'crossJurisdictionSalvage',
      data: {
        routeId: route.orderId,
        binary,
        fillRatio: 0x1234,
        sourceEntityId: sourceUser,
        sourceCounterpartyEntityId: sourceHub,
        observedAt: 1,
      },
    });
    expect(buffered.jOutputs?.flatMap(input => input.jTxs).map(tx => tx.type)).toEqual(['hashLadderReveal']);
    expect(buffered.newState.crossJurisdictionSwaps?.get(route.orderId)?.targetReveal?.fillRatio).toBe(0x1234);
    expect(buffered.newState.jBatchState?.batch.hashLadderRegistrations ?? []).toEqual([]);

    const terminalRoute = buffered.newState.crossJurisdictionSwaps?.get(route.orderId);
    expect(terminalRoute).toBeDefined();
    if (!terminalRoute) throw new Error('expected buffered cross-jurisdiction route');
    buffered.newState.crossJurisdictionSwaps?.set(route.orderId, { ...terminalRoute, status: 'settled' });
    const delayed = await applyEntityTx(env, buffered.newState, {
      type: 'crossJurisdictionSalvage',
      data: {
        routeId: route.orderId,
        binary,
        fillRatio: 0x1234,
        sourceEntityId: sourceUser,
        sourceCounterpartyEntityId: sourceHub,
        observedAt: 2,
      },
    });
    expect(delayed.jOutputs ?? []).toEqual([]);
  });

  test('crossJurisdictionSalvage publishes through the whole Target deadline second and never after it', async () => {
    const env = createEmptyEnv('cross-salvage-past-wallclock');
    env.scenarioMode = true;
    env.state.timestamp = 40_000;
    env.quietRuntimeLogs = true;
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const base = makeJurisdiction('Base', 8453, '21', '22');
    const sourceUser = entity('41');
    const sourceHub = entity('42');
    const sourceSigner = addr('70');
    const targetHubSigner = registerTestSigner(env, 'cross-salvage-past-wallclock-hub', '1');
    const targetHub = generateLazyEntityId([targetHubSigner], 1n).toLowerCase();
    const targetUser = entity('44');
    const signer = addr('71');
    const state = makeState(targetUser, signer, base, targetHub);
    const route = buildPreparedCrossJurisdictionRoute(
      {
      expiresAt: (env.state.timestamp) + 60_000,
        orderId: 'cross-salvage-past-wallclock',
        makerEntityId: sourceUser,
        hubEntityId: sourceHub,
        sourceSignerId: sourceSigner,
        source: {
          jurisdiction: jref(eth),
          entityId: sourceUser,
          counterpartyEntityId: sourceHub,
          tokenId: 1,
          amount: 100n,
        },
        target: {
          jurisdiction: jref(base),
          entityId: targetHub,
          counterpartyEntityId: targetUser,
          tokenId: 1,
          amount: 90n,
        },
        status: 'resting' as const,
        createdAt: env.state.timestamp,
        updatedAt: env.state.timestamp,
      },
      { runtimeSeed: 'test-seed', now: env.state.timestamp },
    );
    applyExactTestFill(route, 0x1234);
    installActivePullRegistrationProof(state, targetHub, route, 'target');
    state.crossJurisdictionSwaps?.set(route.orderId, route);
    const binary = buildCrossJurisdictionPullReveal(
      route,
      0x1234,
      deriveCrossJurisdictionPrivateSeed('test-seed', route),
    ).binary;

    // The order expired long ago; only the signed Target deadline closes the slot.
    const publishedAt = async (timestamp: number) => {
      state.timestamp = timestamp;
      const result = await applyEntityTx(env, state, {
        type: 'crossJurisdictionSalvage',
        data: {
          routeId: route.orderId,
          binary,
          fillRatio: 0x1234,
          sourceEntityId: sourceUser,
          sourceCounterpartyEntityId: sourceHub,
          observedAt: 1,
        },
      });
      return result.jOutputs?.flatMap(input => input.jTxs).map(tx => tx.type) ?? [];
    };
    const { deadline } = route.targetPull!;
    expect(await publishedAt(deadline * 1_000 + 999)).toEqual(['hashLadderReveal']);
    // The registry refuses it from the next second on, so a transaction would only burn gas.
    expect(await publishedAt((deadline + 1) * 1_000)).toEqual([]);
  });

  test('a reveal in the Target slot confirms the pending port result, whoever wrote it', async () => {
    const env = createEmptyEnv('cross-port-confirm');
    env.scenarioMode = true;
    env.state.timestamp = 41_000;
    env.quietRuntimeLogs = true;
    const base = makeJurisdiction('Base', 8453, '21', '22');
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const sourceUser = entity('45');
    const sourceHub = entity('46');
    const targetHub = entity('47');
    const targetUser = entity('48');
    const targetSigner = registerTestSigner(env, 'cross-port-confirm', '2');
    const state = makeState(targetUser, targetSigner, base, targetHub);
    const route = buildPreparedCrossJurisdictionRoute(
      {
      expiresAt: (env.state.timestamp) + 60_000,
        orderId: 'cross-port-confirm',
        makerEntityId: sourceUser,
        hubEntityId: sourceHub,
        source: {
          jurisdiction: jref(eth),
          entityId: sourceUser,
          counterpartyEntityId: sourceHub,
          tokenId: 1,
          amount: 100n,
        },
        target: {
          jurisdiction: jref(base),
          entityId: targetHub,
          counterpartyEntityId: targetUser,
          tokenId: 1,
          amount: 90n,
        },
        status: 'resting' as const,
        createdAt: env.state.timestamp,
        updatedAt: env.state.timestamp,
      },
      { runtimeSeed: 'test-seed', now: env.state.timestamp },
    );
    applyExactTestFill(route, 0x1234);
    state.crossJurisdictionSwaps?.set(route.orderId, route);
    const account = installActivePullRegistrationProof(state, targetHub, route, 'target');
    account.activeDispute!.crossJurisdictionRecovery = {
      requiredPullIds: [route.targetPull!.pullId],
      resultsByPullId: {},
    };

    const revealEvent = registryRevealEvent(route.targetPull!, { fillRatio: 0x1234 });
    const signed = prepareJEventInput(env, targetUser, targetSigner, {
      blockNumber: 4,
      blockHash: secret('9e'),
      transactionHash: secret('9f'),
      events: [revealEvent],
      jurisdictionRef: jref(base),
    });
    const workerUpdates: AccountEnvelopeUpdate[] = [];
    env.accountAuthorityEntityStage = {
      recordAccountEnvelopeUpdate: (_accountId, update) => workerUpdates.push(update),
    } as AccountAuthorityEntityStageCapability;
    const result = await applyJEventRange(
      state,
      {
        from: targetSigner,
        event: revealEvent,
        observedAt: env.state.timestamp,
        blockNumber: 4,
        blockHash: secret('9e'),
        transactionHash: secret('9f'),
        ...signed,
      },
      env,
    );
    expect(result.outputs).toEqual([]);
    const recovery = result.newState.accounts.get(targetHub)?.activeDispute?.crossJurisdictionRecovery;
    expect(recovery?.resultsByPullId).toEqual({
      [route.targetPull!.pullId]: String(0x1234),
    });
    // The recovery is in the Account leaf: a worker that is not told keeps the old root.
    expect(workerUpdates).toMatchObject([{
      type: 'replaceDisputeLifecycle',
      activeDispute: { crossJurisdictionRecovery: recovery },
    }]);
  });

  test('crossJurisdictionSalvage ignores forged target pull binary', async () => {
    const env = createEmptyEnv('cross-salvage-forged-binary');
    env.scenarioMode = true;
    env.state.timestamp = 41_000;
    env.quietRuntimeLogs = true;
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const base = makeJurisdiction('Base', 8453, '21', '22');
    const sourceUser = entity('45');
    const sourceHub = entity('46');
    const targetHub = entity('47');
    const targetUser = entity('48');
    const signer = addr('72');
    const state = makeState(targetUser, signer, base, targetHub);
    const route = buildPreparedCrossJurisdictionRoute(
      {
      expiresAt: (env.state.timestamp) + 60_000,
        orderId: 'cross-salvage-forged-binary',
        makerEntityId: sourceUser,
        hubEntityId: sourceHub,
        source: {
          jurisdiction: jref(eth),
          entityId: sourceUser,
          counterpartyEntityId: sourceHub,
          tokenId: 1,
          amount: 100n,
        },
        target: {
          jurisdiction: jref(base),
          entityId: targetHub,
          counterpartyEntityId: targetUser,
          tokenId: 1,
          amount: 90n,
        },
        status: 'resting' as const,
        createdAt: env.state.timestamp,
        updatedAt: env.state.timestamp,
      },
      { runtimeSeed: 'test-seed', now: env.state.timestamp },
    );
    state.crossJurisdictionSwaps?.set(route.orderId, route);
    const forgedBinary = partialBinary(0x1234);
    const initialStatus = route.status;

    const result = await applyEntityTx(env, state, {
      type: 'crossJurisdictionSalvage',
      data: {
        routeId: route.orderId,
        binary: forgedBinary,
        fillRatio: 0x1234,
        sourceEntityId: sourceUser,
        sourceCounterpartyEntityId: sourceHub,
        observedAt: 10,
      },
    });

    expect(result.outputs).toEqual([]);
    expect(result.newState.jBatchState?.batch.disputeStarts ?? []).toEqual([]);
    expect(result.newState.crossJurisdictionSwaps?.get(route.orderId)?.status).toBe(initialStatus);
    expect(result.newState.crossJurisdictionSwaps?.get(route.orderId)?.pendingClearRequestedAt).toBeUndefined();
  });

  test('target DisputeStarted attaches port-wait recovery and fans out sibling dispute', async () => {
    const env = createEmptyEnv('cross-target-dispute-forces-source');
    env.scenarioMode = true;
    env.state.timestamp = 50_000;
    env.quietRuntimeLogs = true;
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const base = makeJurisdiction('Base', 8453, '21', '22');
    const sourceUser = entity('51');
    const sourceHub = entity('52');
    const targetHub = entity('53');
    const targetUser = entity('54');
    const sourceSigner = addr('81');
    const targetSigner = registerTestSigner(env, 'cross-target-dispute-force-source', '1');
    const targetState = makeState(targetUser, targetSigner, base, targetHub);
    const sourceState = makeState(sourceUser, sourceSigner, eth, sourceHub);
    addReplica(env, sourceState, sourceSigner);
    addReplica(env, targetState, targetSigner);
    installJurisdictions(env, eth, base);
    const route = buildPreparedCrossJurisdictionRoute(
      {
      expiresAt: (env.state.timestamp) + 60_000,
        orderId: 'cross-target-dispute-force-source',
        makerEntityId: sourceUser,
        hubEntityId: sourceHub,
        sourceSignerId: sourceSigner,
        source: {
          jurisdiction: jref(eth),
          entityId: sourceUser,
          counterpartyEntityId: sourceHub,
          tokenId: 1,
          amount: 100n,
        },
        target: {
          jurisdiction: jref(base),
          entityId: targetHub,
          counterpartyEntityId: targetUser,
          tokenId: 1,
          amount: 90n,
        },
        status: 'resting' as const,
        createdAt: env.state.timestamp,
        updatedAt: env.state.timestamp,
      },
      { runtimeSeed: 'test-seed', now: env.state.timestamp },
    );
    applyExactTestFill(route, 0x1234);
    targetState.crossJurisdictionSwaps?.set(route.orderId, { ...route });

    const targetAccount = openWritableEntityAccounts(targetState).getForWrite(targetHub)!;
    targetAccount.state.pulls = (targetAccount.state.pulls ?? PersistentAccountStateMap.empty('pulls')).updated(route.targetPull!.pullId, {
      pullId: route.targetPull!.pullId,
      tokenId: route.targetPull!.tokenId,
      amount: route.targetPull!.signedAmount,
      fullHash: route.targetPull!.fullHash,
      partialRoot: route.targetPull!.partialRoot, deadline: route.targetPull!.deadline,
      crossJurisdiction: buildCrossJurisdictionPullBinding(route, 'target'),
      createdHeight: 1,
      createdTimestamp: env.state.timestamp,
    });
    const targetProof = buildAccountProofBody(targetAccount, addr('99'));

    // Competing same-block start race: the counterparty can mine the exact
    // signed start before our start+Target-registration batch. The observed
    // start must retire only E6-doomed start calldata and preserve the lazy
    // registration plus unrelated operations for immediate rebroadcast.
    const sealedBatch = createEmptyBatch();
    sealedBatch.disputeStarts.push({
      counterentity: targetHub,
      nonce: 1,
      proposerIsLeft: true,
      proofbodyHash: targetProof.proofBodyHash,
      initialProofbody: structuredClone(targetProof.proofBodyStruct),
      watchSeed: targetAccount.state.watchSeed,
      sig: '0x',
      starterInitialArguments: '0x',
      starterCounterArguments: '0x',
      starterCounterProofCommitment: '0x0000000000000000000000000000000000000000000000000000000000000000',
    });
    sealedBatch.hashLadderRegistrations.push({
      fullHash: route.targetPull!.fullHash,
      partialRoot: route.targetPull!.partialRoot,
      deadline: route.targetPull!.deadline,
      witness: {
        fillRatio: 0x1234,
        fullSecret: secret('a1'),
        reveals: [secret('a2'), secret('a3'), secret('a4'), secret('a5')],
      },
    });
    sealedBatch.reserveToReserve.push({
      receivingEntity: entity('55'),
      tokenId: 1,
      amount: 7n,
    });
    targetState.jBatchState = initJBatch();
    targetState.jBatchState.status = 'sent';
    targetState.jBatchState.sentBatch = {
      batch: sealedBatch,
      batchHash: secret('a6'),
      encodedBatch: '0x',
      entityNonce: 1,
      firstSubmittedAt: env.state.timestamp,
      lastSubmittedAt: env.state.timestamp,
      submitAttempts: 1,
    };

    const disputeStartedEvent: JurisdictionEvent = {
      type: 'DisputeStarted',
      data: {
        sender: targetHub,
        counterentity: targetUser,
        nonce: '1',
        proposerIsLeft: true,
        proofbodyHash: targetProof.proofBodyHash,
        initialProofbody: structuredClone(targetProof.proofBodyStruct),
        starterInitialArguments: '0x',
        starterCounterArguments: '0x',
        starterCounterProofCommitment: '0x0000000000000000000000000000000000000000000000000000000000000000',
        disputeTimeout: 1700000020,
        disputeStartTimestamp: 1700000000,
        leftResponseSeconds: 10,
        rightResponseSeconds: 10,
        watchSeed: targetState.accounts.get(targetHub)!.state.watchSeed,
      },
    };
    const signed = prepareJEventInput(env, targetUser, targetSigner, {
      blockNumber: 2,
      blockHash: secret('9b'),
      transactionHash: secret('9c'),
      events: [disputeStartedEvent],
      jurisdictionRef: jref(base),
    });
    const originalError = console.error;
    const originalWarn = console.warn;
    const errors: string[] = [];
    const warnings: string[] = [];
    let result: Awaited<ReturnType<typeof applyEntityTx>> | null = null;
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    };
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    };
    try {
      result = await applyJEventRange(
        targetState,
        {
          from: targetSigner,
          event: disputeStartedEvent,
          observedAt: env.state.timestamp,
          blockNumber: 2,
          blockHash: secret('9b'),
          transactionHash: secret('9c'),
          ...signed,
        },
        env,
      );
    } finally {
      console.error = originalError;
      console.warn = originalWarn;
    }

    expect(errors).toEqual([]);
    expect(warnings).toEqual([]);

    // Local recovery stays a port-wait on the target account. Sibling fanout
    // asks the source-user lane to start its own dispute clock so both legs
    // can reveal/port before either chain's T expires.
    const fanout = result!.outputs.filter(output =>
      output.entityTxs?.some(tx => tx.type === 'crossJurisdictionForceSiblingDispute'),
    );
    expect(fanout).toHaveLength(1);
    expect(fanout[0]?.entityId.toLowerCase()).toBe(sourceUser.toLowerCase());
    expect(fanout[0]?.signerId.toLowerCase()).toBe(sourceSigner.toLowerCase());
    expect(fanout[0]?.entityTxs).toEqual([
      {
        type: 'crossJurisdictionForceSiblingDispute',
        data: {
          routeId: route.orderId,
          observedCounterpartyEntityId: targetHub.toLowerCase(),
          observedAt: 2,
        },
      },
    ]);
    const recovery = result!.newState.accounts.get(targetHub)?.activeDispute?.crossJurisdictionRecovery;
    expect(recovery?.requiredPullIds).toEqual([route.targetPull!.pullId]);
    expect(recovery?.resultsByPullId).toEqual({});
    expect(recovery).not.toHaveProperty('resolveByTimestamp');
    expect(result!.newState.jBatchState?.sentBatch).toBeUndefined();
    expect(result!.newState.jBatchState?.batch.disputeStarts).toEqual([]);
    // Evidence returns to the draft. Ordinary work stays a batch of its own:
    // merging it into the editable draft could overflow batch limits.
    expect(result!.newState.jBatchState?.batch.hashLadderRegistrations).toHaveLength(1);
    expect(result!.newState.jBatchState?.batch.reserveToReserve).toEqual([]);
    expect(result!.newState.jBatchState?.recoveryBatches?.[0]?.reserveToReserve).toEqual([
      {
        receivingEntity: entity('55'),
        tokenId: 1,
        amount: 7n,
      },
    ]);
    expect(result!.newState.jBatchState?.status).toBe('accumulating');
    const rebroadcasts = result!.outputs.filter(
      output =>
        output.entityId.toLowerCase() === targetUser.toLowerCase() &&
        output.entityTxs?.some(tx => tx.type === 'j_broadcast'),
    );
    expect(rebroadcasts).toHaveLength(1);
  });
});
