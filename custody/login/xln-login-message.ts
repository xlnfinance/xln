/** Shared, closed message format. The wallet never signs server-supplied text. */
export type XlnLoginRequest = {
  id: string;
  code: string;
  expiresAt: number;
  origin: string;
  walletOrigin: string;
};

export type XlnLoginDecision = 'approved' | 'denied';

/** The URL can select a request. Only the wallet build can select a public bridge. */
export function parseXlnLoginLink(
  hash: string,
  walletOrigin: string,
  allowed = 'https://bridge.xln.finance',
): { bridge: string; id: string } {
  const prefix = '#xln-login?';
  if (!hash.startsWith(prefix)) throw new Error('This login link is incomplete.');
  const params = new URLSearchParams(hash.slice(prefix.length));
  const bridge = params.get('bridge');
  const id = params.get('id');
  if (params.size !== 2 || !bridge || !id || !/^[0-9a-f]{64}$/.test(id)) {
    throw new Error('This login link is incomplete.');
  }
  const url = new URL(bridge);
  const wallet = new URL(walletOrigin);
  const local = (host: string) => ['localhost', '127.0.0.1', '[::1]'].includes(host);
  const loopback = local(wallet.hostname) && local(url.hostname) && url.protocol === wallet.protocol;
  if (bridge !== url.origin || (!loopback && (url.protocol !== 'https:' || bridge !== allowed))) {
    throw new Error('This site is not an approved XLN Bridge.');
  }
  return { bridge, id };
}

export function xlnLoginMessage(
  request: XlnLoginRequest,
  runtimeId: string,
  decision: XlnLoginDecision,
  entityId?: string,
): string {
  return [
    'XLN Bridge Sign-in v1',
    'Scope: identify this XLN wallet only',
    `Bridge: ${request.origin}`,
    `Wallet: ${request.walletOrigin}`,
    `Request: ${request.id}`,
    `Code: ${request.code}`,
    `Expires: ${new Date(request.expiresAt).toISOString()}`,
    `Runtime: ${runtimeId}`,
    ...(entityId ? [`Receive in XLN: ${entityId}`] : []),
    `Decision: ${decision}`,
  ].join('\n');
}
