export type XlnClientConfig = Readonly<{
  /** Public or local XLN stack HTTP origin, e.g. `https://xln.finance` or `http://127.0.0.1:8080`. */
  apiBaseUrl: string;
  /** Optional authenticated Runtime Adapter WebSocket URL (`wss://.../ws`). */
  runtimeWsUrl?: string;
  /** Optional scoped Runtime Adapter capability token (`xlnra1....`). */
  authToken?: string;
}>;

export type XlnInvoiceParams = Readonly<{
  recipientEntityId: string;
  tokenSymbol: string;
  amount: string;
  memo?: string;
  hubEntityId?: string;
  baseUrl?: string;
}>;

export type XlnParsedInvoice = Readonly<{
  recipientEntityId: string;
  tokenSymbol: string;
  amount: string;
  memo?: string;
  hubEntityId?: string;
}>;

const ENTITY_ID_RE = /^0x[0-9a-f]{64}$/i;
const DECIMAL_AMOUNT_RE = /^(?:0|[1-9]\d*)(?:\.\d{1,18})?$/;
const TOKEN_SYMBOL_RE = /^[A-Z0-9]{2,12}$/;

const normalizeOrigin = (raw: string): string => {
  const parsed = new URL(raw);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`XLN_SDK_ORIGIN_PROTOCOL_INVALID:${parsed.protocol}`);
  }
  return parsed.origin;
};

/** Build a canonical XLN payment invoice link (`#pay/...`) usable in Web `/ui/`, Desktop `xln://`, QR codes, and bots. */
export const createInvoiceLink = (params: XlnInvoiceParams): string => {
  const recipient = params.recipientEntityId.trim().toLowerCase();
  if (!ENTITY_ID_RE.test(recipient)) {
    throw new Error(`XLN_SDK_RECIPIENT_ENTITY_INVALID:${params.recipientEntityId}`);
  }
  const symbol = params.tokenSymbol.trim().toUpperCase();
  if (!TOKEN_SYMBOL_RE.test(symbol)) {
    throw new Error(`XLN_SDK_TOKEN_SYMBOL_INVALID:${params.tokenSymbol}`);
  }
  const amount = params.amount.trim();
  if (!DECIMAL_AMOUNT_RE.test(amount) || Number(amount) <= 0) {
    throw new Error(`XLN_SDK_AMOUNT_INVALID:${params.amount}`);
  }
  const query = new URLSearchParams({ token: symbol, amount });
  if (params.hubEntityId) {
    const hub = params.hubEntityId.trim().toLowerCase();
    if (!ENTITY_ID_RE.test(hub)) {
      throw new Error(`XLN_SDK_HUB_ENTITY_INVALID:${params.hubEntityId}`);
    }
    query.set('hub', hub);
  }
  if (params.memo && params.memo.trim().length > 0) {
    query.set('memo', params.memo.trim().slice(0, 140));
  }
  const origin = normalizeOrigin(params.baseUrl ?? 'https://xln.finance');
  return `${origin}/ui/#pay/${recipient}?${query.toString()}`;
};

/** Strictly parse and validate a canonical XLN payment invoice link (`#pay/<entityId>?token=...&amount=...`). */
export const parseInvoiceLink = (invoiceUrl: string): XlnParsedInvoice => {
  const parsed = new URL(invoiceUrl);
  const fragment = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : parsed.hash;
  if (!fragment.toLowerCase().startsWith('pay/')) {
    throw new Error('XLN_SDK_INVOICE_FRAGMENT_INVALID');
  }
  const [pathPart, queryPart = ''] = fragment.slice(4).split('?');
  const recipient = (pathPart ?? '').trim().toLowerCase();
  if (!ENTITY_ID_RE.test(recipient)) {
    throw new Error(`XLN_SDK_RECIPIENT_ENTITY_INVALID:${recipient}`);
  }
  const query = new URLSearchParams(queryPart);
  const symbol = (query.get('token') ?? '').trim().toUpperCase();
  const amount = (query.get('amount') ?? '').trim();
  if (!TOKEN_SYMBOL_RE.test(symbol)) throw new Error(`XLN_SDK_TOKEN_SYMBOL_INVALID:${symbol}`);
  if (!DECIMAL_AMOUNT_RE.test(amount) || Number(amount) <= 0) {
    throw new Error(`XLN_SDK_AMOUNT_INVALID:${amount}`);
  }
  const hub = query.get('hub')?.trim().toLowerCase();
  if (hub && !ENTITY_ID_RE.test(hub)) throw new Error(`XLN_SDK_HUB_ENTITY_INVALID:${hub}`);
  const memo = query.get('memo')?.trim();
  return {
    recipientEntityId: recipient,
    tokenSymbol: symbol,
    amount,
    ...(hub ? { hubEntityId: hub } : {}),
    ...(memo ? { memo } : {}),
  };
};

const fetchJson = async <T>(url: string): Promise<T> => {
  const response = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!response.ok) {
    throw new Error(`XLN_SDK_HTTP_${response.status}:${url}`);
  }
  return (await response.json()) as T;
};

/** Create a canonical, zero-dependency XLN client for OTC desks, bots, merchants, and AI agents. */
export const createXlnClient = (config: XlnClientConfig) => {
  const baseUrl = normalizeOrigin(config.apiBaseUrl);
  return {
    baseUrl,
    health: () => fetchJson<Record<string, unknown>>(`${baseUrl}/api/health`),
    watchtowerHealth: () => fetchJson<Record<string, unknown>>(`${baseUrl}/api/tower/healthz`),
    hubs: () => fetchJson<Record<string, unknown>>(`${baseUrl}/api/hubs`),
    jurisdictions: () => fetchJson<Record<string, unknown>>(`${baseUrl}/api/jurisdictions`),
    createInvoiceLink: (params: Omit<XlnInvoiceParams, 'baseUrl'>) =>
      createInvoiceLink({ ...params, baseUrl }),
    parseInvoiceLink,
    /** Build a canonical Desktop deep-link (`xln://pay/...`) for native macOS/Windows/Linux wallets. */
    createDesktopPayLink: (params: Omit<XlnInvoiceParams, 'baseUrl'>): string => {
      const webLink = createInvoiceLink({ ...params, baseUrl });
      const fragment = new URL(webLink).hash.slice(1);
      return `xln://${fragment}`;
    },
  };
};

export {
  buildHttp402Challenge,
  withXlnHttp402,
  type Http402Challenge,
  type Http402GateConfig,
} from './http402';

export {
  PRICE_TICK_SCALE,
  computeTwoSidedQuote,
  type MmQuotePolicy,
  type MmTwoSidedQuote,
} from './mm-bot';
