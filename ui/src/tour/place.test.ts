import { expect, test } from 'bun:test';
import { placeBubble, placeDesktopBubble, placeFree, roomAt, type Box } from './place';

const covers = (a: Box, b: Box): boolean =>
  a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height;

test('the bubble never covers the control and stays on the screen, wherever the control stands', () => {
  for (const [view, bubble] of [
    [{ left: 0, top: 64, width: 390, height: 698 }, { width: 374, height: 260 }],
    [{ left: 0, top: 64, width: 360, height: 494 }, { width: 344, height: 260 }],
    [{ left: 0, top: 0, width: 1440, height: 900 }, { width: 380, height: 260 }],
  ] as const) {
    for (const size of [{ width: 44, height: 44 }, { width: 340, height: 52 }, { width: 320, height: 150 }]) {
      for (let left = 0; left + size.width <= view.width; left += 23) {
        for (let top = view.top; top + size.height <= view.top + view.height; top += 19) {
          const target = { left, top, ...size };
          const placed = placeBubble(target, bubble, view);
          const box = { left: placed.left, top: placed.top, width: bubble.width, height: Math.min(bubble.height, placed.maxHeight) };
          expect(covers(box, target)).toBe(false);
          expect(box.left >= 0 && box.top >= view.top && box.left + box.width <= view.width && box.top + box.height <= view.top + view.height).toBe(true);
          expect(box.height).toBeGreaterThanOrEqual(150);
        }
      }
    }
  }
});

test('scrolling a control off either edge of a phone keeps the tour on screen', () => {
  const view = { left: 0, top: 56, width: 390, height: 706 };
  const bubble = { width: 374, height: 223 };
  for (const top of [-400, view.top - 44, view.top + view.height, 1083]) {
    const placed = placeBubble({ left: 16, top, width: 358, height: 44 }, bubble, view);
    expect(placed.top).toBeGreaterThanOrEqual(view.top);
    expect(placed.top + bubble.height).toBeLessThanOrEqual(view.top + view.height);
  }
});

test('a control at the top of a small phone leaves room for the whole bubble', () => {
  const view = { left: 0, top: 64, width: 360, height: 494 };
  expect(roomAt({ left: 16, top: 78, width: 328, height: 150 }, view)).toBeGreaterThanOrEqual(260);
});

const screen = { left: 0, top: 0, width: 1440, height: 900 };
const menu = { left: 0, top: 0, width: 232, height: 900 };
const words = { width: 372, height: 260 };

test('on a computer the bubble takes the nearest free spot and stays in it', () => {
  const company = [menu, { left: 296, top: 96, width: 1080, height: 74 }, { left: 296, top: 186, width: 704, height: 424 }, { left: 1016, top: 186, width: 360, height: 138 }];
  const target = company[1]!;
  const placed = placeFree(target, company, words, screen, null)!;
  for (const card of company) expect(covers({ ...placed, ...words }, card)).toBe(false);
  const next = { left: 320, top: 110, width: 100, height: 30 };
  expect(placeFree(next, company, words, screen, placed)).toEqual(placed);
  // It gives way as soon as something appears under it.
  const moved = placeFree(next, [...company, { ...placed, width: 50, height: 50 }], words, screen, placed)!;
  expect(moved).not.toEqual(placed);
  expect(moved.left >= 0 && moved.top >= 0 && moved.left + words.width <= screen.width && moved.top + words.height <= screen.height).toBe(true);
});

test('on desktop the bubble stays fixed at bottom-right unless it hits target, menu, or toasts (even inside a dialog or with no target)', () => {
  for (const view of [{ left: 0, top: 0, width: 1440, height: 900 }, { left: 0, top: 0, width: 1280, height: 720 }]) {
    const nav = { left: 0, top: 0, width: 232, height: view.height };
    const topTarget = { left: 320, top: 140, width: 240, height: 48 };
    const corner = placeDesktopBubble(topTarget, [nav], [nav], words, view, null);
    expect(corner.left).toBe(view.width - words.width - 24);
    expect(corner.top).toBe(view.height - words.height - 24);
    const cornerBox = { left: corner.left, top: corner.top, ...words };
    expect(covers(cornerBox, nav)).toBe(false);
    expect(covers(cornerBox, topTarget)).toBe(false);

    // Colliding toast pushes the bubble off bottom-right while staying off menu and target.
    const toast = { left: view.width - 360, top: view.height - 96, width: 336, height: 72 };
    const moved = placeDesktopBubble(topTarget, [nav, toast], [nav, toast], words, view, null);
    const movedBox = { left: moved.left, top: moved.top, ...words };
    expect(covers(movedBox, nav)).toBe(false);
    expect(covers(movedBox, toast)).toBe(false);
    expect(covers(movedBox, topTarget)).toBe(false);

    // Open dialog (`allTaken` omits nav and toast) still avoids both protected regions.
    const dialog = { left: Math.round((view.width - 460) / 2), top: 120, width: 460, height: 420 };
    const besideDialog = placeDesktopBubble(topTarget, [nav, toast], [dialog], words, view, null);
    const dialogBox = { left: besideDialog.left, top: besideDialog.top, ...words };
    expect(covers(dialogBox, nav)).toBe(false);
    expect(covers(dialogBox, toast)).toBe(false);
    expect(covers(dialogBox, topTarget)).toBe(false);

    // Targetless overlay also avoids bottom-right toast.
    const noTarget = placeDesktopBubble(null, [nav, toast], [], words, view, null);
    const noTargetBox = { left: noTarget.left, top: noTarget.top, ...words };
    expect(covers(noTargetBox, nav)).toBe(false);
    expect(covers(noTargetBox, toast)).toBe(false);

    // Colliding target at bottom-right also moves cleanly without overlapping menu or target.
    const bottomTarget = { left: view.width - 380, top: view.height - 140, width: 320, height: 52 };
    const avoided = placeDesktopBubble(bottomTarget, [nav], [nav], words, view, null);
    const avoidedBox = { left: avoided.left, top: avoided.top, ...words };
    expect(covers(avoidedBox, nav)).toBe(false);
    expect(covers(avoidedBox, bottomTarget)).toBe(false);
  }
});

test('when a huge target fills the desktop canvas, the bubble still leaves the target uncovered', () => {
  const view = { left: 0, top: 0, width: 1280, height: 720 };
  const nav = { left: 0, top: 0, width: 232, height: 720 };
  const hugeTarget = { left: 400, top: 60, width: 520, height: 620 };
  const placed = placeDesktopBubble(hugeTarget, [nav], [nav], { width: 372, height: 320 }, view, null);
  expect(covers({ left: placed.left, top: placed.top, width: 372, height: Math.min(320, placed.maxHeight) }, hugeTarget)).toBe(false);
});
