import { RpcTransportUnavailableError } from '../../../protocol/errors/j-adapter-failure';
import { XLN_EXTENSION_ORIGIN, XLN_MOBILE_ORIGIN, siteOrigin } from '../../../support/site-origin';

const PUBLIC_SITE = 'https://xln.finance';
export const XLNC_PUBLIC_RPC = `${PUBLIC_SITE}/rpc3` as const;
export const XLNC_OBSERVER_RPC = 'http://127.0.0.1:19455';
type Endpoint = typeof XLNC_PUBLIC_RPC | typeof XLNC_OBSERVER_RPC | undefined;

type Page = Readonly<{ origin: string; site: string; desktop: boolean; native: boolean; extension: boolean }>;
type WalletWindow = Window & {
  xlnDesktop?: { getFullNodeStatus?: () => Promise<string> };
  Capacitor?: { isNativePlatform?: () => boolean };
};

/** A native shell can use the same site for the catalog. Its RPC is always local. */
export function xlncRpcForPage(page: Page | null): Endpoint {
  if (!page || page.desktop || page.native || page.origin === XLN_MOBILE_ORIGIN) return XLNC_OBSERVER_RPC;
  if (page.site !== PUBLIC_SITE) return undefined;
  return page.origin === (page.extension ? XLN_EXTENSION_ORIGIN : PUBLIC_SITE) ? XLNC_PUBLIC_RPC : undefined;
}

export function xlncWalletRpc(): Endpoint {
  if (typeof window === 'undefined') return xlncRpcForPage(null);
  const page = window as WalletWindow;
  return xlncRpcForPage({
    origin: page.location.origin, site: siteOrigin(), desktop: 'xlnDesktop' in page,
    native: page.Capacitor?.isNativePlatform?.() === true, extension: 'xlnExtension' in page,
  });
}

const matches = (url: string, endpoint: string): boolean => url === endpoint || url === endpoint + '/';

/** Only the catalog may select the platform transport. User-entered URLs must match it exactly. */
export function xlncCatalogRpc(published: string, endpoint: Endpoint): Endpoint {
  if (matches(published, '/rpc3') || matches(published, XLNC_PUBLIC_RPC)) return endpoint;
  return endpoint === XLNC_OBSERVER_RPC && matches(published, endpoint) ? endpoint : undefined;
}

export function requireXlncRpc(url: string, endpoint: Endpoint): string {
  if (!endpoint || !matches(url, endpoint)) throw new Error('XLNC_RPC_PROFILE_MISMATCH');
  return endpoint;
}

const stopped = ['unconfigured', 'invalid-directory', 'missing-runtime', 'stopped', 'failed'] as const;

/** Keep an unavailable chain offline during wallet restore. The desktop knows when it has stopped retrying. */
export function assertXlncObserverStatus(status: string | undefined): void {
  if (status === 'running') return;
  if (status === 'starting') throw new RpcTransportUnavailableError('XLNC_OBSERVER_NOT_READY');
  const reason = stopped.find(value => value === status) ?? 'failed';
  throw new RpcTransportUnavailableError(`XLNC_OBSERVER_UNAVAILABLE:${reason}`);
}

/** The runtime and the app can be loaded from different bundles. Match the exact error code across them. */
export function stoppedXlncObserverStatus(error: unknown) {
  if (!(error instanceof Error) || error.name !== 'RpcTransportUnavailableError') return undefined;
  return stopped.find(value => error.message === `XLNC_OBSERVER_UNAVAILABLE:${value}`);
}

/** IPC reports readiness only after the observer has completed startup. Retry through normal chain catch-up. */
export async function requireXlncObserverReady(): Promise<void> {
  if (typeof window === 'undefined' || !('xlnDesktop' in window)) return;
  const desktop = (window as WalletWindow).xlnDesktop;
  let status: string | undefined;
  try {
    status = await desktop?.getFullNodeStatus?.() ?? 'missing-runtime';
  } catch (cause) {
    throw new RpcTransportUnavailableError('XLNC_OBSERVER_STATUS_UNAVAILABLE', { cause });
  }
  assertXlncObserverStatus(status);
}
