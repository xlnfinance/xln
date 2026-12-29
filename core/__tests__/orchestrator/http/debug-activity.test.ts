import { afterEach, expect, test } from 'bun:test';
import { maybeHandleOrchestratorDebugApi } from '../../../node/orchestrator/debug-api';
import { createRelayStore } from '../../../node/network/relay/store';
import type { HubChild, MarketMakerChild } from '../../../node/orchestrator/orchestrator-types';
import { safeStringify } from '../../../protocol/serialization';

type Event = { id: string; height: number; timestamp: number };
type Page = { ok: boolean; partial: boolean; events: Event[]; nextCursor: string | null; code?: string };

const servers: Array<ReturnType<typeof Bun.serve>> = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.stop(true)));
});

const event = (hub: string, height: number, timestamp: number, index = 0): Event =>
  ({ id: `${hub}:${height}:${index}`, height, timestamp });

/** Pages as a Hub does: whole frames from `beforeHeight` down until the page is full, then a cut at `limit`. */
const startHub = (name: string, history: Event[], proc = { exitCode: null, signalCode: null as string | null }) => {
  const heights = [...new Set(history.map(entry => entry.height))].sort((left, right) => right - left);
  const state = { requests: 0, down: false };
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(request) {
      state.requests += 1;
      if (state.down) return new Response('down', { status: 503 });
      const query = new URL(request.url).searchParams;
      const limit = Number(query.get('limit'));
      const events: Event[] = [];
      let last = 0;
      for (const height of heights.filter(value => value <= Number(query.get('beforeHeight') ?? Infinity))) {
        last = height;
        events.push(...history.filter(entry => entry.height === height));
        if (events.length >= limit) break;
      }
      return new Response(safeStringify({
        ok: true, latestHeight: heights[0], events: events.slice(0, limit),
        nextBeforeHeight: last > heights.at(-1)! ? last - 1 : null,
      }));
    },
  });
  servers.push(server);
  const child = { name, apiPort: server.port, proc, lastHealth: { entityId: `0x${name}` }, lastInfo: null } as unknown as HubChild;
  return { child, state };
};

const get = async (path: string, hubChildren: HubChild[], marketMakerChild = {} as MarketMakerChild) => {
  const url = new URL(path, 'http://localhost');
  const response = await maybeHandleOrchestratorDebugApi({
    request: new Request(url), pathname: url.pathname, url, headers: {}, hubApiHost: '127.0.0.1',
    relayStore: createRelayStore('debug-activity'), hubChildren, marketMakerChild, operatorAuthorized: true,
    pollAllHubHealth: async () => {}, pollMarketMakerHealth: async () => {},
  });
  if (!response) throw new Error('TEST_ROUTE_MISSING');
  return response;
};

const read = async (hubs: HubChild[], limit: number, cursor: string | null): Promise<Page> =>
  await (await get(`/api/debug/activity?limit=${limit}${cursor === null ? '' : `&cursor=${cursor}`}`, hubs)).json() as Page;

const high = [event('A', 1000, 100), event('A', 999, 80), event('A', 998, 60, 0), event('A', 998, 60, 1), event('A', 997, 40)];
const low = [event('B', 10, 90), event('B', 9, 70, 0), event('B', 9, 70, 1), event('B', 8, 50), event('B', 7, 30)];
const everyId = [...high, ...low].map(entry => entry.id).sort();

test('all pages of two Hubs at unrelated heights give every event exactly once', async () => {
  for (const limit of [2, 3, 4, 100]) {
    const hubs = [startHub('H1', high).child, startHub('H2', low).child];
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 20; page += 1) {
      const answer: Page = await read(hubs, limit, cursor);
      expect(answer.partial).toBe(false);
      expect(answer.events.length).toBeLessThanOrEqual(limit);
      seen.push(...answer.events.map(entry => entry.id));
      cursor = answer.nextCursor;
      if (cursor === null) break;
    }
    expect(cursor).toBeNull();
    expect(seen.sort()).toEqual(everyId);
  }
});

test('a Hub that fails in the middle keeps its place', async () => {
  const second = startHub('H2', low);
  const hubs = [startHub('H1', high).child, second.child];
  const first = await read(hubs, 4, null);
  second.state.down = true;
  const failed = await read(hubs, 4, first.nextCursor);
  expect(failed.partial).toBe(true);
  second.state.down = false;
  const seen = [...first.events, ...failed.events].map(entry => entry.id);
  for (let cursor = failed.nextCursor; cursor !== null;) {
    const answer = await read(hubs, 4, cursor);
    seen.push(...answer.events.map(entry => entry.id));
    cursor = answer.nextCursor;
  }
  expect(seen.sort()).toEqual(everyId);
});

test('a malformed cursor is refused before any Hub is asked', async () => {
  const hub = startHub('H1', high);
  for (const cursor of ['', 'H1', 'H1:-1', 'H1:1.5', 'H9:1', 'H1:1,H1:2']) {
    const response = await get(`/api/debug/activity?cursor=${cursor}`, [hub.child]);
    expect(response.status).toBe(400);
    expect(((await response.json()) as Page).code).toBe('INVALID_ACTIVITY_CURSOR');
  }
  expect(hub.state.requests).toBe(0);
});

test('a child that a signal killed is neither asked for activity nor listed as online', async () => {
  const killed = { exitCode: null, signalCode: 'SIGKILL' };
  const hub = startHub('H1', high, killed);
  expect(await read([hub.child], 2, null)).toMatchObject({ ok: true, events: [], nextCursor: null });
  expect(hub.state.requests).toBe(0);
  const marketMaker = { name: 'MM', proc: killed, lastHealth: { entityId: '0xmm' }, lastInfo: null } as unknown as MarketMakerChild;
  const { entities } = await (await get('/api/debug/entities', [], marketMaker)).json() as { entities: unknown[] };
  expect(entities).toMatchObject([{ entityId: '0xmm', online: false }]);
});
