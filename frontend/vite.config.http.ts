import { kitOptions } from './kit-options.ts';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';
import { execSync } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import { fileURLToPath } from 'node:url';
import { configureWsProxyLifecycle } from './vite-ws-proxy-lifecycle.ts';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const BUILD_NUMBER = (() => {
  const explicit = String(process.env['XLN_BUILD_NUMBER'] || '').trim();
  if (explicit) return explicit;
  try {
    return (
      execSync('git rev-list --count HEAD', {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() || '0'
    );
  } catch {
    return '0';
  }
})();

const DEV_PORT_RAW = Number(process.env['VITE_DEV_PORT'] || '8081');
const DEV_PORT = Number.isFinite(DEV_PORT_RAW) && DEV_PORT_RAW > 0 ? Math.floor(DEV_PORT_RAW) : 8081;
const UI_PROXY_TARGET = process.env['VITE_UI_PROXY_TARGET'] || 'http://127.0.0.1:5183';
const API_PROXY_TARGET = process.env['VITE_API_PROXY_TARGET'] || 'http://localhost:8082';
const API_PROXY_AGENT = API_PROXY_TARGET.startsWith('https:')
  ? new https.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 64 })
  : new http.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 64 });
const VITE_CACHE_DIR = process.env['VITE_HTTP_CACHE_DIR'] || 'node_modules/.vite-http';
/** Entries Vite crawls at boot so the dependency optimizer settles before traffic. */
const WARMUP_CLIENT_FILES = ['./src/routes/+page.svelte', './src/routes/app/+page.svelte'];
const TYPECHAIN_INDEX = fileURLToPath(new URL('../jurisdictions/typechain-types/index.ts', import.meta.url));

const ENABLE_HMR = (() => {
  const value = String(process.env['VITE_ENABLE_HMR'] || '').toLowerCase();
  return value === '1' || value === 'true' || value === 'yes';
})();

/**
 * HTTP-only vite config for port 8081
 * Use alongside main HTTPS server on 8080
 */

export default defineConfig({
  plugins: [sveltekit(kitOptions)],
  cacheDir: VITE_CACHE_DIR,
  server: {
    host: '0.0.0.0',
    port: DEV_PORT,
    strictPort: true,
    // Mirror the HTTPS config: warm the entry so a cold optimizer never answers
    // the first request with 504 Outdated Optimize Dep.
    warmup: { clientFiles: WARMUP_CLIENT_FILES },
    // NO HTTPS - plain HTTP only
    allowedHosts: ['all'],
    fs: {
      allow: ['..'],
    },
    watch: {
      usePolling: false,
    },
    hmr: ENABLE_HMR
      ? {
          overlay: false,
          protocol: 'ws',
          host: 'localhost',
          port: DEV_PORT,
          clientPort: DEV_PORT,
        }
      : false,
    // Plain HTTP dev entrypoint mirrors the HTTPS config for QA/browser checks.
    proxy: {
      '/ui': { target: UI_PROXY_TARGET, ws: true, changeOrigin: false, configure: configureWsProxyLifecycle },
      '/api': {
        target: API_PROXY_TARGET,
        agent: API_PROXY_AGENT,
        changeOrigin: true,
        secure: false,
      },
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
      '/relay': {
        target: API_PROXY_TARGET,
        agent: API_PROXY_AGENT,
        ws: true,
        // The relay challenge is bound to the browser-visible WebSocket
        // audience. Rewriting Host to the API port makes every authenticated
        // browser Runtime sign a different audience and permanently fail P2P.
        changeOrigin: false,
        configure: configureWsProxyLifecycle,
      },
    },
    headers: {
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      Pragma: 'no-cache',
      Expires: '0',
    },
  },
  esbuild: {
    target: 'es2022',
  },
  define: {
    global: 'globalThis',
    __BUILD_NUMBER__: JSON.stringify(BUILD_NUMBER),
  },
  resolve: {
    alias: {
      events: fileURLToPath(new URL('./node_modules/events/events.js', import.meta.url)),
      '@xln/core': fileURLToPath(new URL('../core', import.meta.url)),
      '@xln/brainvault': fileURLToPath(new URL('../brainvault/src', import.meta.url)),
      '../jurisdictions/typechain-types/index.ts': TYPECHAIN_INDEX,
      '../../jurisdictions/typechain-types/index.ts': TYPECHAIN_INDEX,
    },
  },
});
