import { createInvoiceLink, parseInvoiceLink } from './index';

export type Http402GateConfig = Readonly<{
  recipientEntityId: string;
  tokenSymbol: string;
  pricePerCall: string;
  hubEntityId?: string;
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
    tokenSymbol: string;
    amount: string;
    invoiceUrl: string;
    desktopUrl: string;
  }>;
}>;

const RECEIPT_HEADER = 'x-xln-receipt';
const RECEIPT_ID_RE = /^[a-zA-Z0-9:._-]{8,160}$/;

/** Build a deterministic HTTP 402 Payment Required challenge for AI agents and API clients. */
export const buildHttp402Challenge = (
  config: Omit<Http402GateConfig, 'verifyReceipt'>,
  memo?: string,
): Http402Challenge => {
  const invoiceUrl = createInvoiceLink({
    recipientEntityId: config.recipientEntityId,
    tokenSymbol: config.tokenSymbol,
    amount: config.pricePerCall,
    ...(config.hubEntityId ? { hubEntityId: config.hubEntityId } : {}),
    ...(memo ? { memo } : {}),
    ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
  });
  const parsed = parseInvoiceLink(invoiceUrl);
  const fragment = new URL(invoiceUrl).hash.slice(1);
  const desktopUrl = `xln://${fragment}`;
  const realm = (config.realm ?? 'xln-api').replace(/"/g, '');
  return {
    status: 402,
    invoiceUrl,
    desktopUrl,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'WWW-Authenticate': `XLN realm="${realm}", token="${parsed.tokenSymbol}", amount="${parsed.amount}", invoice="${invoiceUrl}"`,
      'X-XLN-Invoice': invoiceUrl,
      'X-XLN-Desktop-Pay': desktopUrl,
    },
    body: {
      error: 'PAYMENT_REQUIRED',
      protocol: 'xln-http-402-v1',
      recipientEntityId: parsed.recipientEntityId,
      tokenSymbol: parsed.tokenSymbol,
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
      if (ok) return handler(request);
    }
    const url = new URL(request.url);
    const challenge = buildHttp402Challenge(config, `${request.method} ${url.pathname}`.slice(0, 140));
    return new Response(JSON.stringify(challenge.body), {
      status: 402,
      headers: challenge.headers,
    });
  };
};
