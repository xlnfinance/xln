import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { XLN_EXTENSION_ORIGIN } from '../../core/support/site-origin';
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
