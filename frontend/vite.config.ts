import { selectDevWebTls } from '../scripts/dev/launcher/web-tls.ts';
import { kitOptions } from './kit-options.ts';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';
import type { Plugin, PreviewServer, ViteDevServer } from 'vite';
import fs from 'fs';
import http from 'node:http';
import https from 'node:https';
import { execSync } from 'node:child_process';
import { resolve } from 'node:path';
import { URL, fileURLToPath } from 'node:url';
import { configureWsProxyLifecycle } from './vite-ws-proxy-lifecycle.ts';

/**
 * HTTPS CONFIGURATION (DEV-ONLY)
 *
 * IMPORTANT: This HTTPS config is ONLY for `vite dev` (development server)
 *
 * Production deployment:
 * - `bun run build` generates static files → frontend/build/
 * - nginx serves static files with its OWN HTTPS config
 * - This vite.config.ts is NOT used in production
 *
 * Your nginx deployment is safe - it uses its own certificates!
 */

// Isolated E2E is loopback-only and must not depend on developer certificates.
// localhost remains a secure browser context over HTTP.
const FORCE_HTTP = process.env['XLN_VITE_FORCE_HTTP'] === '1';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const tls = selectDevWebTls(REPO_ROOT, FORCE_HTTP);
const hasCerts = tls !== null;

if (!FORCE_HTTP && !hasCerts) {
	console.warn('VITE_TLS_DISABLED: local certs missing; HTTP fallback active (run frontend/generate-certs.sh to enable TLS)');
}

const DEV_HOST = '0.0.0.0';
const DEV_PORT_RAW = Number(process.env['VITE_DEV_PORT'] || '8080');
const DEV_PORT = Number.isFinite(DEV_PORT_RAW) && DEV_PORT_RAW > 0 ? Math.floor(DEV_PORT_RAW) : 8080;
const UI_PROXY_TARGET = process.env['VITE_UI_PROXY_TARGET'] || 'http://127.0.0.1:5183';
const API_PROXY_TARGET = process.env['VITE_API_PROXY_TARGET'] || 'http://localhost:8082';
const API_PROXY_AGENT = API_PROXY_TARGET.startsWith('https:')
	? new https.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 64 })
	: new http.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 64 });
const VITE_CACHE_DIR = process.env['VITE_CACHE_DIR'] || 'node_modules/.vite';
/** Entries Vite crawls at boot so the dependency optimizer settles before traffic. */
const WARMUP_CLIENT_FILES = ['./src/routes/+page.svelte', './src/routes/app/+page.svelte'];
const FRONTEND_ROOT = fileURLToPath(new URL('.', import.meta.url));
const TYPECHAIN_INDEX = fileURLToPath(new URL('../jurisdictions/typechain-types/index.ts', import.meta.url));
const RUNTIME_BUNDLE_PATH = resolve(
	FRONTEND_ROOT,
	process.env['XLN_RUNTIME_BUNDLE_PATH'] || 'static/runtime.js',
);
const BUILD_NUMBER = (() => {
  const explicit = String(process.env['XLN_BUILD_NUMBER'] || '').trim();
  if (explicit) return explicit;
  try {
    return execSync('git rev-list --count HEAD', {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || '0';
  } catch {
    return '0';
  }
})();
const ENABLE_HMR = (() => {
  const value = String(process.env['VITE_ENABLE_HMR'] || '').toLowerCase();
  return value === '1' || value === 'true' || value === 'yes';
})();
const hmrConfig = ENABLE_HMR ? {
	overlay: false,
	...(hasCerts && {
		protocol: 'wss',
		host: 'localhost',
		port: DEV_PORT,
		clientPort: DEV_PORT
	})
} : false;

const proxyConfig = {
      '/ui2': { target: UI_PROXY_TARGET, ws: true, changeOrigin: false, configure: configureWsProxyLifecycle },
      '/ui': { target: UI_PROXY_TARGET, ws: true, changeOrigin: false, configure: configureWsProxyLifecycle },
	'/api': {
		target: API_PROXY_TARGET,
		agent: API_PROXY_AGENT,
		changeOrigin: true,
		secure: false,
	},
	// RPC Proxy - Forward JSON-RPC to runtime server (/rpc endpoint)
	'/rpc': {
		target: API_PROXY_TARGET,
		agent: API_PROXY_AGENT,
		ws: true,
		changeOrigin: true,
		secure: false,
		configure: configureWsProxyLifecycle,
	},
	'/rpc2': {
		target: API_PROXY_TARGET,
		agent: API_PROXY_AGENT,
		ws: true,
		changeOrigin: true,
		secure: false,
		configure: configureWsProxyLifecycle,
	},
	// Relay Proxy - Forward WebSocket to relay server for P2P
	'/relay': {
		target: API_PROXY_TARGET,
		agent: API_PROXY_AGENT,
		ws: true,
		changeOrigin: false,
		configure: configureWsProxyLifecycle,
	},
};

/**
 * Preview keeps the browser's own Host on `/relay`. The relay picks its hello
 * audience from the request Host and validates it against the operator's
 * configured URLs, so rewriting the Host here would hand the browser an
 * audience for the API origin it never dialled and every hello would fail
 * `WS_HELLO_AUDIENCE_MISMATCH`.
 */
const previewProxyConfig = {
	...proxyConfig,
	'/relay': { ...proxyConfig['/relay'], changeOrigin: false },
};

const PREVIEW_PROXY_PREFIXES = ['/api', '/rpc'];

function createPreviewHttpProxyMiddleware(targetBase: string) {
	const upstream = new URL(targetBase);
	const transport = upstream.protocol === 'https:' ? https : http;

	return (req: http.IncomingMessage, res: http.ServerResponse, next: (err?: unknown) => void) => {
		const requestUrl = String(req.url || '');
		if (!PREVIEW_PROXY_PREFIXES.some((prefix) => requestUrl === prefix || requestUrl.startsWith(`${prefix}/`))) {
			next();
			return;
		}

		const targetUrl = new URL(requestUrl, upstream);
		const proxyReq = transport.request(targetUrl, {
			method: req.method,
			agent: API_PROXY_AGENT,
			headers: {
				...req.headers,
				host: upstream.host,
			},
		}, (proxyRes) => {
			res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
			proxyRes.pipe(res);
		});

		proxyReq.on('error', (error) => {
			if (res.headersSent) {
				res.end();
				return;
			}
			res.statusCode = 502;
			res.setHeader('content-type', 'application/json');
			res.end(JSON.stringify({
				error: 'PREVIEW_PROXY_FAILED',
				details: error instanceof Error ? error.message : String(error),
			}));
		});

		req.pipe(proxyReq);
	};
}

function createRuntimeBundleMiddleware() {
	return (req: http.IncomingMessage, res: http.ServerResponse, next: (err?: unknown) => void) => {
		const requestPath = String(req.url || '').split('?')[0];
		if (requestPath !== '/runtime.js') {
			next();
			return;
		}

		if (!fs.existsSync(RUNTIME_BUNDLE_PATH)) {
			res.statusCode = 503;
			res.setHeader('content-type', 'application/json');
			res.end(JSON.stringify({ error: 'RUNTIME_BUNDLE_MISSING' }));
			return;
		}

		res.statusCode = 200;
		res.setHeader('content-type', 'text/javascript; charset=utf-8');
		res.setHeader('cache-control', 'no-store, must-revalidate');
		fs.createReadStream(RUNTIME_BUNDLE_PATH).pipe(res);
	};
}

function runtimeBundlePlugin(): Plugin {
	return {
		name: 'xln-runtime-bundle',
		enforce: 'pre',
		configureServer(server: ViteDevServer) {
			server.middlewares.use(createRuntimeBundleMiddleware());
		},
		configurePreviewServer(server: PreviewServer) {
			server.middlewares.use(createRuntimeBundleMiddleware());
		},
	};
}

function manualClientChunk(id: string): string | undefined {
	if (!id.includes('/node_modules/')) return undefined;
	if (
		id.includes('/node_modules/svelte/') ||
		id.includes('/node_modules/svelte-') ||
		id.includes('/node_modules/@sveltejs/') ||
		id.includes('/node_modules/esm-env/')
	) {
		return 'vendor-svelte';
	}
	if (id.includes('/node_modules/three/')) {
		return 'vendor-three';
	}
	if (id.includes('/node_modules/lucide-svelte/')) {
		return 'vendor-icons';
	}
	if (id.includes('/node_modules/@capacitor/')) {
		return 'vendor-capacitor';
	}
	if (id.includes('/node_modules/@ethereumjs/') || id.includes('/node_modules/ethers/')) {
		return 'vendor-chain';
	}
	if (
		id.includes('/node_modules/@noble/') ||
		id.includes('/node_modules/@node-rs/argon2/') ||
		id.includes('/node_modules/argon2/') ||
		id.includes('/node_modules/bip39/') ||
		id.includes('/node_modules/hash-wasm/')
	) {
		return 'vendor-crypto';
	}
	if (id.includes('/node_modules/dockview/')) {
		return 'vendor-dockview';
	}
	if (
		id.includes('/node_modules/jdenticon/') ||
		id.includes('/node_modules/marked/') ||
		id.includes('/node_modules/jsqr/') ||
		id.includes('/node_modules/qrcode/') ||
		id.includes('/node_modules/msgpackr/')
	) {
		return 'vendor-ui-utils';
	}
	return 'vendor';
}

export default defineConfig({
	plugins: [
		runtimeBundlePlugin(),
		{
			name: 'xln-local-qa-recordings',
			apply: 'serve',
			configureServer(server) {
				if (process.env['VITE_QA_RECORDINGS'] !== '1') return;
				if (server.config.server.host !== '127.0.0.1') throw new Error('QA_RECORDINGS_LOOPBACK_REQUIRED');
				server.middlewares.use(async (req, res, next) => {
					if (req.url !== '/__qa/probes') return next();
					if (req.method !== 'GET' || req.socket.remoteAddress !== '127.0.0.1' ||
						req.headers.host !== '127.0.0.1:' + server.config.server.port ||
						req.headers['sec-fetch-site'] !== 'same-origin') {
						res.writeHead(403).end();
						return;
					}
					try {
						const module = await server.ssrLoadModule('/@fs/' + resolve(REPO_ROOT, 'core/qa/hlt/probe-record.ts'));
						const readHistory: unknown = module['readHltProbeHistory'];
						if (typeof readHistory !== 'function') throw new Error('QA_HISTORY_READER_MISSING');
						let skipped = 0;
						const records: unknown = readHistory(REPO_ROOT, () => { skipped++; });
						res.writeHead(200, {
							'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-QA-Skipped': String(skipped),
						});
						res.end(JSON.stringify(records));
					} catch {
						res.writeHead(500).end();
					}
				});
			},
		},
		sveltekit(kitOptions),
		{
			name: 'xln-preview-http-proxy',
				configurePreviewServer(server: PreviewServer) {
					server.middlewares.use(createPreviewHttpProxyMiddleware(API_PROXY_TARGET));
				},
		},
	],
	cacheDir: VITE_CACHE_DIR,
	server: {
		host: DEV_HOST,
		port: DEV_PORT,
		strictPort: true,
		// Crawl the wallet entry at boot so dependency optimization finishes
		// before the first browser request. Without it the first load races the
		// optimizer and every discovered dependency answers 504 Outdated
		// Optimize Dep, which reads as a broken dev server rather than a cold one.
		warmup: { clientFiles: WARMUP_CLIENT_FILES },
		// HTTPS for dev server only (nginx handles production HTTPS)
		...(tls && {
			https: {
				key: fs.readFileSync(tls.keyPath),
				cert: fs.readFileSync(tls.certPath),
			}
		}),
		// Allow ngrok and other tunnel hosts (for Oculus/mobile access)
		allowedHosts: ['all'],
		fs: {
			// Allow serving files from the parent directory (to access ../dist/)
			allow: ['..']
		},
		// Fast development setup
		watch: {
			usePolling: false,  // Use native file watching (faster)
		},
		hmr: hmrConfig,
		// API/Relay proxy
		proxy: proxyConfig,
		// Force no-cache headers for static files
		headers: {
			'Cache-Control': 'no-cache, no-store, must-revalidate',
			'Pragma': 'no-cache',
			'Expires': '0'
		}
	},
	preview: {
		host: DEV_HOST,
		port: DEV_PORT,
		strictPort: true,
		...(tls && {
			https: {
				key: fs.readFileSync(tls.keyPath),
				cert: fs.readFileSync(tls.certPath),
			}
		}),
		proxy: previewProxyConfig,
		headers: {
			'Cache-Control': 'no-cache, no-store, must-revalidate',
			'Pragma': 'no-cache',
			'Expires': '0'
		}
	},
	// Fast builds
	esbuild: {
		target: 'es2022'
	},
	build: {
		// The app intentionally ships core/3D workspaces. Keep warnings focused
		// on accidental multi-megabyte chunks after the explicit vendor split above.
		chunkSizeWarningLimit: 1500,
		rollupOptions: {
			output: {
				manualChunks: manualClientChunk,
			},
		},
	},
		define: {
		// Define globals for browser compatibility
		global: 'globalThis',
		__BUILD_NUMBER__: JSON.stringify(BUILD_NUMBER),
		__BUILD_TIME__: JSON.stringify(new Date().toISOString()),
	},
	resolve: {
		alias: {
			// Browser LevelDB needs EventEmitter; resolve the declared wallet dependency,
			// including when the importing core source lives above frontend/node_modules.
			events: fileURLToPath(new URL('./node_modules/events/events.js', import.meta.url)),
      '@xln/core': fileURLToPath(new URL('../core', import.meta.url)),
      '@xln/brainvault': fileURLToPath(new URL('../brainvault/src', import.meta.url)),
			// Runtime files are imported from multiple depths during SSR bundling.
			// Keep TypeChain resolution anchored to the repo root instead of
			// relying on fragile relative traversal from the importer path.
			'../jurisdictions/typechain-types/index.ts': TYPECHAIN_INDEX,
			'../../jurisdictions/typechain-types/index.ts': TYPECHAIN_INDEX,
		}
	}
});
