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

const hasUnsafePath = (pathname: string): boolean => {
  if (!pathname) return false;
  if (pathname.includes('//')) return true;
  const segments = pathname.split('/');
  return segments.some(segment => segment === '.' || segment === '..');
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

const normalizePaymentLink = (parsed: URL): ReactNativeDeepLink => {
  const pathname = parsed.pathname.replace(/^\/+/, '').trim();
  const params = new URLSearchParams(parsed.search);
  if (pathname && !params.has('target')) params.set('target', pathname);
  const target = (params.get('target') ?? '').trim();
  if (!target) {
    return { pathname: '/pay', search: parsed.search, hash: '', requiresUnlocked: true };
  }
  params.delete('target');
  const invoice = params.size > 0 ? `${target}?${params.toString()}` : target;
  return { pathname: '/', search: '', hash: `#pay/${encodeURIComponent(invoice)}`, requiresUnlocked: false };
};

const normalizeRuntimeLink = (parsed: URL): ReactNativeDeepLink => {
  if (parsed.hash.length > 1) {
    return { pathname: '/', search: '', hash: parsed.hash, requiresUnlocked: false };
  }
  const params = new URLSearchParams(parsed.search);
  if (params.has('ws') && !params.has('runtime')) params.set('runtime', 'remote');
  const hash = params.size > 0 ? `#${params.toString()}` : '#runtime';
  return { pathname: '/', search: '', hash, requiresUnlocked: false };
};

/**
 * Normalizes an `xln://` deep link into a canonical React Router target.
 * Fails closed (`null`) for non-`xln:` schemes, traversal paths, or unknown routes.
 */
export const normalizeReactNativeDeepLink = (url: string): ReactNativeDeepLink | null => {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'xln:') return null;
  if (hasUnsafePath(parsed.pathname)) return null;
  const host = parsed.hostname.toLowerCase();

  if (host === 'pay' || host === 'invoice') return normalizePaymentLink(parsed);
  if (host === 'runtime') return normalizeRuntimeLink(parsed);

  if (host === 'login' || host === 'xln-login') {
    if (parsed.search) return { pathname: '/', search: '', hash: `#xln-login${parsed.search}`, requiresUnlocked: false };
    if (parsed.hash.startsWith('#xln-login?')) return { pathname: '/', search: '', hash: parsed.hash, requiresUnlocked: false };
    return null;
  }

  if (host === 'app' || host === 'ui') {
    const subpath = normalizeAppSubpath(parsed.pathname);
    if (!subpath) {
      if (parsed.hash && /^#(pay\/|xln-login\?|runtime=|pair=)/i.test(parsed.hash)) {
        return { pathname: '/', search: '', hash: parsed.hash, requiresUnlocked: false };
      }
      return { pathname: '/', search: parsed.search, hash: parsed.hash, requiresUnlocked: true };
    }
    if (ALLOWED_NATIVE_ROUTES.has(subpath)) {
      return { pathname: `/${subpath}`, search: parsed.search, hash: parsed.hash, requiresUnlocked: true };
    }
    return null;
  }

  if (ALLOWED_NATIVE_ROUTES.has(host)) {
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
  const plugin = cap.Plugins?.[name];
  let handle: PluginListenerHandle | undefined;
  if (typeof plugin?.addListener === 'function') {
    handle = await plugin.addListener(eventName, listener);
  } else if (typeof cap.addListener === 'function') {
    handle = cap.addListener(name, eventName, listener);
  }
  if (handle) pluginHandles.push(handle);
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
  const launch = await callOptionalPlugin(cap, 'App', 'getLaunchUrl');
  if (isRecord(launch) && typeof launch['url'] === 'string') {
    deliverNativeDeepLink(launch['url'], { dispatchNormalizedEvent: true, source: 'capacitor-launch' });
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
