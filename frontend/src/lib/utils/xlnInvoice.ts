import { siteOrigin } from '../../../../core/support/site-origin';
import { parseTokenAmountInput, tokenAmountInputErrorMessage } from '../components/Entity/assets/token-amount-input';
import { cutText } from './format';

export type XlnInvoiceIntent = {
  targetEntityId: string;
  targetHandle?: string;
  tokenId: number | null;
  amount: string;
  description: string;
  recipientUserId: string;
  jurisdictionId: string;
  recurringInterval?: string;
  noteLocked: boolean;
};

export type XlnHandleLinkOptions = {
  tokenId?: number | null | undefined;
  amount?: string | undefined;
  description?: string | undefined;
  recipientUserId?: string | undefined;
  jurisdictionId?: string | undefined;
  recurringInterval?: string | undefined;
};

export type ParsedXlnInvoice = XlnInvoiceIntent & {
  source: 'entity-query' | 'wallet-url' | 'app-url';
  raw: string;
  canonicalUri: string;
};

const CANONICAL_WALLET_ORIGIN = 'https://xln.finance';
const MAX_INVOICE_AMOUNT_LENGTH = 64;
const HANDLE_BODY_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/;
const RECURRING_INTERVAL_RE = /^[1-9]\d*[hdwm]$/;
const RESERVED_HANDLE_NAMES = new Set([
  'app', 'home', 'pay', 'swap', 'lend', 'assets', 'settings', 'receive', 'move', 'invoice',
]);

/** Normalize `homakov` or `@homakov` to canonical lowercase handle, rejecting whitespace, route names and `0x` ids. */
export function normalizeXlnHandle(input: string): string | null {
  if (typeof input !== 'string' || !input || /\s/.test(input)) return null;
  const stripped = input.startsWith('@') ? input.slice(1) : input;
  const lower = stripped.toLowerCase();
  if (!lower || lower.startsWith('0x') || RESERVED_HANDLE_NAMES.has(lower)) return null;
  return HANDLE_BODY_RE.test(lower) ? lower : null;
}

/** A link is ours when it points at xln.finance, at this machine, or at the site of this wallet. */
const isAllowedWalletOrigin = (url: URL): boolean => {
  if (url.origin === CANONICAL_WALLET_ORIGIN) return true;
  if (typeof window !== 'undefined' && isHttpUrl(url.href) && url.origin === siteOrigin()) return true;
  const isLoopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  return isLoopback && (url.protocol === 'http:' || url.protocol === 'https:');
};

const sanitizeText = (value: string | null | undefined, maxLen: number): string =>
  cutText(String(value || '').trim().replace(/[ \n\r\t]+/g, ' '), maxLen);

const isEntityId = (value: string): boolean => /^0x[0-9a-fA-F]{64}$/.test(value);

const isHttpUrl = (value: string): boolean => value.startsWith('http://') || value.startsWith('https://');
const isXlnUrl = (value: string): boolean => value.startsWith('xln://');

const decodePathSegment = (segment: string): string => {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new Error('Wallet link contains an invalid payment payload');
  }
};

const extractPayHashPayload = (rawHash: string): string => {
  const hash = rawHash.startsWith('#') ? rawHash.slice(1) : rawHash;
  if (!hash || !hash.toLowerCase().startsWith('pay/')) {
    throw new Error('Wallet link does not contain payment details');
  }
  const encoded = hash.slice(4).trim();
  if (!encoded) throw new Error('Wallet link does not contain payment details');
  return decodePathSegment(encoded);
};

/** Only an empty request can use the receipt matcher's "any amount" value. */
export function readInvoiceAmount(input: string, decimals: number | undefined):
  { amount: bigint; error: null } | { amount: null; error: string } {
  const text = input.trim();
  if (!text) return { amount: 0n, error: null };
  if (text.length > MAX_INVOICE_AMOUNT_LENGTH) return { amount: null, error: 'Invoice amount is too long' };
  if (decimals === undefined) return { amount: null, error: 'Token precision is unavailable' };
  try {
    return { amount: parseTokenAmountInput(text, decimals), error: null };
  } catch (error) {
    return { amount: null, error: tokenAmountInputErrorMessage(error) };
  }
}

const buildInvoiceQueryParams = (intent: Partial<XlnInvoiceIntent> | XlnHandleLinkOptions): URLSearchParams => {
  const params = new URLSearchParams();
  if (intent.tokenId && Number.isFinite(intent.tokenId) && intent.tokenId > 0) {
    params.set('token', String(Math.floor(intent.tokenId)));
  }
  const amount = intent.amount?.trim();
  if (amount && amount.length > MAX_INVOICE_AMOUNT_LENGTH) throw new Error('Invoice amount is too long');
  if (amount) params.set('amount', amount);
  for (const [key, value, limit] of [
    ['desc', intent.description, 200],
    ['u', intent.recipientUserId, 96],
    ['jId', intent.jurisdictionId, 64],
  ] as const) {
    const clean = sanitizeText(value, limit);
    if (clean) params.set(key, clean);
  }
  const recurringInterval = sanitizeText(intent.recurringInterval, 16);
  if (recurringInterval) {
    if (!RECURRING_INTERVAL_RE.test(recurringInterval)) throw new Error('Invoice contains an invalid recurring interval');
    params.set('every', recurringInterval);
  }
  return params;
};

const parseInvoiceParams = (
  params: URLSearchParams,
  source: ParsedXlnInvoice['source'],
  raw: string,
  handleTarget?: string,
): ParsedXlnInvoice => {
  for (const key of ['target', 'token', 'amount', 'desc', 'u', 'jId', 'every']) {
    if (params.getAll(key).length > 1) throw new Error('Invoice contains duplicate payment fields');
  }
  // Untrusted invoices must not silently change an asset, amount or custody
  // recipient through rounding/truncation before the user authorizes payment.
  for (const [key, limit] of [['amount', MAX_INVOICE_AMOUNT_LENGTH], ['u', 96], ['jId', 64], ['every', 16]] as const) {
    if ((params.get(key)?.length ?? 0) > limit) throw new Error('Invoice payment field is too long');
  }

  let targetEntityId = '';
  let targetHandle = handleTarget;
  if (targetHandle) {
    if (params.has('target')) throw new Error('Invoice contains duplicate payment fields');
  } else {
    const rawTarget = sanitizeText(params.get('target'), 120);
    if (rawTarget.startsWith('@')) {
      const parsedHandle = normalizeXlnHandle(rawTarget);
      if (!parsedHandle) throw new Error('Invoice is missing a valid recipient handle');
      targetHandle = parsedHandle;
    } else {
      targetEntityId = rawTarget.toLowerCase();
      if (!isEntityId(targetEntityId)) {
        throw new Error('Invoice is missing a valid recipient entity id');
      }
    }
  }

  const tokenRaw = params.get('token') ?? '';
  const parsedToken = tokenRaw ? Number(tokenRaw) : null;
  if (params.has('token') && (!/^[1-9]\d*$/.test(tokenRaw) || !Number.isSafeInteger(parsedToken)))
    throw new Error('Invoice contains an invalid token id');
  const tokenId = parsedToken;
  const amount = sanitizeText(params.get('amount'), 64);
  const description = sanitizeText(params.get('desc'), 200);
  const recipientUserId = params.get('u') ?? '';
  if (params.has('u') && !/^[A-Za-z0-9_-]{1,96}$/.test(recipientUserId))
    throw new Error('Invoice contains an invalid custody recipient');
  if (params.has('u') && /(^|[ |])uid:/.test(description))
    throw new Error('Invoice description contains custody attribution');
  const jurisdictionId = sanitizeText(params.get('jId'), 64);
  const everyRaw = params.get('every') ?? '';
  if (params.has('every') && !RECURRING_INTERVAL_RE.test(everyRaw))
    throw new Error('Invoice contains an invalid recurring interval');
  const recurringInterval = everyRaw || undefined;
  const noteLocked = Boolean(recipientUserId);
  const canonicalUri = targetHandle
    ? buildXlnHandleLink(targetHandle, { tokenId, amount, description, recipientUserId, jurisdictionId, recurringInterval })
    : buildXlnInvoiceUri({ targetEntityId, tokenId, amount, description, recipientUserId, jurisdictionId, ...(recurringInterval ? { recurringInterval } : {}), noteLocked });

  return {
    source,
    raw,
    canonicalUri,
    targetEntityId,
    ...(targetHandle ? { targetHandle } : {}),
    tokenId,
    amount,
    description,
    recipientUserId,
    jurisdictionId,
    ...(recurringInterval ? { recurringInterval } : {}),
    noteLocked,
  };
};

export function buildXlnInvoiceUri(intent: Partial<XlnInvoiceIntent> & { targetEntityId: string }): string {
  const targetEntityId = sanitizeText(intent.targetEntityId, 120).toLowerCase();
  const params = buildInvoiceQueryParams(intent);
  return params.size > 0 ? `${targetEntityId}?${params.toString()}` : targetEntityId;
}

const formatHandleLink = (prefix: string, handle: string, intent: XlnHandleLinkOptions): string => {
  const normalized = normalizeXlnHandle(handle);
  if (!normalized) throw new Error('Invalid xln handle');
  const params = buildInvoiceQueryParams(intent);
  const base = `${prefix}${normalized}`;
  return params.size > 0 ? `${base}?${params.toString()}` : base;
};

export function buildXlnHandleLink(handle: string, intent: XlnHandleLinkOptions = {}): string {
  return formatHandleLink(`${CANONICAL_WALLET_ORIGIN}/pay/`, handle, intent);
}

export function buildXlnHandleDeepLink(handle: string, intent: XlnHandleLinkOptions = {}): string {
  return formatHandleLink('xln://pay/', handle, intent);
}

/** The payer opens the same wallet the payee uses; a wallet without a web address (an installed app) links to xln.finance. */
export function buildWalletPayHref(
  intent: Partial<XlnInvoiceIntent> & { targetEntityId: string },
  servedAt = typeof window === 'undefined' ? '' : window.location.href,
): string {
  const served = isHttpUrl(servedAt) ? new URL(servedAt) : new URL('/ui/', CANONICAL_WALLET_ORIGIN);
  const url = new URL(served.pathname, served.origin);
  url.hash = `pay/${encodeURIComponent(buildXlnInvoiceUri(intent))}`;
  return url.toString();
}

export function buildXlnInvoiceDeepLink(intent: Partial<XlnInvoiceIntent> & { targetEntityId: string }): string {
  return `xln://pay/${buildXlnInvoiceUri(intent)}`;
}

const parseTargetFromSegment = (
  segment: string,
  params: URLSearchParams,
  source: ParsedXlnInvoice['source'],
  raw: string,
): ParsedXlnInvoice => {
  if (params.has('target')) throw new Error('Invoice contains duplicate payment fields');
  if (isEntityId(segment.toLowerCase())) {
    params.set('target', segment.toLowerCase());
    return parseInvoiceParams(params, source, raw);
  }
  if (!segment.toLowerCase().startsWith('0x')) {
    const normalizedHandle = normalizeXlnHandle(segment);
    if (normalizedHandle) return parseInvoiceParams(params, source, raw, normalizedHandle);
    if (segment.startsWith('@')) throw new Error('Invoice is missing a valid recipient handle');
  }
  params.set('target', segment);
  return parseInvoiceParams(params, source, raw);
};

/** Only the first "?" starts the query. A later one belongs to a value, for example to a note. */
const splitQuery = (value: string): [head: string, query: string] => {
  const start = value.indexOf('?');
  return start < 0 ? [value, ''] : [value.slice(0, start), value.slice(start + 1)];
};

export function parseXlnInvoice(rawValue: string): ParsedXlnInvoice {
  const raw = String(rawValue || '').trim();
  if (!raw) throw new Error('Invoice is empty');

  if (raw.startsWith('0x')) {
    const [entityIdPart, queryPart] = splitQuery(raw);
    const entityId = entityIdPart.trim();
    if (isEntityId(entityId)) {
      return parseInvoiceParams(new URLSearchParams(`target=${entityId}${queryPart ? `&${queryPart}` : ''}`), 'entity-query', raw);
    }
  }

  if (raw.startsWith('@') || (!raw.includes('://') && raw.includes('?'))) {
    const [handlePart, queryPart] = splitQuery(raw);
    const normalizedHandle = handlePart.includes('#') ? null : normalizeXlnHandle(handlePart);
    if (normalizedHandle) return parseInvoiceParams(new URLSearchParams(queryPart), 'entity-query', raw, normalizedHandle);
  }

  if (isHttpUrl(raw)) {
    const url = new URL(raw);
    if (!isAllowedWalletOrigin(url)) throw new Error('Unsupported invoice format');
    if (url.hash) {
      return { ...parseXlnInvoice(extractPayHashPayload(url.hash)), source: 'wallet-url', raw };
    }
    const pathMatch = /^\/(?:(?:ui|app)\/)?pay\/([^/]+)\/?$/.exec(url.pathname);
    if (pathMatch?.[1]) {
      return parseTargetFromSegment(decodePathSegment(pathMatch[1]), new URLSearchParams(url.search), 'wallet-url', raw);
    }
    throw new Error('Wallet link does not contain payment details');
  }

  if (isXlnUrl(raw)) {
    const afterScheme = raw.slice('xln://'.length);
    if (afterScheme.startsWith('@')) {
      const [hostPart, queryPart] = splitQuery(afterScheme);
      if (hostPart.includes('#') || queryPart.includes('#')) throw new Error('Unsupported invoice format');
      const cleanHost = hostPart.endsWith('/') ? hostPart.slice(0, -1) : hostPart;
      if (cleanHost.includes('/')) throw new Error('Unsupported invoice format');
      const normalizedHandle = normalizeXlnHandle(cleanHost);
      if (!normalizedHandle) throw new Error('Invoice is missing a valid recipient handle');
      return parseInvoiceParams(new URLSearchParams(queryPart), 'app-url', raw, normalizedHandle);
    }
    const url = new URL(raw);
    const host = url.hostname.toLowerCase();
    const pathname = url.pathname.replace(/^\/+/, '').trim();
    const params = new URLSearchParams(url.search);
    if (host !== 'pay' && host !== 'invoice') {
      const normalizedHost = !pathname && !url.hash ? normalizeXlnHandle(host) : null;
      if (!normalizedHost) throw new Error('Unsupported invoice format');
      return parseInvoiceParams(params, 'app-url', raw, normalizedHost);
    }
    // Reject ambiguous dual-recipient links (`xln://pay/<A>?target=<B>`) loudly so
    // an integrator and wallet can never disagree on the beneficiary.
    if (pathname) return parseTargetFromSegment(decodePathSegment(pathname), params, 'app-url', raw);
    return parseInvoiceParams(params, 'app-url', raw);
  }

  throw new Error('Unsupported invoice format');
}
