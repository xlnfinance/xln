import { expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { initJBatch } from '../../../../core/jurisdiction/machine/batch';
import { addr, entity, makeJurisdiction, makeState } from '../../../../core/__tests__/helpers/cross-j';
import { applyDebtCreated, applyDebtEnforced, applyDebtForgiven } from '../../../../core/entity/tx/j-events-observations/debt';
import { projectEntityCoreDoc } from '../../../../core/node/storage/read/projections';
import { compactEntityCoreForRemote } from '../../../../core/node/api/runtime-adapter/read/compact-view';
import { emptyPageMeta } from '../../../../core/node/api/runtime-adapter/read/context';
import type { EntityState } from '../../../../core/entity/types';
import type { RuntimeAdapterViewFrame } from '@xln/core/node/api/public/runtime-module';
import { availableAt, reservePreview, reserveWarning } from './move';
import { buildPendingBatchState, canBroadcastPendingBatch } from '@xln/frontend/lib/components/Entity/move/pending-batch';
import { estimateFoundationFee, foundationDraft } from '../../../../core/runtime/j-submit/gas/foundation-fee';

const debtor = entity('22');
const creditor = entity('11');
const frameFor = (state: EntityState): RuntimeAdapterViewFrame => ({
  head: {
    schemaVersion: 1,
    latestHeight: 0,
    latestMaterializedHeight: 0,
    latestSnapshotHeight: 0,
    snapshotPeriodFrames: 1,
    retainSnapshots: 1,
    epochMaxBytes: 1,
    accountMerkleRadix: 16,
    epochReplayBytes: 0,
    retainedWalBytes: 0,
  },
  height: 0,
  entities: [],
  activeEntityId: debtor,
  activeEntity: {
    summary: { entityId: debtor, label: 'Debtor', height: 0 },
    core: compactEntityCoreForRemote(projectEntityCoreDoc(state)),
    accounts: { ...emptyPageMeta(20), items: [] },
    books: { ...emptyPageMeta(20), items: [] },
  },
});
const reserveAvailable = (frame: RuntimeAdapterViewFrame, tokenId: number): bigint =>
  availableAt('reserve', { entityId: debtor, frame, accounts: [] }, tokenId, '', [], 'external');

test.each([21, 33])('Move subtracts all %i debts, even beyond the token and claim limits', count => {
  const state = makeState(debtor, addr('33'), makeJurisdiction('Ethereum', 31_337, 'dd', 'ee'));
  for (let tokenId = 1; tokenId <= 21; tokenId++) {
    state.reserves.set(tokenId, BigInt(count) * 50n + 450n);
    for (let debtIndex = 0; debtIndex < count; debtIndex++) {
      applyDebtCreated(state, {
        type: 'DebtCreated',
        blockNumber: 1,
        transactionHash: `0x${'44'.repeat(32)}`,
        data: { creditor, debtor, tokenId, amount: '50', debtIndex, debtSeq: String((tokenId - 1) * count + debtIndex + 1) },
      });
    }
  }
  const frame = frameFor(state);
  expect(frame.activeEntity?.core.outDebtsByToken?.size).toBe(20);
  expect(frame.activeEntity?.core.outDebtsByToken?.get(1)?.size).toBe(Math.min(32, count));
  expect(frame.activeEntity?.core.outDebtsByToken?.has(21)).toBe(false);
  expect(reserveAvailable(frame, 1)).toBe(450n);
  expect(reserveAvailable(frame, 21)).toBe(450n);
  state.reserves.set(21, 1_000n);
  expect(reserveAvailable(frameFor(state), 21)).toBe(0n);
});

test('fully repaid debt stops reducing Move availability; missing debt never creates extra reserve', () => {
  const state = makeState(debtor, addr('33'), makeJurisdiction('Ethereum', 31_337, 'dd', 'ee'));
  state.reserves.set(1, 100n);
  applyDebtCreated(state, {
    type: 'DebtCreated',
    blockNumber: 1,
    transactionHash: `0x${'44'.repeat(32)}`,
    data: { creditor, debtor, tokenId: 1, amount: '50', debtIndex: 0, debtSeq: '1' },
  });
  expect(reserveAvailable(frameFor(state), 1)).toBe(50n);
  applyDebtEnforced(state, {
    type: 'DebtEnforced',
    blockNumber: 2,
    transactionHash: `0x${'55'.repeat(32)}`,
    data: { creditor, debtor, tokenId: 1, amountPaid: '50', remainingAmount: '0', newDebtIndex: 1 },
  });
  const after = frameFor(state);
  expect(after.activeEntity?.core.debtTotals.outgoing.has(1)).toBe(false);
  expect(reserveAvailable(after, 1)).toBe(100n);
  expect(reserveAvailable(after, 2)).toBe(0n);
});

test('a creditor collects from each debtor separately, and only less money owed counts as repaid', async () => {
  // The command side of the module opens the wallet store, which reads the page it runs in.
  const g = globalThis as Record<string, unknown>;
  g['__XLN_UI_DIAGNOSTICS__'] ??= false;
  g['document'] ??= { querySelectorAll: () => [],
    documentElement: { dataset: {}, style: { setProperty: () => {}, removeProperty: () => {} } },
    head: { appendChild: () => {} },
    querySelector: () => null,
    createElement: () => ({ rel: '', href: '' }),
  };
  g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const { debtGroups, openDebtsByDebtor, stillOwed } = await import('./debts');
  const otherDebtor = entity('33');
  const state = makeState(creditor, addr('33'), makeJurisdiction('Ethereum', 31_337, 'dd', 'ee'));
  for (const [index, from] of [debtor, otherDebtor].entries()) {
    applyDebtCreated(state, {
      type: 'DebtCreated',
      blockNumber: 1,
      transactionHash: `0x${'44'.repeat(32)}`,
      data: { creditor, debtor: from, tokenId: 1, amount: '50', debtIndex: 0, debtSeq: String(index + 1) },
    });
  }
  const [group] = debtGroups(frameFor(state)).owedToUs;
  if (!group) throw new Error('INCOMING_DEBT_GROUP_MISSING');
  const byDebtor = openDebtsByDebtor(group);
  expect([...byDebtor.keys()].sort()).toEqual([debtor, otherDebtor].sort());
  const debts = byDebtor.get(debtor) ?? [];
  expect(stillOwed(frameFor(state), debts)).toBe(50n);
  // A payment needs minutes on a live chain. Until it arrives only its own button is closed.
  const [{ DebtRows, debtKey }, { useApp }] = await Promise.all([import('../../screens/Assets'), import('../store')]);
  Object.assign(useApp.getInitialState(), { commandReady: true }); // static markup reads the initial store state
  const names = new Map([[debtor, 'Hub 1'], [otherDebtor, 'Hub 2']]);
  const awaited = [debtKey(group, debtor)];
  const buttons = renderToStaticMarkup(createElement(DebtRows, { group, names, awaited, onEnforce: () => {} }))
    .match(/<button[^>]*>[^<]*<\/button>/g) ?? [];
  expect(buttons).toHaveLength(2);
  expect(buttons.find(button => button.includes('Waiting for the payment'))).toContain('disabled');
  expect(buttons.find(button => button.includes('Collect from Hub 2'))).not.toContain('disabled');
  const enforced = (from: string, amountPaid: string, remainingAmount: string) =>
    applyDebtEnforced(state, {
      type: 'DebtEnforced',
      blockNumber: 2,
      transactionHash: `0x${'55'.repeat(32)}`,
      data: { creditor, debtor: from, tokenId: 1, amountPaid, remainingAmount, newDebtIndex: remainingAmount === '0' ? 1 : 0 },
    });
  // Money from another debtor is not a payment of this debt.
  enforced(otherDebtor, '50', '0');
  expect(stillOwed(frameFor(state), debts)).toBe(50n);
  enforced(debtor, '20', '30');
  expect(stillOwed(frameFor(state), debts)).toBe(30n);
  enforced(debtor, '30', '0');
  expect(stillOwed(frameFor(state), debts)).toBe(0n);
});

test('Move MAX applies a signed debt release only at the settlement step and only to a known debt', () => {
  const state = makeState(debtor, addr('33'), makeJurisdiction('Ethereum', 31_337, 'dd', 'ee'));
  state.reserves.set(1, 500n);
  applyDebtCreated(state, {
    type: 'DebtCreated', blockNumber: 1, transactionHash: `0x${'44'.repeat(32)}`,
    data: { creditor, debtor, tokenId: 1, amount: '200', debtIndex: 0, debtSeq: '7' },
  });
  state.jBatchState = initJBatch();
  const settlement = {
    leftEntity: creditor, rightEntity: debtor, sig: '0x1234', nonce: 1,
    diffs: [{ tokenId: 1, leftDiff: 50n, rightDiff: -50n, collateralDiff: 0n, ondeltaDiff: 0n }],
    forgiveDebts: [{ leftIsDebtor: false, tokenId: 1, debtIndex: 0, createdSeq: 7n }],
  };
  state.jBatchState.batch.settlements.push(settlement);
  const frame = frameFor(state);
  const max = (to: 'external' | 'account' | 'reserve') =>
    availableAt('reserve', { entityId: debtor, frame, accounts: [] }, 1, '', [], to);
  expect(frame.activeEntity?.core.jBatchState?.batch.settlements[0]?.sig).toBe('[redacted]');
  expect(max('external')).toBe(450n);
  expect(max('account')).toBe(450n);
  expect(max('reserve')).toBe(0n);
  frame.activeEntity?.core.outDebtsByToken?.clear();
  expect(max('external')).toBe(0n);
  settlement.sig = '';
  expect(reserveAvailable(frameFor(state), 1)).toBe(0n);
  settlement.forgiveDebts = [];
  expect(reserveAvailable(frameFor(state), 1)).toBe(250n);
});

test('Move Max leaves the fixed fee when adding the sixth transfer to a five-row draft', () => {
  const state = makeState(debtor, addr('33'), makeJurisdiction('Ethereum', 31_337, 'dd', 'ee'));
  const queue = initJBatch();
  state.jBatchState = queue;
  state.reserves.set(1, 7n);
  const transfer = (amount: bigint) => ({ receivingEntity: creditor, tokenId: 1, amount });
  queue.batch.reserveToReserve = Array.from({ length: 5 }, () => transfer(1n));
  const wallet = { entityId: debtor, frame: frameFor(state), accounts: [] };
  const config = { feeTokenId: 1n, feeAmount: 1n, pendingTokenId: 0n, pendingAmount: 0n, effectiveAt: 0n };
  const price = (batch = queue.batch) => {
    const draft = foundationDraft(state, batch);
    if (!draft) throw new Error('MOVE_MAX_FOUNDATION_DRAFT_MISSING');
    return estimateFoundationFee(draft, config, 1n);
  };
  const estimate = (amount: bigint) => {
    const batch = { ...queue.batch, reserveToReserve: [...queue.batch.reserveToReserve, transfer(amount)] };
    return price(batch);
  };
  const before = price();
  expect(before).toBeNull();
  expect(estimate(2n)).toMatchObject({ amount: 1n, insufficient: true });
  expect(estimate(1n)).toMatchObject({ amount: 1n, insufficient: false });
  const quote = {
    entityId: debtor, height: state.height, estimate: before,
    unit: { tokenId: Number(config.feeTokenId), amount: config.feeAmount },
  };
  const max = (to: 'reserve' | 'external' | 'account') => {
    const preview = reservePreview(wallet, queue.batch, {
      quote, to, tokenId: 1, targetEntityId: debtor, targetHubId: creditor,
    });
    return availableAt('reserve', wallet, 1, '', [], to, preview);
  };
  expect(max('external')).toBe(2n);
  expect(max('reserve')).toBe(1n);
  expect(max('account')).toBe(1n);
  expect(queue.batch.reserveToReserve).toHaveLength(5);
});

test('Move Max counts collateral rows, preserves existing fees and never charges the wrong token', () => {
  const state = makeState(debtor, addr('33'), makeJurisdiction('Ethereum', 31_337, 'dd', 'ee'));
  const queue = initJBatch();
  state.jBatchState = queue;
  state.reserves.set(1, 9_007_199_254_740_999n);
  const row = () => ({ receivingEntity: creditor, tokenId: 1, amount: 1n });
  queue.batch.reserveToReserve = Array.from({ length: 4 }, row);
  queue.batch.reserveToCollateral.push({ receivingEntity: debtor, tokenId: 1, pairs: [{ entity: creditor, amount: 1n }] });
  const max = (targetEntityId: string, tokenId = 1, height = state.height) => {
    const wallet = { entityId: debtor, frame: frameFor(state), accounts: [] };
    const quote = { entityId: debtor, height, estimate: null, unit: { tokenId, amount: 2n } };
    const preview = reservePreview(wallet, queue.batch, {
      quote, to: 'account', tokenId: 1, targetEntityId, targetHubId: entity('44'),
    });
    return availableAt('reserve', wallet, 1, '', [], 'account', preview);
  };
  const net = 9_007_199_254_740_994n;
  expect(max(debtor)).toBe(net);
  expect(max(entity('55'), 2)).toBe(net);
  expect(max(entity('55'), 1, state.height + 1)).toBe(net);
  expect(max(entity('55'))).toBe(net - 2n);
  queue.batch.reserveToReserve.push(row());
  expect(max(debtor)).toBe(net - 3n);
  expect(queue.batch.reserveToCollateral[0]?.pairs).toHaveLength(1);
});

test.each([32, 33])('Move estimates a reserve transfer across forgiven slots up to debt %i', last => {
  const state = makeState(debtor, addr('33'), makeJurisdiction('Ethereum', 31_337, 'dd', 'ee'));
  const queue = initJBatch();
  state.jBatchState = queue;
  const parties = { debtor, creditor, tokenId: 1 };
  for (let debtIndex = 0; debtIndex <= last; debtIndex++) {
    applyDebtCreated(state, {
      type: 'DebtCreated', blockNumber: debtIndex + 1,
      data: { ...parties, amount: '1', debtIndex, debtSeq: String(debtIndex + 1) },
    });
  }
  for (let debtIndex = 1; debtIndex < last; debtIndex++) {
    applyDebtForgiven(state, {
      type: 'DebtForgiven', blockNumber: 35, data: { ...parties, amountForgiven: '1', debtIndex },
    });
  }
  applyDebtEnforced(state, {
    type: 'DebtEnforced', blockNumber: 36,
    data: { ...parties, amountPaid: '1', remainingAmount: '0', newDebtIndex: 1 },
  });
  state.reserves.set(1, 2n);
  // The Anvil regression sees cursors 1 and 33. The empty scan emits no event for the wallet.
  state.lastFinalizedJHeight = 36;
  const before = frameFor(state);
  const frames = [before];
  if (last === 33) {
    state.lastFinalizedJHeight = 37;
    const after = frameFor(state);
    expect(after.activeEntity?.core.outDebtsByToken).toEqual(before.activeEntity?.core.outDebtsByToken);
    expect(after.activeEntity?.core.reserves).toEqual(before.activeEntity?.core.reserves);
    frames.push(after);
  }
  for (const frame of frames) {
    const wallet = { entityId: debtor, frame, accounts: [] };
    const preview = reservePreview(wallet, undefined, {
      quote: undefined, to: 'reserve', tokenId: 1, targetEntityId: creditor, targetHubId: '',
    });
    expect(availableAt('reserve', wallet, 1, '', [], 'reserve', preview)).toBe(1n);
    expect(preview?.debtNotice != null).toBe(last === 33);
    expect(reservePreview(wallet, undefined, {
      quote: undefined, to: 'reserve', tokenId: 2, targetEntityId: creditor, targetHubId: '',
    })?.debtNotice ?? null).toBeNull();
  }

  queue.batch.reserveToReserve.push({ receivingEntity: creditor, tokenId: 1, amount: 1n });
  const frame = frameFor(state);
  const draft = reservePreview({ entityId: debtor, frame });
  expect(reserveWarning(draft)).toBeNull();
  expect(canBroadcastPendingBatch(buildPendingBatchState(frame.activeEntity?.core.jBatchState), reserveWarning(draft))).toBe(true);
});
