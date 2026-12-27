import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { safeStringify } from '../../../../protocol/serialization';

export const VARIANT_FEEDBACK_PATH = '/api/feedback/variant';
export const MAX_COMMENT_CHARS = 800;
const MAX_RAW_COMMENT_CHARS = MAX_COMMENT_CHARS * 4;
const MAX_RECORDS_IN_MEMORY = 1000;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_POSTS_PER_IP_PER_MINUTE = 20;
const MAX_POSTS_GLOBAL_PER_MINUTE = 120;
const MAX_TRACKED_IPS = 4096;
const MAX_CLIENT_ID_CHARS = 128;

const AUTHOR_PATTERN = /^[A-Za-z0-9 ._-]{1,40}$/;
const VALID_VOTES = new Set(['prefer', 'up', 'down'] as const);
const WINDOW_MS = 60_000;

/** Strict allowlist prevents arbitrary keys and prototype pollution (`__proto__`, `constructor`, etc.). */
const ALLOWED_PAGE_VARIANTS = new Map<string, ReadonlySet<string>>([
  ['/install', new Set(['A1', 'B1', 'C1', 'A2', 'B2', 'C2'])],
]);

type VariantVote = 'prefer' | 'up' | 'down';

type VariantFeedbackRecord = {
  id: number;
  ts: number;
  page: string;
  variant: string;
  author?: string;
  vote: VariantVote;
  comment?: string;
};

type VariantVoteCounts = {
  prefer: number;
  up: number;
  down: number;
};

type VariantFeedbackSummary = {
  ok: true;
  page: string | null;
  total: number;
  counts: Record<string, VariantVoteCounts>;
  recent?: VariantFeedbackRecord[];
};

export type VariantFeedbackOptions = {
  path: string;
  now?: () => number;
};

export type VariantFeedbackController = {
  handle(
    req: Request,
    pathname: string,
    clientId: string,
    operatorAuthorized: boolean,
    headers: Record<string, string>,
  ): Promise<Response | null>;
};

const isAllowedPageVariant = (page: string, variant: string): boolean =>
  ALLOWED_PAGE_VARIANTS.get(page)?.has(variant) ?? false;

const stripControlChars = (value: string): string => {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const isAllowed = code === 10 || code === 32 || (code >= 33 && code <= 126) || code >= 160;
    if (isAllowed) out += value[i];
    else if (code === 9 || code === 13) out += ' ';
  }
  return out.trim();
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));

const isCrossSitePost = (req: Request): boolean => {
  const secFetchSite = req.headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (secFetchSite === 'cross-site') return true;
  if (secFetchSite === 'same-origin') return false;
  const origin = req.headers.get('origin')?.trim();
  if (!origin) return false;
  try {
    const originHost = new URL(origin).host.toLowerCase();
    const requestHost = (req.headers.get('host') || new URL(req.url).host)
      .split(',')[0]?.trim().toLowerCase() ?? '';
    return originHost !== requestHost;
  } catch {
    return true;
  }
};

const buildResponseHeaders = (baseHeaders: Record<string, string>, extra?: Record<string, string>): Record<string, string> => {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseHeaders)) {
    const lower = key.toLowerCase();
    if (lower === 'access-control-allow-origin' || lower === 'access-control-allow-credentials') continue;
    clean[key] = value;
  }
  clean['Cache-Control'] = 'no-store';
  if (extra) Object.assign(clean, extra);
  return clean;
};

const parsePersistedRecord = (raw: unknown): VariantFeedbackRecord | null => {
  if (!isPlainObject(raw)) return null;
  const { id, ts, page, variant, author, vote, comment } = raw;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return null;
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return null;
  if (typeof page !== 'string' || typeof variant !== 'string') return null;
  if (!isAllowedPageVariant(page, variant)) return null;
  if (typeof vote !== 'string' || !VALID_VOTES.has(vote as VariantVote)) return null;
  if (author !== undefined && (typeof author !== 'string' || !AUTHOR_PATTERN.test(author))) return null;
  if (comment !== undefined && typeof comment !== 'string') return null;
  const record: VariantFeedbackRecord = { id, ts, page, variant, vote: vote as VariantVote };
  if (author !== undefined) record.author = author;
  if (comment !== undefined) {
    const cleaned = stripControlChars(comment.slice(0, MAX_RAW_COMMENT_CHARS)).slice(0, MAX_COMMENT_CHARS);
    if (cleaned.length > 0) record.comment = cleaned;
  }
  return record;
};

const parseIncomingFeedback = (raw: unknown): Omit<VariantFeedbackRecord, 'id' | 'ts'> | { error: string } => {
  if (!isPlainObject(raw)) return { error: 'INVALID_BODY' };
  const { page, variant, author, vote, comment } = raw;
  if (typeof page !== 'string' || !ALLOWED_PAGE_VARIANTS.has(page)) return { error: 'INVALID_PAGE' };
  if (typeof variant !== 'string' || !isAllowedPageVariant(page, variant)) return { error: 'INVALID_VARIANT' };
  if (typeof vote !== 'string' || !VALID_VOTES.has(vote as VariantVote)) return { error: 'INVALID_VOTE' };
  const result: Omit<VariantFeedbackRecord, 'id' | 'ts'> = { page, variant, vote: vote as VariantVote };
  if (author !== undefined && author !== null && author !== '') {
    if (typeof author !== 'string' || !AUTHOR_PATTERN.test(author.trim())) return { error: 'INVALID_AUTHOR' };
    result.author = author.trim();
  }
  if (comment !== undefined && comment !== null && comment !== '') {
    if (typeof comment !== 'string') return { error: 'INVALID_COMMENT' };
    if (comment.length > MAX_RAW_COMMENT_CHARS) return { error: 'COMMENT_TOO_LONG' };
    const cleaned = stripControlChars(comment);
    if (cleaned.length > MAX_COMMENT_CHARS) return { error: 'COMMENT_TOO_LONG' };
    if (cleaned.length > 0) result.comment = cleaned;
  }
  return result;
};

const loadInitialRecords = (path: string): { records: VariantFeedbackRecord[]; lastId: number; needsLeadingNewline: boolean } => {
  const records: VariantFeedbackRecord[] = [];
  let lastId = 0;
  let needsLeadingNewline = false;
  if (!existsSync(path)) return { records, lastId, needsLeadingNewline };
  try {
    const content = readFileSync(path, 'utf8');
    needsLeadingNewline = content.length > 0 && !content.endsWith('\n');
    const lines = content.split('\n').filter(line => line.trim().length > 0);
    const start = Math.max(0, lines.length - MAX_RECORDS_IN_MEMORY);
    for (let i = start; i < lines.length; i += 1) {
      const line = lines[i];
      if (line === undefined) continue;
      try {
        const parsed = parsePersistedRecord(JSON.parse(line));
        if (!parsed) continue;
        records.push(parsed);
        if (parsed.id > lastId) lastId = parsed.id;
      } catch (err) {
        const isTail = i === lines.length - 1;
        console.warn('[variant-feedback] skipped corrupt record', { isTail, error: err instanceof Error ? err.message : String(err) });
      }
    }
  } catch (err) {
    console.warn('[variant-feedback] failed to read initial file; starting empty', { path, error: err instanceof Error ? err.message : String(err) });
    return { records: [], lastId: 0, needsLeadingNewline: false };
  }
  return { records, lastId, needsLeadingNewline };
};

const appendRecord = (path: string, record: VariantFeedbackRecord, leadingNewline: boolean): boolean => {
  try {
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path) && statSync(path).size >= MAX_FILE_BYTES) {
      renameSync(path, `${path}.prev`);
    }
    const prefix = leadingNewline ? '\n' : '';
    appendFileSync(path, `${prefix}${safeStringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
    return true;
  } catch (err) {
    console.error('[variant-feedback] failed to persist feedback record', { path, error: err instanceof Error ? err.message : String(err) });
    return false;
  }
};

const buildSummary = (
  records: readonly VariantFeedbackRecord[],
  pageFilter: string | null,
  includeRecent: boolean,
): VariantFeedbackSummary => {
  const counts = Object.create(null) as Record<string, VariantVoteCounts>;
  const matching: VariantFeedbackRecord[] = [];
  for (const entry of records) {
    if (pageFilter && entry.page !== pageFilter) continue;
    if (!isAllowedPageVariant(entry.page, entry.variant)) continue;
    matching.push(entry);
    let bucket = Object.hasOwn(counts, entry.variant) ? counts[entry.variant] : undefined;
    if (!bucket) {
      bucket = { prefer: 0, up: 0, down: 0 };
      counts[entry.variant] = bucket;
    }
    bucket[entry.vote] += 1;
  }
  const summary: VariantFeedbackSummary = { ok: true, page: pageFilter, total: matching.length, counts };
  if (includeRecent) summary.recent = matching.slice(-100).reverse();
  return summary;
};

type WindowCounter = { startMs: number; count: number };

const windowExpired = (bucket: WindowCounter, nowMs: number): boolean =>
  nowMs < bucket.startMs || nowMs - bucket.startMs >= WINDOW_MS;

const consumeRateSlot = (bucket: WindowCounter, nowMs: number, limit: number): boolean => {
  if (windowExpired(bucket, nowMs)) {
    bucket.startMs = nowMs;
    bucket.count = 0;
  }
  if (bucket.count >= limit) return false;
  bucket.count += 1;
  return true;
};

const jsonResponse = (body: unknown, status: number, headers: Record<string, string>): Response =>
  new Response(safeStringify(body), { status, headers });

export const createVariantFeedbackController = (options: VariantFeedbackOptions): VariantFeedbackController => {
  const now = options.now ?? (() => Date.now());
  const loaded = loadInitialRecords(options.path);
  const records: VariantFeedbackRecord[] = loaded.records;
  let lastId = loaded.lastId;
  let needsLeadingNewline = loaded.needsLeadingNewline;
  const globalWindow: WindowCounter = { startMs: 0, count: 0 };
  const ipWindows = new Map<string, WindowCounter>();

  const handleGet = (req: Request, operatorAuthorized: boolean, baseHeaders: Record<string, string>): Response => {
    const getHeaders = buildResponseHeaders(baseHeaders);
    const rawPage = new URL(req.url).searchParams.get('page');
    if (rawPage !== null && !ALLOWED_PAGE_VARIANTS.has(rawPage)) {
      return jsonResponse({ ok: false, error: 'INVALID_PAGE' }, 400, getHeaders);
    }
    return jsonResponse(buildSummary(records, rawPage, operatorAuthorized), 200, getHeaders);
  };

  const handlePost = async (req: Request, clientId: string, baseHeaders: Record<string, string>): Promise<Response> => {
    const postHeaders = buildResponseHeaders(baseHeaders);
    if (isCrossSitePost(req)) {
      return jsonResponse({ ok: false, error: 'CROSS_ORIGIN_FORBIDDEN' }, 403, postHeaders);
    }
    const nowMs = now();
    if (windowExpired(globalWindow, nowMs)) {
      globalWindow.startMs = nowMs;
      globalWindow.count = 0;
      ipWindows.clear();
    }
    if (globalWindow.count >= MAX_POSTS_GLOBAL_PER_MINUTE) {
      return jsonResponse({ ok: false, error: 'RATE_LIMITED' }, 429, buildResponseHeaders(baseHeaders, { 'Retry-After': '60' }));
    }
    const key = (clientId || 'unknown').trim().slice(0, MAX_CLIENT_ID_CHARS) || 'unknown';
    let ipBucket = ipWindows.get(key);
    if (!ipBucket) {
      if (ipWindows.size >= MAX_TRACKED_IPS) {
        return jsonResponse({ ok: false, error: 'RATE_LIMITED' }, 429, buildResponseHeaders(baseHeaders, { 'Retry-After': '60' }));
      }
      ipBucket = { startMs: nowMs, count: 0 };
      ipWindows.set(key, ipBucket);
    }
    if (!consumeRateSlot(ipBucket, nowMs, MAX_POSTS_PER_IP_PER_MINUTE)) {
      return jsonResponse({ ok: false, error: 'RATE_LIMITED' }, 429, buildResponseHeaders(baseHeaders, { 'Retry-After': '60' }));
    }
    globalWindow.count += 1;
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return jsonResponse({ ok: false, error: 'INVALID_JSON' }, 400, postHeaders);
    }
    const parsed = parseIncomingFeedback(body);
    if ('error' in parsed) return jsonResponse({ ok: false, error: parsed.error }, 400, postHeaders);
    const nextId = lastId + 1;
    const record: VariantFeedbackRecord = { id: nextId, ts: nowMs, ...parsed };
    if (!appendRecord(options.path, record, needsLeadingNewline)) {
      needsLeadingNewline = true;
      return jsonResponse({ ok: false, error: 'STORAGE_UNAVAILABLE' }, 503, postHeaders);
    }
    needsLeadingNewline = false;
    lastId = nextId;
    records.push(record);
    if (records.length > MAX_RECORDS_IN_MEMORY) records.splice(0, records.length - MAX_RECORDS_IN_MEMORY);
    return jsonResponse({ ok: true, id: record.id, summary: buildSummary(records, record.page, false) }, 201, postHeaders);
  };

  return {
    async handle(req, pathname, clientId, operatorAuthorized, headers) {
      if (pathname !== VARIANT_FEEDBACK_PATH) return null;
      if (req.method === 'GET') return handleGet(req, operatorAuthorized, headers);
      if (req.method === 'POST') return handlePost(req, clientId, headers);
      return jsonResponse({ ok: false, error: 'METHOD_NOT_ALLOWED' }, 405, buildResponseHeaders(headers));
    },
  };
};
