import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { safeStringify } from '../../../../protocol/serialization';

export const VARIANT_FEEDBACK_PATH = '/api/feedback/variant';
export const MAX_COMMENT_CHARS = 800;
const MAX_RECORDS_IN_MEMORY = 1000;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_POSTS_PER_IP_PER_MINUTE = 20;
const MAX_POSTS_GLOBAL_PER_MINUTE = 120;

const PAGE_PATTERN = /^\/[a-z0-9/_-]{0,63}$/;
const VARIANT_PATTERN = /^[A-Za-z0-9._-]{1,32}$/;
const AUTHOR_PATTERN = /^[A-Za-z0-9 ._-]{1,40}$/;
const VALID_VOTES = new Set(['prefer', 'up', 'down'] as const);
const WINDOW_MS = 60_000;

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

const stripControlChars = (value: string): string => {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 10 || code === 32 || (code >= 33 && code !== 127)) out += value[i];
    else if (code === 9 || code === 13) out += ' ';
  }
  return out.trim();
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));

const parsePersistedRecord = (raw: unknown): VariantFeedbackRecord | null => {
  if (!isPlainObject(raw)) return null;
  const { id, ts, page, variant, author, vote, comment } = raw;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return null;
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return null;
  if (typeof page !== 'string' || !PAGE_PATTERN.test(page)) return null;
  if (typeof variant !== 'string' || !VARIANT_PATTERN.test(variant)) return null;
  if (typeof vote !== 'string' || !VALID_VOTES.has(vote as VariantVote)) return null;
  if (author !== undefined && (typeof author !== 'string' || !AUTHOR_PATTERN.test(author))) return null;
  if (comment !== undefined && typeof comment !== 'string') return null;
  const record: VariantFeedbackRecord = { id, ts, page, variant, vote: vote as VariantVote };
  if (author !== undefined) record.author = author;
  if (comment !== undefined) {
    const cleaned = stripControlChars(comment).slice(0, MAX_COMMENT_CHARS);
    if (cleaned.length > 0) record.comment = cleaned;
  }
  return record;
};

const parseIncomingFeedback = (raw: unknown): Omit<VariantFeedbackRecord, 'id' | 'ts'> | { error: string } => {
  if (!isPlainObject(raw)) return { error: 'INVALID_BODY' };
  const { page, variant, author, vote, comment } = raw;
  if (typeof page !== 'string' || !PAGE_PATTERN.test(page)) return { error: 'INVALID_PAGE' };
  if (typeof variant !== 'string' || !VARIANT_PATTERN.test(variant)) return { error: 'INVALID_VARIANT' };
  if (typeof vote !== 'string' || !VALID_VOTES.has(vote as VariantVote)) return { error: 'INVALID_VOTE' };
  const result: Omit<VariantFeedbackRecord, 'id' | 'ts'> = { page, variant, vote: vote as VariantVote };
  if (author !== undefined && author !== null && author !== '') {
    if (typeof author !== 'string' || !AUTHOR_PATTERN.test(author.trim())) return { error: 'INVALID_AUTHOR' };
    result.author = author.trim();
  }
  if (comment !== undefined && comment !== null && comment !== '') {
    if (typeof comment !== 'string') return { error: 'INVALID_COMMENT' };
    const cleaned = stripControlChars(comment);
    if (cleaned.length > MAX_COMMENT_CHARS) return { error: 'COMMENT_TOO_LONG' };
    if (cleaned.length > 0) result.comment = cleaned;
  }
  return result;
};

const loadInitialRecords = (path: string): { records: VariantFeedbackRecord[]; lastId: number } => {
  const records: VariantFeedbackRecord[] = [];
  let lastId = 0;
  if (!existsSync(path)) return { records, lastId };
  const lines = readFileSync(path, 'utf8').split('\n').filter(line => line.trim().length > 0);
  for (const line of lines.slice(-MAX_RECORDS_IN_MEMORY)) {
    try {
      const parsed = parsePersistedRecord(JSON.parse(line));
      if (!parsed) continue;
      records.push(parsed);
      if (parsed.id > lastId) lastId = parsed.id;
    } catch {
      // Skip a single truncated tail line after hard process exit.
    }
  }
  return { records, lastId };
};

const appendRecord = (path: string, record: VariantFeedbackRecord): void => {
  try {
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path) && statSync(path).size >= MAX_FILE_BYTES) {
      renameSync(path, `${path}.prev`);
    }
    appendFileSync(path, `${safeStringify(record)}\n`, 'utf8');
  } catch {
    // Feedback persistence must never disrupt Runtime or HTTP serving.
  }
};

const buildSummary = (
  records: readonly VariantFeedbackRecord[],
  pageFilter: string | null,
  includeRecent: boolean,
): VariantFeedbackSummary => {
  const counts: Record<string, VariantVoteCounts> = {};
  const matching: VariantFeedbackRecord[] = [];
  for (const entry of records) {
    if (pageFilter && entry.page !== pageFilter) continue;
    matching.push(entry);
    const bucket = counts[entry.variant] ?? { prefer: 0, up: 0, down: 0 };
    bucket[entry.vote] += 1;
    counts[entry.variant] = bucket;
  }
  const summary: VariantFeedbackSummary = { ok: true, page: pageFilter, total: matching.length, counts };
  if (includeRecent) summary.recent = matching.slice(-100).reverse();
  return summary;
};

type WindowCounter = { startMs: number; count: number };

const consumeRateSlot = (bucket: WindowCounter, nowMs: number, limit: number): boolean => {
  if (nowMs - bucket.startMs >= WINDOW_MS) {
    bucket.startMs = nowMs;
    bucket.count = 0;
  }
  if (bucket.count >= limit) return false;
  bucket.count += 1;
  return true;
};

const pruneStaleIpBuckets = (buckets: Map<string, WindowCounter>, nowMs: number): void => {
  if (buckets.size < 256) return;
  for (const [key, counter] of buckets) {
    if (nowMs - counter.startMs >= WINDOW_MS) buckets.delete(key);
  }
};

const jsonResponse = (body: unknown, status: number, headers: Record<string, string>): Response =>
  new Response(safeStringify(body), { status, headers });

export const createVariantFeedbackController = (options: VariantFeedbackOptions): VariantFeedbackController => {
  const now = options.now ?? (() => Date.now());
  const loaded = loadInitialRecords(options.path);
  const records: VariantFeedbackRecord[] = loaded.records;
  let lastId = loaded.lastId;
  const globalWindow: WindowCounter = { startMs: 0, count: 0 };
  const ipWindows = new Map<string, WindowCounter>();

  const handleGet = (req: Request, operatorAuthorized: boolean, headers: Record<string, string>): Response => {
    const getHeaders = { ...headers, 'Cache-Control': 'no-store' };
    const rawPage = new URL(req.url).searchParams.get('page');
    if (rawPage !== null && !PAGE_PATTERN.test(rawPage)) {
      return jsonResponse({ ok: false, error: 'INVALID_PAGE' }, 400, getHeaders);
    }
    return jsonResponse(buildSummary(records, rawPage, operatorAuthorized), 200, getHeaders);
  };

  const handlePost = async (req: Request, clientId: string, headers: Record<string, string>): Promise<Response> => {
    const nowMs = now();
    pruneStaleIpBuckets(ipWindows, nowMs);
    const key = clientId || 'unknown';
    let ipBucket = ipWindows.get(key);
    if (!ipBucket) {
      ipBucket = { startMs: nowMs, count: 0 };
      ipWindows.set(key, ipBucket);
    }
    if (!consumeRateSlot(ipBucket, nowMs, MAX_POSTS_PER_IP_PER_MINUTE)
      || !consumeRateSlot(globalWindow, nowMs, MAX_POSTS_GLOBAL_PER_MINUTE)) {
      return jsonResponse({ ok: false, error: 'RATE_LIMITED' }, 429, headers);
    }
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return jsonResponse({ ok: false, error: 'INVALID_JSON' }, 400, headers);
    }
    const parsed = parseIncomingFeedback(body);
    if ('error' in parsed) return jsonResponse({ ok: false, error: parsed.error }, 400, headers);
    lastId += 1;
    const record: VariantFeedbackRecord = { id: lastId, ts: nowMs, ...parsed };
    records.push(record);
    if (records.length > MAX_RECORDS_IN_MEMORY) records.splice(0, records.length - MAX_RECORDS_IN_MEMORY);
    appendRecord(options.path, record);
    return jsonResponse({ ok: true, id: record.id, summary: buildSummary(records, record.page, false) }, 201, headers);
  };

  return {
    async handle(req, pathname, clientId, operatorAuthorized, headers) {
      if (pathname !== VARIANT_FEEDBACK_PATH) return null;
      if (req.method === 'GET') return handleGet(req, operatorAuthorized, headers);
      if (req.method === 'POST') return handlePost(req, clientId, headers);
      return jsonResponse({ ok: false, error: 'METHOD_NOT_ALLOWED' }, 405, headers);
    },
  };
};
