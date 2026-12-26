import { asTokenDecimals } from '@xln/core/account/tx/units';
import { quoteAmountAtPriceForDecimals } from '@xln/core/books/swap/types';
import { resolveCrossJurisdictionExecutionPriceTicks } from '@xln/core/extensions/cross-j/orderbook';
import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { CrossQuote } from './CrossQuote';

type Offer = Parameters<typeof resolveCrossJurisdictionExecutionPriceTicks>[0];
const offer = (side: 0 | 1, priceTicks: bigint) =>
  ({ pairId: 'usdc/usdc', baseTokenId: 1, quoteTokenId: 1, side, priceTicks }) as Offer;
const usdc = { decimals: asTokenDecimals(6), symbol: 'USDC' };
const note = (props: Pick<Parameters<typeof CrossQuote>[0], 'best' | 'order' | 'sells'>) =>
  renderToStaticMarkup(<CrossQuote {...props} want={usdc} onUse={() => {}} />).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

test('a sale across networks shows what the core pays at the own price, not the better price of the book', () => {
  const give = 50_000_000n;
  const [bid, limit] = [9_999n, 9_000n];
  const at = (ticks: bigint) => quoteAmountAtPriceForDecimals(6, 6, give, ticks);
  const paid = at(resolveCrossJurisdictionExecutionPriceTicks(offer(0, bid), offer(1, limit)));
  expect(paid).toBe(45_000_000n);

  const text = note({ best: at(bid), order: at(limit), sells: true });
  expect(text).toContain('brings you 45.00 USDC');
  expect(text).not.toContain('You would get about 49.99 USDC');
  expect(text).toContain('a sale across Jurisdictions is done at your own price');
});

test('a purchase across networks brings the amount asked for, and the better price lowers the payment', () => {
  const text = note({ best: 52_000_000n, order: 50_000_000n, sells: false });
  expect(text).toContain('brings you 50.00 USDC');
  expect(text).toContain('you pay less');
});

test('without a chosen price the book makes an offer, and the same amount raises no warning', () => {
  expect(note({ best: 49_995_000n, order: null, sells: true })).toContain('The book offers about 49.99 USDC');
  // Whole lots can take the last raw units of an estimate the person has just taken over.
  expect(note({ best: 49_995_000n, order: 49_994_000n, sells: true })).not.toContain('at your own price');
  expect(note({ best: null, order: 45_000_000n, sells: true })).toContain('brings you 45.00 USDC');
});

test('the note says in every state that the price is not a live quote', () => {
  const states = [
    { best: null, order: null },
    { best: 50_000_000n, order: null },
    { best: null, order: 50_000_000n },
    { best: 52_000_000n, order: 50_000_000n },
  ];
  for (const state of states) expect(note({ ...state, sells: true })).toContain('not a live cross-network quote');
});
