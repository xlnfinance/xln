import { expect, type Page } from '@playwright/test';

/** Compare rendered lengths to money on the live wallet: every bar of the screen follows the length that the legend names. */
export async function expectDollarScale(page: Page) {
  await expect
    .poll(() =>
      page.locator('.wallet-home').evaluate(home => {
        const failures: string[] = [];
        const legend = document.querySelector('.vv-legend');
        const [, digits = '', unit = ''] = /^\$([\d,.]+)([MB]?)$/.exec(legend?.querySelector('.num')?.textContent ?? '') ?? [];
        const named = Number(digits.replaceAll(',', '')) * (unit === 'B' ? 1e9 : unit === 'M' ? 1e6 : 1);
        const perUsd = (legend?.querySelector('i')?.getBoundingClientRect().width ?? 0) / named;
        if (!(perUsd > 0)) return ['No legend'];
        const bars = home.querySelectorAll<HTMLElement>('.vv-bar[data-usd]');
        if (bars.length === 0) return ['No bars'];
        for (const bar of bars) {
          // The bar of the total waits inside the closed "Where your money is".
          if (bar.clientWidth === 0) continue;
          const usd = Number(bar.dataset['usd']);
          const width = bar.querySelector('.vv-money')?.getBoundingClientRect().width ?? 0;
          // Each of the three parts is at least 2 px, so that a small sum stays visible.
          if (Math.abs(width - usd * perUsd) > 6.5) failures.push(`Wrong scale: $${usd}, ${width}px, ${perUsd}px/USD`);
          if (bar.dataset['cut']) failures.push(`Clipped: $${usd}`);
        }
        for (const label of document.querySelectorAll<HTMLElement>('.vv-name')) {
          if (label.scrollWidth > label.clientWidth + 1) failures.push('Clipped account identity');
        }
        return failures;
      }),
    )
    .toEqual([]);
}
