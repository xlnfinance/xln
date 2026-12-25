import { parseRemoteRuntimeImportSourcePayload } from '@xln/frontend/lib/utils/onboarding/remoteRuntimeImport';
import { isUnknownRecord } from '@xln/frontend/lib/utils/boundary';
import { normalizeWsConnectUrl } from '@xln/frontend/lib/utils/runtime/wsUrl';

const PAIR_PARAM = 'xlnPair';
const STAGE_PARAM = 'xlnOnboarding';
const LAUNCH_PARAMS = [PAIR_PARAM, STAGE_PARAM];
/** `create`: the node has no owner yet. `formation`: its keys were made in the console, and its owner has not answered the setup form. */
export type LaunchStage = 'create' | 'formation';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

const launchFragment = (url: URL): URLSearchParams => new URLSearchParams(url.hash.slice(1));

export function isLocalWalletOrigin(url: URL): boolean {
  return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname) && (url.pathname === '/ui' || url.pathname.startsWith('/ui/'));
}

export async function hasLocalPairingDaemon(url: URL): Promise<boolean> {
  if (!isLocalWalletOrigin(url)) return false;
  try {
    const response = await fetch(new URL('/api/local-pairing/status', url.origin), {
      cache: 'no-store', credentials: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(2_000),
    });
    if (!response.ok) return false;
    const status: unknown = await response.json();
    return isUnknownRecord(status) && status['ok'] === true && status['enabled'] === true &&
      typeof status['instanceId'] === 'string' && /^[0-9a-f]{32}$/.test(status['instanceId']);
  } catch {
    // Development servers can lack the launcher API or serve the SPA for this path.
    return false;
  }
}

export function hasLocalPairingLink(url: URL): boolean {
  const fragment = launchFragment(url);
  return fragment.has(PAIR_PARAM) || url.searchParams.has(PAIR_PARAM);
}

export function stripLocalPairingLink(url: URL): URL {
  const clean = new URL(url);
  const fragment = launchFragment(url);
  if (LAUNCH_PARAMS.some(key => fragment.has(key))) {
    for (const key of LAUNCH_PARAMS) fragment.delete(key);
    clean.hash = fragment.toString();
  }
  for (const key of LAUNCH_PARAMS) clean.searchParams.delete(key);
  return clean;
}

export function readLaunchStage(url: URL): LaunchStage | null {
  const stage = launchFragment(url).get(STAGE_PARAM);
  return stage === 'create' || stage === 'formation' ? stage : null;
}

/** Names no command: the site gives a long line and a short name for it, and the page cannot know which one was typed. */
export const OPEN_AGAIN = 'In your terminal, type the line that started this node. It opens the wallet again.';

export function readLocalPairingToken(url: URL): string {
  if (!isLocalWalletOrigin(url) || url.pathname !== '/ui/') {
    throw new Error('Open the wallet from the local xlnfinance launcher to pair it.');
  }
  const fragment = launchFragment(url);
  const token = fragment.get(PAIR_PARAM);
  const stage = readLaunchStage(url);
  if (url.search || [...fragment.keys()].length !== (stage ? 2 : 1) || !token || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new Error(`This pairing link is invalid. ${OPEN_AGAIN}`);
  }
  return token;
}

export function readLocalPairingManifest(url: URL, payload: unknown): { wsUrl: string; token: string } {
  const expected = new URL('/rpc', url.origin);
  expected.protocol = 'ws:';
  const entries = parseRemoteRuntimeImportSourcePayload(payload);
  const [entry] = entries;
  if (entries.length !== 1 || !entry || entry.wsUrl !== normalizeWsConnectUrl(expected.href)) {
    throw new Error('The pairing response does not name this local node.');
  }
  // Use the page's exact origin for the socket and the adapter's related HTTP requests.
  return { wsUrl: expected.href, token: entry.token };
}

export async function consumeLocalPairingLink(url: URL): Promise<{ wsUrl: string; token: string }> {
  const pairingToken = readLocalPairingToken(url);
  const response = await fetch(new URL('/api/local-pairing/consume', url.origin), {
    method: 'POST',
    cache: 'no-store',
    credentials: 'same-origin',
    redirect: 'error',
    signal: AbortSignal.timeout(5_000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pairingToken }),
  });
  if (!response.ok) {
    throw new Error(response.status === 401
      ? `This pairing link has expired or already been used. ${OPEN_AGAIN}`
      : `The local node could not pair the wallet (HTTP ${response.status}). ${OPEN_AGAIN}`);
  }
  return readLocalPairingManifest(url, await response.json());
}
