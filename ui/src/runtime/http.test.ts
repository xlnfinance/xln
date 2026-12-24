import { afterEach, expect, test } from 'bun:test';
import { getJson, postJson } from './http';
import { readTowerCoverage, towerHealth } from './recovery';

const originalFetch = globalThis.fetch;
const originalWindow = (globalThis as { window?: unknown }).window;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
  else (globalThis as { window?: unknown }).window = originalWindow;
});

function hangingBodyFetch(): typeof fetch {
  return Object.assign(
    async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const signal = init?.signal;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          signal?.addEventListener('abort', () => {
            controller.error(new DOMException('Aborted', 'AbortError'));
          });
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
    originalFetch,
  );
}

test('postJson and getJson abort when response body stalls after headers arrive', async () => {
  globalThis.fetch = hangingBodyFetch();
  await expect(postJson('/api/test', { a: 1 }, 40, 'http://127.0.0.1:9')).rejects.toThrow(
    'Request timed out after 40 ms',
  );
  await expect(getJson('/api/test', { a: '1' }, 'http://127.0.0.1:9', 40)).rejects.toThrow(
    'Request timed out after 40 ms',
  );
});

test('a red tower is still a tower, and any other failing server is not one', async () => {
  (globalThis as { window?: unknown }).window = { location: { href: 'http://127.0.0.1:8080/ui/' } };
  const answer = (payload: unknown, status: number): void => {
    globalThis.fetch = Object.assign(async () => Response.json(payload, { status }), originalFetch);
  };
  // It keeps encrypted copies as before. It cannot promise an answer to a dispute.
  answer({ ok: false, service: 'xln-watchtower', towerId: 'poor' }, 503);
  expect(await towerHealth('http://127.0.0.1:9')).toMatchObject({ towerId: 'poor', answersDisputes: false });
  answer({ ok: true, service: 'xln-watchtower', towerId: 'funded' }, 200);
  expect(await towerHealth('http://127.0.0.1:9')).toMatchObject({ towerId: 'funded', answersDisputes: true });
  answer({ ok: false }, 503);
  await expect(towerHealth('http://127.0.0.1:9')).rejects.toThrow('did not answer as a tower (HTTP 503)');
});

test('towerHealth and readTowerCoverage abort when response body stalls after headers arrive', async () => {
  (globalThis as { window?: unknown }).window = { location: { href: 'http://127.0.0.1:8080/ui/' } };
  globalThis.fetch = hangingBodyFetch();
  await expect(towerHealth('http://127.0.0.1:9', 40)).rejects.toThrow('BACKUP_TOWER_UNREACHABLE');
  const coverage = await readTowerCoverage('http://127.0.0.1:9', `0x${'11'.repeat(32)}`, 40);
  expect(coverage.protecting).toBe(false);
  expect(coverage.error).toMatch(/abort/i);
});
