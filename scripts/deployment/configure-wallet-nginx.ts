import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function configureWalletNginx(source: string, fragment: string): string {
  if (/[";\r\n]/.test(fragment)) throw new Error('NGINX_WALLET_INVALID_INCLUDE_PATH');
  const server = '    server_name xln.finance app.xln.finance;';
  const app = '    location = /app {';
  const include = `    include "${fragment}";\n\n`;
  if (source.split(server).length !== 2 || source.split(app).length !== 2) {
    throw new Error('NGINX_WALLET_CANONICAL_SITE_REQUIRED');
  }
  const start = source.indexOf(server);
  const next = source.indexOf('\nserver {', start);
  const end = next === -1 ? source.length : next;
  const appIndex = source.indexOf(app);
  if (appIndex < start || appIndex >= end) throw new Error('NGINX_WALLET_WRONG_SERVER');
  const site = source.slice(start, end);
  if (/location\s+(?:(?:=|\^~)\s+)?\/(?:ui2?(?:\/|\s)|(?:qa-evidence|docs-catalog|recordings)\/|account-worker\.js\s)/.test(site)) {
    throw new Error('NGINX_WALLET_CONFLICTING_ROUTE');
  }
  if (source.includes(include)) {
    if (source.split(include).length !== 2 || !site.includes(include)) {
      throw new Error('NGINX_WALLET_WRONG_INCLUDE_OWNER');
    }
    return source;
  }
  return source.replace(app, include + app);
}

/**
 * Every server of the site that a stranger can reach takes the edge file: the application, the custody host and the
 * redirect of port 80. One without it would log to the same disk without a bound.
 *
 * A rollback runs the rule of an older release on this site. That rule wants the include of the application exactly once
 * and right behind its name, so the other servers take the same limits through a file of another name.
 */
export function configurePublicEdge(source: string): string {
  const application = '    server_name xln.finance app.xln.finance;';
  const others = ['    server_name custody.xln.finance;', 'return 301 https://$host$request_uri;'];
  if (source.split(application).length !== 2) throw new Error('NGINX_EDGE_CANONICAL_SITE_REQUIRED');
  return source.split(/^(?=server \{$)/m).map(server => {
    const owner = server.includes(application) ? application
      : server.startsWith('server {\n') && others.some(line => server.includes(line)) ? 'server {' : null;
    const include = `    include /etc/nginx/snippets/xln-edge${owner === application ? '' : '-side'}.conf;`;
    const bare = owner ? server.replace(`${owner}\n${include}\n`, `${owner}\n`) : server;
    if (bare.includes('/etc/nginx/snippets/xln-edge')) throw new Error('NGINX_EDGE_WRONG_OWNER');
    return owner ? bare.replace(owner, `${owner}\n${include}`) : server;
  }).join('');
}

/**
 * Pages keep their address between releases, so a browser must revalidate HTML instead of showing a stale copy
 * after a rollout. Nested static asset locations keep their own immutable long-lived caching untouched.
 */
export function configurePageCacheHeaders(source: string): string {
  const application = '    server_name xln.finance app.xln.finance;';
  if (source.split(application).length !== 2) throw new Error('NGINX_WALLET_CANONICAL_SITE_REQUIRED');
  const start = source.indexOf(application);
  const next = source.indexOf('\nserver {', start);
  const end = next === -1 ? source.length : next;
  const site = source.slice(start, end);
  const marker = '    location / {\n        root /root/xln/frontend/build;\n        try_files $uri $uri/ /index.html;\n';
  const locStart = site.indexOf(marker);
  if (locStart === -1) return source;
  const bodyStart = locStart + marker.length;
  const rest = site.slice(bodyStart);
  const nestedIdx = rest.search(/\n\s+(?:location\b|\})/);
  const ownBody = nestedIdx === -1 ? rest : rest.slice(0, nestedIdx);
  if (/^\s*expires\s+-1\s*;/m.test(ownBody)) return source;
  const rule =
    '        # Pages keep their address between releases: a browser asks again before it shows its copy.\n' +
    '        expires -1;\n';
  const updatedSite = site.slice(0, bodyStart) + rule + rest;
  return source.slice(0, start) + updatedSite + source.slice(end);
}

if (import.meta.main) {
  const path = process.argv[2];
  if (!path) throw new Error('NGINX_WALLET_SITE_PATH_REQUIRED');
  const source = readFileSync(path, 'utf8');
  const configured = configurePageCacheHeaders(
    configurePublicEdge(configureWalletNginx(source, join(import.meta.dir, 'nginx-wallet.conf'))),
  );
  if (configured !== source) writeFileSync(path, configured);
}
