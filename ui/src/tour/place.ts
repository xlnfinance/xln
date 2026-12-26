export type Box = { left: number; top: number; width: number; height: number };
type Size = { width: number; height: number };
export type Placed = { left: number; top: number; maxHeight: number; width?: number };

/** Between the highlighted control and the bubble, and between the bubble and the edge of the screen. */
const GAP = 14;
const EDGE = 8;
/** The title, one line and the buttons. The words above the buttons scroll. */
const READABLE = 150;
/** A bubble in the side column still has room for its three buttons. */
const NARROW = 250;
/** Below this width a bubble beside a control would leave no room for its words. */
const PHONE = 840;

const within = (value: number, low: number, high: number): number => Math.max(low, Math.min(value, Math.max(low, high)));

/**
 * Where the bubble stands. It never covers the control: where no side has room for all of it, it takes the largest side,
 * becomes lower and scrolls inside. `view` is the part of the page that is visible, so a keyboard on a phone counts.
 */
export function placeBubble(target: Box | null, bubble: Size, view: Box): Placed {
  const right = view.left + view.width;
  const bottom = view.top + view.height;
  if (!target) {
    const maxHeight = view.height - 2 * EDGE;
    return {
      left: within(right - bubble.width - 24, view.left + EDGE, right - bubble.width - EDGE),
      top: bottom - Math.min(bubble.height, maxHeight) - (view.width < PHONE ? EDGE : 24),
      maxHeight,
    };
  }
  const beside = { left: within(target.left + target.width / 2 - bubble.width / 2, view.left + EDGE, right - bubble.width - EDGE) };
  const level = (height: number): number => within(target.top + target.height / 2 - height / 2, view.top + EDGE, bottom - height - EDGE);
  const below = { room: bottom - EDGE - (target.top + target.height + GAP), at: () => ({ ...beside, top: target.top + target.height + GAP }) };
  const above = { room: target.top - GAP - view.top - EDGE, at: (height: number) => ({ ...beside, top: target.top - GAP - height }) };
  const whole = view.height - 2 * EDGE;
  const toRight = { left: target.left + target.width + GAP, fits: target.left + target.width + GAP + bubble.width + EDGE <= right };
  const toLeft = { left: target.left - GAP - bubble.width, fits: target.left - GAP - bubble.width >= view.left + EDGE };
  const sides = [
    below, above,
    ...(view.width < PHONE ? [] : [toRight, toLeft].filter(side => side.fits)
      .map(({ left }) => ({ room: whole, at: (height: number) => ({ left, top: level(height) }) }))),
  ];
  const side = sides.find(({ room }) => room >= bubble.height) ?? sides.reduce((best, next) => next.room > best.room ? next : best);
  // Something to read can fill the screen. Nothing of it has to be pressed, so the bubble stands over its end.
  if (side.room < READABLE) return placeBubble(null, bubble, view);
  const maxHeight = side.room;
  return { ...side.at(Math.min(bubble.height, maxHeight)), maxHeight };
}

/** The free room above or below a control. A phone scrolls the control until one of them holds the whole bubble. */
export const roomAt = (target: Box, view: Box): number =>
  Math.max(target.top - view.top, view.top + view.height - target.top - target.height) - GAP - EDGE;

const apart = (a: Box, b: Box, gap: number): boolean =>
  a.left >= b.left + b.width + gap || b.left >= a.left + a.width + gap || a.top >= b.top + b.height + gap || b.top >= a.top + a.height + gap;
/** Fine enough to find the gap between two cards. */
const GRID = 12;

/**
 * The free spot nearest to the control: over no card, no words and no menu, because the person learns from all of them.
 * A bubble that already stands in a free spot stays there, so it does not jump from field to field. Null where nothing is free.
 */
export function placeFree(target: Box, taken: Box[], bubble: Size, view: Box, now: { left: number; top: number } | null): Placed | null {
  const free = (left: number, top: number): boolean => {
    const box = { left, top, ...bubble };
    return apart(box, target, GAP) && taken.every(other => apart(box, other, EDGE));
  };
  const right = view.left + view.width - bubble.width - EDGE;
  const bottom = view.top + view.height - bubble.height - EDGE;
  const maxHeight = view.height - 2 * EDGE;
  if (now && now.left <= right && now.top <= bottom && free(now.left, now.top)) return { ...now, maxHeight };
  let best: Placed | null = null;
  let shortest = Infinity;
  for (let left = view.left + EDGE; left <= right; left += GRID) for (let top = view.top + EDGE; top <= bottom; top += GRID) {
    const way = Math.hypot(left + bubble.width / 2 - target.left - target.width / 2, top + bubble.height / 2 - target.top - target.height / 2);
    if (way < shortest && free(left, top)) { shortest = way; best = { left, top, maxHeight }; }
  }
  return best;
}

/**
 * On desktop, anchors the tutorial bubble at the bottom-right corner whenever it does not collide with
 * the target or protected regions (left menu, toasts). If blocked, moves to the nearest clear spot
 * avoiding all protected boxes, falling back to `placeBubble` constrained away from `taken`.
 */
export function placeDesktopBubble(target: Box, protectedBoxes: Box[], allTaken: Box[], bubble: Size, view: Box, now: { left: number; top: number } | null): Placed {
  const maxHeight = view.height - 2 * EDGE;
  const height = Math.min(bubble.height, maxHeight);
  const sized = { width: bubble.width, height };
  const fits = (left: number, top: number, boxes: Box[], gap: number): boolean => {
    const box = { left, top, ...sized };
    return (
      left >= view.left + EDGE &&
      top >= view.top + EDGE &&
      left + sized.width <= view.left + view.width - EDGE &&
      top + sized.height <= view.top + view.height - EDGE &&
      apart(box, target, GAP) &&
      boxes.every(other => apart(box, other, gap))
    );
  };
  const cornerLeft = within(view.left + view.width - sized.width - 24, view.left + EDGE, view.left + view.width - sized.width - EDGE);
  const cornerTop = within(view.top + view.height - sized.height - 24, view.top + EDGE, view.top + view.height - sized.height - EDGE);
  if (fits(cornerLeft, cornerTop, protectedBoxes, EDGE)) {
    return { left: cornerLeft, top: cornerTop, maxHeight };
  }
  const free = placeFree(target, allTaken, sized, view, now);
  if (free) return free;
  const freeFromProtected = placeFree(target, protectedBoxes, sized, view, now);
  if (freeFromProtected) return freeFromProtected;
  return placeBubble(target, bubble, view);
}

/** Over the menu, at the height of the control, where a form and what belongs to it fill the page. Null where the menu is too narrow. */
export function placeOverMenu(target: Box, page: Box, bubble: Size, view: Box): Placed | null {
  const width = Math.min(bubble.width, page.left - GAP - view.left - EDGE);
  if (width < NARROW) return null;
  const maxHeight = view.height - 2 * EDGE;
  const height = Math.min(bubble.height, maxHeight);
  return { left: view.left + EDGE, width, top: within(target.top + target.height / 2 - height / 2, view.top + EDGE, view.top + view.height - height - EDGE), maxHeight };
}
