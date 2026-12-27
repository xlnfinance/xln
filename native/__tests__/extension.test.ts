import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { XLN_EXTENSION_ORIGIN } from '../../core/support/site-origin';
import { createInvoiceLink } from '../../packages/sdk';
import { FILE_LIST, packageFiles, packExtension, packForStore, PUBLIC_SITE, zipExtension } from '../../scripts/native/extension';

const ROOT = resolve(import.meta.dir, '../..');
const SHELL = join(ROOT, 'native/extension');
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true }); });

const sha256 = (bytes: string | Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

/** The real page of the wallet, with the names that a build gives to its files. */
function build(page = readFileSync(join(ROOT, 'ui/index.html'), 'utf8')) {
	const root = mkdtempSync(join(tmpdir(), 'xln-extension-'));
	roots.push(root);
	const wallet = join(root, 'wallet');
	mkdirSync(join(wallet, 'assets'), { recursive: true });
	mkdirSync(join(wallet, 'ui2'));
	const files = {
		'index.html': page.replace('/src/main.tsx', '/ui/assets/main.js'),
		'release.json': JSON.stringify({ version: '1.2.3', commit: 'a'.repeat(40), committedAt: 1_798_142_500_000 }),
		'assets/main.js': 'wallet', 'assets/main.js.map': 'map', 'runtime.js': 'core', 'account-worker.js': 'worker',
		'offline-worker.js': 'offline', 'ui2/index.html': 'ledger',
	};
	for (const [name, text] of Object.entries(files)) writeFileSync(join(wallet, name), text);
	const pack = (name: string) => {
		const out = join(root, name);
		return { out, checksum: packExtension({ shell: SHELL, wallet, out, site: PUBLIC_SITE }) };
	};
	return { root, pack };
}

test('Chrome gives this key the one origin that the servers know', () => {
	const key = Buffer.from(json(join(SHELL, 'manifest.json')).key, 'base64');
	const id = sha256(key).slice(0, 32).replace(/./g, digit => String.fromCharCode(97 + parseInt(digit, 16)));
	expect(XLN_EXTENSION_ORIGIN).toBe(`chrome-extension://${id}`);
});

test('the package asks for four permissions, no site and no remote code', () => {
	const manifest = json(join(SHELL, 'manifest.json'));
	expect(manifest.version).toBe(readFileSync(join(ROOT, 'VERSION'), 'utf8').trim());
	expect(manifest.permissions).toEqual(['alarms', 'offscreen', 'sidePanel', 'unlimitedStorage']);
	for (const field of ['host_permissions', 'optional_permissions', 'optional_host_permissions', 'content_scripts', 'web_accessible_resources', 'update_url'])
		expect(manifest).not.toHaveProperty(field);
	expect(manifest.externally_connectable).toEqual({ matches: [`${PUBLIC_SITE}/*`] });
	const csp = manifest.content_security_policy.extension_pages;
	expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval';");
	expect(csp).toContain("worker-src 'self';");
	expect(csp).not.toContain("'unsafe-eval'");
});

test('the page keeps the wallet and gets its scripts only from the package', () => {
	const { out } = build().pack('one');
	const page = readFileSync(join(out, 'ui/index.html'), 'utf8');
	const scripts = [...page.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)];
	expect(scripts.map(([, attributes]) => /src="([^"]*)"/.exec(attributes!)?.[1])).toEqual(['/page.js', '/theme.js', '/ui/assets/main.js']);
	expect(scripts.every(([, , body]) => body === '')).toBe(true);
	expect(page).toContain(`<meta name="xln-site" content="${PUBLIC_SITE}" />`);
	expect(readFileSync(join(out, 'theme.js'), 'utf8')).toContain("localStorage.getItem('xln-ui-theme')");
	expect(packageFiles(out)).toEqual([
		'files.sha256', 'icons/128.png', 'icons/16.png', 'icons/32.png', 'icons/48.png', 'manifest.json', 'page.js',
		'service-worker.js', 'theme.js', 'ui/assets/main.js', 'ui/index.html', 'ui/release.json',
	]);
});

test('a page with another inline script is refused, because Chrome would not run it', () => {
	const page = '<head><script>a()</script><script>b()</script></head>';
	expect(() => build(page).pack('one')).toThrow('EXTENSION_INLINE_SCRIPTS:2');
});

test('the same files give the same checksum and the same archive', () => {
	const { root, pack } = build();
	const [one, two] = [pack('one'), pack('two')];
	expect(one.checksum).toBe(two.checksum);
	expect(one.checksum).toBe(sha256(readFileSync(join(one.out, FILE_LIST))));
	const digest = zipExtension(one.out, join(root, 'one.zip'));
	expect(zipExtension(two.out, join(root, 'two.zip'))).toBe(digest);
	expect(readFileSync(join(root, 'one.zip.sha256'), 'utf8')).toBe(`${digest}  one.zip\n`);
});

test('the store package differs only in the key that the store itself gives', () => {
	const { root, pack } = build();
	const { out } = pack('one');
	const store = join(root, 'store');
	packForStore(out, store);
	const { key, ...rest } = json(join(out, 'manifest.json'));
	expect(key).toBeString();
	expect(json(join(store, 'manifest.json'))).toEqual(rest);
	const list = (dir: string) => readFileSync(join(dir, FILE_LIST), 'utf8').split('\n').filter(line => !line.endsWith('  manifest.json'));
	expect(list(store)).toEqual(list(out));
});

function loadServiceWorkerHarness(options?: {
	contexts?: Array<{ documentUrl: string }>;
	getContextsImpl?: () => Promise<Array<{ documentUrl: string }>>;
}) {
	const listeners = {
		installed: [] as Array<() => void>,
		startup: [] as Array<() => void>,
		alarm: [] as Array<() => void>,
		message: [] as Array<(count: unknown) => void>,
		external: [] as Array<(message: unknown, sender: unknown, reply: (value: unknown) => void) => void>,
		fetch: [] as Array<(event: { request: { url: string; mode: string }; respondWith: (p: Promise<Response>) => void }) => void>,
	};
	const origin = 'chrome-extension://testextensionid';
	const calls = {
		panelBehavior: [] as unknown[],
		alarms: [] as Array<{ name: string; info: unknown }>,
		offscreenCreated: [] as unknown[],
		offscreenClosed: 0,
		badges: [] as unknown[],
		tabs: [] as unknown[],
		fetched: [] as string[],
	};
	const openContexts = options?.contexts ?? [];
	const mockChrome = {
		runtime: {
			getURL: (path: string) => `${origin}/${path}`,
			getManifest: () => ({ version: '0.1.31' }),
			getContexts: options?.getContextsImpl ?? (async () => openContexts),
			onInstalled: { addListener: (fn: () => void) => listeners.installed.push(fn) },
			onStartup: { addListener: (fn: () => void) => listeners.startup.push(fn) },
			onMessage: { addListener: (fn: (count: unknown) => void) => listeners.message.push(fn) },
			onMessageExternal: {
				addListener: (fn: (message: unknown, sender: unknown, reply: (value: unknown) => void) => void) =>
					listeners.external.push(fn),
			},
		},
		sidePanel: { setPanelBehavior: async (arg: unknown) => { calls.panelBehavior.push(arg); } },
		alarms: {
			create: async (name: string, info: unknown) => { calls.alarms.push({ name, info }); },
			onAlarm: { addListener: (fn: () => void) => listeners.alarm.push(fn) },
		},
		offscreen: {
			createDocument: async (arg: unknown) => { calls.offscreenCreated.push(arg); },
			closeDocument: async () => { calls.offscreenClosed += 1; },
		},
		action: { setBadgeText: async (arg: unknown) => { calls.badges.push(arg); } },
		tabs: { create: async (arg: unknown) => { calls.tabs.push(arg); } },
	};
	const mockSelf = {
		addEventListener: (event: string, fn: (event: { request: { url: string; mode: string }; respondWith: (p: Promise<Response>) => void }) => void) => {
			if (event === 'fetch') listeners.fetch.push(fn);
		},
	};
	const mockFetch = async (url: string) => {
		calls.fetched.push(url);
		return new Response('wallet-html');
	};
	// Bun's WHATWG URL reports origin "null" for chrome-extension://; Chromium reports the extension origin.
	const ChromiumURL = class extends URL {
		override get origin(): string {
			return this.protocol === 'chrome-extension:' ? `${this.protocol}//${this.hostname}` : super.origin;
		}
	};
	const source = readFileSync(join(SHELL, 'service-worker.js'), 'utf8');
	const run = new Function('chrome', 'self', 'location', 'fetch', 'URL', 'URLSearchParams', source);
	run(mockChrome, mockSelf, { origin }, mockFetch, ChromiumURL, URLSearchParams);
	return { listeners, calls, origin };
}

test('service worker lifecycle manages panel, alarm, offscreen deduplication, and SPA navigation fallback', async () => {
	let resolveContexts: (value: Array<{ documentUrl: string }>) => void = () => undefined;
	const contextsGate = new Promise<Array<{ documentUrl: string }>>(resolve => { resolveContexts = resolve; });
	let contextCalls = 0;
	const h = loadServiceWorkerHarness({
		getContextsImpl: () => {
			contextCalls += 1;
			return contextsGate;
		},
	});
	h.listeners.installed[0]?.();
	h.listeners.startup[0]?.();
	h.listeners.alarm[0]?.();
	resolveContexts([]);
	await Bun.sleep(0);
	expect(contextCalls).toBe(1);
	expect(h.calls.panelBehavior).toEqual([{ openPanelOnActionClick: true }]);
	expect(h.calls.alarms).toHaveLength(2);
	expect(h.calls.alarms[0]).toEqual({ name: 'hidden-page', info: { periodInMinutes: 1 } });
	expect(h.calls.offscreenCreated).toHaveLength(1);
	expect(h.calls.offscreenCreated[0]).toMatchObject({ url: 'ui/index.html?gate=1&hidden', reasons: ['WORKERS'] });

	const existing = loadServiceWorkerHarness({
		contexts: [{ documentUrl: 'chrome-extension://testextensionid/ui/index.html?gate=1&hidden' }],
	});
	existing.listeners.startup[0]?.();
	await Bun.sleep(0);
	expect(existing.calls.offscreenClosed).toBe(0);
	expect(existing.calls.offscreenCreated).toHaveLength(0);

	const stale = loadServiceWorkerHarness({
		contexts: [{ documentUrl: 'chrome-extension://testextensionid/old.html' }],
	});
	stale.listeners.alarm[0]?.();
	await Bun.sleep(0);
	expect(stale.calls.offscreenClosed).toBe(1);
	expect(stale.calls.offscreenCreated).toHaveLength(1);

	const fetchResult: { response: Promise<Response> | null } = { response: null };
	h.listeners.fetch[0]?.({
		request: { url: `${h.origin}/ui/pay`, mode: 'navigate' },
		respondWith: promise => { fetchResult.response = promise; },
	});
	expect(fetchResult.response).not.toBeNull();
	if (fetchResult.response) expect(await (await fetchResult.response).text()).toBe('wallet-html');
	expect(h.calls.fetched).toEqual([`${h.origin}/ui/index.html`]);

	for (const request of [
		{ url: `${h.origin}/ui/index.html`, mode: 'navigate' },
		{ url: `${h.origin}/ui/assets/main.js`, mode: 'cors' },
		{ url: 'https://example.com/ui/pay', mode: 'navigate' },
	]) {
		let intercepted = false;
		h.listeners.fetch[0]?.({ request, respondWith: () => { intercepted = true; } });
		expect(intercepted).toBe(false);
	}
});

test('service worker validates badge counts and external pay links against smuggling and capability injection', () => {
	const h = loadServiceWorkerHarness();
	for (const valid of [3, 0]) h.listeners.message[0]?.(valid);
	for (const invalid of [-1, 1.5, '3', null, Number.NaN]) h.listeners.message[0]?.(invalid);
	expect(h.calls.badges).toEqual([{ text: '3' }, { text: '' }]);

	const replies: unknown[] = [];
	const send = (message: unknown) => h.listeners.external[0]?.(message, {}, reply => replies.push(reply));
	const sdkLink = createInvoiceLink({
		recipientEntityId: `0x${'11'.repeat(32)}`,
		tokenId: 1,
		amount: '5',
		description: 'coffee & tea',
		baseUrl: 'https://xln.finance',
	});
	const sdkHash = new URL(sdkLink).hash;
	send({ type: 'hello' });
	send({ type: 'pay', hash: sdkHash });
	send({ type: 'pay', hash: '#PAY/alice?amount=5&token=1' });
	send({ type: 'pay', hash: '#pay/%40alice?amount=5' });
	send({ type: 'pay', hash: '#pay/bob' });
	expect(replies).toEqual([
		{ version: '0.1.31' },
		{ opened: true },
		{ opened: true },
		{ opened: true },
		{ opened: true },
	]);
	expect(h.calls.tabs).toEqual([
		{ url: `${h.origin}/ui/index.html${sdkHash}` },
		{ url: `${h.origin}/ui/index.html#pay/${encodeURIComponent('alice?amount=5&token=1')}` },
		{ url: `${h.origin}/ui/index.html#pay/${encodeURIComponent('@alice?amount=5')}` },
		{ url: `${h.origin}/ui/index.html#pay/${encodeURIComponent('@bob')}` },
	]);

	for (const badHash of [
		'',
		'#pay/',
		'#pay/..',
		'#pay/.',
		'#pay/a/b',
		'#pay/alice%2fbob',
		'#pay/alice%2fbob?amount=5',
		'#pay/%2e%2e?amount=5',
		'#pay/alice%5cbob?amount=5',
		'#pay/alice%20bob?amount=5',
		'#pay/alice%23frag',
		'#pay/alice%00',
		'#pay/alice%0a',
		`#pay/${encodeURIComponent('0x' + '11'.repeat(32) + '?token=1&amount=5&desc=a%00b')}`,
		`#pay/${encodeURIComponent('0x' + '11'.repeat(32) + '?token=1&amount=5&desc=a%0ab')}`,
		`#pay/${encodeURIComponent('0x' + '11'.repeat(32) + '?desc=hi&amount=1&amount=9')}`,
		`#pay/${encodeURIComponent('0x' + '11'.repeat(32) + '?token=xlnra1.cap')}`,
		`#pay/${encodeURIComponent('0x' + '11'.repeat(32) + '?desc=a&desc=b')}`,
		`#pay/${encodeURIComponent('0x' + '11'.repeat(32) + '?u=1&u=2')}`,
		`#pay/${encodeURIComponent('0x' + '11'.repeat(32) + '?jId=1&jId=2')}`,
		`#pay/${encodeURIComponent('0x' + '11'.repeat(32) + '?every=1&every=2')}`,
		`#pay/${encodeURIComponent('0x' + '11'.repeat(32) + '?a=1?b=2')}`,
		'#pay/0x1111?desc=hi%26amount%3D999999',
		'#pay/alice?amount=1&amount=9',
		'#pay/alice?Amount=1&amount=9',
		'#pay/alice?token=1&token=2',
		'#pay/alice?target=bob',
		'#pay/alice?xlnPair=1',
		'#pay/alice?XlnPair=1',
		'#pay/alice?runtime=wss://evil',
		'#pay/alice?authKey=secret',
		'#pay/%E0%A4%A',
		'#pay/alice?desc=%E0%A4%A',
		'#pay/alice\n',
		'#pay/alice\\bob',
		'#pay/alice bob',
		`#pay/${'a'.repeat(4096)}`,
		'#other/alice',
	]) {
		send({ type: 'pay', hash: badHash });
	}
	expect(h.calls.tabs).toHaveLength(4);
	expect(replies).toHaveLength(5);
});
