import { describe, expect, test } from 'bun:test';

import type { JBatch } from '../../../core/jurisdiction/machine/batch';
import { computeMoveSourceAvailableBalanceForEndpoint } from '../../../frontend/src/lib/components/Entity/move/move-balance';
import {
  buildOpenOutgoingDebtTotals,
  buildPendingBatchActionTxs,
} from '../../../frontend/src/lib/components/Entity/payments/pending-batch-preview';
import {
  buildPendingBatchState,
  canBroadcastPendingBatch,
  countBatchOps,
  getPendingBatchReserveIssue,
  projectPendingBatchReserves,
} from '../../../frontend/src/lib/components/Entity/move/pending-batch';

const batch = (input: Partial<JBatch>): JBatch => ({
  counterDisputes: [],
  reserveToCollateral: [],
  collateralToReserve: [],
  settlements: [],
  reserveToReserve: [],
  disputeStarts: [],
  disputeFinalizations: [],
  externalTokenToReserve: [],
  reserveToExternalToken: [],
  revealSecrets: [],
  hashLadderRegistrations: [],
  ...input,
} as JBatch);

describe('pending batch helpers', () => {
  const entityId = `0x${'11'.repeat(32)}`;
  const creditor = `0x${'22'.repeat(32)}`;
  const debt = {
    debtId: 'debt-1', tokenId: 1, debtor: entityId, creditor, counterparty: creditor, direction: 'out',
    createdAmount: 300n, paidAmount: 100n, remainingAmount: 200n, status: 'open',
    createdDebtIndex: 0, currentDebtIndex: 0, createdSeq: 7n, createdAtBlock: 1, createdTxHash: '0x01',
    lastUpdatedBlock: 2, lastUpdatedTxHash: '0x02', lastEventType: 'DebtEnforced',
  } as const;
  const outDebtsByToken = new Map([[1, new Map([[debt.debtId, debt]])]]);
  const draft = batch({
    settlements: [{
      leftEntity: entityId, rightEntity: creditor, sig: '0x1234', nonce: 1,
      diffs: [{ tokenId: 1, leftDiff: -50n, rightDiff: 50n, collateralDiff: 0n, ondeltaDiff: 0n }],
      forgiveDebts: [{ leftIsDebtor: true, tokenId: 1, debtIndex: 0, createdSeq: 7n }],
    }],
    reserveToExternalToken: [{ receivingEntity: entityId, tokenId: 1, amount: 450n }],
  });
  const preview = { entityId, batch: draft, onchainReserves: new Map([[1, 500n]]), outDebtsByToken };
  const activeXlnFunctions = { getTokenInfo: () => ({ symbol: 'USDC', decimals: 6 }) };
  const max = (reservePreview: ReturnType<typeof projectPendingBatchReserves>, to: 'external' | 'account' | 'reserve') =>
    computeMoveSourceAvailableBalanceForEndpoint({
      from: 'reserve', to, reservePreview, row: { reserveBalance: 500n, externalBalance: 0n, accountBalance: 0n },
      liveTransferToken: { tokenId: 1 }, externalToken: null, sourceAccountId: '',
      accountSpendable: () => 0n, reserveBalance: () => 500n,
    });

  test('Move MAX honors signed forgiveness only after R2R and deducts each paid debt once', () => {
    const options = { ...preview, openDebtByToken: new Map([[1, 200n]]) };
    const settlement = draft.settlements[0]!;
    for (const sig of [settlement.sig, '[redacted]']) {
      const projected = projectPendingBatchReserves({ ...options, batch: batch({ settlements: [{ ...settlement, sig }] }) });
      expect(max(projected, 'external')).toBe(450n);
      expect(max(projected, 'account')).toBe(450n);
      expect(max(projected, 'reserve')).toBe(0n);
    }
    const paid = projectPendingBatchReserves({
      ...options, batch: batch({ settlements: [{ ...settlement, forgiveDebts: [] }] }),
    });
    expect(max(paid, 'external')).toBe(250n);
    expect(max(projectPendingBatchReserves(options), 'external')).toBe(0n);
    expect(max(projectPendingBatchReserves({ ...options, batch: null }), 'external')).toBe(300n);
  });

  test('Move MAX never spends an unsigned or unverified forgiveness', () => {
    const options = { ...preview, openDebtByToken: new Map([[1, 200n]]) };
    const settlement = draft.settlements[0]!;
    for (const sig of ['', '0x']) {
      const projected = projectPendingBatchReserves({ ...options, batch: batch({ settlements: [{ ...settlement, sig }] }) });
      expect(projected.issue?.unresolvedDebtIndex).toBe(0);
      expect(max(projected, 'external')).toBe(0n);
    }
    const sampled = projectPendingBatchReserves({
      ...options, batch: batch({ settlements: [settlement] }), openDebtByToken: new Map([[1, 250n]]),
    });
    expect(sampled.issue?.unresolvedDebtIndex).toBe(0);
    expect(max(sampled, 'account')).toBe(0n);
  });

  test('uses the remaining amount of a matching debt for the withdrawal after settlement', () => {
    const { byToken } = buildOpenOutgoingDebtTotals({ replica: { state: { outDebtsByToken } }, activeXlnFunctions });
    const issue = getPendingBatchReserveIssue({ ...preview, openDebtByToken: byToken });
    expect(issue).toBeNull();
    expect(canBroadcastPendingBatch(buildPendingBatchState({ batch: draft }), issue)).toBe(true);
    expect(byToken.get(1)).toBe(200n);
  });

  test('uses full projected totals and blocks a draft whose sampled debts cannot establish the FIFO', () => {
    const debtTotals = { outgoing: new Map([[1, 1_000_000n]]), incoming: new Map<number, bigint>() };
    const summary = buildOpenOutgoingDebtTotals({
      replica: { state: { outDebtsByToken, debtTotals } }, activeXlnFunctions,
    });
    expect(summary.usdTotal).toBe(1);
    expect(summary.byToken.get(1)).toBe(1_000_000n);
    const issue = getPendingBatchReserveIssue({ ...preview, openDebtByToken: summary.byToken });
    expect(issue).toMatchObject({ opType: 'settlement', unresolvedDebtIndex: 0 });
    expect(canBroadcastPendingBatch(buildPendingBatchState({ batch: draft }), issue)).toBe(false);
  });

  test('counts every visible batch operation bucket', () => {
    expect(countBatchOps(batch({
      counterDisputes: [{}] as any,
      reserveToCollateral: [{ tokenId: 1, pairs: [] }] as any,
      collateralToReserve: [{ tokenId: 1, amount: 1n }] as any,
      settlements: [{}] as any,
      reserveToReserve: [{ tokenId: 1, amount: 1n }] as any,
      disputeStarts: [{}] as any,
      disputeFinalizations: [{}] as any,
      externalTokenToReserve: [{}] as any,
      reserveToExternalToken: [{}] as any,
      revealSecrets: [{}] as any,
      hashLadderRegistrations: [{}] as any,
    }))).toBe(11);
  });

  test('keeps registration-only draft and sent batches actionable', () => {
    const registration = {
      counterpartyEntity: '0x03',
      targetRole: true,
      fullHash: '0x01',
      partialRoot: '0x02',
      witness: { fillRatio: 1 },
    };
    const draft = batch({ hashLadderRegistrations: [registration] as any });
    const sent = batch({ hashLadderRegistrations: [registration] as any });

    expect(buildPendingBatchState({ batch: draft })).toMatchObject({
      draftCount: 1,
      mode: 'draft',
      hasDraftBatch: true,
    });
    expect(buildPendingBatchState({ sentBatch: { batch: sent } })).toMatchObject({
      sentCount: 1,
      mode: 'sent',
      hasSentBatch: true,
    });
  });

  test('derives draft-first state and preview batch', () => {
    const draft = batch({ reserveToReserve: [{}] as any });
    const sent = batch({ reserveToExternalToken: [{}, {}] as any });

    expect(buildPendingBatchState({ batch: draft, sentBatch: { batch: sent } })).toEqual({
      draftCount: 1,
      sentCount: 2,
      count: 1,
      mode: 'draft',
      hasDraftBatch: true,
      hasSentBatch: true,
      previewBatch: draft,
    });
    expect(buildPendingBatchState({ batch: null, sentBatch: { batch: sent } })).toMatchObject({
      draftCount: 0,
      sentCount: 2,
      count: 2,
      mode: 'sent',
      hasDraftBatch: false,
      hasSentBatch: true,
      previewBatch: sent,
    });
    expect(buildPendingBatchState(null)).toMatchObject({
      count: 0,
      mode: null,
      hasDraftBatch: false,
      hasSentBatch: false,
      previewBatch: null,
    });
  });

  test('allows broadcast only for issue-free draft without sent batch', () => {
    expect(canBroadcastPendingBatch({ hasDraftBatch: true, hasSentBatch: false }, null)).toBe(true);
    expect(canBroadcastPendingBatch({ hasDraftBatch: false, hasSentBatch: false }, null)).toBe(false);
    expect(canBroadcastPendingBatch({ hasDraftBatch: true, hasSentBatch: true }, null)).toBe(false);
    expect(canBroadcastPendingBatch({ hasDraftBatch: true, hasSentBatch: false }, { issue: true })).toBe(false);
  });

  test('builds exact global pending-batch action txs', () => {
    expect(buildPendingBatchActionTxs('clear')).toEqual([
      { type: 'j_clear_batch', data: { reason: 'global-batch-bar-clear' } },
    ]);
    expect(buildPendingBatchActionTxs('broadcast')).toEqual([
      { type: 'j_broadcast', data: {} },
    ]);
    expect(buildPendingBatchActionTxs('rebroadcast')).toEqual([
      { type: 'j_rebroadcast', data: { gasBumpBps: 1000 } },
    ]);
  });
});
