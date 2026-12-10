import { pipeline } from 'node:stream/promises';
import type { Plugin } from 'vite';
import { serveStaticApp } from '../../core/node/api/server/static-assets.ts';

/** The archive gate retains Vite's root wallet and live API/relay proxy. */
export function hostedWalletPreview(walletDir: string): Plugin {
  return {
    name: 'xln-hosted-wallet-preview',
    configurePreviewServer(server) {
      server.middlewares.use(async (req, res, next) => {
        try {
          const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
          if (!/^\/ui2?(?:\/|$)/.test(url.pathname) || (req.method !== 'GET' && req.method !== 'HEAD')) return next();
          const response = await serveStaticApp(new Request(url, { method: req.method }), url.pathname, walletDir, walletDir);
          if (!response) return next();
          res.writeHead(response.status, Object.fromEntries(response.headers));
          if (response.body) await pipeline(response.body, res);
          else res.end();
        } catch (error) {
          next(error);
        }
      });
    },
  };
}
