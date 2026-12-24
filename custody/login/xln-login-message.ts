/** Shared, closed message format. The wallet never signs server-supplied text. */
export type XlnLoginRequest = {
  id: string;
  expiresAt: number;
  origin: string;
  walletOrigin: string;
  destination?: XlnDestination;
};

/**
 * One address outside the exchange. A session alone can pay only to addresses that the wallet has signed, so a
 * stolen session cannot take money out.
 */
export type XlnDestination = { owner: string; network: string; address: string; memo: string };

export function readDestination(value: unknown): XlnDestination {
  const { owner, network, address, memo } = (value ?? {}) as Record<string, unknown>;
  if (
    typeof owner !== 'string' ||
    !/^0x[0-9a-f]{40}$/.test(owner) ||
    typeof network !== 'string' ||
    !/^[A-Z]{2,8}$/.test(network) ||
    typeof address !== 'string' ||
    !/^[!-~]{1,220}$/.test(address) ||
    typeof memo !== 'string' ||
    !/^[!-~]{0,220}$/.test(memo)
  )
    throw new Error('INVALID_DESTINATION');
  return { owner, network, address, memo };
}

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
    throw new Error('This site is not an approved xln Bridge.');
  }
  return { bridge, id };
}

export function xlnLoginMessage(
  request: XlnLoginRequest,
  runtimeId: string,
  decision: XlnLoginDecision,
  entityId?: string,
): string {
  const { destination } = request;
  return [
    ...(destination
      ? ['XLN Bridge Withdrawal Address v1', 'Scope: allow withdrawals from this account to one address']
      : ['XLN Bridge Sign-in v1', 'Scope: identify this XLN wallet only']),
    `Bridge: ${request.origin}`,
    `Wallet: ${request.walletOrigin}`,
    `Request: ${request.id}`,
    `Expires: ${new Date(request.expiresAt).toISOString()}`,
    `Runtime: ${runtimeId}`,
    ...(entityId ? [`Receive in XLN: ${entityId}`] : []),
    ...(destination ? [`Network: ${destination.network}`, `Address: ${destination.address}`] : []),
    ...(destination?.memo ? [`Memo: ${destination.memo}`] : []),
    `Decision: ${decision}`,
  ].join('\n');
}
