export type XlnInvoiceIntent = {
  targetEntityId: string;
  tokenId: number | null;
  amount: string;
  description: string;
  recipientUserId: string;
  jurisdictionId: string;
  noteLocked: boolean;
};

export type ParsedXlnInvoice = XlnInvoiceIntent & {
  source: 'entity-query' | 'wallet-url' | 'app-url';
  raw: string;
  canonicalUri: string;
};

const CANONICAL_WALLET_ORIGIN = 'https://xln.finance';
const ALLOWED_WALLET_ORIGINS = new Set([CANONICAL_WALLET_ORIGIN]);

const isAllowedWalletOrigin = (url: URL): boolean => {
  if (ALLOWED_WALLET_ORIGINS.has(url.origin)) return true;
  const isLoopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  return isLoopback && (url.protocol === 'http:' || url.protocol === 'https:');
};

const sanitizeText = (value: string | null | undefined, maxLen: number): string => {
  const source = String(value || '').trim();
  let text = '';
  let lastWasSpace = false;
  for (const char of source) {
    const isWhitespace = char === ' ' || char === '\n' || char === '\r' || char === '\t';
    if (isWhitespace) {
      if (!lastWasSpace) text += ' ';
      lastWasSpace = true;
      continue;
    }
    text += char;
    lastWasSpace = false;
  }
  return text ? text.slice(0, maxLen) : '';
};

const isHexChar = (char: string): boolean => {
  const code = char.charCodeAt(0);
  return (
    (code >= 48 && code <= 57)
    || (code >= 65 && code <= 70)
    || (code >= 97 && code <= 102)
  );
};

const isEntityId = (value: string): boolean => {
  if (value.length !== 66 || !value.startsWith('0x')) return false;
  for (let index = 2; index < value.length; index += 1) {
    if (!isHexChar(value[index]!)) return false;
  }
  return true;
};

const isHttpUrl = (value: string): boolean => value.startsWith('http://') || value.startsWith('https://');
const isXlnUrl = (value: string): boolean => value.startsWith('xln://');

const extractPayHashPayload = (rawHash: string): string => {
  const hash = rawHash.startsWith('#') ? rawHash.slice(1) : rawHash;
  if (!hash) throw new Error('Wallet link does not contain payment details');
  if (!hash.toLowerCase().startsWith('pay/')) {
    throw new Error('Wallet link does not contain payment details');
  }
  const encoded = hash.slice(4).trim();
  if (!encoded) throw new Error('Wallet link does not contain payment details');
  try {
    return decodeURIComponent(encoded);
  } catch {
    throw new Error('Wallet link contains an invalid payment payload');
  }
};

const parseInvoiceParams = (params: URLSearchParams, source: ParsedXlnInvoice['source'], raw: string): ParsedXlnInvoice => {
  for (const key of ['target', 'token', 'amount', 'desc', 'u', 'jId']) {
    if (params.getAll(key).length > 1) throw new Error('Invoice contains duplicate payment fields');
  }
  // Untrusted invoices must not silently change an asset, amount or custody
  // recipient through rounding/truncation before the user authorizes payment.
  for (const [key, limit] of [['amount', 64], ['u', 96], ['jId', 64]] as const) {
    if ((params.get(key)?.length ?? 0) > limit) throw new Error('Invoice payment field is too long');
  }
  const targetEntityId = sanitizeText(params.get('target'), 120).toLowerCase();
  if (!isEntityId(targetEntityId)) {
    throw new Error('Invoice is missing a valid recipient entity id');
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
  const noteLocked = Boolean(recipientUserId);
  const canonicalUri = buildXlnInvoiceUri({
    targetEntityId,
    tokenId,
    amount,
    description,
    recipientUserId,
    jurisdictionId,
    noteLocked,
  });

  return {
    source,
    raw,
    canonicalUri,
    targetEntityId,
    tokenId,
    amount,
    description,
    recipientUserId,
    jurisdictionId,
    noteLocked,
  };
};

export function buildXlnInvoiceUri(intent: Partial<XlnInvoiceIntent> & { targetEntityId: string }): string {
  const targetEntityId = sanitizeText(intent.targetEntityId, 120).toLowerCase();
  const params = new URLSearchParams();
  if (intent.tokenId && Number.isFinite(intent.tokenId) && intent.tokenId > 0) {
    params.set('token', String(Math.floor(intent.tokenId)));
  }
  const amount = sanitizeText(intent.amount, 64);
  if (amount) params.set('amount', amount);
  const description = sanitizeText(intent.description, 200);
  if (description) params.set('desc', description);
  const recipientUserId = sanitizeText(intent.recipientUserId, 96);
  if (recipientUserId) params.set('u', recipientUserId);
  const jurisdictionId = sanitizeText(intent.jurisdictionId, 64);
  if (jurisdictionId) params.set('jId', jurisdictionId);
  return params.size > 0 ? `${targetEntityId}?${params.toString()}` : targetEntityId;
}

export function buildWalletPayHref(
  intent: Partial<XlnInvoiceIntent> & { targetEntityId: string },
  currentHref = typeof window === 'undefined' ? '' : window.location.href,
): string {
  const current = currentHref ? new URL(currentHref) : null;
  // Local test recipients belong to this stand, not the public deployment.
  const local = current && isAllowedWalletOrigin(current) && current.origin !== CANONICAL_WALLET_ORIGIN;
  const url = local ? new URL(current.pathname, current.origin) : new URL('/app', CANONICAL_WALLET_ORIGIN);
  url.hash = `pay/${encodeURIComponent(buildXlnInvoiceUri(intent))}`;
  return url.toString();
}

export function buildXlnInvoiceDeepLink(intent: Partial<XlnInvoiceIntent> & { targetEntityId: string }): string {
  return `xln://pay/${buildXlnInvoiceUri(intent)}`;
}

export function parseXlnInvoice(rawValue: string): ParsedXlnInvoice {
  const raw = String(rawValue || '').trim();
  if (!raw) throw new Error('Invoice is empty');

  if (raw.startsWith('0x')) {
    const [entityIdPart, queryPart = ''] = raw.split('?', 2);
    const entityId = entityIdPart?.trim() ?? '';
    if (isEntityId(entityId)) {
      return parseInvoiceParams(
        new URLSearchParams(`target=${entityId}${queryPart ? `&${queryPart}` : ''}`),
        'entity-query',
        raw,
      );
    }
  }

  if (isHttpUrl(raw)) {
    const url = new URL(raw);
    if (!isAllowedWalletOrigin(url)) {
      throw new Error('Unsupported invoice format');
    }
    const payload = extractPayHashPayload(url.hash);
    const parsed = parseXlnInvoice(payload);
    return {
      ...parsed,
      source: 'wallet-url',
      raw,
    };
  }

  if (isXlnUrl(raw)) {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase();
    if (host !== 'pay' && host !== 'invoice') throw new Error('Unsupported invoice format');
    const pathname = url.pathname.replace(/^\/+/, '').trim();
    const params = new URLSearchParams(url.search);
    // Reject ambiguous dual-recipient links (`xln://pay/<A>?target=<B>`) loudly so
    // an integrator and wallet can never disagree on the beneficiary.
    if (pathname && params.has('target')) throw new Error('Invoice contains duplicate payment fields');
    if (pathname) params.set('target', pathname);
    return parseInvoiceParams(params, 'app-url', raw);
  }

  throw new Error('Unsupported invoice format');
}
