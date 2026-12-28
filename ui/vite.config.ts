import { defineConfig, type Plugin, type ViteDevServer } from 'vite';
import react from '@vitejs/plugin-react';
import { ledgerDevEntry } from './tools/ledger-dev.ts';
import { hostedWalletPreview } from './tools/hosted-wallet-preview.ts';
import { XLN_EXTENSION_ORIGIN } from '../core/support/site-origin.ts';
import { offlineCopy, runtimeDigest } from './tools/offline-copy.ts';
import { publicRecordings } from './tools/public-recordings.ts';
import { releaseRecord } from './tools/release-record.ts';
import { createReadStream, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Bundles the wallet loads at runtime: the core API and the account worker. */
const RUNTIME_BUNDLES = new Set(['/runtime.js', '/account-worker.js']);
const RUNTIME_BUNDLE_WAIT_MS = 90_000;

/**
 * Inside `bun run dev` the repo's runtime role rebuilds one bundle pair into
 * frontend/static on every core edit. Serve that pair here instead of a second
 * copy so the wallet and observer always run the same core; a request that arrives while
 * the first build is still running waits for the file rather than failing.
 */
function sharedRuntimeBundle(dir: string, base: string): Plugin {
	const install = (server: Pick<ViteDevServer, 'middlewares'>): void => {
			server.middlewares.use((req, res, next) => {
				const requestPath = new URL(req.url ?? '/', 'http://localhost').pathname;
				const pathname = base !== '/' && requestPath.startsWith(base) ? '/' + requestPath.slice(base.length) : requestPath;
				if (!RUNTIME_BUNDLES.has(pathname)) return next();
				const file = join(dir, pathname.slice(1));
				const deadline = Date.now() + RUNTIME_BUNDLE_WAIT_MS;
				const serve = (): void => {
					if (existsSync(file)) {
						res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
						res.setHeader('Cache-Control', 'no-store');
						createReadStream(file).pipe(res);
						return;
					}
					if (Date.now() > deadline) {
						res.statusCode = 503;
						res.end(`RUNTIME_BUNDLE_NOT_BUILT:${file}`);
						return;
					}
					setTimeout(serve, 250);
				};
				serve();
			});
	};
	return {
		name: 'xln-shared-runtime-bundle',
		configureServer: install,
		configurePreviewServer: install,
	};
}

const sharedBundleDir = process.env['XLN_UI_RUNTIME_BUNDLE_DIR'];
const walletArtifactDir = process.env['XLN_LOCAL_PROD_SMOKE_WALLET_ARTIFACT_DIR'];

/** Path prefix the hosted build lives under (xln.finance/ui/). The dev gateway sets the same prefix; standalone test stands may set their own base. */
const configuredBase = process.env['XLN_UI_BASE'];
/**
 * Dev only: the stack this dev server resolves to, exactly like frontend/vite.config.ts.
 * `bun run dev` exports API_PORT (the local orchestrator); XLN_UI_STACK_ORIGIN overrides it
 * (e.g. https://xln.finance). Without either the page has no API and the Gate offers the sandbox only.
 */
const stackOrigin = process.env['XLN_UI_STACK_ORIGIN'] ?? (process.env['API_PORT'] ? `http://127.0.0.1:${process.env['API_PORT']}` : '');

const publicDir = fileURLToPath(new URL('./public', import.meta.url));
const mobileSiteMetaOrigin = process.env['XLN_UI_MOBILE_SITE']?.trim() || '';

/** Inject the Capacitor mobile site origin into index.html before offlineCopy computes its SHA-256 manifest. */
function mobileSiteMeta(origin: string): Plugin {
	const parsed = new URL(origin);
	if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname))) {
		throw new Error(`MOBILE_SITE_META_INVALID_ORIGIN:${origin}`);
	}
	const validated = parsed.origin;
	return {
		name: 'xln-mobile-site-meta',
		transformIndexHtml(html) {
			if (/<meta\s+name="xln-site"/i.test(html)) return html;
			return {
				html,
				tags: [{ tag: 'meta', attrs: { name: 'xln-site', content: validated }, injectTo: 'head' }],
			};
		},
	};
}

export default defineConfig(({ command, mode }) => {
	// The iPhone app carries its own files and is never half a release.
	const bundleDir = sharedBundleDir ?? publicDir;
	const runtimeVersion = command === 'build' && mode !== 'ios' ? runtimeDigest(bundleDir) : '';
	const base = configuredBase ?? (mode === 'ui2' ? '/ui2/' : '/');
	const runtimeDir = sharedBundleDir ?? (mode === 'ui2' ? publicDir : undefined);
	return {
		...(mode === 'ui2' ? { root: fileURLToPath(new URL('./ui2', import.meta.url)), publicDir: '../public' } : {}),
		...(mode === 'ios' ? { root: fileURLToPath(new URL('./native', import.meta.url)), publicDir: '../public' } : {}),
		base,
		// A TLS stack (xln.finance) cannot be WebSocket-proxied by this dev server; the wallet dials its relay directly.
		// The wallet compiles ../core from source, so the browser process shim in
		// core/support/process/runtime-process.ts needs the same build-time NODE_ENV
		// that scripts/build-runtime.sh injects into the prebuilt runtime bundle the
		// SvelteKit wallet loads. Without it the shim has no value to carry and the
		// page boots with dev semantics.
		define: {
			__XLN_UI_DIAGNOSTICS__: JSON.stringify(process.env['XLN_UI_DIAGNOSTICS'] === '1'),
			__XLN_STACK_ORIGIN__: JSON.stringify(stackOrigin),
			__XLN_RUNTIME_DIGEST__: JSON.stringify(runtimeVersion),
			'process.env.NODE_ENV': JSON.stringify(process.env['NODE_ENV'] ?? 'development'),
		},
		plugins: [react(), publicRecordings(), ...(mobileSiteMetaOrigin && mode !== 'ui2' && mode !== 'ios' && !base.startsWith('/ui') ? [mobileSiteMeta(mobileSiteMetaOrigin)] : []), ...(walletArtifactDir ? [hostedWalletPreview(walletArtifactDir)] : []), ...(mode === 'ui2' || mode === 'ios' ? [] : [ledgerDevEntry()]), ...(runtimeDir ? [sharedRuntimeBundle(runtimeDir, base)] : []), ...(runtimeVersion ? [offlineCopy(bundleDir, runtimeVersion), releaseRecord()] : [])],
		server: {
			port: 5183,
			strictPort: true,
			// Packaged iOS code has a stable custom origin. Keep Vite's loopback origins
			// and permit this origin's preflight, and that of the Chrome extension, before the existing API/RPC proxy.
			cors: { origin: [/^https?:\/\/(?:(?:[^:]+\.)?localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/, 'xln://localhost', XLN_EXTENSION_ORIGIN] },
			...(stackOrigin
				? {
						proxy: {
							'/api': { target: stackOrigin, changeOrigin: true, secure: false },
							'/rpc': { target: stackOrigin, changeOrigin: true, secure: false },
							// The relay derives its hello audience from the request Host; keep the browser's own.
							'/relay': { target: stackOrigin, ws: true, changeOrigin: false, secure: false },
							'/ws': { target: stackOrigin, ws: true, changeOrigin: false, secure: false },
						},
					}
				: {}),
			fs: {
				// brainvault workers, runtime types and shared frontend logic live one level up.
				allow: ['..', fileURLToPath(new URL('../frontend/static/img/dollar.jpg', import.meta.url))],
			},
		},
		preview: {
			port: 5184,
			strictPort: true,
		},
		resolve: {
			// The table is drawn by shared code in ../frontend, which has its own copy; two copies do not know each other's objects.
			dedupe: ['three'],
			alias: {
				// Browser LevelDB needs EventEmitter; resolve the declared wallet dependency,
				// including when the importing core source lives above ui/node_modules.
				events: fileURLToPath(new URL('./node_modules/events/events.js', import.meta.url)),
				'@': fileURLToPath(new URL('./src', import.meta.url)),
				// Types come from ../core source; runtime values load from /runtime.js at runtime.
				'@xln/core': fileURLToPath(new URL('../core', import.meta.url)),
				// Framework-free wallet logic shared with the SvelteKit frontend: invoices,
				// route quoting, payment commands, swap math. One implementation, two shells.
				'@xln/frontend': fileURLToPath(new URL('../frontend/src', import.meta.url)),
				$lib: fileURLToPath(new URL('../frontend/src/lib', import.meta.url)),
			},
		},
		build: {
			...(process.env['XLN_UI_BUILD_DIR'] ? { outDir: process.env['XLN_UI_BUILD_DIR'] } : {}),
			...(mode === 'ui2' ? {
				outDir: resolve(fileURLToPath(new URL('.', import.meta.url)), process.env['XLN_UI_BUILD_DIR'] || 'dist', 'ui2'),
				emptyOutDir: true,
			} : {}),
			target: 'es2022',
			...(mode === 'ios' ? { outDir: '../native-dist', emptyOutDir: true } : {}),
		},
	};
});
