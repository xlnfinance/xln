import { expect, type Page } from '@playwright/test';

/** Every bar of Home is drawn and stays inside its line, and no Account name is cut. `scale.test.ts` proves the lengths. */
export async function expectDollarScale(page: Page) {
  await expect
    .poll(() =>
      page.locator('.wallet-home .vv-bar[data-size]').evaluateAll(bars => {
        const failures: string[] = bars.length > 0 ? [] : ['No bars'];
        for (const bar of bars) {
          const place = bar.getBoundingClientRect();
          if (place.width === 0) failures.push('Empty bar');
          if (bar.querySelector('.vv-money')!.getBoundingClientRect().right > place.right + 0.15) failures.push('Clipped money');
          // The scale fits the largest money of the screen, so no bar may be cut.
          if (bar.hasAttribute('data-cut')) failures.push('Cut bar');
        }
        for (const name of document.querySelectorAll<HTMLElement>('.hold-card .vv-name')) {
          if (name.scrollWidth > name.clientWidth + 1) failures.push('Clipped account identity');
        }
        return failures;
      }),
    )
    .toEqual([]);
}
