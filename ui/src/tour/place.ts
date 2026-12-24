export type Box = { left: number; top: number; width: number; height: number };
type Size = { width: number; height: number };
export type Placed = { left: number; top: number; maxHeight: number };

/** Between the highlighted control and the bubble, and between the bubble and the edge of the screen. */
const GAP = 14;
const EDGE = 8;
/** Three lines and the buttons. */
const READABLE = 130;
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
      top: bottom - Math.min(bubble.height, maxHeight) - (view.width < PHONE ? 96 : 24),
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

/** Beside an open sheet, so that the person can read all of it. Null where the screen is too narrow for both. */
export function placeBeside(sheet: Box, bubble: Size, view: Box): Placed | null {
  const right = sheet.left + sheet.width + GAP;
  const left = sheet.left - GAP - bubble.width;
  const at = right + bubble.width + EDGE <= view.left + view.width ? right : left >= view.left + EDGE ? left : null;
  if (at === null) return null;
  const maxHeight = view.height - 2 * EDGE;
  return { left: at, top: within(sheet.top, view.top + EDGE, view.top + view.height - Math.min(bubble.height, maxHeight) - EDGE), maxHeight };
}
