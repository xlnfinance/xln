import { expect } from 'bun:test';
import { executeCrontab, HUB_REBALANCE_INTERVAL_MS, initCrontab } from '../../../../entity/scheduler';
import { hubRebalanceHandler } from '../../../../entity/scheduler/rebalance';
import { initJBatch } from '../../../../jurisdiction/machine/batch';
import { createEmptyEnv } from '../../../../runtime';
import { createDefaultDelta } from '../../../../account/state/delta';
import {
  addReplica,
  entity,
  makeAnchoredJurisdiction,
  makeJurisdiction,
  makeState,
  registerTestSigner,
} from '../../../helpers/cross-j';
import { transition, writableAccount } from '../../../helpers/consensus/settlement-transition';
import { LEFT, RIGHT, putDelta, putRequestedRebalance, putRequestedRebalanceFeeState, upsertOnState } from './fixtures';

export function registerScheduler(test: typeof import('bun:test').test): void {
  test('hub rebalance funds what a full draft still has room for and leaves the rest requested', async () => {
    const env = createEmptyEnv('rebalance-r2c-atomic-batch');
    const jurisdiction = makeAnchoredJurisdiction('rebalance-r2c-atomic', 31337, 'a1', 'b2');
    const signer = registerTestSigner(env, 'rebalance-r2c-atomic-batch', '1');
    const state = makeState(LEFT, signer, jurisdiction, RIGHT);
    state.timestamp = 1_000;
    state.hubRebalanceConfig = {
      matchingStrategy: 'amount',
      policyVersion: 1,
      routingFeePPM: 0,
      baseFee: 0n,
      rebalanceLiquidityFeeBps: 0n,
    };
    state.jBatchState = initJBatch();
    state.reserves.set(1, 100n);
    state.reserves.set(2, 100n);
    const account = writableAccount(state, RIGHT);
    for (const tokenId of [1, 2]) {
      const delta = createDefaultDelta(tokenId);
      delta.offdelta = -100n;
      putDelta(account, delta);
      putRequestedRebalance(account, tokenId, 10n);
      putRequestedRebalanceFeeState(account, tokenId, {
        requestId: `request-${String(tokenId)}`,
        feeTokenId: tokenId,
        feePaidUpfront: 10n ** 30n,
        requestedAmount: 10n,
        policyVersion: 1,
        requestedAt: tokenId,
        requestedByLeft: false,
      });
    }
    state.jBatchState.batch.reserveToCollateral.push({
      receivingEntity: LEFT,
      tokenId: 1,
      pairs: [{ entity: RIGHT, amount: 1n }],
    });
    for (let index = 0; index < 49; index += 1) {
      state.jBatchState.batch.reserveToCollateral.push({
        receivingEntity: entity((index + 48).toString(16).padStart(2, '0')),
        tokenId: 1,
        pairs: [{ entity: RIGHT, amount: 1n }],
      });
    }
    addReplica(env, state, signer);
    const replica = env.state.eReplicas.values().next().value;
    if (!replica) throw new Error('REBALANCE_ATOMIC_TEST_REPLICA_MISSING');

    await hubRebalanceHandler(
      env,
      replica,
      {
        method: 'hubRebalance',
        intervalMs: HUB_REBALANCE_INTERVAL_MS,
        lastRun: 0,
        enabled: true,
        params: {},
      },
      {
        manualBroadcastInInput: false,
        accountChanges: new Set(),
      },
    );
    const funded = state.jBatchState.batch.reserveToCollateral;
    expect(funded).toHaveLength(50);
    expect(funded[0]?.pairs).toEqual([{ entity: RIGHT, amount: 11n }]);
    const submitted = state.accounts.get(RIGHT)!.shadow.rebalance.submittedAtByToken;
    expect([submitted.has(1), submitted.has(2)]).toEqual([true, false]);
  });

  test('hub scheduler waits for the fully Hanko-authorized settlement state before execute', async () => {
    const env = createEmptyEnv('settlement-transition-scheduler-awaiting-hanko');
    const jurisdiction = makeJurisdiction('settlement-transition-scheduler', 31337, 'a1', 'b2');
    const signer = registerTestSigner(env, 'settlement-transition-scheduler-awaiting-hanko', '1');
    const state = makeState(LEFT, signer, jurisdiction, RIGHT);
    putDelta(writableAccount(state, RIGHT), { ...createDefaultDelta(1), collateral: 1n, ondelta: 1n });
    state.timestamp = HUB_REBALANCE_INTERVAL_MS;
    state.hubRebalanceConfig = {
      matchingStrategy: 'amount',
      policyVersion: 1,
      routingFeePPM: 1,
      baseFee: 0n,
      rebalanceLiquidityFeeBps: 1n,
    };
    state.jBatchState = initJBatch();
    state.crontabState = initCrontab();
    for (const task of state.crontabState.tasks.values()) task.lastRun = state.timestamp;
    state.crontabState.tasks.get('hubRebalance')!.lastRun = 0;
    addReplica(env, state, signer);

    expect((await upsertOnState(state, RIGHT, {
      revision: 1,
      ops: [{ type: 'c2r', tokenId: 1, amount: 1n }],
      executorIsLeft: true,
    })).ok).toBe(true);
    const account = writableAccount(state, RIGHT);
    account.state.settlementWorkspace!.rightHanko = '0x1234';
    expect(account.state.settlementWorkspace!.status).toBe('awaiting_counterparty');
    const replica = env.state.eReplicas.values().next().value;
    if (!replica) throw new Error('SETTLEMENT_SCHEDULER_TEST_REPLICA_MISSING');

    const outputs = await executeCrontab(env, replica, state.crontabState, {
      manualBroadcastInInput: false,
      accountChanges: new Set(),
    });

    expect(outputs.flatMap(output => output.entityTxs ?? []).map(tx => tx.type))
      .not.toContain('settle_execute');
  });

  test('hub scheduler does not duplicate a ready settlement while its submit transition is pending', async () => {
    const env = createEmptyEnv('settlement-transition-scheduler-pending-submit');
    const jurisdiction = makeJurisdiction('settlement-transition-scheduler', 31337, 'a1', 'b2');
    const signer = registerTestSigner(env, 'settlement-transition-scheduler-pending-submit', '1');
    const state = makeState(LEFT, signer, jurisdiction, RIGHT);
    putDelta(writableAccount(state, RIGHT), { ...createDefaultDelta(1), collateral: 1n, ondelta: 1n });
    state.timestamp = HUB_REBALANCE_INTERVAL_MS;
    state.hubRebalanceConfig = {
      matchingStrategy: 'amount',
      policyVersion: 1,
      routingFeePPM: 1,
      baseFee: 0n,
      rebalanceLiquidityFeeBps: 1n,
    };
    state.jBatchState = initJBatch();
    state.crontabState = initCrontab();
    for (const task of state.crontabState.tasks.values()) task.lastRun = state.timestamp;
    state.crontabState.tasks.get('hubRebalance')!.lastRun = 0;
    addReplica(env, state, signer);

    expect((await upsertOnState(state, RIGHT, {
      revision: 1,
      ops: [{ type: 'c2r', tokenId: 1, amount: 1n }],
      executorIsLeft: true,
    })).ok).toBe(true);
    const account = writableAccount(state, RIGHT);
    const workspace = account.state.settlementWorkspace!;
    workspace.status = 'ready_to_submit';
    workspace.rightHanko = '0x1234';
    account.mempool.push(transition({
      kind: 'submit',
      revision: workspace.revision,
      workspaceHash: workspace.workspaceHash,
    }));
    const workspaceBefore = structuredClone(workspace);
    const mempoolBefore = structuredClone(account.mempool);
    const batchBefore = structuredClone(state.jBatchState);
    const replica = env.state.eReplicas.values().next().value;
    if (!replica) throw new Error('SETTLEMENT_SCHEDULER_TEST_REPLICA_MISSING');

    const outputs = await executeCrontab(env, replica, state.crontabState, {
      manualBroadcastInInput: false,
      accountChanges: new Set(),
    });

    expect(outputs.flatMap(output => output.entityTxs ?? []).map(tx => tx.type))
      .not.toContain('settle_execute');
    expect(account.state.settlementWorkspace).toEqual(workspaceBefore);
    expect(account.mempool).toEqual(mempoolBefore);
    expect(state.jBatchState).toEqual(batchBefore);
  });
}
