import { createInvoiceLink, parseInvoiceLink, type XlnInvoiceParams, type XlnParsedInvoice } from './index';
import { buildHttp402Challenge, withXlnHttp402, type Http402GateConfig } from './http402';

const RECEIPT_HEADER = 'x-xln-receipt';
const AMOUNT_SCALE = 1_000_000n; // 6-decimal stablecoin minor units (micro-USD)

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

/** Parse a positive decimal amount string into exact 6-decimal minor units without floats. */
export const parseDecimalMicro = (raw: string, code = 'XLN_AGENT_AMOUNT_INVALID'): bigint => {
  const trimmed = raw.trim();
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,6})?$/.test(trimmed)) {
    throw new Error(`${code}:${raw}`);
  }
  const [wholePart, fracPart = ''] = trimmed.split('.');
  const minor = BigInt(wholePart ?? '0') * AMOUNT_SCALE + BigInt(fracPart.padEnd(6, '0'));
  if (minor <= 0n) throw new Error(`${code}:${raw}`);
  return minor;
};

/** Format 6-decimal minor units as a canonical trimmed decimal string. */
export const formatDecimalMicro = (minor: bigint): string => {
  const negative = minor < 0n;
  const abs = negative ? -minor : minor;
  const whole = abs / AMOUNT_SCALE;
  const frac = (abs % AMOUNT_SCALE).toString().padStart(6, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole.toString()}${frac ? `.${frac}` : ''}`;
};

/**
 * Single-use, replay-protected receipt registry for HTTP 402 & MCP merchants.
 * Binds each receipt to `(recipientEntityId, tokenId, amountMinor, resource)`.
 */
export const createReceiptRegistry = () => {
  const issued = new Map<string, AgentReceiptRecord>();
  const consumed = new Set<string>();

  const issue = (record: AgentReceiptRecord): string => {
    if (issued.has(record.receiptId)) {
      throw new Error(`XLN_RECEIPT_DUPLICATE:${record.receiptId}`);
    }
    issued.set(record.receiptId, record);
    return record.receiptId;
  };

  const verifyAndConsume = (
    receiptId: string,
    expected: Readonly<{ recipientEntityId: string; tokenId: number; minAmountMinor: bigint; resource?: string }>,
  ): boolean => {
    if (consumed.has(receiptId)) return false;
    const record = issued.get(receiptId);
    if (!record) return false;
    if (record.recipientEntityId.toLowerCase() !== expected.recipientEntityId.toLowerCase()) return false;
    if (record.tokenId !== expected.tokenId) return false;
    if (record.amountMinor < expected.minAmountMinor) return false;
    if (expected.resource && record.resource !== expected.resource) return false;
    consumed.add(receiptId);
    return true;
  };

  const createHttp402Gate = (
    config: Omit<Http402GateConfig, 'verifyReceipt'>,
    handler: (request: Request) => Promise<Response> | Response,
  ) => {
    const minAmountMinor = parseDecimalMicro(config.pricePerCall, 'XLN_GATE_PRICE_INVALID');
    return withXlnHttp402(
      {
        ...config,
        verifyReceipt: (receiptId, request) =>
          verifyAndConsume(receiptId, {
            recipientEntityId: config.recipientEntityId,
            tokenId: config.tokenId,
            minAmountMinor,
            resource: `${request.method} ${new URL(request.url).pathname}`,
          }),
      },
      handler,
    );
  };

  return {
    issue,
    verifyAndConsume,
    createHttp402Gate,
    size: () => issued.size,
    consumedCount: () => consumed.size,
  };
};

/** Wrap any MCP tool handler with zero-gas XLN payment verification in one line. */
export const createMcpPaywallTool = <TInput, TOutput>(
  config: Readonly<{
    tool: string;
    recipientEntityId: string;
    tokenId: number;
    pricePerCall: string;
    verifyReceipt: (receiptId: string, tool: string, minAmountMinor: bigint) => Promise<boolean> | boolean;
    baseUrl?: string;
  }>,
  execute: (input: TInput) => Promise<TOutput> | TOutput,
): McpPaywallTool<TInput, TOutput> => {
  const minAmountMinor = parseDecimalMicro(config.pricePerCall, 'XLN_MCP_PRICE_INVALID');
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
  const maxPerCallMinor = parseDecimalMicro(config.maxPerCall, 'XLN_AGENT_MAX_PER_CALL_INVALID');
  const sessionBudgetMinor = parseDecimalMicro(config.sessionBudget, 'XLN_AGENT_SESSION_BUDGET_INVALID');
  const allowedRecipients = config.allowedRecipients
    ? new Set(config.allowedRecipients.map(id => id.trim().toLowerCase()))
    : null;
  const runFetch = config.fetchImpl ?? fetch;
  const now = config.nowMs ?? (() => Date.now());

  let spentMinor = 0n;
  let reservedMinor = 0n;
  const records: AgentReceiptRecord[] = [];

  const payInvoice = async (invoice: XlnParsedInvoice, resource: string): Promise<string> => {
    if (invoice.tokenId !== config.tokenId) {
      throw new Error(`XLN_AGENT_TOKEN_MISMATCH:${invoice.tokenId}:${config.tokenId}`);
    }
    const recipient = invoice.recipientEntityId.toLowerCase();
    if (allowedRecipients && !allowedRecipients.has(recipient)) {
      throw new Error(`XLN_AGENT_RECIPIENT_NOT_ALLOWED:${recipient}`);
    }
    const amountMinor = parseDecimalMicro(invoice.amount, 'XLN_AGENT_INVOICE_AMOUNT_INVALID');
    if (amountMinor > maxPerCallMinor) {
      throw new Error(`XLN_AGENT_PER_CALL_CAP_EXCEEDED:${invoice.amount}:${config.maxPerCall}`);
    }
    if (spentMinor + reservedMinor + amountMinor > sessionBudgetMinor) {
      throw new Error(
        `XLN_AGENT_SESSION_BUDGET_EXCEEDED:${formatDecimalMicro(spentMinor + reservedMinor + amountMinor)}:${config.sessionBudget}`,
      );
    }
    reservedMinor += amountMinor;
    let receiptId: string;
    try {
      receiptId = await config.pay(invoice, {
        payerEntityId: config.entityId,
        amountMinor,
        resource,
      });
    } finally {
      reservedMinor -= amountMinor;
    }
    spentMinor += amountMinor;
    records.push({
      receiptId,
      payerEntityId: config.entityId,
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
    if (!invoiceUrl) {
      const payload = (await first.json()) as { invoiceUrl?: unknown };
      if (typeof payload.invoiceUrl === 'string') invoiceUrl = payload.invoiceUrl;
    }
    if (!invoiceUrl) throw new Error(`XLN_AGENT_402_INVOICE_MISSING:${urlStr}`);

    const resource = `${method} ${new URL(urlStr).pathname}`;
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
    entityId: config.entityId,
    tokenId: config.tokenId,
    fetch: fetch402,
    pay,
    callTool,
    spentMinor: () => spentMinor,
    remainingBudgetMinor: () => sessionBudgetMinor - spentMinor - reservedMinor,
    history: (): readonly AgentReceiptRecord[] => [...records],
  };
};
