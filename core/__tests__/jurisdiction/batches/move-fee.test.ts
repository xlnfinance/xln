import { expect, test } from 'bun:test';
import { createEmptyBatch } from '../../../jurisdiction/machine/batch';
import { foundationDraft, projectFoundationPrice } from '../../../runtime/j-submit/gas/foundation-fee';
import { entity } from '../../helpers/cross-j';

test('the active rate stays separate from the fee owed before and after adding a sixth row', () => {
  const batch = createEmptyBatch();
  const row = { receivingEntity: entity('11'), tokenId: 1, amount: 1n };
  batch.reserveToReserve = Array.from({ length: 5 }, () => ({ ...row }));
  const state = { entityId: entity('22'), height: 3, reserves: new Map([[1, 7n], [2, 2n]]) };
  const config = { feeTokenId: 1n, feeAmount: 1n, pendingTokenId: 2n, pendingAmount: 2n, effectiveAt: 500n };
  const before = foundationDraft(state, batch)!;
  expect(before.mayChargeMove).toBe(true);
  expect(projectFoundationPrice(before, config, 499n)).toEqual({ estimate: null, unit: { tokenId: 1, amount: 1n } });
  expect(projectFoundationPrice(before, config, 500n)).toEqual({ estimate: null, unit: { tokenId: 2, amount: 2n } });
  expect(projectFoundationPrice(before, { ...config, pendingAmount: 0n }, 500n)).toEqual({ estimate: null });
  batch.reserveToReserve.push(row);
  const after = foundationDraft(state, batch)!;
  expect(projectFoundationPrice(after, config, 500n)).toMatchObject({
    estimate: { tokenId: 2, amount: 2n, insufficient: false }, unit: { tokenId: 2, amount: 2n },
  });
});
