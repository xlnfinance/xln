import { compareStableText } from '../../protocol/serialization';

/** Where to go on reading each Hub, by its name. 0 means that the Hub has nothing older. */
export type HubActivityCursor = ReadonlyMap<string, number>;

export class HubActivityCursorError extends Error {
  readonly code = 'INVALID_ACTIVITY_CURSOR';
}

/** `H1:998,H2:0`. A Hub that the cursor does not name is read from its newest frame. */
export const parseHubActivityCursor = (raw: string | null, hubNames: readonly string[]): HubActivityCursor => {
  const cursor = new Map<string, number>();
  if (raw === null) return cursor;
  for (const part of raw.split(',')) {
    const [, name = '', height] = /^(.+):(0|[1-9]\d{0,15})$/.exec(part) ?? [];
    if (!hubNames.includes(name) || cursor.has(name) || !Number.isSafeInteger(Number(height))) {
      throw new HubActivityCursorError(`Invalid activity cursor: ${part}`);
    }
    cursor.set(name, Number(height));
  }
  return cursor;
};

export const formatHubActivityCursor = (cursor: HubActivityCursor): string =>
  [...cursor].map(([name, height]) => `${name}:${height}`).join(',');

type HubPage = Readonly<{ hub: string; events: readonly Record<string, unknown>[]; nextBeforeHeight: number | null }>;
type ActivityFrame = Readonly<{ height: number; timestamp: number; events: Record<string, unknown>[] }>;

const framesOf = (page: HubPage): ActivityFrame[] => {
  const frames = new Map<number, Record<string, unknown>[]>();
  for (const event of page.events) {
    const height = Number(event['height']);
    const frame = frames.get(height) ?? [];
    frame.push(event);
    frames.set(height, frame);
  }
  return [...frames].sort(([left], [right]) => right - left).map(([height, events]) => ({
    height, events, timestamp: Math.max(...events.map(event => Number(event['timestamp'] || 0))),
  }));
};

/**
 * Newest first, at most `limit` events. Heights of different Runtimes are unrelated, so every Hub has its own cursor.
 * A cursor names a height, so a frame goes whole to one page. Only a frame that alone fills the page of its Hub is
 * cut, as that Hub cuts it.
 */
export const mergeHubActivity = (
  pages: readonly HubPage[],
  limit: number,
): { events: Record<string, unknown>[]; next: Map<string, number> } => {
  const queues = pages.map(page => {
    const frames = framesOf(page);
    // A full page can end in the middle of its last frame, which then belongs to the next page.
    const cut = page.events.length >= limit && frames.length > 1 ? frames.pop() : undefined;
    return { hub: page.hub, frames, after: cut?.height ?? page.nextBeforeHeight ?? 0 };
  });
  const events: Record<string, unknown>[] = [];
  for (;;) {
    const newest = queues.filter(queue => queue.frames.length > 0).sort((left, right) =>
      (right.frames[0]?.timestamp ?? 0) - (left.frames[0]?.timestamp ?? 0) || compareStableText(left.hub, right.hub))[0];
    const frame = newest?.frames[0];
    if (!newest || !frame || (events.length > 0 && events.length + frame.events.length > limit)) break;
    events.push(...frame.events);
    newest.frames.shift();
  }
  return { events, next: new Map(queues.map(({ hub, frames, after }) => [hub, frames[0]?.height ?? after])) };
};
