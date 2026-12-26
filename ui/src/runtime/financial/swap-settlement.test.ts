import { expect, test } from 'bun:test';
import { describeSameJurisdictionSettlement } from './swap-settlement';

const SELF = `0x${'11'.repeat(32)}`;
const MAKER = `0x${'22'.repeat(32)}`;

test('non-live book never promises immediate fill or resting status', () => {
  expect(
    describeSameJurisdictionSettlement({
      bookStatus: 'syncing',
      sellsBase: true,
      priceTicks: 2_500_0000n,
      bestOpposite: { priceTicks: 2_500_0000n, own: false, ownerIds: [MAKER] },
      ownEntityId: SELF,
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
    bestOpposite: undefined,
    ownEntityId: SELF,
  });
  expect(result.kind).toBe('resting');
  expect(result.buttonAction).toBe('place');
  expect(result.settlementLabel).toBe('Rests in the book · cancel anytime');
  expect(result.restingNote).toContain('No matching orders in the book yet');
});

test('live non-crossing order formats gap: just (<0.1%), one decimal (0.1%..<1%), whole (>=1%)', () => {
  const justBelow = describeSameJurisdictionSettlement({
    bookStatus: 'live',
    sellsBase: false,
    priceTicks: 25_004n,
    bestOpposite: { priceTicks: 25_005n, own: false, ownerIds: [MAKER] },
    ownEntityId: SELF,
  });
  expect(justBelow.kind).toBe('resting');
  expect(justBelow.restingNote).toBe(
    'Your price is just below the market. The order waits in the book until somebody accepts it. You can cancel it at any time.',
  );

  const justAbove = describeSameJurisdictionSettlement({
    bookStatus: 'live',
    sellsBase: true,
    priceTicks: 25_006n,
    bestOpposite: { priceTicks: 25_005n, own: false, ownerIds: [MAKER] },
    ownEntityId: SELF,
  });
  expect(justAbove.restingNote).toContain('Your price is just above the market.');

  const halfPercent = describeSameJurisdictionSettlement({
    bookStatus: 'live',
    sellsBase: false,
    priceTicks: 995n,
    bestOpposite: { priceTicks: 1_000n, own: false, ownerIds: [MAKER] },
    ownEntityId: SELF,
  });
  expect(halfPercent.restingNote).toContain('Your price is 0.5% below the market.');

  const roundsToOne = describeSameJurisdictionSettlement({
    bookStatus: 'live',
    sellsBase: false,
    priceTicks: 9_904n,
    bestOpposite: { priceTicks: 10_000n, own: false, ownerIds: [MAKER] },
    ownEntityId: SELF,
  });
  expect(roundsToOne.restingNote).toContain('Your price is 1% below the market.');
  expect(roundsToOne.restingNote).not.toContain('1.0%');

  const bigGap = describeSameJurisdictionSettlement({
    bookStatus: 'live',
    sellsBase: false,
    priceTicks: 2_000_0000n,
    bestOpposite: { priceTicks: 2_500_0000n, own: false, ownerIds: [MAKER] },
    ownEntityId: SELF,
  });
  expect(bigGap.kind).toBe('resting');
  expect(bigGap.buttonAction).toBe('place');
  expect(bigGap.restingNote).toContain('Your price is 20% below the market.');
});

test('live crossing order with proven external maker marks immediate fill up to book size', () => {
  expect(
    describeSameJurisdictionSettlement({
      bookStatus: 'live',
      sellsBase: false,
      priceTicks: 2_600_0000n,
      bestOpposite: { priceTicks: 2_500_0000n, own: false, ownerIds: [MAKER] },
      ownEntityId: SELF,
    }),
  ).toEqual({
    kind: 'crossing',
    settlementLabel: 'Fills now, up to the size in the book',
    buttonAction: 'swap',
    restingNote: null,
  });
});

test('live crossing order against own resting order or unproven ownerIds returns unknown', () => {
  expect(
    describeSameJurisdictionSettlement({
      bookStatus: 'live',
      sellsBase: false,
      priceTicks: 2_600_0000n,
      bestOpposite: { priceTicks: 2_500_0000n, own: true, ownerIds: [SELF] },
      ownEntityId: SELF,
    }),
  ).toEqual({
    kind: 'unknown',
    settlementLabel: 'Signed by you and the hub',
    buttonAction: 'swap',
    restingNote: null,
  });

  expect(
    describeSameJurisdictionSettlement({
      bookStatus: 'live',
      sellsBase: true,
      priceTicks: 2_400_0000n,
      bestOpposite: { priceTicks: 2_500_0000n, own: false, ownerIds: [] },
      ownEntityId: SELF,
    }),
  ).toEqual({
    kind: 'unknown',
    settlementLabel: 'Signed by you and the hub',
    buttonAction: 'swap',
    restingNote: null,
  });
});

test('live crossing order against mixed own and external level returns unknown due to STP', () => {
  expect(
    describeSameJurisdictionSettlement({
      bookStatus: 'live',
      sellsBase: false,
      priceTicks: 2_600_0000n,
      bestOpposite: { priceTicks: 2_500_0000n, own: true, ownerIds: [SELF, MAKER] },
      ownEntityId: SELF,
    }),
  ).toEqual({
    kind: 'unknown',
    settlementLabel: 'Signed by you and the hub',
    buttonAction: 'swap',
    restingNote: null,
  });

  expect(
    describeSameJurisdictionSettlement({
      bookStatus: 'live',
      sellsBase: false,
      priceTicks: 2_600_0000n,
      bestOpposite: { priceTicks: 2_500_0000n, own: false, ownerIds: [SELF, MAKER] },
      ownEntityId: SELF,
    }),
  ).toEqual({
    kind: 'unknown',
    settlementLabel: 'Signed by you and the hub',
    buttonAction: 'swap',
    restingNote: null,
  });

  expect(
    describeSameJurisdictionSettlement({
      bookStatus: 'live',
      sellsBase: false,
      priceTicks: 2_600_0000n,
      bestOpposite: { priceTicks: 2_500_0000n, own: false, ownerIds: [MAKER] },
      ownEntityId: '',
    }),
  ).toEqual({
    kind: 'unknown',
    settlementLabel: 'Signed by you and the hub',
    buttonAction: 'swap',
    restingNote: null,
  });
});
