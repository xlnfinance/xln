import { expect, type Page } from '@playwright/test';

/**
 * Words and controls that a person can never bring into view: beyond a side of the screen, beyond the edge of a
 * window that floats above the page, or under the tab bar when the page is scrolled to its end.
 */
export async function expectAllInReach(page: Page, screen: string): Promise<void> {
  const lost = await page.evaluate(async () => {
    const start = window.scrollY;
    window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' });
    await new Promise(requestAnimationFrame);
    const bar = [...document.querySelectorAll('.tabbar')].find(el => el.getBoundingClientRect().height > 0);
    const barTop = bar?.getBoundingClientRect().top ?? Infinity;
    const found: string[] = [];
    for (const el of document.body.querySelectorAll<HTMLElement>('*')) {
      const speaks = [...el.childNodes].some(node => node.nodeType === Node.TEXT_NODE && node.textContent?.trim());
      if (!speaks && !el.matches('button, a[href], input, select, textarea')) continue;
      // The skip link waits above the screen until the keyboard reaches it.
      if (el.matches('.skip-link')) continue;
      if (bar?.contains(el) || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      const box = el.getBoundingClientRect();
      // Text for a screen reader is one pixel in size.
      if (box.width <= 1 || box.height <= 1) continue;
      let floats = false;
      let scrollsAcross = false;
      let scrollsDown = false;
      for (let at: HTMLElement | null = el; at && at !== document.body; at = at.parentElement) {
        const style = getComputedStyle(at);
        if (at !== el && style.overflowX !== 'visible') scrollsAcross = true;
        if (at !== el && style.overflowY !== 'visible') scrollsDown = true;
        if (style.position === 'fixed') floats = true;
      }
      const name = `<${el.tagName.toLowerCase()}> "${(el.innerText || el.getAttribute('aria-label') || '').trim().slice(0, 40)}"`;
      if (!scrollsAcross && (box.left < -1 || box.right > window.innerWidth + 1)) found.push(`${name} beyond the side`);
      if (scrollsDown) continue;
      if (floats && (box.top < -1 || box.bottom > window.innerHeight + 1)) found.push(`${name} beyond the edge`);
      if (!floats && box.bottom > barTop + 1) found.push(`${name} under the tab bar`);
    }
    window.scrollTo({ top: start, behavior: 'instant' });
    return found;
  });
  expect.soft(lost, `${screen}: everything can be brought into view`).toEqual([]);
}
