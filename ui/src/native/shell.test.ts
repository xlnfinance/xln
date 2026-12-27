import { afterEach, describe, expect, test } from 'bun:test';
import { parseRemoteRuntimeLink } from '@xln/frontend/lib/utils/runtime/remoteRuntimeLink';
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

const installFakeBrowser = (extras: { xlnDesktop?: unknown; Capacitor?: CapacitorBridge } = {}) => {
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevCustomEvent = Object.getOwnPropertyDescriptor(globalThis, 'CustomEvent');

  const listeners = new Map<string, Set<ListenerFn>>();
  const dispatched: Array<{ type: string; detail: unknown }> = [];
  const htmlClasses = createFakeClassList();
  const bodyClasses = createFakeClassList();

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
    });
    expect(runtimeLink).not.toBeNull();
    const parsedRuntime = parseRemoteRuntimeLink(new URL(`https://xln.finance/ui/${runtimeLink?.hash ?? ''}`));
    expect(parsedRuntime).toEqual({
      wsUrl: 'wss://node.example/ws',
      authKey: 'xlnra1.test',
    });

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
      hash: '#pay/alice',
      requiresUnlocked: false,
    });
    expect(normalizeReactNativeDeepLink('xln://swap?pair=1-2')).toEqual({
      pathname: '/swap',
      search: '?pair=1-2',
      hash: '',
      requiresUnlocked: true,
    });
  });

  test('fails closed for non-xln schemes, traversal, and unknown routes', () => {
    expect(normalizeReactNativeDeepLink('https://xln.finance/ui/')).toBeNull();
    expect(normalizeReactNativeDeepLink('javascript:alert(1)')).toBeNull();
    expect(normalizeReactNativeDeepLink('not a url')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://app/../../etc/passwd')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://app//pay')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://app/unknown-route')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://unknown-host')).toBeNull();
    expect(normalizeReactNativeDeepLink('xln://login')).toBeNull();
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
});
