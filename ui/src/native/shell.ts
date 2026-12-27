/**
 * Canonical native shell bridge for the React wallet (`ui/`).
 *
 * Talks directly to the Electron preload bridge (`window.xlnDesktop`) or the
 * Capacitor 8 runtime bridge injected on `window.Capacitor` inside Android/iOS
 * WebViews — with zero `@capacitor/*` npm dependencies and zero `@xln/frontend`
 * imports.
 */

export type NativeShellPlatform = 'desktop' | 'ios' | 'android' | 'web';

export type ReactNativeDeepLink = {
  pathname: string;
  search: string;
  hash: string;
  requiresUnlocked: boolean;
  /** True when the link targets a different Runtime/pairing bootstrap that reloads the wallet. */
  isEntranceReload?: boolean | undefined;
};

type NativeEventName =
  | 'xln-native-notification-status'
  | 'xln-native-ready'
  | 'xln-native-payment-wake'
  | 'xln-native-push-token'
  | 'xln-native-deeplink';

type PluginListenerHandle = {
  remove?: () => Promise<void> | void;
};

type CapacitorPlugin = Record<string, unknown> & {
  addListener?: (eventName: string, listener: (payload: unknown) => void) => Promise<PluginListenerHandle> | PluginListenerHandle;
};

export type CapacitorBridge = {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
  isPluginAvailable?: (name: string) => boolean;
  PluginHeaders?: Array<{ name: string }>;
  Plugins?: Record<string, CapacitorPlugin | undefined>;
  nativePromise?: (pluginName: string, methodName: string, options?: Record<string, unknown>) => Promise<unknown>;
  addListener?: (pluginName: string, eventName: string, listener: (payload: unknown) => void) => PluginListenerHandle;
};

type DeepLinkSubscriber = (target: ReactNativeDeepLink, rawUrl: string) => void;

const LAUNCH_URL_CONSUMED_KEY = 'xln-native-launch-url-consumed';

const ALLOWED_NATIVE_ROUTES = new Set([
  'pay',
  'swap',
  'receive',
  'move',
  'lend',
  'assets',
  'activity',
  'manage',
  'manage/clauses',
  'settings',
  'more',
  'batch',
  'inspector',
  'graph3d',
  'copilot',
  'ownership',
  'sovereignty',
  'desk',
]);

const FORBIDDEN_SEARCH_KEYS = new Set([
  'runtime',
  'ws',
  'adapter',
  'runtimeWs',
  'authKey',
  'key',
  'auth',
  'runtime-import',
  'runtime-import-src',
  'xlnPair',
  'xlnOnboarding',
]);

const RUNTIME_LINK_KEYS = new Set(['runtime', 'ws', 'token']);

const subscribers = new Set<DeepLinkSubscriber>();
let pendingDeepLink: { target: ReactNativeDeepLink; rawUrl: string } | null = null;
let initPromise: Promise<NativeShellPlatform> | null = null;
let desktopDeepLinkListener: ((event: Event) => void) | null = null;
let pluginHandles: PluginListenerHandle[] = [];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const dispatchNativeEvent = (name: NativeEventName, detail: unknown = {}): void => {
  if (typeof window === 'undefined' || typeof CustomEvent !== 'function') return;
  window.dispatchEvent(new CustomEvent(name, { detail }));
};

/** Inspects the raw URL path before WHATWG normalization can collapse `.` / `..` segments. */
const hasUnsafeRawPath = (rawUrl: string): boolean => {
  const afterScheme = rawUrl.slice('xln://'.length);
  const endAuthority = afterScheme.search(/[/?#]/);
  if (endAuthority < 0) return false;
  const rest = afterScheme.slice(endAuthority);
  if (!rest.startsWith('/')) return false;
  const pathEnd = rest.search(/[?#]/);
  const rawPath = pathEnd < 0 ? rest : rest.slice(0, pathEnd);
  if (rawPath.includes('\\') || rawPath.includes('//')) return true;
  for (const segment of rawPath.split('/')) {
    if (!segment) continue;
    let decoded = segment;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return true;
    }
    if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
      return true;
    }
  }
  return false;
};

const isEmptyPath = (pathname: string): boolean => pathname === '' || pathname === '/';

const hasForbiddenBootstrapSearch = (params: URLSearchParams): boolean => {
  for (const [key, value] of params.entries()) {
    if (FORBIDDEN_SEARCH_KEYS.has(key)) return true;
    if (key === 'token' && value.startsWith('xlnra1.')) return true;
  }
  return false;
};

const hasForbiddenBootstrapHash = (hash: string): boolean => {
  if (!hash || hash === '#') return false;
  if (/^#pay\//i.test(hash) || /^#xln-login\?/i.test(hash)) return false;
  const params = new URLSearchParams(hash.slice(1));
  return hasForbiddenBootstrapSearch(params);
};

const isValidRemoteRuntimeParams = (params: URLSearchParams): boolean => {
  for (const key of params.keys()) {
    if (!RUNTIME_LINK_KEYS.has(key) || params.getAll(key).length !== 1) return false;
  }
  const runtime = params.get('runtime');
  if (runtime !== null && runtime !== 'remote') return false;
  const rawWs = params.get('ws');
  if (!rawWs) return false;
  const token = params.get('token');
  if (token !== null && token !== '' && !token.startsWith('xlnra1.')) return false;
  try {
    const endpoint = new URL(rawWs);
    return (
      (endpoint.protocol === 'ws:' || endpoint.protocol === 'wss:')
      && !endpoint.username
      && !endpoint.password
      && !endpoint.search
      && !endpoint.hash
    );
  } catch {
    return false;
  }
};

const isEntranceHash = (hash: string): boolean => {
  if (!hash || hash === '#') return false;
  if (/^#pay\//i.test(hash) || /^#xln-login\?/i.test(hash)) return true;
  const params = new URLSearchParams(hash.slice(1));
  if (params.has('xlnPair') || params.has('runtime-import-src')) return true;
  return params.get('runtime') === 'remote' && isValidRemoteRuntimeParams(params);
};

const isReloadEntranceHash = (hash: string): boolean => {
  if (!hash || hash === '#' || /^#pay\//i.test(hash) || /^#xln-login\?/i.test(hash)) return false;
  const params = new URLSearchParams(hash.slice(1));
  return params.has('xlnPair') || params.has('runtime-import-src') || params.get('runtime') === 'remote';
};

const normalizeAppSubpath = (pathname: string): string => {
  let trimmed = pathname.replace(/^\/+|\/+$/g, '');
  while (trimmed === 'app' || trimmed === 'ui' || trimmed.startsWith('app/') || trimmed.startsWith('ui/')) {
    if (trimmed === 'app' || trimmed === 'ui') {
      trimmed = '';
      break;
    }
    trimmed = trimmed.slice(trimmed.indexOf('/') + 1).replace(/^\/+/, '');
  }
  return trimmed;
};

const normalizePaymentLink = (parsed: URL): ReactNativeDeepLink | null => {
  const pathname = parsed.pathname.replace(/^\/+/, '').trim();
  const params = new URLSearchParams(parsed.search);
  if (hasForbiddenBootstrapSearch(params)) return null;
  // Reject ambiguous dual-recipient links so wallet and SDK never disagree on beneficiary.
  if (pathname && params.has('target')) return null;
  if (params.getAll('target').length > 1) return null;
  if (params.getAll('amount').length > 1 || params.getAll('token').length > 1) return null;
  if (pathname && !params.has('target')) params.set('target', pathname);
  const target = (params.get('target') ?? '').trim();
  if (!target) {
    return { pathname: '/pay', search: parsed.search, hash: '', requiresUnlocked: true };
  }
  params.delete('target');
  const invoice = params.size > 0 ? `${target}?${params.toString()}` : target;
  return { pathname: '/', search: '', hash: `#pay/${encodeURIComponent(invoice)}`, requiresUnlocked: false };
};

const normalizeRuntimeLink = (parsed: URL): ReactNativeDeepLink | null => {
  if (!isEmptyPath(parsed.pathname)) return null;
  const hasSearch = parsed.search.length > 1;
  const hasHash = parsed.hash.length > 1;
  if (hasSearch && hasHash) return null;
  if (!hasSearch && !hasHash) return null;
  const params = new URLSearchParams(hasHash ? parsed.hash.slice(1) : parsed.search.slice(1));
  if (!params.has('runtime') && params.has('ws')) params.set('runtime', 'remote');
  if (!isValidRemoteRuntimeParams(params)) return null;
  return {
    pathname: '/',
    search: '',
    hash: `#${params.toString()}`,
    requiresUnlocked: false,
    isEntranceReload: true,
  };
};

const normalizeAppOrUiLink = (parsed: URL): ReactNativeDeepLink | null => {
  if (hasForbiddenBootstrapSearch(parsed.searchParams)) return null;
  const subpath = normalizeAppSubpath(parsed.pathname);
  if (!subpath) {
    if (isEntranceHash(parsed.hash)) {
      return {
        pathname: '/',
        search: '',
        hash: parsed.hash,
        requiresUnlocked: false,
        isEntranceReload: isReloadEntranceHash(parsed.hash),
      };
    }
    if (hasForbiddenBootstrapHash(parsed.hash)) return null;
    return { pathname: '/', search: parsed.search, hash: parsed.hash, requiresUnlocked: true };
  }
  if (!ALLOWED_NATIVE_ROUTES.has(subpath) || hasForbiddenBootstrapHash(parsed.hash)) return null;
  return { pathname: `/${subpath}`, search: parsed.search, hash: parsed.hash, requiresUnlocked: true };
};

/**
 * Normalizes an `xln://` deep link into a canonical React Router target.
 * Fails closed (`null`) for non-`xln:` schemes, credentials, ports, traversal
 * paths, capability query params, ambiguous payment targets, or unknown routes.
 */
export const normalizeReactNativeDeepLink = (url: string): ReactNativeDeepLink | null => {
  if (!url.toLowerCase().startsWith('xln://')) return null;
  if (hasUnsafeRawPath(url)) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'xln:' || parsed.username || parsed.password || parsed.port) return null;
  const host = parsed.hostname.toLowerCase();

  if (host === 'pay' || host === 'invoice') return normalizePaymentLink(parsed);
  if (host === 'runtime') return normalizeRuntimeLink(parsed);

  if (host === 'login' || host === 'xln-login') {
    if (!isEmptyPath(parsed.pathname)) return null;
    if (parsed.search) {
      if (hasForbiddenBootstrapSearch(parsed.searchParams)) return null;
      return { pathname: '/', search: '', hash: `#xln-login${parsed.search}`, requiresUnlocked: false };
    }
    if (parsed.hash.startsWith('#xln-login?')) return { pathname: '/', search: '', hash: parsed.hash, requiresUnlocked: false };
    return null;
  }

  if (host === 'wallet') {
    if (!isEmptyPath(parsed.pathname) || hasForbiddenBootstrapSearch(parsed.searchParams) || hasForbiddenBootstrapHash(parsed.hash)) {
      return null;
    }
    return { pathname: '/', search: parsed.search, hash: parsed.hash, requiresUnlocked: true };
  }

  if (host === 'app' || host === 'ui') return normalizeAppOrUiLink(parsed);

  if (ALLOWED_NATIVE_ROUTES.has(host)) {
    if (!isEmptyPath(parsed.pathname) || hasForbiddenBootstrapSearch(parsed.searchParams) || hasForbiddenBootstrapHash(parsed.hash)) {
      return null;
    }
    return { pathname: `/${host}`, search: parsed.search, hash: parsed.hash, requiresUnlocked: true };
  }
  return null;
};

/** Subscribes to normalized `xln://` deep links, replaying one cold-start link immediately. */
export const subscribeNativeDeepLinks = (listener: DeepLinkSubscriber): (() => void) => {
  subscribers.add(listener);
  if (pendingDeepLink) {
    const buffered = pendingDeepLink;
    pendingDeepLink = null;
    listener(buffered.target, buffered.rawUrl);
  }
  return () => {
    subscribers.delete(listener);
  };
};

const deliverNativeDeepLink = (
  rawUrl: string,
  options?: { dispatchNormalizedEvent?: boolean | undefined; source?: string | undefined },
): boolean => {
  const target = normalizeReactNativeDeepLink(rawUrl);
  if (!target) return false;
  if (options?.dispatchNormalizedEvent) {
    dispatchNativeEvent('xln-native-deeplink', {
      url: rawUrl,
      next: `${target.pathname}${target.search}${target.hash}`,
      source: options.source ?? 'capacitor',
    });
  }
  if (subscribers.size === 0) {
    pendingDeepLink = { target, rawUrl };
    return true;
  }
  for (const subscriber of subscribers) subscriber(target, rawUrl);
  return true;
};

const addShellClasses = (...classes: string[]): void => {
  if (typeof document === 'undefined') return;
  document.documentElement?.classList?.add(...classes);
  document.body?.classList?.add(...classes);
};

const hasPlugin = (cap: CapacitorBridge, name: string): boolean => {
  if (typeof cap.isPluginAvailable === 'function' && cap.isPluginAvailable(name)) return true;
  if (cap.Plugins && Object.prototype.hasOwnProperty.call(cap.Plugins, name) && cap.Plugins[name]) return true;
  if (Array.isArray(cap.PluginHeaders) && cap.PluginHeaders.some(header => header.name === name)) return true;
  return false;
};

const callPlugin = async (
  cap: CapacitorBridge,
  name: string,
  method: string,
  options?: Record<string, unknown>,
): Promise<unknown> => {
  const plugin = cap.Plugins?.[name];
  const fn = plugin?.[method];
  if (typeof fn === 'function') {
    return (fn as (arg?: Record<string, unknown>) => Promise<unknown> | unknown).call(plugin, options);
  }
  if (typeof cap.nativePromise === 'function') {
    return cap.nativePromise(name, method, options);
  }
  return undefined;
};

const listenPlugin = async (
  cap: CapacitorBridge,
  name: string,
  eventName: string,
  listener: (payload: unknown) => void,
): Promise<void> => {
  if (!hasPlugin(cap, name)) return;
  try {
    const plugin = cap.Plugins?.[name];
    let handle: PluginListenerHandle | undefined;
    if (typeof plugin?.addListener === 'function') {
      handle = await plugin.addListener(eventName, listener);
    } else if (typeof cap.addListener === 'function') {
      handle = cap.addListener(name, eventName, listener);
    }
    if (handle) pluginHandles.push(handle);
  } catch {
    // Optional plugin listener setup must never abort native shell startup.
  }
};

const callOptionalPlugin = async (
  cap: CapacitorBridge,
  name: string,
  method: string,
  options?: Record<string, unknown>,
): Promise<unknown> => {
  if (!hasPlugin(cap, name)) return undefined;
  try {
    return await callPlugin(cap, name, method, options);
  } catch {
    return undefined;
  }
};

const claimLaunchUrlSlot = (): boolean => {
  try {
    if (typeof sessionStorage === 'undefined') return true;
    if (sessionStorage.getItem(LAUNCH_URL_CONSUMED_KEY) === '1') return false;
    sessionStorage.setItem(LAUNCH_URL_CONSUMED_KEY, '1');
    return true;
  } catch {
    return true;
  }
};

const installDesktopShell = (): NativeShellPlatform => {
  if (!desktopDeepLinkListener) {
    desktopDeepLinkListener = event => {
      const detail = (event as CustomEvent<Record<string, unknown>>).detail;
      if (!isRecord(detail) || typeof detail['url'] !== 'string' || typeof detail['next'] === 'string') return;
      deliverNativeDeepLink(detail['url']);
    };
    window.addEventListener('xln-native-deeplink', desktopDeepLinkListener);
  }
  addShellClasses('xln-native-shell', 'xln-desktop-shell');
  dispatchNativeEvent('xln-native-ready', {
    platform: 'desktop',
    device: { platform: navigator.platform, userAgent: navigator.userAgent },
  });
  return 'desktop';
};

const registerPushIfOptedIn = async (cap: CapacitorBridge): Promise<void> => {
  if (!hasPlugin(cap, 'Preferences') || !hasPlugin(cap, 'PushNotifications')) return;
  try {
    const optIn = await callPlugin(cap, 'Preferences', 'get', { key: 'xln-native-push-opt-in' });
    if (!isRecord(optIn) || optIn['value'] !== '1') return;
    const permission = await callPlugin(cap, 'PushNotifications', 'requestPermissions');
    if (!isRecord(permission) || permission['receive'] !== 'granted') return;
    await callPlugin(cap, 'PushNotifications', 'register');
  } catch (error) {
    dispatchNativeEvent('xln-native-notification-status', {
      status: 'error',
      error: error instanceof Error ? error.message : String(error),
    });
  }
};

const installCapacitorListeners = async (cap: CapacitorBridge, platform: 'ios' | 'android'): Promise<void> => {
  await listenPlugin(cap, 'App', 'appUrlOpen', payload => {
    if (isRecord(payload) && typeof payload['url'] === 'string') {
      deliverNativeDeepLink(payload['url'], { dispatchNormalizedEvent: true, source: 'capacitor-app' });
    }
  });
  // Native bridge retains launchUrl across WebView reloads; consume it once per session
  // (storing only a boolean flag, never the URL or capability) to avoid reload loops.
  if (claimLaunchUrlSlot()) {
    const launch = await callOptionalPlugin(cap, 'App', 'getLaunchUrl');
    if (isRecord(launch) && typeof launch['url'] === 'string') {
      deliverNativeDeepLink(launch['url'], { dispatchNormalizedEvent: true, source: 'capacitor-launch' });
    }
  }
  await listenPlugin(cap, 'PushNotifications', 'registration', payload => {
    if (isRecord(payload) && typeof payload['value'] === 'string') {
      dispatchNativeEvent('xln-native-push-token', { value: payload['value'], platform });
    }
  });
  await listenPlugin(cap, 'PushNotifications', 'pushNotificationReceived', notification => {
    dispatchNativeEvent('xln-native-payment-wake', { source: 'push', notification });
  });
  await listenPlugin(cap, 'PushNotifications', 'pushNotificationActionPerformed', action => {
    dispatchNativeEvent('xln-native-payment-wake', { source: 'push-action', action });
    if (!isRecord(action)) return;
    const notification = action['notification'];
    const data = isRecord(notification) ? notification['data'] : null;
    if (isRecord(data) && typeof data['url'] === 'string') {
      deliverNativeDeepLink(data['url'], { dispatchNormalizedEvent: true, source: 'capacitor-push' });
    }
  });
  await listenPlugin(cap, 'LocalNotifications', 'localNotificationActionPerformed', action => {
    dispatchNativeEvent('xln-native-payment-wake', { source: 'local-action', action });
  });
};

const installCapacitorShell = async (cap: CapacitorBridge): Promise<'ios' | 'android'> => {
  const platform: 'ios' | 'android' = cap.getPlatform?.() === 'ios' ? 'ios' : 'android';
  addShellClasses('xln-native-shell');

  await callOptionalPlugin(cap, 'SplashScreen', 'hide');
  await callOptionalPlugin(cap, 'StatusBar', 'setStyle', { style: 'DARK' });
  await callOptionalPlugin(cap, 'StatusBar', 'setBackgroundColor', { color: '#09090b' });
  await callOptionalPlugin(cap, 'Keyboard', 'setAccessoryBarVisible', { isVisible: false });

  const device = (await callOptionalPlugin(cap, 'Device', 'getInfo')) ?? null;
  dispatchNativeEvent('xln-native-ready', { platform, device });

  await installCapacitorListeners(cap, platform);
  await registerPushIfOptedIn(cap);
  await callOptionalPlugin(cap, 'Haptics', 'impact', { style: 'LIGHT' });
  return platform;
};

/**
 * Initializes the native Electron or Capacitor shell once per page lifecycle.
 * Safe to invoke synchronously before React mounts on web, desktop, iOS, or Android.
 */
export const initializeNativeShell = (): Promise<NativeShellPlatform> => {
  if (initPromise) return initPromise;
  initPromise = (async (): Promise<NativeShellPlatform> => {
    if (typeof window === 'undefined') return 'web';
    const win = window as Window & { xlnDesktop?: unknown; Capacitor?: CapacitorBridge };
    if (win.xlnDesktop) return installDesktopShell();
    const cap = win.Capacitor;
    if (!cap || typeof cap.isNativePlatform !== 'function' || !cap.isNativePlatform()) return 'web';
    return installCapacitorShell(cap);
  })();
  return initPromise;
};

/** Clears native shell listeners and buffered deep links between isolated unit tests. */
export const resetNativeShellForTests = (): void => {
  if (typeof window !== 'undefined' && desktopDeepLinkListener) {
    window.removeEventListener('xln-native-deeplink', desktopDeepLinkListener);
  }
  desktopDeepLinkListener = null;
  for (const handle of pluginHandles) {
    try {
      void handle.remove?.();
    } catch {
      // Ignore listener teardown failures in test mocks.
    }
  }
  pluginHandles = [];
  subscribers.clear();
  pendingDeepLink = null;
  initPromise = null;
};
