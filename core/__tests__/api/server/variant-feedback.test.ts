import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { safeStringify } from '../../../protocol/serialization';
import {
  createVariantFeedbackController,
  MAX_COMMENT_CHARS,
  MAX_POSTS_PER_IP_PER_MINUTE,
  VARIANT_FEEDBACK_PATH,
} from '../../../node/api/server/feedback/variant';

const JSON_HEADERS = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' };

const withTempPath = (run: (filePath: string) => Promise<void>): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), 'xln-variant-feedback-'));
  return run(join(dir, 'feedback.jsonl')).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
};

const postJson = (body: unknown): Request =>
  new Request(`http://127.0.0.1:8080${VARIANT_FEEDBACK_PATH}`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: safeStringify(body),
  });

const getReq = (query = ''): Request =>
  new Request(`http://127.0.0.1:8080${VARIANT_FEEDBACK_PATH}${query}`, { method: 'GET' });

describe('variant feedback API', () => {
  test('ignores unrelated paths and persists valid votes across restarts', async () => {
    await withTempPath(async filePath => {
      const first = createVariantFeedbackController({ path: filePath, now: () => 1_700_000_000_000 });
      expect(await first.handle(getReq(), '/api/other', 'ip-1', false, JSON_HEADERS)).toBeNull();

      const res = await first.handle(
        postJson({ page: '/install', variant: 'B1', author: 'Neon', vote: 'prefer', comment: 'Clear\u0007\u009b diagram' }),
        VARIANT_FEEDBACK_PATH,
        'ip-1',
        false,
        JSON_HEADERS,
      );
      expect(res?.status).toBe(201);
      expect(res?.headers.get('Access-Control-Allow-Origin')).toBeNull();
      expect(res?.headers.get('Cache-Control')).toBe('no-store');
      const created = await res!.json() as { ok: boolean; id: number; summary: { total: number; counts: Record<string, { prefer: number }> } };
      expect(created.ok).toBe(true);
      expect(created.id).toBe(1);
      expect(created.summary.total).toBe(1);
      expect(created.summary.counts['B1']?.prefer).toBe(1);
      expect(readFileSync(filePath, 'utf8')).toContain('Clear diagram');

      const second = createVariantFeedbackController({ path: filePath, now: () => 1_700_000_001_000 });
      const pubGet = await second.handle(getReq('?page=/install'), VARIANT_FEEDBACK_PATH, 'ip-2', false, JSON_HEADERS);
      expect(pubGet?.status).toBe(200);
      expect(pubGet?.headers.get('Cache-Control')).toBe('no-store');
      const pubBody = await pubGet!.json() as { total: number; recent?: unknown };
      expect(pubBody.total).toBe(1);
      expect(pubBody.recent).toBeUndefined();

      const opGet = await second.handle(getReq('?page=/install'), VARIANT_FEEDBACK_PATH, 'ip-2', true, JSON_HEADERS);
      expect(opGet?.status).toBe(200);
      const opBody = await opGet!.json() as { recent?: Array<{ comment?: string; variant: string }> };
      expect(opBody.recent?.length).toBe(1);
      expect(opBody.recent?.[0]?.variant).toBe('B1');
      expect(opBody.recent?.[0]?.comment).toBe('Clear diagram');
    });
  });

  test('rejects invalid page, variant, vote, prototype keys, and oversized comment with 400', async () => {
    await withTempPath(async filePath => {
      const controller = createVariantFeedbackController({ path: filePath });
      const badPayloads = [
        { page: 'install', variant: 'A1', vote: 'up' },
        { page: '/unknown', variant: 'A1', vote: 'up' },
        { page: '/install', variant: 'Z9', vote: 'up' },
        { page: '/install', variant: '__proto__', vote: 'up' },
        { page: '/install', variant: 'constructor', vote: 'down' },
        { page: '/install', variant: 'prototype', vote: 'prefer' },
        { page: '/install', variant: 'bad variant!', vote: 'up' },
        { page: '/install', variant: 'A1', vote: 'love' },
        { page: '/install', variant: 'A1', vote: 'down', comment: 'x'.repeat(MAX_COMMENT_CHARS + 1) },
        { page: '/install', variant: 'A1', vote: 'down', comment: ' '.repeat(MAX_COMMENT_CHARS * 4 + 1) },
      ];
      for (const payload of badPayloads) {
        const res = await controller.handle(postJson(payload), VARIANT_FEEDBACK_PATH, 'ip-1', false, JSON_HEADERS);
        expect(res?.status).toBe(400);
      }
      expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'up')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'down')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'prefer')).toBe(false);
      const badGet = await controller.handle(getReq('?page=not-a-path'), VARIANT_FEEDBACK_PATH, 'ip-1', false, JSON_HEADERS);
      expect(badGet?.status).toBe(400);
    });
  });

  test('ignores poisoned records on reload and handles unreadable path or write failure safely', async () => {
    await withTempPath(async filePath => {
      writeFileSync(
        filePath,
        `${safeStringify({ id: 1, ts: 1, page: '/install', variant: '__proto__', vote: 'up' })}\n`
        + `${safeStringify({ id: 2, ts: 2, page: '/install', variant: 'constructor', vote: 'down' })}\n`
        + `${safeStringify({ id: 3, ts: 3, page: '/install', variant: 'A1', vote: 'prefer' })}\n`
        + '{"truncated":true',
      );
      const controller = createVariantFeedbackController({ path: filePath, now: () => 1_700_000_005_000 });
      const getRes = await controller.handle(getReq('?page=/install'), VARIANT_FEEDBACK_PATH, 'ip-1', false, JSON_HEADERS);
      expect(getRes?.status).toBe(200);
      const body = await getRes!.json() as { total: number; counts: Record<string, { prefer: number }> };
      expect(body.total).toBe(1);
      expect(body.counts['A1']?.prefer).toBe(1);
      expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'up')).toBe(false);

      // Next append after truncated tail starts on a fresh line and survives reload.
      const postRes = await controller.handle(
        postJson({ page: '/install', variant: 'C2', vote: 'up' }),
        VARIANT_FEEDBACK_PATH,
        'ip-1',
        false,
        JSON_HEADERS,
      );
      expect(postRes?.status).toBe(201);
      const reloaded = createVariantFeedbackController({ path: filePath });
      const after = await (await reloaded.handle(getReq('?page=/install'), VARIANT_FEEDBACK_PATH, 'ip-1', false, JSON_HEADERS))!.json() as { total: number };
      expect(after.total).toBe(2);

      // Directory path fails startup read gracefully and returns 503 on POST instead of 201.
      const dirPath = `${filePath}-dir`;
      mkdirSync(dirPath, { recursive: true });
      const broken = createVariantFeedbackController({ path: dirPath });
      const failedPost = await broken.handle(
        postJson({ page: '/install', variant: 'A1', vote: 'up' }),
        VARIANT_FEEDBACK_PATH,
        'ip-1',
        false,
        JSON_HEADERS,
      );
      expect(failedPost?.status).toBe(503);
    });
  });

  test('rejects cross-site POST with 403 and omits wildcard CORS', async () => {
    await withTempPath(async filePath => {
      const controller = createVariantFeedbackController({ path: filePath });
      const crossOrigin = new Request(`http://127.0.0.1:8080${VARIANT_FEEDBACK_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: safeStringify({ page: '/install', variant: 'A1', vote: 'up' }),
      });
      const r1 = await controller.handle(crossOrigin, VARIANT_FEEDBACK_PATH, 'ip-1', false, JSON_HEADERS);
      expect(r1?.status).toBe(403);
      expect(r1?.headers.get('Access-Control-Allow-Origin')).toBeNull();

      const crossFetchSite = new Request(`http://127.0.0.1:8080${VARIANT_FEEDBACK_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' },
        body: safeStringify({ page: '/install', variant: 'A1', vote: 'up' }),
      });
      const r2 = await controller.handle(crossFetchSite, VARIANT_FEEDBACK_PATH, 'ip-1', false, JSON_HEADERS);
      expect(r2?.status).toBe(403);

      // Local Vite dev/preview proxy rewrites Host to upstream port while sending Sec-Fetch-Site: same-origin.
      const proxiedSameOrigin = new Request(`http://localhost:8082${VARIANT_FEEDBACK_PATH}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'http://localhost:8080',
          Host: 'localhost:8082',
          'Sec-Fetch-Site': 'same-origin',
        },
        body: safeStringify({ page: '/install', variant: 'A1', vote: 'up' }),
      });
      const r3 = await controller.handle(proxiedSameOrigin, VARIANT_FEEDBACK_PATH, 'ip-1', false, JSON_HEADERS);
      expect(r3?.status).toBe(201);

      // Spoofed X-Forwarded-Host without Sec-Fetch-Site: same-origin must be rejected.
      const spoofedForwarded = new Request(`http://localhost:8082${VARIANT_FEEDBACK_PATH}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'http://localhost:8080',
          Host: 'localhost:8082',
          'X-Forwarded-Host': 'localhost:8080',
        },
        body: safeStringify({ page: '/install', variant: 'A1', vote: 'up' }),
      });
      const r4 = await controller.handle(spoofedForwarded, VARIANT_FEEDBACK_PATH, 'ip-1', false, JSON_HEADERS);
      expect(r4?.status).toBe(403);
    });
  });

  test('rate limits repeated POSTs from the same client with 429', async () => {
    await withTempPath(async filePath => {
      const nowMs = 1_700_000_010_000;
      const controller = createVariantFeedbackController({ path: filePath, now: () => nowMs });
      for (let i = 0; i < MAX_POSTS_PER_IP_PER_MINUTE; i += 1) {
        const res = await controller.handle(
          postJson({ page: '/install', variant: 'A2', vote: 'up' }),
          VARIANT_FEEDBACK_PATH,
          'ip-flood',
          false,
          JSON_HEADERS,
        );
        expect(res?.status).toBe(201);
      }
      const blocked = await controller.handle(
        postJson({ page: '/install', variant: 'A2', vote: 'up' }),
        VARIANT_FEEDBACK_PATH,
        'ip-flood',
        false,
        JSON_HEADERS,
      );
      expect(blocked?.status).toBe(429);
      expect(blocked?.headers.get('Retry-After')).toBe('60');
    });
  });
});
