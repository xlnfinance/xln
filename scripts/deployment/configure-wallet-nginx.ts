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
  if (/location\s+(?:(?:=|\^~)\s+)?\/(?:ui2?(?:\/|\s)|qa-evidence\/|account-worker\.js\s)/.test(site)) {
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
 */
export function configurePublicEdge(source: string): string {
  const include = '    include /etc/nginx/snippets/xln-edge.conf;';
  const application = '    server_name xln.finance app.xln.finance;';
  const owners = [application, '    server_name custody.xln.finance;', 'return 301 https://$host$request_uri;'];
  if (source.split(application).length !== 2) throw new Error('NGINX_EDGE_CANONICAL_SITE_REQUIRED');
  return source.split(/^(?=server \{$)/m).map(server => {
    const owned = server.startsWith('server {\n') && owners.some(owner => server.includes(owner));
    const present = server.split(include).length - 1;
    if (present > (owned ? 1 : 0)) throw new Error('NGINX_EDGE_WRONG_OWNER');
    return owned && !present ? server.replace('server {\n', `server {\n${include}\n`) : server;
  }).join('');
}

if (import.meta.main) {
  const path = process.argv[2];
  if (!path) throw new Error('NGINX_WALLET_SITE_PATH_REQUIRED');
  const source = readFileSync(path, 'utf8');
  const configured = configurePublicEdge(configureWalletNginx(source, join(import.meta.dir, 'nginx-wallet.conf')));
  if (configured !== source) writeFileSync(path, configured);
}
