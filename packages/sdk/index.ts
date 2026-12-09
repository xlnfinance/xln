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
  /** Canonical positive integer Depository tokenId (e.g. `1` for USDC). */
  tokenId: number;
  amount: string;
  /** Optional invoice note/description (canonical `desc` parameter, max 200 chars). */
  description?: string;
  /** Optional jurisdiction identifier (`jId`). */
  jurisdictionId?: string;
  /** Optional custody attribution recipient (`u`). */
  recipientUserId?: string;
  baseUrl?: string;
}>;

export type XlnParsedInvoice = Readonly<{
  recipientEntityId: string;
  tokenId: number;
  amount: string;
  description?: string;
  jurisdictionId?: string;
  recipientUserId?: string;
}>;

const ENTITY_ID_RE = /^0x[0-9a-f]{64}$/i;
const DECIMAL_AMOUNT_RE = /^(?:0|[1-9]\d*)(?:\.\d{1,18})?$/;
const TOKEN_ID_RE = /^[1-9]\d*$/;
const USER_ID_RE = /^[A-Za-z0-9_-]{1,96}$/;

const CANONICAL_WALLET_ORIGIN = 'https://xln.finance';

const normalizeOrigin = (raw: string): string => {
  const parsed = new URL(raw);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`XLN_SDK_ORIGIN_PROTOCOL_INVALID:${parsed.protocol}`);
  }
  return parsed.origin;
};

const resolveWalletOrigin = (raw?: string): string => {
  if (!raw) return CANONICAL_WALLET_ORIGIN;
  const parsed = new URL(normalizeOrigin(raw));
  if (parsed.origin === CANONICAL_WALLET_ORIGIN) return parsed.origin;
  if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') return parsed.origin;
  return CANONICAL_WALLET_ORIGIN;
};

const sanitizeText = (value: string, maxLen: number): string =>
  value.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);

const buildCanonicalInvoiceUri = (params: XlnInvoiceParams): string => {
  const recipient = params.recipientEntityId.trim().toLowerCase();
  if (!ENTITY_ID_RE.test(recipient)) {
    throw new Error(`XLN_SDK_RECIPIENT_ENTITY_INVALID:${params.recipientEntityId}`);
  }
  if (!Number.isSafeInteger(params.tokenId) || params.tokenId <= 0) {
    throw new Error(`XLN_SDK_TOKEN_ID_INVALID:${String(params.tokenId)}`);
  }
  const amount = params.amount.trim();
  if (!DECIMAL_AMOUNT_RE.test(amount) || Number(amount) <= 0 || amount.length > 64) {
    throw new Error(`XLN_SDK_AMOUNT_INVALID:${params.amount}`);
  }
  const query = new URLSearchParams({ token: String(params.tokenId), amount });
  if (params.description && params.description.trim().length > 0) {
    query.set('desc', sanitizeText(params.description, 200));
  }
  if (params.recipientUserId && params.recipientUserId.trim().length > 0) {
    const uid = params.recipientUserId.trim();
    if (!USER_ID_RE.test(uid)) throw new Error(`XLN_SDK_RECIPIENT_USER_INVALID:${uid}`);
    if (/(^|[ |])uid:/.test(query.get('desc') ?? '')) {
      throw new Error('XLN_SDK_DESCRIPTION_CONTAINS_UID');
    }
    query.set('u', uid);
  }
  if (params.jurisdictionId && params.jurisdictionId.trim().length > 0) {
    const jId = params.jurisdictionId.trim();
    if (jId.length > 64 || /[\r\n\t]/.test(jId)) {
      throw new Error(`XLN_SDK_JURISDICTION_ID_INVALID:${jId}`);
    }
    query.set('jId', jId);
  }
  return `${recipient}?${query.toString()}`;
};

/**
 * Build a canonical XLN payment invoice link (`#pay/<encodedUri>`) 100% compatible
 * with both Web `/ui/` & `/app` (`xlnInvoice.ts`), Desktop `xln://`, QR codes, and bots.
 */
export const createInvoiceLink = (params: XlnInvoiceParams): string => {
  const canonicalUri = buildCanonicalInvoiceUri(params);
  const origin = resolveWalletOrigin(params.baseUrl);
  return `${origin}/ui/#pay/${encodeURIComponent(canonicalUri)}`;
};

/**
 * Strictly parse and validate a canonical XLN payment invoice link — accepts both
 * web `#pay/<uri>` links and native desktop `xln://pay/<entityId>?token=...&amount=...` links.
 */
export const parseInvoiceLink = (invoiceUrl: string): XlnParsedInvoice => {
  const raw = invoiceUrl.trim();
  let pathPart = '';
  let queryPart = '';

  if (raw.toLowerCase().startsWith('xln://')) {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    if (host !== 'pay' && host !== 'invoice') {
      throw new Error('XLN_SDK_INVOICE_SCHEME_INVALID');
    }
    pathPart = parsed.pathname.replace(/^\/+/, '').trim();
    queryPart = parsed.search.startsWith('?') ? parsed.search.slice(1) : parsed.search;
  } else {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`XLN_SDK_ORIGIN_PROTOCOL_INVALID:${parsed.protocol}`);
    }
    const fragment = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : parsed.hash;
    if (!fragment.toLowerCase().startsWith('pay/')) {
      throw new Error('XLN_SDK_INVOICE_FRAGMENT_INVALID');
    }
    let payload: string;
    try {
      payload = decodeURIComponent(fragment.slice(4));
    } catch {
      throw new Error('XLN_SDK_INVOICE_ENCODING_INVALID');
    }
    const splitIdx = payload.indexOf('?');
    pathPart = (splitIdx === -1 ? payload : payload.slice(0, splitIdx)).trim();
    queryPart = splitIdx === -1 ? '' : payload.slice(splitIdx + 1);
  }

  const query = new URLSearchParams(queryPart);
  for (const key of ['target', 'token', 'amount', 'desc', 'u', 'jId']) {
    if (query.getAll(key).length > 1) {
      throw new Error(`XLN_SDK_INVOICE_DUPLICATE_FIELD:${key}`);
    }
  }
  // Reject dual-recipient links (`xln://pay/<A>?target=<B>`) identically to xlnInvoice.ts.
  if (pathPart && query.has('target')) {
    throw new Error('XLN_SDK_INVOICE_DUPLICATE_FIELD:target');
  }
  const recipient = (pathPart || query.get('target') || '').trim().toLowerCase();
  if (!ENTITY_ID_RE.test(recipient)) {
    throw new Error(`XLN_SDK_RECIPIENT_ENTITY_INVALID:${recipient}`);
  }
  const tokenRaw = (query.get('token') ?? '').trim();
  const tokenId = Number(tokenRaw);
  if (!TOKEN_ID_RE.test(tokenRaw) || !Number.isSafeInteger(tokenId)) {
    throw new Error(`XLN_SDK_TOKEN_ID_INVALID:${tokenRaw}`);
  }
  const amount = (query.get('amount') ?? '').trim();
  if (!DECIMAL_AMOUNT_RE.test(amount) || Number(amount) <= 0 || amount.length > 64) {
    throw new Error(`XLN_SDK_AMOUNT_INVALID:${amount}`);
  }
  const description = query.get('desc')?.trim();
  const jurisdictionId = query.get('jId')?.trim();
  if (jurisdictionId && (jurisdictionId.length > 64 || /[\r\n\t]/.test(jurisdictionId))) {
    throw new Error(`XLN_SDK_JURISDICTION_ID_INVALID:${jurisdictionId}`);
  }
  const recipientUserId = query.get('u')?.trim();
  if (recipientUserId && !USER_ID_RE.test(recipientUserId)) {
    throw new Error(`XLN_SDK_RECIPIENT_USER_INVALID:${recipientUserId}`);
  }
  if (recipientUserId && description && /(^|[\s|])uid:/.test(description)) {
    throw new Error('XLN_SDK_DESCRIPTION_CONTAINS_UID');
  }
  return {
    recipientEntityId: recipient,
    tokenId,
    amount,
    ...(description ? { description } : {}),
    ...(jurisdictionId ? { jurisdictionId } : {}),
    ...(recipientUserId ? { recipientUserId } : {}),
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
    createDesktopPayLink: (params: Omit<XlnInvoiceParams, 'baseUrl'>): string =>
      `xln://pay/${buildCanonicalInvoiceUri(params)}`,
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

export {
  buildOtcAcceptMessage,
  buildOtcReconciliationReceipt,
  createOtcFirmQuote,
  createOtcQuoteRequest,
  formatOtcReconciliationCsv,
  signOtcAccept,
  verifyOtcAccept,
  type OtcFirmQuote,
  type OtcFirmQuoteInput,
  type OtcLegStatus,
  type OtcMessageSigner,
  type OtcMessageVerifier,
  type OtcQuoteRequest,
  type OtcQuoteRequestInput,
  type OtcReconciliationInput,
  type OtcReconciliationReceipt,
  type OtcSignedAccept,
} from './otc';

export {
  connectAgent,
  createMcpPaywallTool,
  createReceiptRegistry,
  formatDecimalMicro,
  parseDecimalMicro,
  type AgentClientConfig,
  type AgentPaymentExecutor,
  type AgentReceiptRecord,
  type McpPaywallTool,
  type McpToolChallenge,
  type McpToolOutcome,
} from './agent';

export {
  simulateAgentEconomy,
  type AgentEconomySimulationConfig,
  type AgentEconomySimulationReport,
  type SimAccountState,
  type SimFrameEvent,
  type SimJurisdiction,
  type SimRole,
} from './simulate';
