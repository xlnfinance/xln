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
          const usd = Number(bar.dataset['usd']);
          const width = bar.querySelector('.vv-money')?.getBoundingClientRect().width ?? 0;
          // Each of the three parts is at least 2 px, so that a small sum stays visible.
          if (Math.abs(width - usd * perUsd) > 6.5) failures.push(`Wrong scale: $${usd}, ${width}px, ${perUsd}px/USD`);
          if (bar.dataset['cut']) failures.push(`Clipped: $${usd}`);
        }
        // The scale doubles, and it goes back only when a bar is well under half, so the longest bar fills at least three tenths of its column. An opened Account counts
        // whole while its tokens draw it in parts, and a wallet of a few dollars stops at the finest scale.
        const fills = [...bars].map(bar => (bar.querySelector('.vv-money')?.getBoundingClientRect().width ?? 0) / bar.clientWidth);
        const whole = !home.querySelector('.vv[data-size="account"][data-open]') && !document.querySelector('[data-testid="value-legend-fit"]');
        if (whole && perUsd < 79 && Math.max(...fills) < 0.3) failures.push(`Squeezed: the longest bar fills ${Math.max(...fills).toFixed(2)} of its column`);
        for (const label of document.querySelectorAll<HTMLElement>('.vv-name')) {
          if (label.scrollWidth > label.clientWidth + 1) failures.push('Clipped account identity');
        }
        return failures;
      }),
    )
    .toEqual([]);
}
