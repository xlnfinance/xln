import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import type { Plugin } from 'vite';

/** Both React shells share the dev gateway, browser storage, RPCs, and the live runtime bundle. */
export function ledgerDevEntry(): Plugin {
  return {
    name: 'xln-ledger-entry',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (url.pathname === '/ui2') {
          res.writeHead(308, { location: '/ui2/' + url.search });
          res.end();
          return;
        }
        if ((req.method !== 'GET' && req.method !== 'HEAD') || !url.pathname.startsWith('/ui2/') || extname(url.pathname)) {
          next();
          return;
        }
        try {
          const source = await readFile(new URL('../ui2/index.html', import.meta.url), 'utf8');
          const html = await server.transformIndexHtml('/ui2/index.html', source.replace('src="/entry.tsx"', 'src="/ui2/entry.tsx"'));
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
          res.end(req.method === 'HEAD' ? undefined : html);
        } catch (error) {
          next(error);
        }
      });
    },
  };
}
