import { flowStep } from '../flow/recorder.mts';
import { expect, type Page, type TestInfo } from '../../global-setup.mts';
import { formatUnits, parseUnits } from 'ethers';
import { safeStringify } from '../../../core/protocol/serialization';
import { readAccount, readOrders, ticketAtBestLevel } from '../../../ui/tests/swap-evidence';
import { fundManualSwapAccount } from './swap-account-evidence';

/** An out-of-band manual limit must never become a signed financial obligation. */
export async function verifyPriceBandRejection(page: Page, info: TestInfo, side: 'ask' | 'bid'): Promise<void> {
  await flowStep('Get test money.');
  const { hubId, before } = await fundManualSwapAccount(page, side === 'bid');
  expect(before.offers).toBe(0);
  expect((await readOrders(page, hubId)).items).toHaveLength(0);
  await flowStep('Take the best price from the book.');
  await page.getByTestId('home-swap').click();
  const book = page.getByTestId('orderbook').locator('visible=true').first();
  await expect(book).toHaveAttribute('data-status', 'live');
  const level = side === 'ask' ? book.getByTestId('book-row-ask').last() : book.getByTestId('book-row-bid').first();
  const marketPrice = parseUnits((await level.locator('.bk-price').innerText()).replaceAll(',', ''), 4);
  await ticketAtBestLevel(page, side);
  const badPrice = (marketPrice * (side === 'ask' ? 140n : 59n)) / 100n;
  await flowStep('Enter a price more than 30 percent away: the swap is refused.');
  // For a 0.01-WETH lot, raw USDC units equal four-decimal price ticks.
  await page.getByTestId('swap-give').fill(side === 'ask' ? formatUnits(badPrice, 6) : '0.01');
  await page.getByTestId('swap-want').fill(side === 'ask' ? '0.01' : formatUnits(badPrice, 6));
  await expect(page.getByTestId('swap-submit')).toBeDisabled();
  await expect(page.getByText('Price must stay within 30% of the current orderbook.', { exact: true })).toBeVisible();
  expect(await readAccount(page, hubId)).toEqual(before);
  expect((await readOrders(page, hubId)).items).toHaveLength(0);
  await info.attach('current-price-band-rejection', {
    body: safeStringify({ side, marketPrice, badPrice, before, after: await readAccount(page, hubId) }),
    contentType: 'application/json',
  });
}
