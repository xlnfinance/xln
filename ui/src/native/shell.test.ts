import { afterEach, describe, expect, test } from 'bun:test';
import { parseRemoteRuntimeLink } from '@xln/frontend/lib/utils/runtime/remoteRuntimeLink';
import { parseXlnInvoice } from '@xln/frontend/lib/utils/xlnInvoice';
import { parseXlnLoginLink } from '../../../custody/login/xln-login-message';
import { invoiceLink } from '../screens/invoice-checkout';
import {
  initializeNativeShell,
  normalizeReactNativeDeepLink,
  resetNativeShellForTests,
  subscribeNativeDeepLinks,
  type CapacitorBridge,
  type ReactNativeDeepLink,
} from './shell';

type ListenerFn = (event: Event) => void;

type FakeClassList = {
  values: Set<string>;
  add: (...tokens: string[]) => void;
};

const createFakeClassList = (): FakeClassList => {
  const values = new Set<string>();
  return {
    values,
    add: (...tokens: string[]) => {
      for (const token of tokens) values.add(token);
    },
  };
};

const installFakeBrowser = (extras: { xlnDesktop?: unknown; Capacitor?: CapacitorBridge; sessionStore?: Map<string, string> } = {}) => {
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevCustomEvent = Object.getOwnPropertyDescriptor(globalThis, 'CustomEvent');
  const prevSessionStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');

  const listeners = new Map<string, Set<ListenerFn>>();
  const dispatched: Array<{ type: string; detail: unknown }> = [];
  const htmlClasses = createFakeClassList();
  const bodyClasses = createFakeClassList();
  const store = extras.sessionStore ?? new Map<string, string>();

  class FakeCustomEvent {
    readonly type: string;
    readonly detail: unknown;
    constructor(type: string, init?: { detail?: unknown }) {
      this.type = type;
      this.detail = init?.detail;
    }
  }

  const fakeWindow = {
    ...extras,
    addEventListener(type: string, listener: ListenerFn) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: ListenerFn) {
      listeners.get(type)?.delete(listener);
    },
    dispatchEvent(event: Event) {
      const custom = event as unknown as { type: string; detail?: unknown };
      dispatched.push({ type: custom.type, detail: custom.detail });
      for (const listener of [...(listeners.get(custom.type) ?? [])]) listener(event);
      return true;
    },
  };

  Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, value: FakeCustomEvent });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: fakeWindow });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      documentElement: { classList: htmlClasses },
      body: { classList: bodyClasses },
    },
  });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { platform: 'MacIntel', userAgent: 'XLNTest' },
  });
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    },
  });

  const restore = () => {
    resetNativeShellForTests();
    if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow);
    else delete (globalThis as Record<string, unknown>)['window'];
    if (prevDocument) Object.defineProperty(globalThis, 'document', prevDocument);
    else delete (globalThis as Record<string, unknown>)['document'];
    if (prevNavigator) Object.defineProperty(globalThis, 'navigator', prevNavigator);
    else delete (globalThis as Record<string, unknown>)['navigator'];
    if (prevCustomEvent) Object.defineProperty(globalThis, 'CustomEvent', prevCustomEvent);
    else delete (globalThis as Record<string, unknown>)['CustomEvent'];
    if (prevSessionStorage) Object.defineProperty(globalThis, 'sessionStorage', prevSessionStorage);
    else delete (globalThis as Record<string, unknown>)['sessionStorage'];
  };

  return { fakeWindow, dispatched, htmlClasses, bodyClasses, restore };
};

let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
  resetNativeShellForTests();
});

describe('normalizeReactNativeDeepLink', () => {
  test('maps payment, runtime, login, and allowed React routes', () => {
    const target = `0x${'ab'.repeat(32)}`;
    expect(normalizeReactNativeDeepLink(`xln://pay/${target}?token=1&amount=5`)).toEqual({
      pathname: '/',
      search: '',
      hash: `#pay/${encodeURIComponent(`${target}?token=1&amount=5`)}`,
      requiresUnlocked: false,
    });
    expect(normalizeReactNativeDeepLink('xln://pay?amount=1')).toEqual({
      pathname: '/pay',
      search: '?amount=1',
      hash: '',
      requiresUnlocked: true,
    });
    expect(normalizeReactNativeDeepLink('xln://invoice?target=alice&amount=5')).toEqual({
      pathname: '/',
      search: '',
      hash: `#pay/${encodeURIComponent('alice?amount=5')}`,
      requiresUnlocked: false,
    });

    const runtimeLink = normalizeReactNativeDeepLink('xln://runtime?ws=wss://node.example/ws&token=xlnra1.test');
    expect(runtimeLink).toEqual({
      pathname: '/',
      search: '',
      hash: '#ws=wss%3A%2F%2Fnode.example%2Fws&token=xlnra1.test&runtime=remote',
      requiresUnlocked: false,
      isEntranceReload: true,
    });
    expect(runtimeLink).not.toBeNull();
    const parsedRuntime = parseRemoteRuntimeLink(new URL(`https://xln.finance/ui/${runtimeLink?.hash ?? ''}`));
    expect(parsedRuntime).toEqual({
      wsUrl: 'wss://node.example/ws',
      authKey: 'xlnra1.test',
    });

    expect(normalizeReactNativeDeepLink('xln://wallet')).toEqual({
      pathname: '/',
      search: '',
      hash: '',
      requiresUnlocked: true,
    });
    expect(normalizeReactNativeDeepLink('xln://app#ws=wss%3A%2F%2Fnode.example%2Fws&token=xlnra1.test&runtime=remote')).toEqual({
      pathname: '/',
      search: '',
      hash: '#ws=wss%3A%2F%2Fnode.example%2Fws&token=xlnra1.test&runtime=remote',
      requiresUnlocked: false,
      isEntranceReload: true,
    });
    const validPair = 'a'.repeat(43);
    expect(normalizeReactNativeDeepLink(`xln://app#xlnPair=${validPair}`)).toEqual({
      pathname: '/',
      search: '',
      hash: `#xlnPair=${validPair}`,
      requiresUnlocked: false,
      isEntranceReload: true,
    });
    expect(normalizeReactNativeDeepLink('xln://app#runtime-import-src=/api/runtime-import?access=admin')).toEqual({
      pathname: '/',
      search: '',
      hash: '#runtime-import-src=/api/runtime-import?access=admin',
      requiresUnlocked: false,
      isEntranceReload: true,
    });

    const loginId = 'ab'.repeat(32);
    const upperLogin = normalizeReactNativeDeepLink(`xln://xln-login#XLN-LOGIN?bridge=https%3A%2F%2Fbridge.xln.finance&id=${loginId}`);
    expect(upperLogin).toEqual({
      pathname: '/',
      search: '',
      hash: `#xln-login?bridge=https%3A%2F%2Fbridge.xln.finance&id=${loginId}`,
      requiresUnlocked: false,
    });
    expect(parseXlnLoginLink(upperLogin?.hash ?? '', 'https://xln.finance')).toEqual({
      bridge: 'https://bridge.xln.finance',
      id: loginId,
    });

    // End-to-end handle & percent-encoded target round-trip across web and iOS xln://localhost origins.
    for (const [raw, expectedHandle] of [
      ['xln://pay/alice', 'alice'],
      ['xln://pay/%40alice', 'alice'],
      ['xln://pay/%40alice?amount=5', 'alice'],
      ['xln://invoice?target=alice', 'alice'],
      ['xln://app#pay/alice', 'alice'],
    ] as const) {
      const target = normalizeReactNativeDeepLink(raw);
      expect(target).not.toBeNull();
      expect(target?.pathname).toBe('/');
      expect(target?.requiresUnlocked).toBe(false);
      for (const origin of ['https://xln.finance/ui/', 'xln://localhost/']) {
        const resolved = invoiceLink(target?.hash ?? '', origin);
        expect(resolved).not.toBeNull();
        expect(parseXlnInvoice(resolved ?? '').targetHandle).toBe(expectedHandle);
      }
    }

    expect(normalizeReactNativeDeepLink('xln://login?origin=https://bridge.xln.finance')).toEqual({
      pathname: '/',
      search: '',
      hash: '#xln-login?origin=https://bridge.xln.finance',
      requiresUnlocked: false,
    });
    expect(normalizeReactNativeDeepLink('xln://xln-login#xln-login?origin=https://bridge.xln.finance')).toEqual({
      pathname: '/',
      search: '',
      hash: '#xln-login?origin=https://bridge.xln.finance',
      requiresUnlocked: false,
    });
    expect(normalizeReactNativeDeepLink('xln://app/settings?tab=hubs#top')).toEqual({
      pathname: '/settings',
      search: '?tab=hubs',
      hash: '#top',
      requiresUnlocked: true,
    });
    expect(normalizeReactNativeDeepLink('xln://ui/manage/clauses')).toEqual({
      pathname: '/manage/clauses',
      search: '',
      hash: '',
      requiresUnlocked: true,
    });
    expect(normalizeReactNativeDeepLink('xln://app#pay/alice')).toEqual({
      pathname: '/',
      search: '',
      hash: '#pay/%40alice',
      requiresUnlocked: false,
      isEntranceReload: false,
    });
    expect(normalizeReactNativeDeepLink('xln://swap?pair=1-2')).toEqual({
      pathname: '/swap',
      search: '?pair=1-2',
      hash: '',
      requiresUnlocked: true,
    });
  });

  test('fails closed for non-xln schemes, traversal, credentials, capability query, ambiguous targets, and invalid runtime links', () => {
    expect(normalizeReactNativeDeepLink('https://xln.finance/ui/')).toBeNull();
    expect(normalizeReactNativeDeepLink('javascript:alert(1)')).toBeNull();
    expect(normalizeReactNativeDeepLink('not a url')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://app/../../etc/passwd')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://app/../../pay')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://app/%2e%2e/pay')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://pay/../../alice')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://app//pay')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://swap/extra')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://user:pass@app:8080/settings')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://app/unknown-route')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://unknown-host')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://login')).toBeNull();
    // Ambiguous dual-recipient and smuggled payment parameter links must fail closed.
    const entity = `0x${'11'.repeat(32)}`;
    expect(normalizeReactNativeDeepLink('xln://pay/alice?target=bob&amount=5')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://pay?target=alice&target=bob')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://app#pay/alice?target=bob')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://app#pay/alice?amount=1&amount=2')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://app#pay/alice?token=1&token=2')).toBeNull();
    expect(normalizeReactNativeDeepLink(`xln://pay/${entity}%3Famount%3D999999%26u%3Dattacker?amount=5&u=merchant`)).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://pay/alice%3Famount%3D999999%26u%3Dattacker?amount=5&u=merchant')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://invoice?target=alice%3Famount%3D999999&amount=5')).toBeNull();
    expect(normalizeReactNativeDeepLink(`xln://app#pay/alice&xlnPair=${'a'.repeat(43)}&k=?amount=5`)).toBeNull();
    // Capability and pairing params are forbidden in search or on gated routes.
    expect(normalizeReactNativeDeepLink('xln://app?runtime=remote&ws=wss://n/ws&token=xlnra1.x')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://ui/settings?token=xlnra1.x')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://app?xlnPair=abc')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://swap?authKey=xlnra1.x')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://swap#ws=wss://n/ws&runtime=remote')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://settings#xln-login?origin=https://a&runtime=remote&ws=wss://evil/ws&token=xlnra1.x')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://app/settings#pay/0x11&xlnPair=abc')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://xln-login#xln-login?origin=https://a&runtime=remote&ws=wss://evil/ws&token=xlnra1.x')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://app#xlnPair=bad&ws=wss://evil/ws')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://app#runtime-import-src=https://evil.example/steal')).toBeNull();
    // Invalid or smuggled runtime links fail closed.
    expect(normalizeReactNativeDeepLink('xln://runtime')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://runtime#pay/alice')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://runtime?ws=wss://n/ws#extra')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://runtime?ws=https://n/ws')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://runtime?ws=wss://n/ws&token=bad')).toBeNull();
  });
});

describe('initializeNativeShell', () => {
  test('plain web browser is a clean no-op', async () => {
    const env = installFakeBrowser();
    cleanup = env.restore;

    expect(await initializeNativeShell()).toBe('web');
    expect(env.htmlClasses.values.size).toBe(0);
    expect(env.dispatched).toHaveLength(0);
  });

  test('desktop Electron shell adds classes, buffers cold-start link, avoids recursion, and is idempotent', async () => {
    const env = installFakeBrowser({ xlnDesktop: { platform: 'desktop' } });
    cleanup = env.restore;

    const [first, second] = await Promise.all([initializeNativeShell(), initializeNativeShell()]);
    expect(first).toBe('desktop');
    expect(second).toBe('desktop');
    expect([...env.htmlClasses.values]).toEqual(['xln-native-shell', 'xln-desktop-shell']);
    expect([...env.bodyClasses.values]).toEqual(['xln-native-shell', 'xln-desktop-shell']);
    expect(env.dispatched.filter(entry => entry.type === 'xln-native-ready')).toHaveLength(1);

    // Cold-start deep link arrives before React subscribes.
    env.fakeWindow.dispatchEvent(new CustomEvent('xln-native-deeplink', { detail: { url: 'xln://pay?amount=7' } }) as unknown as Event);
    // Already-normalized event with `next` must be ignored (no recursion).
    env.fakeWindow.dispatchEvent(new CustomEvent('xln-native-deeplink', {
      detail: { url: 'xln://swap', next: '/swap' },
    }) as unknown as Event);

    const received: ReactNativeDeepLink[] = [];
    const unsubscribe = subscribeNativeDeepLinks(target => received.push(target));
    expect(received).toEqual([{ pathname: '/pay', search: '?amount=7', hash: '', requiresUnlocked: true }]);
    unsubscribe();
  });

  test('Capacitor iOS/Android shell bridges plugins, launch URL, push tokens, wakes, and errors', async () => {
    const calls: string[] = [];
    const pluginListeners = new Map<string, (payload: unknown) => void>();
    const removed: string[] = [];
    let pushShouldThrow = false;

    const cap: CapacitorBridge = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      PluginHeaders: [
        { name: 'SplashScreen' },
        { name: 'StatusBar' },
        { name: 'Keyboard' },
        { name: 'Device' },
        { name: 'App' },
        { name: 'PushNotifications' },
        { name: 'LocalNotifications' },
        { name: 'Preferences' },
        { name: 'Haptics' },
      ],
      Plugins: {
        App: {
          async getLaunchUrl() {
            calls.push('App.getLaunchUrl');
            return { url: 'xln://receive' };
          },
        },
        Device: {
          async getInfo() {
            calls.push('Device.getInfo');
            return { model: 'iPhone' };
          },
        },
        Preferences: {
          async get(options?: unknown) {
            calls.push(`Preferences.get:${JSON.stringify(options)}`);
            return { value: '1' };
          },
        },
        PushNotifications: {
          async requestPermissions() {
            calls.push('PushNotifications.requestPermissions');
            if (pushShouldThrow) throw new Error('PERMISSION_DENIED');
            return { receive: 'granted' };
          },
          async register() {
            calls.push('PushNotifications.register');
            return {};
          },
        },
      },
      async nativePromise(pluginName, methodName, options) {
        calls.push(`${pluginName}.${methodName}:${JSON.stringify(options ?? null)}`);
        return {};
      },
      addListener(pluginName, eventName, listener) {
        const key = `${pluginName}.${eventName}`;
        pluginListeners.set(key, listener);
        return {
          remove: () => {
            removed.push(key);
          },
        };
      },
    };

    const env = installFakeBrowser({ Capacitor: cap });
    cleanup = env.restore;

    expect(await initializeNativeShell()).toBe('ios');
    expect([...env.htmlClasses.values]).toEqual(['xln-native-shell']);
    expect(calls).toContain('SplashScreen.hide:null');
    expect(calls).toContain('StatusBar.setStyle:{"style":"DARK"}');
    expect(calls).toContain('StatusBar.setBackgroundColor:{"color":"#09090b"}');
    expect(calls).toContain('Keyboard.setAccessoryBarVisible:{"isVisible":false}');
    expect(calls).toContain('PushNotifications.requestPermissions');
    expect(calls).toContain('PushNotifications.register');
    expect(calls).toContain('Haptics.impact:{"style":"LIGHT"}');

    const ready = env.dispatched.find(entry => entry.type === 'xln-native-ready');
    expect(ready?.detail).toEqual({ platform: 'ios', device: { model: 'iPhone' } });

    const routed: ReactNativeDeepLink[] = [];
    subscribeNativeDeepLinks(target => routed.push(target));
    expect(routed).toEqual([{ pathname: '/receive', search: '', hash: '', requiresUnlocked: true }]);

    pluginListeners.get('App.appUrlOpen')?.({ url: 'xln://pay/alice?amount=3' });
    pluginListeners.get('PushNotifications.registration')?.({ value: 'tok-ios-1' });
    pluginListeners.get('PushNotifications.pushNotificationReceived')?.({ id: 'n1' });
    pluginListeners.get('PushNotifications.pushNotificationActionPerformed')?.({
      notification: { data: { url: 'xln://lend' } },
    });
    pluginListeners.get('LocalNotifications.localNotificationActionPerformed')?.({ id: 'l1' });

    expect(routed).toHaveLength(3);
    expect(routed[1]).toEqual({ pathname: '/', search: '', hash: '#pay/alice%3Famount%3D3', requiresUnlocked: false });
    expect(routed[2]).toEqual({ pathname: '/lend', search: '', hash: '', requiresUnlocked: true });
    expect(env.dispatched.find(entry => entry.type === 'xln-native-push-token')?.detail).toEqual({
      value: 'tok-ios-1',
      platform: 'ios',
    });
    expect(env.dispatched.filter(entry => entry.type === 'xln-native-payment-wake')).toHaveLength(3);

    resetNativeShellForTests();
    expect(removed).toContain('App.appUrlOpen');

    pushShouldThrow = true;
    env.dispatched.length = 0;
    expect(await initializeNativeShell()).toBe('ios');
    expect(env.dispatched.find(entry => entry.type === 'xln-native-notification-status')?.detail).toEqual({
      status: 'error',
      error: 'PERMISSION_DENIED',
    });
  });

  test('consumes App.getLaunchUrl only once per WebView session and tolerates rejecting plugin listeners', async () => {
    let launchReads = 0;
    const cap: CapacitorBridge = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      PluginHeaders: [{ name: 'App' }, { name: 'PushNotifications' }],
      Plugins: {
        App: {
          async getLaunchUrl() {
            launchReads += 1;
            return { url: 'xln://runtime?ws=wss://node.example/ws&token=xlnra1.test' };
          },
          addListener() {
            return { remove: () => undefined };
          },
        },
        PushNotifications: {
          async addListener() {
            throw new Error('PLUGIN_LISTENER_FAILED');
          },
        },
      },
    };
    const sessionStore = new Map<string, string>();
    const env = installFakeBrowser({ Capacitor: cap, sessionStore });
    cleanup = env.restore;

    expect(await initializeNativeShell()).toBe('android');
    expect(launchReads).toBe(1);
    const first: ReactNativeDeepLink[] = [];
    const unsub1 = subscribeNativeDeepLinks(target => first.push(target));
    expect(first).toHaveLength(1);
    expect(first[0]?.isEntranceReload).toBe(true);
    unsub1();

    // Simulate WebView reload: JS module resets, sessionStorage persists -> no second launch delivery.
    resetNativeShellForTests();
    expect(await initializeNativeShell()).toBe('android');
    expect(launchReads).toBe(1);
    const second: ReactNativeDeepLink[] = [];
    subscribeNativeDeepLinks(target => second.push(target));
    expect(second).toHaveLength(0);
    // Only a boolean sentinel is stored in sessionStorage, never the capability token.
    expect([...sessionStore.values()].join(' ')).not.toContain('xlnra1');
  });

  test('fails closed on reload launch URLs when sessionStorage throws, while allowing non-reload links', async () => {
    const prevSessionStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
    let currentLaunchUrl = 'xln://runtime?ws=wss://node.example/ws&token=xlnra1.test';
    const app: { open: ((payload: unknown) => void) | null } = { open: null };
    const cap: CapacitorBridge = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      PluginHeaders: [{ name: 'App' }],
      Plugins: {
        App: {
          async getLaunchUrl() {
            app.open?.({ url: currentLaunchUrl });
            return { url: currentLaunchUrl };
          },
          addListener(eventName, listener) {
            if (eventName === 'appUrlOpen') app.open = listener;
            return { remove: () => undefined };
          },
        },
      },
    };
    const env = installFakeBrowser({ Capacitor: cap });
    cleanup = () => {
      env.restore();
      if (prevSessionStorage) Object.defineProperty(globalThis, 'sessionStorage', prevSessionStorage);
    };
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      value: {
        getItem() { throw new Error('STORAGE_BLOCKED'); },
        setItem() { throw new Error('STORAGE_BLOCKED'); },
        removeItem() { throw new Error('STORAGE_BLOCKED'); },
      },
    });

    const received: ReactNativeDeepLink[] = [];
    subscribeNativeDeepLinks(target => received.push(target));

    expect(await initializeNativeShell()).toBe('ios');
    expect(received).toHaveLength(0);

    resetNativeShellForTests();
    subscribeNativeDeepLinks(target => received.push(target));
    currentLaunchUrl = 'xln://receive';
    expect(await initializeNativeShell()).toBe('ios');
    expect(received).toEqual([{ pathname: '/receive', search: '', hash: '', requiresUnlocked: true }]);
  });

  test('deduplicates launch URL symmetrically across appUrlOpen <-> getLaunchUrl during startup', async () => {
    const app: { open: ((payload: unknown) => void) | null } = { open: null };
    const sharedUrl = 'xln://receive';
    const cap: CapacitorBridge = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      PluginHeaders: [{ name: 'App' }],
      Plugins: {
        App: {
          addListener(eventName, listener) {
            if (eventName === 'appUrlOpen') app.open = listener;
            return { remove: () => undefined };
          },
          async getLaunchUrl() {
            app.open?.({ url: sharedUrl });
            return { url: sharedUrl };
          },
        },
      },
    };
    const env = installFakeBrowser({ Capacitor: cap });
    cleanup = env.restore;

    const received: ReactNativeDeepLink[] = [];
    subscribeNativeDeepLinks(target => received.push(target));
    expect(await initializeNativeShell()).toBe('ios');
    expect(received).toEqual([{ pathname: '/receive', search: '', hash: '', requiresUnlocked: true }]);

    // After startup completes, a subsequent explicit user deep link to the same URL still delivers.
    app.open?.({ url: sharedUrl });
    expect(received).toHaveLength(2);
  });

  test('deduplicates getLaunchUrl followed by appUrlOpen during startup', async () => {
    const app: { open: ((payload: unknown) => void) | null } = { open: null };
    const sharedUrl = 'xln://lend';
    const cap: CapacitorBridge = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      PluginHeaders: [{ name: 'App' }, { name: 'Haptics' }],
      Plugins: {
        App: {
          addListener(eventName, listener) {
            if (eventName === 'appUrlOpen') app.open = listener;
            return { remove: () => undefined };
          },
          async getLaunchUrl() {
            return { url: sharedUrl };
          },
        },
        Haptics: {
          async impact() {
            app.open?.({ url: sharedUrl });
            return {};
          },
        },
      },
    };
    const env = installFakeBrowser({ Capacitor: cap });
    cleanup = env.restore;

    const received: ReactNativeDeepLink[] = [];
    subscribeNativeDeepLinks(target => received.push(target));
    expect(await initializeNativeShell()).toBe('ios');
    expect(received).toEqual([{ pathname: '/lend', search: '', hash: '', requiresUnlocked: true }]);
  });

  test('ends startup dedup phase in finally even when listener setup throws', async () => {
    const app: { open: ((payload: unknown) => void) | null } = { open: null };
    const sharedUrl = 'xln://receive';
    const cap: CapacitorBridge = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      isPluginAvailable(name) {
        if (name === 'PushNotifications') throw new Error('PLUGIN_PROBE_FAILED');
        return name === 'App';
      },
      Plugins: {
        App: {
          addListener(eventName, listener) {
            if (eventName === 'appUrlOpen') app.open = listener;
            return { remove: () => undefined };
          },
          async getLaunchUrl() {
            return { url: sharedUrl };
          },
        },
      },
    };
    const env = installFakeBrowser({ Capacitor: cap });
    cleanup = env.restore;

    const received: ReactNativeDeepLink[] = [];
    subscribeNativeDeepLinks(target => received.push(target));
    await expect(initializeNativeShell()).rejects.toThrow('PLUGIN_PROBE_FAILED');
    expect(received).toEqual([{ pathname: '/receive', search: '', hash: '', requiresUnlocked: true }]);

    // startup.active was cleared in finally so later explicit links deliver normally.
    app.open?.({ url: sharedUrl });
    expect(received).toHaveLength(2);
  });
});
