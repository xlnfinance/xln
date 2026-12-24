import { expect, test } from 'bun:test';

import {
  PersistentAccountStateMap,
  requirePersistentAccountStateMap,
} from '../../../account/state/persistent-state-map';
import { applyAccountTxToMutableReplica } from '../../../account/tx/apply';
import { checkAutoRebalance } from '../../../account/tx/handlers/rebalance/request-collateral';
import { createWorkerConsensusContext, type TsAccountWorkerState } from '../../../runtime/workers/account/worker-state';
import { makeAccount } from '../../helpers/cross-j';
import { applyCommittedAccountFrameFollowups } from '../../../entity/tx/handlers/account/committed-frame-followups';
import type { EntityCandidateEffect, EntityState } from '../../../entity/types';
import type { AccountFrame } from '../../../types/account';

const userId = `0x${'11'.repeat(32)}`;
const hubId = `0x${'ff'.repeat(32)}`;

const accountAtExposure = (outPeerCredit: bigint) => {
  const account = makeAccount(userId, hubId);
  const tokenId = 1;
  const delta = account.state.deltas.get(tokenId)!;
  account.state.deltas = requirePersistentAccountStateMap(
    account.state.deltas,
    'deltas',
  ).updated(tokenId, { ...delta, offdelta: outPeerCredit });
  account.state.rebalanceFeePolicies = PersistentAccountStateMap.fromEntries('rebalanceFeePolicies', [
    [tokenId, {
      right: {
        policyVersion: 1,
        baseFee: 1n,
        liquidityFeeBps: 0n,
        gasFee: 0n,
        updatedAt: 1, noticePeriodSeconds: 2, effectiveAt: 1,
      },
    }],
  ]);
  account.shadow.rebalance.policy = requirePersistentAccountStateMap(
    account.shadow.rebalance.policy,
    'rebalanceShadowPolicy',
  ).updated(tokenId, {
    r2cRequestSoftLimit: 500n,
    hardLimit: 10_000n,
    maxAcceptableFee: 100n,
  });
  return account;
};

test('auto rebalance triggers exactly at the inclusive soft limit', () => {
  expect(checkAutoRebalance(accountAtExposure(499n), userId, hubId, 1000)).toEqual([]);

  const atLimit = checkAutoRebalance(accountAtExposure(500n), userId, hubId, 1000);
  expect(atLimit).toHaveLength(1);
  expect(atLimit[0]).toEqual({
    type: 'request_collateral',
    data: {
      tokenId: 1,
      amount: 500n,
      feeTokenId: 1,
      feeAmount: 1n,
      policyVersion: 1,
    },
  });
});

test.each([0, 1])('auto rebalance crossing effectiveAt by %s ms applies without a stale-policy rejection', async offset => {
  const account = accountAtExposure(500n);
  account.state.rebalanceFeePolicies = PersistentAccountStateMap.fromEntries('rebalanceFeePolicies', []);
  for (const [version, fee, timestamp] of [[1, 1n, 1000], [2, 2n, 10_000]] as const) {
    expect((await applyAccountTxToMutableReplica(account, { type: 'rebalance_policy', data: {
      tokenId: 1, policyVersion: version, baseFee: fee, gasFee: 0n, liquidityFeeBps: 0n, noticePeriodSeconds: 2,
    } }, false, timestamp, 0)).ok).toBe(true);
  }
  const effectiveAt = account.state.rebalanceFeePolicies!.get(1)!.right!.effectiveAt;
  account.currentFrame = { ...account.currentFrame, timestamp: effectiveAt - 1 };
  const frameTimestamp = effectiveAt + offset;
  const [tx] = checkAutoRebalance(account, userId, hubId, frameTimestamp);
  if (!tx) throw new Error('AUTO_REBALANCE_TX_MISSING');
  const result = await applyAccountTxToMutableReplica(account, tx, true, frameTimestamp, 0);
  expect(result.ok).toBe(true);
  expect(tx).toMatchObject({ data: { policyVersion: 2, feeAmount: 2n } });
  expect(account.state.requestedRebalance.get(1)).toBe(498n);
});

test('TS Account worker preserves the committed collateral-request event', async () => {
  const account = accountAtExposure(500n);
  const tx = checkAutoRebalance(account, userId, hubId, 1000)[0];
  if (!tx) throw new Error('AUTO_REBALANCE_TX_MISSING');
  const worker = {
    jReplicas: new Map(),
  } as unknown as TsAccountWorkerState;
  const context = createWorkerConsensusContext(worker, 1_000, 0);

  const result = await applyAccountTxToMutableReplica(
    account,
    tx,
    true,
    1_000,
    0,
    false,
    context,
  );

  expect(result.ok).toBe(true);
  expect(result.candidateEffects).toEqual([{
    kind: 'runtimeEvent',
    eventName: 'request_collateral_committed',
    data: {
      entityId: userId,
      accountId: hubId,
      tokenId: 1,
      requestedAmount: '499',
      prepaidFee: '1',
      requestedAt: 1_000,
    },
  }]);
});

test('who asked for collateral learns the fee and the sum once, and the hub that got the fee has no such record', async () => {
  const account = accountAtExposure(500n);
  const [tx] = checkAutoRebalance(account, userId, hubId, 1000);
  if (!tx) throw new Error('AUTO_REBALANCE_TX_MISSING');
  const frame = (height: number) => ({ ...account.currentFrame, height, accountTxs: [tx, tx] }) as AccountFrame;
  const recorded = (entityId: string, counterpartyId: string, height: number) => {
    const effects: EntityCandidateEffect[] = [];
    const state = { entityId, accounts: new Map([[counterpartyId, account]]) } as unknown as EntityState;
    applyCommittedAccountFrameFollowups(state, counterpartyId, frame(height), true, [], undefined, effects);
    return effects.filter(effect => effect.kind === 'runtimeEvent' && effect.eventName === 'CollateralRequested');
  };
  const height = account.currentHeight + 1;
  // The second request of the same frame is skipped, so the person asked once.
  for (const each of [tx, tx]) expect((await applyAccountTxToMutableReplica(account, each, true, 1_000, 0)).ok).toBe(true);
  expect(recorded(userId, hubId, height)).toEqual([{
    kind: 'runtimeEvent',
    eventName: 'CollateralRequested',
    data: {
      entityId: userId, counterpartyId: hubId, requestId: `rebalance:left:1:${height}`, tokenId: 1, amount: 499n, feeAmount: 1n,
    },
  }]);
  expect(recorded(hubId, userId, height)).toEqual([]);
  // The next frame repeats the request while the first one is open: it takes no fee and is no second record.
  expect((await applyAccountTxToMutableReplica(account, tx, true, 1_001, 0)).ok).toBe(true);
  expect(recorded(userId, hubId, height + 1)).toEqual([]);
});

test('TS Account worker does not emit a committed receipt for collateral-request no-ops', async () => {
  const account = accountAtExposure(500n);
  const tx = checkAutoRebalance(account, userId, hubId, 1000)[0];
  if (!tx) throw new Error('AUTO_REBALANCE_TX_MISSING');
  const worker = {
    jReplicas: new Map(),
  } as unknown as TsAccountWorkerState;
  const context = createWorkerConsensusContext(worker, 1_000, 0);

  const first = await applyAccountTxToMutableReplica(account, tx, true, 1_000, 0, false, context);
  expect(first.ok).toBe(true);
  const duplicate = await applyAccountTxToMutableReplica(account, tx, true, 1_001, 0, false, context);

  expect(duplicate.ok).toBe(true);
  expect(duplicate.candidateEffects ?? []).toEqual([]);
  expect(account.state.requestedRebalance.get(1)).toBe(499n);
});

test('automatic cover prices base, gas and liquidity together strictly below the account threshold', () => {
  const account = accountAtExposure(10_000n);
  const charge = (gasFee: bigint, threshold?: number) => {
    account.state.rebalanceFeePolicies = PersistentAccountStateMap.fromEntries('rebalanceFeePolicies', [
      [1, {
        right: {
          policyVersion: 1,
          baseFee: 10n,
          gasFee,
          liquidityFeeBps: 20n,
          updatedAt: 1, noticePeriodSeconds: 2, effectiveAt: 1,
        },
      }],
    ]);
    return checkAutoRebalance(account, userId, hubId, 1000, threshold);
  };
  expect(charge(19n)).toMatchObject([{ data: { feeAmount: 49n } }]);
  expect(charge(20n)).toEqual([]);
  expect(charge(21n)).toEqual([]);
  expect(charge(20n, 51)).toHaveLength(1);
  expect(charge(0n, 0)).toEqual([]);
  expect(charge(71n, 500)).toEqual([]); // the absolute token cap still applies
});
