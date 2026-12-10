import { createInvoiceLink, parseInvoiceLink } from './index';

export type Http402GateConfig = Readonly<{
  recipientEntityId: string;
  /** Canonical positive integer Depository tokenId (e.g. `1` for USDC). */
  tokenId: number;
  pricePerCall: string;
  jurisdictionId?: string;
  baseUrl?: string;
  realm?: string;
  /**
   * Caller-supplied receipt verifier bound to a real XLN Runtime Adapter / Hub
   * activity feed. Never accept an unverified receipt header in production.
   */
  verifyReceipt: (receiptId: string, request: Request) => Promise<boolean> | boolean;
}>;

export type Http402Challenge = Readonly<{
  status: 402;
  invoiceUrl: string;
  desktopUrl: string;
  headers: Readonly<Record<string, string>>;
  body: Readonly<{
    error: 'PAYMENT_REQUIRED';
    protocol: 'xln-http-402-v1';
    recipientEntityId: string;
    tokenId: number;
    amount: string;
    invoiceUrl: string;
    desktopUrl: string;
  }>;
}>;

const RECEIPT_HEADER = 'x-xln-receipt';
const RECEIPT_ID_RE = /^[a-zA-Z0-9:._-]{8,160}$/;

/** Keep only Fetch-safe printable ASCII (excluding quotes/backslashes) to prevent header injection and TypeErrors. */
const sanitizeHeaderParam = (raw: unknown): string => {
  if (typeof raw !== 'string') return 'xln-api';
  return raw.replace(/[^\x20-\x21\x23-\x5b\x5d-\x7e]+/g, '').trim().slice(0, 64) || 'xln-api';
};

const safePathname = (rawUrl: string): string => {
  try {
    return new URL(rawUrl).pathname;
  } catch {
    const clean = rawUrl.split(/[?#]/, 1)[0] ?? '/';
    return clean.startsWith('/') ? clean : `/${clean}`;
  }
};

/** Build a deterministic HTTP 402 Payment Required challenge for AI agents and API clients. */
export const buildHttp402Challenge = (
  config: Omit<Http402GateConfig, 'verifyReceipt'>,
  description?: string,
): Http402Challenge => {
  const invoiceUrl = createInvoiceLink({
    recipientEntityId: config.recipientEntityId,
    tokenId: config.tokenId,
    amount: config.pricePerCall,
    ...(config.jurisdictionId ? { jurisdictionId: config.jurisdictionId } : {}),
    ...(description ? { description } : {}),
    ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
  });
  const parsed = parseInvoiceLink(invoiceUrl);
  const rawPayload = decodeURIComponent(new URL(invoiceUrl).hash.slice('#pay/'.length));
  const desktopUrl = `xln://pay/${rawPayload}`;
  const realm = sanitizeHeaderParam(config.realm ?? 'xln-api');
  return {
    status: 402,
    invoiceUrl,
    desktopUrl,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'WWW-Authenticate': `XLN realm="${realm}", token="${parsed.tokenId}", amount="${parsed.amount}", invoice="${invoiceUrl}"`,
      'X-XLN-Invoice': invoiceUrl,
      'X-XLN-Desktop-Pay': desktopUrl,
    },
    body: {
      error: 'PAYMENT_REQUIRED',
      protocol: 'xln-http-402-v1',
      recipientEntityId: parsed.recipientEntityId,
      tokenId: parsed.tokenId,
      amount: parsed.amount,
      invoiceUrl,
      desktopUrl,
    },
  };
};

/**
 * Wrap any standard Fetch handler (Bun.serve, Hono, Cloudflare Workers, MCP HTTP)
 * with zero-gas XLN HTTP 402 micropayments.
 */
export const withXlnHttp402 = (
  config: Http402GateConfig,
  handler: (request: Request) => Promise<Response> | Response,
) => {
  return async (request: Request): Promise<Response> => {
    const receipt = request.headers.get(RECEIPT_HEADER)?.trim() ?? '';
    if (receipt && RECEIPT_ID_RE.test(receipt)) {
      const ok = await config.verifyReceipt(receipt, request);
      if (ok === true) return handler(request);
    }
    const pathname = safePathname(request.url);
    const challenge = buildHttp402Challenge(config, `${request.method} ${pathname}`.slice(0, 140));
    return new Response(JSON.stringify(challenge.body), {
      status: 402,
      headers: challenge.headers,
    });
  };
};
