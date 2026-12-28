import { createEntityFrameCandidateState } from '../../../../entity/state-clone';
import { expect, test } from 'bun:test';
import { applyAccountTxToMutableReplica } from '../../../../account/tx/apply';
import { createDefaultDelta } from '../../../../account/state/delta';
import { computeAccountStateRoot } from '../../../../account/commitment/state-root';
import { handleRequestCrossJurisdictionClearEntityTx } from '../../../../entity/tx/handlers/cross-j/clear';
import { handleOrderbookSweepCrossJurisdictionEntityTx } from '../../../../entity/tx/handlers/cross-j/sweep';
import { initCrontab } from '../../../../entity/scheduler';
import { applyCommittedCrossJurisdictionAccountTxFollowup } from '../../../../entity/tx/handlers/account-cross-j-followups';
import { readEntityFrameEventMessages } from '../../../../entity/frame-events';
import {
  buildPreparedCrossJurisdictionRoute,
  buildCrossJurisdictionPullBinding,
  isCrossJurisdictionTerminalStatus,
} from '../../../../extensions/cross-j';
import { createEmptyEnv } from '../../../../runtime';
import type { EntityCandidateEffect, EntityInput } from '../../../../entity/types';
import {
  addr,
  entity,
  getTestAccountForWrite,
  jref,
  makeJurisdiction,
  makeState,
  putTestAccountDelta,
  putTestAccountPull,
} from '../../../helpers/cross-j';

test('only an explicit cancel closes an unfilled pair, however old the order is', async () => {
  const createdAt = 10_000;
  const yearsLater = 200_000_000_000;
  const env = createEmptyEnv('cross-expiry-holds');
  env.state.timestamp = yearsLater;
  const sourceJ = makeJurisdiction('Source', 1, '11', '12');
  const targetJ = makeJurisdiction('Target', 8453, '21', '22');
  const sourceUser = entity('a1');
  const sourceHub = entity('a2');
  const targetHub = entity('a3');
  const targetUser = entity('a4');
  const route = {
    ...buildPreparedCrossJurisdictionRoute(
      {
        orderId: 'expiry-unfilled',
        sourceHubSignerId: addr('b2'),
        targetHubSignerId: addr('b3'),
        source: {
          jurisdiction: jref(sourceJ),
          entityId: sourceUser,
          counterpartyEntityId: sourceHub,
          tokenId: 1,
          amount: 1_000n,
        },
        target: {
          jurisdiction: jref(targetJ),
          entityId: targetHub,
          counterpartyEntityId: targetUser,
          tokenId: 1,
          amount: 900n,
        },
        status: 'resting',
        createdAt,
        updatedAt: createdAt,
      },
      { runtimeSeed: env.runtimeSeed!, now: createdAt },
    ),
    status: 'resting' as const,
  };
  const source = makeState(sourceHub, addr('b2'), sourceJ, sourceUser);
  const target = makeState(targetHub, addr('b3'), targetJ, targetUser);
  for (const [state, peer, leg] of [
    [source, sourceUser, 'source'],
    [target, targetUser, 'target'],
  ] as const) {
    state.timestamp = yearsLater;
    state.crontabState = initCrontab();
    state.crossJurisdictionSwaps?.set(route.orderId, route);
    const account = getTestAccountForWrite(state, peer);
    const pull = leg === 'source' ? route.sourcePull! : route.targetPull!;
    const delta = { ...(account.state.deltas.get(1) ?? createDefaultDelta(1)) };
    if (pull.signedAmount > 0n) delta.rightHold = pull.signedAmount;
    else delta.leftHold = -pull.signedAmount;
    putTestAccountDelta(account, delta);
    putTestAccountPull(account, pull.pullId, {
      ...pull,
      amount: pull.signedAmount,
      crossJurisdiction: buildCrossJurisdictionPullBinding(route, leg),
      createdHeight: 0,
      createdTimestamp: createdAt,
    });
  }
  for (const at of [yearsLater - 1, yearsLater]) {
    source.timestamp = env.state.timestamp = at;
    const swept = handleOrderbookSweepCrossJurisdictionEntityTx(createEntityFrameCandidateState(source), {
      type: 'orderbookSweepCrossJurisdiction',
      data: { orderId: route.orderId },
    }, env);
    expect(swept).not.toHaveProperty('accountTxs');
    expect(swept.outputs).toEqual([]);
    expect(swept.newState.crossJurisdictionSwaps?.get(route.orderId)?.status).toBe('resting');
  }
  const request = { type: 'requestCrossJurisdictionClear', data: { orderId: route.orderId, cancelRemainder: true } } as const;
  const cleared = handleRequestCrossJurisdictionClearEntityTx(createEntityFrameCandidateState(source), request, env, { storageChanges: [] });
  expect(cleared.accountTxs).toHaveLength(1);
  const sourceClose = cleared.accountTxs![0]!;
  expect(sourceClose.tx.type).toBe('cross_pull_close');
  const targetClose = cleared.outputs.flatMap(output => output.entityTxs ?? []).find(tx => tx.type === 'crossPullClose');
  if (!targetClose || targetClose.type !== 'crossPullClose') throw new Error('TARGET_CANCEL_CLOSE_MISSING');
  const closes = [
    [cleared.newState, sourceUser, sourceHub, sourceClose.tx],
    [
      target,
      targetUser,
      targetHub,
      {
        type: 'cross_pull_close' as const,
        data: {
          pullId: route.targetPull!.pullId,
          crossJurisdiction: buildCrossJurisdictionPullBinding(route, 'target'),
          binary: targetClose.data.binary,
        },
      },
    ],
  ] as const;
  for (const [state, peer, sender, tx] of closes) {
    const account = getTestAccountForWrite(state, peer);
    const deltaBefore = account.state.deltas.get(1)!;
    expect(deltaBefore.leftHold + deltaBefore.rightHold).toBeGreaterThan(0n);
    const beforeRoot = computeAccountStateRoot(account.state);
    const closed = await applyAccountTxToMutableReplica(account, tx, sender === account.state.leftEntity, yearsLater, 1);
    expect(closed.ok).toBe(true);
    const after = account.state.deltas.get(1)!;
    expect(after.offdelta).toBe(deltaBefore.offdelta);
    expect(after.collateral).toBe(deltaBefore.collateral);
    expect(after.leftHold + after.rightHold).toBe(0n);
    expect(account.state.pulls?.size).toBe(0);
    expect(computeAccountStateRoot(account.state)).not.toBe(beforeRoot);
    const outputs: EntityInput[] = [];
    const told: EntityCandidateEffect[] = [];
    applyCommittedCrossJurisdictionAccountTxFollowup(state, peer, tx, state.timestamp, { outputs: outputs, swapOffersCreated: [], accountTxs: [], candidateEffects: told } as never);
    // Only the user's own record tells a person how the order ended.
    expect(told).toEqual([]);
    expect(isCrossJurisdictionTerminalStatus(state.crossJurisdictionSwaps?.get(route.orderId)?.status)).toBe(true);
  }
  expect(readEntityFrameEventMessages(cleared.newState)).toContain(
    `🌉 Cross-j clear ${route.orderId} queued atomic Hub pure-cancel close`,
  );
  const repeated = handleRequestCrossJurisdictionClearEntityTx(createEntityFrameCandidateState(cleared.newState), request, env, { storageChanges: [] });
  expect(repeated.accountTxs).toEqual([]);
  expect(repeated.outputs).toHaveLength(0);
});
