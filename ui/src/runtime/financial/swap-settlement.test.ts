import { expect, test } from 'bun:test';
import { describeSameJurisdictionSettlement } from './swap-settlement';

test('non-live book never promises immediate fill or resting status', () => {
  expect(
    describeSameJurisdictionSettlement({
      bookStatus: 'syncing',
      sellsBase: true,
      priceTicks: 2_500_0000n,
      bestOppositeTicks: 2_500_0000n,
    }),
  ).toEqual({
    kind: 'unknown',
    settlementLabel: 'Signed by you and the hub',
    buttonAction: 'swap',
    restingNote: null,
  });
});

test('live book with empty opposite side classifies order as resting', () => {
  const result = describeSameJurisdictionSettlement({
    bookStatus: 'live',
    sellsBase: false,
    priceTicks: 2_500_0000n,
    bestOppositeTicks: undefined,
  });
  expect(result.kind).toBe('resting');
  expect(result.buttonAction).toBe('place');
  expect(result.settlementLabel).toBe('Rests in the book · cancel anytime');
  expect(result.restingNote).toContain('No matching orders in the book yet');
});

test('live non-crossing order reports less than 1% for sub-100bps gaps and rounded percent otherwise', () => {
  const smallGap = describeSameJurisdictionSettlement({
    bookStatus: 'live',
    sellsBase: true,
    priceTicks: 2_510_0000n,
    bestOppositeTicks: 2_500_0000n,
  });
  expect(smallGap.kind).toBe('resting');
  expect(smallGap.restingNote).toContain('less than 1% above');

  const bigGap = describeSameJurisdictionSettlement({
    bookStatus: 'live',
    sellsBase: false,
    priceTicks: 2_000_0000n,
    bestOppositeTicks: 2_500_0000n,
  });
  expect(bigGap.kind).toBe('resting');
  expect(bigGap.buttonAction).toBe('place');
  expect(bigGap.restingNote).toContain('20% below');
});

test('live crossing order marks immediate fill up to book size', () => {
  expect(
    describeSameJurisdictionSettlement({
      bookStatus: 'live',
      sellsBase: false,
      priceTicks: 2_600_0000n,
      bestOppositeTicks: 2_500_0000n,
    }),
  ).toEqual({
    kind: 'crossing',
    settlementLabel: 'Fills now, up to the size in the book',
    buttonAction: 'swap',
    restingNote: null,
  });
});
