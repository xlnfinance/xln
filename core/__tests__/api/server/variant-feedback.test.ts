import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { safeStringify } from '../../../protocol/serialization';
import {
  createVariantFeedbackController,
  MAX_COMMENT_CHARS,
  MAX_POSTS_PER_IP_PER_MINUTE,
  VARIANT_FEEDBACK_PATH,
} from '../../../node/api/server/feedback/variant';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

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
        postJson({ page: '/install', variant: 'B1', author: 'Neon', vote: 'prefer', comment: 'Clear\u0007 diagram' }),
        VARIANT_FEEDBACK_PATH,
        'ip-1',
        false,
        JSON_HEADERS,
      );
      expect(res?.status).toBe(201);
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

  test('rejects invalid page, variant, vote, and oversized comment with 400', async () => {
    await withTempPath(async filePath => {
      const controller = createVariantFeedbackController({ path: filePath });
      const badPayloads = [
        { page: 'install', variant: 'A1', vote: 'up' },
        { page: '/install', variant: 'bad variant!', vote: 'up' },
        { page: '/install', variant: 'A1', vote: 'love' },
        { page: '/install', variant: 'A1', vote: 'down', comment: 'x'.repeat(MAX_COMMENT_CHARS + 1) },
      ];
      for (const payload of badPayloads) {
        const res = await controller.handle(postJson(payload), VARIANT_FEEDBACK_PATH, 'ip-1', false, JSON_HEADERS);
        expect(res?.status).toBe(400);
      }
      const badGet = await controller.handle(getReq('?page=not-a-path'), VARIANT_FEEDBACK_PATH, 'ip-1', false, JSON_HEADERS);
      expect(badGet?.status).toBe(400);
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
    });
  });
});
