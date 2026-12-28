import { createEntityFrameCandidateState } from '../../../../entity/state-clone';
import { describe, expect, test } from 'bun:test';

import { applyAccountTxToMutableReplica } from '../../../../account/tx/apply';
import { createDefaultDelta } from '../../../../account/state/delta';
import { requirePersistentAccountStateMap } from '../../../../account/state/persistent-state-map';
import { createSettlementWorkspaceHash } from '../../../../account/tx/handlers/settlement/transition';
import { canAutoApproveWorkspace, handleSettleUpdate } from '../../../../entity/tx/handlers/payments/settle';
import { FailureDispositionError } from '../../../../protocol/errors/failure-taxonomy';
import { createEmptyEnv } from '../../../../runtime';
import type { AccountReplica, AccountTx, Delta, SettlementOp } from '../../../../types/account';
import { entity, makeAccount, makeState, openWritableEntityAccounts } from '../../../helpers/cross-j';

const LEFT = entity('11');
const RIGHT = entity('22');

const transition = (data: Record<string, unknown>): AccountTx => ({
  type: 'settle_transition',
  data,
} as unknown as AccountTx);

const putDelta = (account: AccountReplica, delta: Delta): void => {
  account.state.deltas = requirePersistentAccountStateMap(account.state.deltas, 'deltas')
    .updated(delta.tokenId, delta);
};

const upsert = async (
  account: ReturnType<typeof makeAccount>,
  data: {
    revision: number;
    previousWorkspaceHash?: string;
    ops: SettlementOp[];
    executorIsLeft: boolean;
    memo?: string;
  },
) => applyAccountTxToMutableReplica(account, transition({ kind: 'upsert', ...data }), true, 1_000);

describe('settlement collateral protection and post-upsert update guards', () => {
  test('Board 4.1: c2r exceeding physical collateral pool is rejected; credit-backed c2r needs explicit peer approval', async () => {
    const account = makeAccount(LEFT, RIGHT);
    putDelta(account, {
      ...createDefaultDelta(1),
      collateral: 100n,
      ondelta: 50n,
      offdelta: 0n,
      leftCreditLimit: 1_000n,
      rightCreditLimit: 1_000n,
    });
    const overPool = await upsert(account, {
      revision: 1,
      ops: [{ type: 'c2r', tokenId: 1, amount: 120n }],
      executorIsLeft: true,
    });
    expect(overPool.ok).toBe(false);
    if (!overPool.ok) {
      expect(overPool.rejection.message).toBe('SETTLEMENT_PROJECTED_COLLATERAL_RANGE:token=1');
    }
    expect(account.state.settlementWorkspace).toBeUndefined();

    const creditBacked = await upsert(account, {
      revision: 1,
      ops: [{ type: 'c2r', tokenId: 1, amount: 80n }],
      executorIsLeft: true,
    });
    expect(creditBacked.ok).toBe(true);
    expect(account.state.settlementWorkspace).toBeDefined();
    expect(canAutoApproveWorkspace(account.state.settlementWorkspace!, false, account)).toBe(false);
  });

  test('Board 4.1: canAutoApproveWorkspace rejects peer c2r that drains local collateral or expands peer credit', () => {
    const account = makeAccount(LEFT, RIGHT);
    putDelta(account, {
      ...createDefaultDelta(1),
      collateral: 100n,
      ondelta: 100n,
      offdelta: -120n,
      leftCreditLimit: 1_000n,
      rightCreditLimit: 1_000n,
    });
    const base = {
      revision: 1,
      ops: [{ type: 'c2r' as const, tokenId: 1, amount: 50n }],
      lastModifiedByLeft: true,
      executorIsLeft: true,
      status: 'awaiting_counterparty' as const,
      createdAt: 1_000,
      lastUpdatedAt: 1_000,
    };
    const draining = { ...base, workspaceHash: createSettlementWorkspaceHash(account.state, base) };
    expect(canAutoApproveWorkspace(draining, false, account)).toBe(false);

    const safeAccount = makeAccount(LEFT, RIGHT);
    putDelta(safeAccount, {
      ...createDefaultDelta(1),
      collateral: 100n,
      ondelta: 100n,
      offdelta: 0n,
      leftCreditLimit: 1_000n,
      rightCreditLimit: 1_000n,
    });
    const safe = { ...base, workspaceHash: createSettlementWorkspaceHash(safeAccount.state, base) };
    expect(canAutoApproveWorkspace(safe, false, safeAccount)).toBe(true);
  });

  test('Board 4.3: handleSettleUpdate rejects any post-upsert workspace state before queuing mempool', async () => {
    const ops: SettlementOp[] = [{ type: 'r2r', tokenId: 1, amount: 1n }];
    const cases: Array<Record<string, unknown>> = [
      { settlementHash: `0x${'44'.repeat(32)}` },
      { nonceAtSign: 1 },
      { compiledDiffs: [] },
      { compiledForgiveDebts: [] },
      { postSettlementDisputeProof: { disputeHash: `0x${'55'.repeat(32)}`, proofBodyHash: `0x${'66'.repeat(32)}`, nonce: 2, proposerIsLeft: true } },
      { status: 'ready_to_submit' },
      { status: 'submitted' },
    ];
    for (const patch of cases) {
      const account = makeAccount(LEFT, RIGHT);
      const base = {
        revision: 1,
        ops,
        lastModifiedByLeft: true,
        executorIsLeft: true,
        status: 'awaiting_counterparty' as const,
        createdAt: 1_000,
        lastUpdatedAt: 1_000,
      };
      const workspaceHash = createSettlementWorkspaceHash(account.state, base);
      account.state.settlementWorkspace = { ...base, workspaceHash, ...patch };
      const state = makeState(LEFT, 100);
      openWritableEntityAccounts(state).set(RIGHT, account);
      await expect((async () => handleSettleUpdate(createEntityFrameCandidateState(state), { type: 'settle_update', data: { counterpartyEntityId: RIGHT, ops } }, createEmptyEnv('settle-update-post-upsert') as never))()).rejects.toBeInstanceOf(FailureDispositionError);
      expect(account.mempool).toHaveLength(0);
    }
  });
});
