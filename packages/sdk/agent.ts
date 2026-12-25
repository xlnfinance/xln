import { createInvoiceLink, parseInvoiceLink, type XlnInvoiceParams, type XlnParsedInvoice } from './index';
import { buildHttp402Challenge, RECEIPT_ID_RE, withXlnHttp402, type Http402GateConfig } from './http402';

const RECEIPT_HEADER = 'x-xln-receipt';
const AMOUNT_SCALE = 1_000_000n; // 6-decimal stablecoin minor units (micro-USD)
const ENTITY_ID_RE = /^0x[0-9a-f]{64}$/i;
const DEFAULT_RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RECEIPT_MAX_ENTRIES = 100_000;

export type ReceiptRegistryOptions = Readonly<{
  /** Retention window for issued and consumed receipt entries (defaults to 24h; 0 disables TTL pruning). */
  ttlMs?: number;
  /** Maximum tracked issued/consumed entries before oldest entries are evicted (defaults to 100_000). */
  maxEntries?: number;
  /** Optional deterministic clock for tests/simulations. */
  nowMs?: () => number;
}>;

export type AgentReceiptRecord = Readonly<{
  receiptId: string;
  payerEntityId: string;
  recipientEntityId: string;
  tokenId: number;
  amountMinor: bigint;
  resource: string;
  paidAtMs: number;
}>;

export type AgentPaymentExecutor = (
  invoice: XlnParsedInvoice,
  context: Readonly<{ payerEntityId: string; amountMinor: bigint; resource: string }>,
) => Promise<string> | string;

export type AgentClientConfig = Readonly<{
  entityId: string;
  tokenId: number;
  /** Token decimal places used for exact fixed-point parsing (defaults to 6 for USDC/USDT). */
  decimals?: number;
  /** Maximum per-request spend in decimal units (e.g. `"0.50"`). */
  maxPerCall: string;
  /** Maximum cumulative spend across this session in decimal units (e.g. `"25.00"`). */
  sessionBudget: string;
  /** Optional explicit allowlist of recipient Entity IDs (lowercase 0x + 64 hex). */
  allowedRecipients?: readonly string[];
  /** Canonical payment rail executor returning a verifiable XLN receipt ID. */
  pay: AgentPaymentExecutor;
  /** Optional custom fetch implementation (defaults to global `fetch`). */
  fetchImpl?: typeof fetch;
  /** Optional deterministic clock for tests/simulations. */
  nowMs?: () => number;
}>;

export type McpToolChallenge = Readonly<{
  ok: false;
  error: 'PAYMENT_REQUIRED';
  protocol: 'xln-mcp-402-v1';
  tool: string;
  invoiceUrl: string;
  amount: string;
  tokenId: number;
  recipientEntityId: string;
}>;

export type McpToolOutcome<T> = McpToolChallenge | Readonly<{ ok: true; result: T; receiptId: string }>;

export type McpPaywallTool<TInput, TOutput> = (
  input: TInput,
  receiptId?: string,
) => Promise<McpToolOutcome<TOutput>>;

const scaleForDecimals = (decimals: number): bigint => {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new Error(`XLN_AGENT_DECIMALS_INVALID:${decimals}`);
  }
  return 10n ** BigInt(decimals);
};

/** Parse a positive decimal amount string into exact minor units without floats. */
export const parseDecimalMicro = (raw: string, code = 'XLN_AGENT_AMOUNT_INVALID', decimals = 6): bigint => {
  const scale = decimals === 6 ? AMOUNT_SCALE : scaleForDecimals(decimals);
  const trimmed = raw.trim();
  const pattern = decimals === 0 ? /^(?:0|[1-9]\d*)$/ : new RegExp(`^(?:0|[1-9]\\d*)(?:\\.\\d{1,${decimals}})?$`);
  if (!pattern.test(trimmed)) {
    throw new Error(`${code}:${raw}`);
  }
  const [wholePart, fracPart = ''] = trimmed.split('.');
  const minor = BigInt(wholePart ?? '0') * scale + (decimals === 0 ? 0n : BigInt(fracPart.padEnd(decimals, '0')));
  if (minor <= 0n) throw new Error(`${code}:${raw}`);
  return minor;
};

/** Format minor units as a canonical trimmed decimal string. */
export const formatDecimalMicro = (minor: bigint, decimals = 6): string => {
  const scale = decimals === 6 ? AMOUNT_SCALE : scaleForDecimals(decimals);
  const negative = minor < 0n;
  const abs = negative ? -minor : minor;
  const whole = abs / scale;
  if (decimals === 0) return `${negative ? '-' : ''}${whole.toString()}`;
  const frac = (abs % scale).toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole.toString()}${frac ? `.${frac}` : ''}`;
};

/**
 * Single-use, replay-protected receipt registry for HTTP 402 & MCP merchants.
 * Binds each receipt to `(recipientEntityId, tokenId, amountMinor, resource)`.
 */
export const createReceiptRegistry = (options?: ReceiptRegistryOptions) => {
  const ttlMs = options?.ttlMs ?? DEFAULT_RECEIPT_TTL_MS;
  const maxEntries = options?.maxEntries ?? DEFAULT_RECEIPT_MAX_ENTRIES;
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 0) {
    throw new Error(`XLN_RECEIPT_TTL_INVALID:${String(ttlMs)}`);
  }
  if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) {
    throw new Error(`XLN_RECEIPT_MAX_ENTRIES_INVALID:${String(maxEntries)}`);
  }
  const now = options?.nowMs ?? (() => Date.now());
  const issued = new Map<string, { record: AgentReceiptRecord; insertedAtMs: number }>();
  const consumed = new Map<string, number>();

  const prune = (): void => {
    if (ttlMs > 0) {
      const cutoff = now() - ttlMs;
      for (const [id, entry] of issued) {
        if (entry.insertedAtMs > cutoff) break;
        issued.delete(id);
      }
      for (const [id, consumedAtMs] of consumed) {
        if (consumedAtMs > cutoff) break;
        if (!issued.has(id)) consumed.delete(id);
      }
    }
    while (issued.size > maxEntries) {
      const oldest = issued.keys().next().value;
      if (oldest === undefined) break;
      issued.delete(oldest);
    }
    while (consumed.size > maxEntries) {
      const oldest = consumed.keys().next().value;
      if (oldest === undefined) break;
      consumed.delete(oldest);
      // Never leave an evicted consumed receipt ID active in `issued` where it could be replayed.
      issued.delete(oldest);
    }
  };

  const issue = (record: AgentReceiptRecord): string => {
    if (typeof record.receiptId !== 'string' || !RECEIPT_ID_RE.test(record.receiptId)) {
      throw new Error(`XLN_RECEIPT_ID_INVALID:${String(record.receiptId)}`);
    }
    const payerEntityId = typeof record.payerEntityId === 'string' ? record.payerEntityId.trim().toLowerCase() : '';
    if (!ENTITY_ID_RE.test(payerEntityId)) {
      throw new Error(`XLN_RECEIPT_PAYER_INVALID:${String(record.payerEntityId)}`);
    }
    const recipientEntityId = typeof record.recipientEntityId === 'string' ? record.recipientEntityId.trim().toLowerCase() : '';
    if (!ENTITY_ID_RE.test(recipientEntityId)) {
      throw new Error(`XLN_RECEIPT_RECIPIENT_INVALID:${String(record.recipientEntityId)}`);
    }
    if (!Number.isSafeInteger(record.tokenId) || record.tokenId <= 0) {
      throw new Error(`XLN_RECEIPT_TOKEN_ID_INVALID:${String(record.tokenId)}`);
    }
    if (typeof record.amountMinor !== 'bigint' || record.amountMinor <= 0n) {
      throw new Error(`XLN_RECEIPT_AMOUNT_INVALID:${String(record.amountMinor)}`);
    }
    if (typeof record.resource !== 'string' || record.resource.trim().length === 0) {
      throw new Error(`XLN_RECEIPT_RESOURCE_INVALID:${String(record.resource)}`);
    }
    if (!Number.isSafeInteger(record.paidAtMs) || record.paidAtMs <= 0) {
      throw new Error(`XLN_RECEIPT_PAID_AT_INVALID:${String(record.paidAtMs)}`);
    }
    prune();
    if (issued.has(record.receiptId) || consumed.has(record.receiptId)) {
      throw new Error(`XLN_RECEIPT_DUPLICATE:${record.receiptId}`);
    }
    issued.set(record.receiptId, {
      record: { ...record, payerEntityId, recipientEntityId },
      insertedAtMs: now(),
    });
    prune();
    return record.receiptId;
  };

  const verifyAndConsume = (
    receiptId: string,
    expected: Readonly<{ recipientEntityId: string; tokenId: number; minAmountMinor: bigint; resource?: string }>,
  ): boolean => {
    if (typeof receiptId !== 'string' || !RECEIPT_ID_RE.test(receiptId)) return false;
    prune();
    if (consumed.has(receiptId)) return false;
    const entry = issued.get(receiptId);
    if (!entry) return false;
    const { record } = entry;
    if (record.recipientEntityId !== expected.recipientEntityId.trim().toLowerCase()) return false;
    if (record.tokenId !== expected.tokenId) return false;
    if (record.amountMinor < expected.minAmountMinor) return false;
    if (expected.resource && record.resource !== expected.resource) return false;
    consumed.set(receiptId, now());
    prune();
    return true;
  };

  const createHttp402Gate = (
    config: Omit<Http402GateConfig, 'verifyReceipt'> & { decimals?: number },
    handler: (request: Request) => Promise<Response> | Response,
  ) => {
    const minAmountMinor = parseDecimalMicro(config.pricePerCall, 'XLN_GATE_PRICE_INVALID', config.decimals ?? 6);
    return withXlnHttp402(
      {
        ...config,
        verifyReceipt: (receiptId, request) => {
          const url = new URL(request.url);
          return verifyAndConsume(receiptId, {
            recipientEntityId: config.recipientEntityId,
            tokenId: config.tokenId,
            minAmountMinor,
            resource: `${request.method.toUpperCase()} ${url.pathname}${url.search}`,
          });
        },
      },
      handler,
    );
  };

  return {
    issue,
    verifyAndConsume,
    createHttp402Gate,
    size: () => {
      prune();
      return issued.size;
    },
    consumedCount: () => {
      prune();
      return consumed.size;
    },
  };
};

/** Wrap any MCP tool handler with zero-gas XLN payment verification in one line. */
export const createMcpPaywallTool = <TInput, TOutput>(
  config: Readonly<{
    tool: string;
    recipientEntityId: string;
    tokenId: number;
    pricePerCall: string;
    decimals?: number;
    verifyReceipt: (receiptId: string, tool: string, minAmountMinor: bigint) => Promise<boolean> | boolean;
    baseUrl?: string;
  }>,
  execute: (input: TInput) => Promise<TOutput> | TOutput,
): McpPaywallTool<TInput, TOutput> => {
  const minAmountMinor = parseDecimalMicro(config.pricePerCall, 'XLN_MCP_PRICE_INVALID', config.decimals ?? 6);
  const challenge = buildHttp402Challenge(
    {
      recipientEntityId: config.recipientEntityId,
      tokenId: config.tokenId,
      pricePerCall: config.pricePerCall,
      ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
    },
    `mcp:${config.tool}`,
  );
  return async (input: TInput, receiptId?: string): Promise<McpToolOutcome<TOutput>> => {
    if (receiptId && (await config.verifyReceipt(receiptId, config.tool, minAmountMinor))) {
      return { ok: true, result: await execute(input), receiptId };
    }
    return {
      ok: false,
      error: 'PAYMENT_REQUIRED',
      protocol: 'xln-mcp-402-v1',
      tool: config.tool,
      invoiceUrl: challenge.invoiceUrl,
      amount: challenge.body.amount,
      tokenId: challenge.body.tokenId,
      recipientEntityId: challenge.body.recipientEntityId,
    };
  };
};

/**
 * 3-line zero-friction AI Agent Payments client.
 * Automatically pays HTTP 402 & MCP paywall challenges within strict per-call and session caps.
 */
export const connectAgent = (config: AgentClientConfig) => {
  const normalizedEntityId = typeof config.entityId === 'string' ? config.entityId.trim().toLowerCase() : '';
  if (!ENTITY_ID_RE.test(normalizedEntityId)) {
    throw new Error(`XLN_AGENT_ENTITY_ID_INVALID:${String(config.entityId)}`);
  }
  if (!Number.isSafeInteger(config.tokenId) || config.tokenId <= 0) {
    throw new Error(`XLN_AGENT_TOKEN_ID_INVALID:${String(config.tokenId)}`);
  }
  const decimals = config.decimals ?? 6;
  const maxPerCallMinor = parseDecimalMicro(config.maxPerCall, 'XLN_AGENT_MAX_PER_CALL_INVALID', decimals);
  const sessionBudgetMinor = parseDecimalMicro(config.sessionBudget, 'XLN_AGENT_SESSION_BUDGET_INVALID', decimals);
  if (maxPerCallMinor > sessionBudgetMinor) {
    throw new Error(`XLN_AGENT_MAX_PER_CALL_EXCEEDS_BUDGET:${config.maxPerCall}:${config.sessionBudget}`);
  }
  const allowedRecipients = config.allowedRecipients
    ? new Set(
        config.allowedRecipients.map(raw => {
          const id = raw.trim().toLowerCase();
          if (!ENTITY_ID_RE.test(id)) {
            throw new Error(`XLN_AGENT_ALLOWED_RECIPIENT_INVALID:${raw}`);
          }
          return id;
        }),
      )
    : null;
  const runFetch = config.fetchImpl ?? fetch;
  const now = config.nowMs ?? (() => Date.now());

  let spentMinor = 0n;
  let pendingReservedMinor = 0n;
  const records: AgentReceiptRecord[] = [];

  const payInvoice = async (invoice: XlnParsedInvoice, resource: string): Promise<string> => {
    if (invoice.tokenId !== config.tokenId) {
      throw new Error(`XLN_AGENT_TOKEN_MISMATCH:${invoice.tokenId}:${config.tokenId}`);
    }
    const recipient = invoice.recipientEntityId.trim().toLowerCase();
    if (!ENTITY_ID_RE.test(recipient)) {
      throw new Error(`XLN_AGENT_RECIPIENT_INVALID:${invoice.recipientEntityId}`);
    }
    if (allowedRecipients && !allowedRecipients.has(recipient)) {
      throw new Error(`XLN_AGENT_RECIPIENT_NOT_ALLOWED:${recipient}`);
    }
    const amountMinor = parseDecimalMicro(invoice.amount, 'XLN_AGENT_INVOICE_AMOUNT_INVALID', decimals);
    if (amountMinor > maxPerCallMinor) {
      throw new Error(`XLN_AGENT_PER_CALL_CAP_EXCEEDED:${invoice.amount}:${config.maxPerCall}`);
    }
    const projectedMinor = spentMinor + pendingReservedMinor + amountMinor;
    if (projectedMinor > sessionBudgetMinor) {
      throw new Error(
        `XLN_AGENT_SESSION_BUDGET_EXCEEDED:${formatDecimalMicro(projectedMinor, decimals)}:${config.sessionBudget}`,
      );
    }
    // Reserve synchronously before awaiting pay() to prevent concurrent TOCTOU budget overruns.
    pendingReservedMinor += amountMinor;
    let receiptId: string;
    try {
      receiptId = await config.pay(invoice, {
        payerEntityId: normalizedEntityId,
        amountMinor,
        resource,
      });
      if (typeof receiptId !== 'string' || !RECEIPT_ID_RE.test(receiptId)) {
        throw new Error(`XLN_AGENT_RECEIPT_ID_INVALID:${String(receiptId)}`);
      }
      spentMinor += amountMinor;
    } finally {
      pendingReservedMinor -= amountMinor;
    }
    records.push({
      receiptId,
      payerEntityId: normalizedEntityId,
      recipientEntityId: recipient,
      tokenId: invoice.tokenId,
      amountMinor,
      resource,
      paidAtMs: now(),
    });
    return receiptId;
  };

  const pay = async (invoiceOrParams: string | XlnInvoiceParams, resource = 'direct'): Promise<string> => {
    const url = typeof invoiceOrParams === 'string' ? invoiceOrParams : createInvoiceLink(invoiceOrParams);
    return payInvoice(parseInvoiceLink(url), resource);
  };

  const fetch402 = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const urlStr = typeof input === 'string' ? input : input.toString();
    const method = (init?.method ?? 'GET').toUpperCase();
    const first = await runFetch(urlStr, init);
    if (first.status !== 402) return first;

    const invoiceHeader = first.headers.get('X-XLN-Invoice')?.trim() ?? '';
    let invoiceUrl = invoiceHeader;
    if (invoiceHeader) {
      if (first.body && !first.bodyUsed) await first.body.cancel();
    } else {
      const payload = (await first.json()) as { invoiceUrl?: unknown };
      if (typeof payload.invoiceUrl === 'string') invoiceUrl = payload.invoiceUrl;
    }
    if (!invoiceUrl) throw new Error(`XLN_AGENT_402_INVOICE_MISSING:${urlStr}`);
    if (typeof ReadableStream !== 'undefined' && init?.body instanceof ReadableStream) {
      throw new Error('XLN_AGENT_STREAM_BODY_NOT_REPLAYABLE');
    }

    const parsedUrl = new URL(urlStr);
    const resource = `${method} ${parsedUrl.pathname}${parsedUrl.search}`;
    const receiptId = await payInvoice(parseInvoiceLink(invoiceUrl), resource);
    const retryHeaders = new Headers(init?.headers);
    retryHeaders.set(RECEIPT_HEADER, receiptId);
    return runFetch(urlStr, { ...init, headers: retryHeaders });
  };

  const callTool = async <TInput, TOutput>(
    tool: McpPaywallTool<TInput, TOutput>,
    input: TInput,
  ): Promise<Readonly<{ result: TOutput; receiptId: string }>> => {
    const first = await tool(input);
    if (first.ok) return { result: first.result, receiptId: first.receiptId };
    const receiptId = await payInvoice(parseInvoiceLink(first.invoiceUrl), `mcp:${first.tool}`);
    const paid = await tool(input, receiptId);
    if (!paid.ok) throw new Error(`XLN_AGENT_MCP_RECEIPT_REJECTED:${first.tool}:${receiptId}`);
    return { result: paid.result, receiptId: paid.receiptId };
  };

  return {
    entityId: normalizedEntityId,
    tokenId: config.tokenId,
    fetch: fetch402,
    pay,
    callTool,
    spentMinor: () => spentMinor,
    remainingBudgetMinor: () => sessionBudgetMinor - spentMinor - pendingReservedMinor,
    history: (): readonly AgentReceiptRecord[] => [...records],
  };
};
