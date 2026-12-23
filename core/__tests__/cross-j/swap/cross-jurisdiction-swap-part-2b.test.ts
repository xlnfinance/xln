import { describe, expect, test } from 'bun:test';
import { createAccountConsensusContext } from '../../../entity/account/account-consensus-context';

import { applyEntityTx } from '../../../entity/tx/apply';

import { applyAccountTxToMutableReplica as applyAccountTx } from '../../../account/tx/apply';

import { proposeAccountFrame } from '../../../account/consensus/proposal/propose';

import { computeAccountStateRoot } from '../../../account/commitment/state-root';

import { appendDefaultProposerCrossJMaterializations } from '../../../entity/transition/cross-j-proposer-materialization';

import { createEmptyEnv } from '../../../runtime';

import type { AccountTx } from '../../../types/account';
import type { EntityReplica } from '../../../entity/types';

import { createDefaultDelta } from '../../../account/state/delta';
import { PersistentAccountStateMap } from '../../../account/state/persistent-state-map';

import { forkAccountReplicaShell } from '../../../account/state/account-replica-shell';

import { classifyCommittedSwapCancels } from '../../../entity/tx/handlers/account/committed-input';

import {
  buildCrossJurisdictionPullBinding,
  buildCrossJurisdictionPullReveal,
  buildPreparedCrossJurisdictionRoute,
  deriveCrossJurisdictionPrivateSeed,
  cloneCrossJurisdictionRoute,
} from '../../../extensions/cross-j/index';

import { type RuntimeEntityRoutingDeps } from '../../../runtime/delivery/topology/entity-routing';

import {
  addReplica,
  addr,
  entity,
  jref,
  makeAccount,
  makeJurisdiction,
  makeState,
  getTestAccountForWrite,
  putTestAccountDelta,
  putTestCrossPull,
} from '../../helpers/cross-j';

const makeLocalCrossJRoutingDeps = (): RuntimeEntityRoutingDeps => ({
  ensureRuntimeInfrastructure: current => {
    if (!current.infrastructure) throw new Error('TEST_RUNTIME_STATE_REQUIRED');
    return current.infrastructure;
  },
  enqueueRuntimeInputs: () => {
    throw new Error('TEST_UNEXPECTED_RUNTIME_REQUEUE');
  },
  hasLocalSignerForEntity: (current, entityId) =>
    Array.from(current.state.eReplicas.values()).some(replica => replica.entityId.toLowerCase() === entityId.toLowerCase()),
  hasLocalSignerForEntitySigner: (current, entityId, signerId) =>
    Array.from(current.state.eReplicas.values()).some(
      replica =>
        replica.entityId.toLowerCase() === entityId.toLowerCase() &&
        replica.signerId.toLowerCase() === signerId.toLowerCase(),
    ),
  resolveSoleLocalSignerForEntity: (current, entityId) => {
    const signers = Array.from(current.state.eReplicas.values())
      .filter(replica => replica.entityId.toLowerCase() === entityId.toLowerCase())
      .map(replica => replica.signerId);
    return signers.length === 1 ? signers[0]! : null;
  },
  getP2P: () => null,
});

describe('cross-jurisdiction hashledger swap', () => {
  const makeTargetDisputeRouteSelectionFixture = (scenario: string) => {
    const env = createEmptyEnv(scenario);
    env.scenarioMode = true;
    env.state.timestamp = 50_000;
    env.quietRuntimeLogs = true;
    const sourceJ = makeJurisdiction('Ethereum', 1, '11', '12');
    const targetJ = makeJurisdiction('Base', 8453, '21', '22');
    const sourceUser = entity('51');
    const sourceHub = entity('52');
    const targetHub = entity('53');
    const targetUser = entity('54');
    const sourceSigner = addr('81');
    const targetSigner = addr('82');
    const state = makeState(targetUser, targetSigner, targetJ, targetHub);
    const sourceState = makeState(sourceUser, sourceSigner, sourceJ, sourceHub);
    addReplica(env, sourceState, sourceSigner);
    addReplica(env, state, targetSigner);
    const buildRoute = (
      orderId: string,
      options: {
        status?: 'resting' | 'settled' | 'cancelled' | 'failed';
        targetHub?: string;
        withoutTargetPull?: boolean;
      } = {},
    ) => {
      const route = {
        ...buildPreparedCrossJurisdictionRoute(
          {
            orderId,
            sourceSignerId: sourceSigner,
            source: {
              jurisdiction: jref(sourceJ),
              entityId: sourceUser,
              counterpartyEntityId: sourceHub,
              tokenId: 1,
              amount: 100n,
            },
            target: {
              jurisdiction: jref(targetJ),
              entityId: options.targetHub ?? targetHub,
              counterpartyEntityId: targetUser,
              tokenId: 1,
              amount: 90n,
            },
            status: 'resting',
            createdAt: env.state.timestamp,
            updatedAt: env.state.timestamp,
          },
          { runtimeSeed: 'test-seed', now: env.state.timestamp },
        ),
        status: options.status ?? 'resting',
      };
      if (options.withoutTargetPull) delete route.targetPull;
      return route;
    };
    return { env, state, sourceUser, sourceHub, targetHub, sourceSigner, buildRoute };
  };

  test('clear request reveals one source pull binary and can cancel remainder', async () => {
    const env = createEmptyEnv('cross-clear-delayed-seed');
    env.state.timestamp = 10_000;
    env.quietRuntimeLogs = true;
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const base = makeJurisdiction('Base', 8453, '21', '22');
    const sourceUser = entity('81');
    const sourceHub = entity('82');
    const targetHub = entity('83');
    const targetUser = entity('84');
    const sourceHubSigner = addr('85');
    const targetHubSigner = addr('86');
    const targetUserSigner = addr('87');
    const state = makeState(sourceHub, sourceHubSigner, eth, sourceUser);
    const targetState = makeState(targetHub, targetHubSigner, base, targetUser);
    addReplica(env, state, sourceHubSigner);
    addReplica(env, targetState, targetHubSigner);
    const prepared = buildPreparedCrossJurisdictionRoute(
      {
        orderId: 'cross-clear-delayed',
        sourceHubSignerId: sourceHubSigner,
        targetHubSignerId: targetHubSigner,
        targetSignerId: targetUserSigner,
        source: {
          jurisdiction: jref(eth),
          entityId: sourceUser,
          counterpartyEntityId: sourceHub,
          tokenId: 1,
          amount: 1_000n,
        },
        target: {
          jurisdiction: jref(base),
          entityId: targetHub,
          counterpartyEntityId: targetUser,
          tokenId: 1,
          amount: 900n,
        },
        status: 'resting',
        createdAt: env.state.timestamp,
        updatedAt: env.state.timestamp,
      },
      { runtimeSeed: env.runtimeSeed, now: env.state.timestamp },
    );
    const route = {
      ...prepared,
      status: 'partially_filled' as const,
      fillSeq: 1,
      cumulativeFillRatio: 32_768,
    };
    state.crossJurisdictionSwaps?.set(route.orderId, route);
    targetState.crossJurisdictionSwaps?.set(route.orderId, cloneCrossJurisdictionRoute(route));
    const account = getTestAccountForWrite(state, sourceUser);
    const sourcePullAbsAmount =
      route.sourcePull!.signedAmount >= 0n ? route.sourcePull!.signedAmount : -route.sourcePull!.signedAmount;
    const sourcePullPayerIsLeft = route.sourcePull!.signedAmount < 0n;
    const sourceDelta = {
      ...(account.state.deltas.get(route.sourcePull!.tokenId) ?? createDefaultDelta(route.sourcePull!.tokenId)),
    };
    if (sourcePullPayerIsLeft) sourceDelta.leftHold = sourcePullAbsAmount;
    else sourceDelta.rightHold = sourcePullAbsAmount;
    putTestAccountDelta(account, sourceDelta);
    account.state.pulls = PersistentAccountStateMap.fromEntries('pulls', [
      [
        route.sourcePull!.pullId,
        {
          pullId: route.sourcePull!.pullId,
          tokenId: 1,
          amount: route.sourcePull!.signedAmount,
          claimedRatio: 0,
          fullHash: route.sourcePull!.fullHash,
          partialRoot: route.sourcePull!.partialRoot, deadline: route.sourcePull!.deadline,
          crossJurisdiction: buildCrossJurisdictionPullBinding(
            { ...route, status: 'clearing' },
            'source',
          ),
          createdHeight: 0,
          createdTimestamp: env.state.timestamp,
        },
      ],
    ]);
    const targetAccount = getTestAccountForWrite(targetState, targetUser);
    const targetPullAbsAmount =
      route.targetPull!.signedAmount >= 0n ? route.targetPull!.signedAmount : -route.targetPull!.signedAmount;
    const targetPullPayerIsLeft = route.targetPull!.signedAmount < 0n;
    const targetDelta = {
      ...(targetAccount.state.deltas.get(route.targetPull!.tokenId) ?? createDefaultDelta(route.targetPull!.tokenId)),
    };
    if (targetPullPayerIsLeft) targetDelta.leftHold = targetPullAbsAmount;
    else targetDelta.rightHold = targetPullAbsAmount;
    putTestAccountDelta(targetAccount, targetDelta);
    targetAccount.state.pulls = PersistentAccountStateMap.fromEntries('pulls', [
      [
        route.targetPull!.pullId,
        {
          pullId: route.targetPull!.pullId,
          tokenId: route.targetPull!.tokenId,
          amount: route.targetPull!.signedAmount,
          claimedRatio: 0,
          fullHash: route.targetPull!.fullHash,
          partialRoot: route.targetPull!.partialRoot, deadline: route.targetPull!.deadline,
          crossJurisdiction: buildCrossJurisdictionPullBinding(route, 'target'),
          createdHeight: 0,
          createdTimestamp: env.state.timestamp,
        },
      ],
    ]);

    const result = await applyEntityTx(env, state, {
      type: 'requestCrossJurisdictionClear',
      data: { orderId: route.orderId, cancelRemainder: true },
    });

    expect(result.accountTxs).toEqual([]);
    expect(result.newState.crossJurisdictionSwaps?.get(route.orderId)?.status).toBe('clear_requested');
    const [clearMaterialization] = appendDefaultProposerCrossJMaterializations(
      env,
      {
        entityId: sourceHub,
        signerId: sourceHubSigner,
        entityEncPubKey: '',
        state: result.newState,
        mempool: [],
      } as EntityReplica,
      [],
    );
    expect(clearMaterialization?.type).toBe('materializeCrossJurisdictionClear');
    const sourceAccountRootBeforeMaterialization = computeAccountStateRoot(result.newState.accounts.get(sourceUser)!.state);
    const materialized = await applyEntityTx(env, result.newState, clearMaterialization!);
    expect(materialized.accountTxs?.map(op => op.tx.type)).toEqual(['cross_pull_close']);
    expect(materialized.accountTxs?.[0]?.accountId).toBe(sourceUser);
    expect((materialized.accountTxs?.[0]?.tx as any).data.binary).toMatch(/^0x/);
    expect((materialized.accountTxs?.[0]?.tx as any).data.binary).toMatch(/^0x8000/);
    const targetCloseOutput = materialized.outputs.find(output => output.entityId === targetHub);
    expect(targetCloseOutput).toMatchObject({
      entityId: targetHub,
      signerId: targetHubSigner,
    });
    expect(targetCloseOutput?.entityTxs?.map(tx => tx.type)).toEqual(['crossPullClose']);
    expect(materialized.newState.crossJurisdictionSwaps?.get(route.orderId)?.status).toBe('clearing');
    expect(computeAccountStateRoot(materialized.newState.accounts.get(sourceUser)!.state)).toBe(
      sourceAccountRootBeforeMaterialization,
    );
    const targetCloseCommand = targetCloseOutput!.entityTxs![0]!;
    const stagedTargetClose = await applyEntityTx(env, targetState, targetCloseCommand);
    expect(stagedTargetClose.accountTxs?.map(op => op.tx.type)).toEqual(['cross_pull_close']);
    expect(stagedTargetClose.accountTxs?.[0]?.accountId).toBe(targetUser);
    expect(stagedTargetClose.newState.crossJurisdictionSwaps?.get(route.orderId)?.status).toBe('clearing');
    const byTargetHub = targetHub.toLowerCase() < targetUser.toLowerCase();
    const targetCloseResult = await applyAccountTx(
      getTestAccountForWrite(stagedTargetClose.newState, targetUser),
      stagedTargetClose.accountTxs![0]!.tx,
      byTargetHub,
      env.state.timestamp,
      1,
    );
    expect(targetCloseResult.ok, targetCloseResult.ok ? undefined : targetCloseResult.rejection.message).toBe(true);
    expect(stagedTargetClose.newState.accounts.get(targetUser)!.state.pulls?.has(route.targetPull!.pullId)).toBe(false);

    const accountAfterClear = getTestAccountForWrite(materialized.newState, sourceUser);
    const invalidProposalAccount = forkAccountReplicaShell(accountAfterClear);
    const validClose = materialized.accountTxs![0]!.tx;
    if (validClose.type !== 'cross_pull_close') throw new Error('TEST_CROSS_J_CLOSE_REQUIRED');
    const invalidClose: Extract<AccountTx, { type: 'cross_pull_close' }> = {
      ...validClose,
      data: {
        ...validClose.data,
        binary: '0x00',
      },
    };
    invalidProposalAccount.mempool = [invalidClose];
    await expect(
      proposeAccountFrame(createAccountConsensusContext(env), invalidProposalAccount, env.state.timestamp, state.lastFinalizedJHeight),
    ).rejects.toThrow('CROSS_J_PULL_CLOSE_PROPOSAL_FAILED');
    expect(invalidProposalAccount.mempool).toEqual([invalidClose]);
    expect(invalidProposalAccount.pendingFrame).toBeUndefined();

    // A peer that withholds one ACK past D_source must not halt the Hub, and a clear that starts late queues no leg.
    const lateAt = (route.sourcePull!.deadline + 1) * 1_000;
    const lateAccount = forkAccountReplicaShell(accountAfterClear);
    lateAccount.mempool = [validClose];
    await proposeAccountFrame(createAccountConsensusContext(env), lateAccount, lateAt, state.lastFinalizedJHeight);
    expect(lateAccount.mempool).toEqual([]);
    expect(lateAccount.state.pulls.has(route.sourcePull!.pullId)).toBe(true);
    result.newState.timestamp = lateAt;
    const lateClear = await applyEntityTx(env, result.newState, {
      type: 'requestCrossJurisdictionClear', data: { orderId: route.orderId, cancelRemainder: true },
    });
    expect([lateClear.accountTxs, lateClear.outputs]).toEqual([[], []]);

    const bySourceHub = sourceHub.toLowerCase() < sourceUser.toLowerCase();
    const resolveResult = await applyAccountTx(
      accountAfterClear,
      materialized.accountTxs![0]!.tx,
      bySourceHub,
      env.state.timestamp,
      1,
    );
    expect(resolveResult.ok, resolveResult.ok ? undefined : resolveResult.rejection.message).toBe(true);
    expect(accountAfterClear.state.pulls?.has(route.sourcePull!.pullId)).toBe(false);
    expect(classifyCommittedSwapCancels(accountAfterClear, [
      { type: 'swap_cancel_request', data: { offerId: route.orderId } },
      validClose,
    ])).toEqual([false, undefined]);
    const releasedDelta = accountAfterClear.state.deltas.get(route.sourcePull!.tokenId)!;
    expect(sourcePullPayerIsLeft ? releasedDelta.leftHold : releasedDelta.rightHold).toBe(0n);
  });

  test('target cross_pull_close rejects user-authored economics before target binding has fill progress', async () => {
    const env = createEmptyEnv('cross-close-forged-target-economics');
    env.state.timestamp = 10_000;
    env.quietRuntimeLogs = true;
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const base = makeJurisdiction('Base', 8453, '21', '22');
    const sourceUser = entity('7a');
    const sourceHub = entity('7b');
    const targetHub = entity('7c');
    const targetUser = entity('7d');
    const prepared = buildPreparedCrossJurisdictionRoute(
      {
        orderId: 'cross-close-forged-target-economics',
        source: {
          jurisdiction: jref(eth),
          entityId: sourceUser,
          counterpartyEntityId: sourceHub,
          tokenId: 1,
          amount: 1_000n,
        },
        target: {
          jurisdiction: jref(base),
          entityId: targetHub,
          counterpartyEntityId: targetUser,
          tokenId: 1,
          amount: 900n,
        },
        status: 'resting',
        createdAt: env.state.timestamp,
        updatedAt: env.state.timestamp,
      },
      {
        runtimeSeed: env.runtimeSeed,
        now: env.state.timestamp,
      },
    );
    const fillRatio = 0x8000;
    const privateSeed = deriveCrossJurisdictionPrivateSeed(env.runtimeSeed!, prepared);
    const binary = buildCrossJurisdictionPullReveal(prepared, fillRatio, privateSeed).binary;
    // The binary opens the ladder of this Pull, so the rejection must come from the authorization gate:
    // a close authored by the user side is never accepted, whatever it pays.
    const account = makeAccount(targetUser, targetHub);
    const targetPull = prepared.targetPull!;
    const targetDelta = { ...(account.state.deltas.get(targetPull.tokenId) ?? createDefaultDelta(targetPull.tokenId)) };
    const targetAbsAmount = targetPull.signedAmount >= 0n ? targetPull.signedAmount : -targetPull.signedAmount;
    if (targetPull.signedAmount > 0n) targetDelta.rightHold = targetAbsAmount;
    else targetDelta.leftHold = targetAbsAmount;
    putTestAccountDelta(account, targetDelta);
    account.state.pulls = PersistentAccountStateMap.fromEntries('pulls', [
      [
        targetPull.pullId,
        {
          pullId: targetPull.pullId,
          tokenId: targetPull.tokenId,
          amount: targetPull.signedAmount,
          claimedRatio: 0,
          fullHash: targetPull.fullHash,
          partialRoot: targetPull.partialRoot, deadline: targetPull.deadline,
          crossJurisdiction: buildCrossJurisdictionPullBinding(prepared, 'target'),
          createdHeight: 0,
          createdTimestamp: env.state.timestamp,
        },
      ],
    ]);
    const before = computeAccountStateRoot(account.state);
    const result = await applyAccountTx(
      account,
      {
        type: 'cross_pull_close',
        data: {
          pullId: targetPull.pullId,
          crossJurisdiction: buildCrossJurisdictionPullBinding(prepared, 'target'),
          binary,
        },
      },
      targetUser.toLowerCase() < targetHub.toLowerCase(),
      env.state.timestamp,
      1,
    );

    expect(result.ok).toBe(false);
    expect(result.ok ? undefined : result.rejection.message).toContain('Only the target Hub');
    expect(computeAccountStateRoot(account.state)).toBe(before);
    expect(account.state.pulls?.has(targetPull.pullId)).toBe(true);
  });

  test('source cross_pull_close pays no more than its ladder opens', async () => {
    const env = createEmptyEnv('cross-close-forged-source-economics');
    env.state.timestamp = 10_000;
    env.quietRuntimeLogs = true;
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const base = makeJurisdiction('Base', 8453, '21', '22');
    const sourceUser = entity('6a');
    const sourceHub = entity('6b');
    const targetHub = entity('6c');
    const targetUser = entity('6d');
    const prepared = buildPreparedCrossJurisdictionRoute(
      {
        orderId: 'cross-close-forged-source-economics',
        source: {
          jurisdiction: jref(eth),
          entityId: sourceUser,
          counterpartyEntityId: sourceHub,
          tokenId: 1,
          amount: 1_000n,
        },
        target: {
          jurisdiction: jref(base),
          entityId: targetHub,
          counterpartyEntityId: targetUser,
          tokenId: 1,
          amount: 900n,
        },
        status: 'resting',
        createdAt: env.state.timestamp,
        updatedAt: env.state.timestamp,
      },
      { runtimeSeed: env.runtimeSeed, now: env.state.timestamp },
    );
    const fillRatio = 0x8000;
    const privateSeed = deriveCrossJurisdictionPrivateSeed(env.runtimeSeed!, prepared);
    const binary = buildCrossJurisdictionPullReveal(prepared, fillRatio, privateSeed).binary;
    const account = makeAccount(sourceUser, sourceHub);
    const sourcePull = prepared.sourcePull!;
    const delta = { ...(account.state.deltas.get(sourcePull.tokenId) ?? createDefaultDelta(sourcePull.tokenId)) };
    const held = sourcePull.signedAmount >= 0n ? sourcePull.signedAmount : -sourcePull.signedAmount;
    if (sourcePull.signedAmount > 0n) delta.rightHold = held;
    else delta.leftHold = held;
    putTestAccountDelta(account, delta);
    account.state.pulls = PersistentAccountStateMap.fromEntries('pulls', [
      [sourcePull.pullId, {
        pullId: sourcePull.pullId,
        tokenId: sourcePull.tokenId,
        amount: sourcePull.signedAmount,
        claimedRatio: 0,
        fullHash: sourcePull.fullHash,
        partialRoot: sourcePull.partialRoot, deadline: sourcePull.deadline,
        crossJurisdiction: buildCrossJurisdictionPullBinding(prepared, 'source'),
        createdHeight: 0,
        createdTimestamp: env.state.timestamp,
      }],
    ]);
    const root = computeAccountStateRoot(account.state);
    const binding = buildCrossJurisdictionPullBinding(prepared, 'source');
    const close = (data: Partial<Extract<AccountTx, { type: 'cross_pull_close' }>['data']>, on = account) => applyAccountTx(
      on,
      { type: 'cross_pull_close', data: { pullId: sourcePull.pullId, crossJurisdiction: binding, binary, ...data } },
      sourceHub.toLowerCase() < sourceUser.toLowerCase(),
      env.state.timestamp,
      1,
    );
    // 0x8000 of 65535 opens 500 of the 1000 units in this Pull.
    for (const [data, refusal] of [
      [{ executionAmount: 501n }, 'execution amount invalid'],
      [{ executionAmount: 0n }, 'execution amount invalid'],
      [{ crossJurisdiction: { ...binding, orderId: 'another-order' } }, 'binding does not match pull'],
      [{ binary: `0x${'00'.repeat(32)}` }, 'HASHLADDER_BINARY_VERIFY_FAILED'],
    ] as const) {
      const refused = await close(data);
      expect(refused.ok).toBe(false);
      expect(refused.ok ? undefined : refused.rejection.message).toContain(refusal);
      expect(computeAccountStateRoot(account.state)).toBe(root);
      expect(account.state.pulls?.has(sourcePull.pullId)).toBe(true);
    }

    for (const [data, paid] of [[{}, 500n], [{ executionAmount: 499n }, 499n]] as const) {
      const closing = forkAccountReplicaShell(account);
      const before = closing.state.deltas.get(sourcePull.tokenId)!.offdelta;
      const closed = await close(data, closing);
      expect(closed.ok, closed.ok ? undefined : closed.rejection.message).toBe(true);
      expect(closing.state.pulls?.has(sourcePull.pullId)).toBe(false);
      const moved = closing.state.deltas.get(sourcePull.tokenId)!.offdelta - before;
      expect(moved < 0n ? -moved : moved).toBe(paid);
    }
  });

  test('source user routes cross-j clear through the source Account', async () => {
    const env = createEmptyEnv('cross-clear-source-account');
    env.state.timestamp = 10_000;
    env.quietRuntimeLogs = true;
    const eth = makeJurisdiction('Ethereum', 1, '11', '12');
    const base = makeJurisdiction('Base', 8453, '21', '22');
    const sourceUser = entity('81');
    const sourceHub = entity('82');
    const targetHub = entity('83');
    const targetUser = entity('84');
    const state = makeState(sourceUser, addr('85'), eth, sourceHub);
    // A peer may name an orderId this Entity never stored: a typed reject
    // (skipped tx), never a halt.
    const missing = await applyEntityTx(env, state, {
      type: 'requestCrossJurisdictionClear',
      data: { orderId: 'missing-cross-j-route', cancelRemainder: true },
    });
    expect(missing.skippedError).toContain('CROSS_J_CLEAR_ROUTE_MISSING:missing-cross-j-route');
    const prepared = buildPreparedCrossJurisdictionRoute(
      {
        orderId: 'cross-clear-source-account',
        source: {
          jurisdiction: jref(eth),
          entityId: sourceUser,
          counterpartyEntityId: sourceHub,
          tokenId: 1,
          amount: 1_000n,
        },
        target: {
          jurisdiction: jref(base),
          entityId: targetHub,
          counterpartyEntityId: targetUser,
          tokenId: 1,
          amount: 900n,
        },
        status: 'resting',
        createdAt: env.state.timestamp,
        updatedAt: env.state.timestamp,
      },
      { runtimeSeed: env.runtimeSeed, now: env.state.timestamp },
    );
    const restingRoute = {
      ...prepared,
      status: 'resting' as const,
    };
    state.crossJurisdictionSwaps?.set(restingRoute.orderId, restingRoute);
    const account = getTestAccountForWrite(state, sourceHub);
    putTestCrossPull(account, { ...restingRoute });

    const ignored = await applyEntityTx(env, state, {
      type: 'requestCrossJurisdictionClear',
      data: { orderId: restingRoute.orderId, cancelRemainder: false },
    });
    expect(ignored.accountTxs).toEqual([]);
    expect(ignored.newState.crossJurisdictionSwaps?.get(restingRoute.orderId)?.status).toBe('resting');

    const route = {
      ...prepared,
      status: 'partially_filled' as const,
      fillSeq: 1,
      cumulativeFillRatio: 32_768,
    };
    state.crossJurisdictionSwaps?.set(route.orderId, route);
    putTestCrossPull(getTestAccountForWrite(state, sourceHub), { ...route });

    const result = await applyEntityTx(env, state, {
      type: 'requestCrossJurisdictionClear',
      data: { orderId: route.orderId, cancelRemainder: true },
    });

    expect(result.outputs).toEqual([]);
    expect(result.accountTxs).toEqual([
      {
        accountId: sourceHub,
        tx: { type: 'swap_cancel_request', data: { offerId: route.orderId } },
      },
    ]);
    expect(result.newState.crossJurisdictionSwaps?.get(route.orderId)?.status).toBe('clear_requested');
  });
});
