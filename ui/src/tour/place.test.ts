import { expect, test } from 'bun:test';
import { placeBubble, type Box } from './place';

const covers = (a: Box, b: Box): boolean =>
  a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height;

test('the bubble never covers the control and stays on the screen, wherever the control stands', () => {
  for (const [view, bubble] of [
    [{ left: 0, top: 0, width: 390, height: 844 }, { width: 374, height: 260 }],
    [{ left: 0, top: 0, width: 390, height: 500 }, { width: 374, height: 260 }],
    [{ left: 0, top: 0, width: 1440, height: 900 }, { width: 380, height: 260 }],
  ] as const) {
    for (const size of [{ width: 44, height: 44 }, { width: 340, height: 52 }, { width: 320, height: 150 }]) {
      for (let left = 0; left + size.width <= view.width; left += 23) {
        for (let top = 0; top + size.height <= view.height; top += 19) {
          const target = { left, top, ...size };
          const placed = placeBubble(target, bubble, view);
          const box = { left: placed.left, top: placed.top, width: bubble.width, height: Math.min(bubble.height, placed.maxHeight) };
          expect(covers(box, target)).toBe(false);
          expect(box.left >= 0 && box.top >= 0 && box.left + box.width <= view.width && box.top + box.height <= view.height).toBe(true);
          expect(box.height).toBeGreaterThanOrEqual(150);
        }
      }
    }
  }
});
