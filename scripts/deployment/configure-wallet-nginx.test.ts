import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { configurePublicEdge, configureWalletNginx } from './configure-wallet-nginx';

const fragment = '/root/xln/scripts/deployment/nginx-wallet.conf';
const site = `server {
    listen 443 ssl;
    server_name xln.finance app.xln.finance;
    ssl_certificate /operator/cert.pem;
    ssl_certificate_key /operator/key.pem;
    add_header Strict-Transport-Security "max-age=31536000" always;
    location = /app {
        root /root/xln/frontend/build;
        try_files /index.html =404;
    }
    location /api/ { proxy_pass http://127.0.0.1:8080; }
    location /relay { proxy_pass http://127.0.0.1:8080; }
}
server {
    server_name custody.xln.finance;
    location / { proxy_pass http://127.0.0.1:8087; }
}
`;

test('adds exactly the canonical wallet include without changing TLS, API, relay or other hosts', () => {
  const configured = configureWalletNginx(site, fragment);
  const include = `    include "${fragment}";\n\n`;
  expect(configured.replace(include, '')).toBe(site);
  expect(configured.split(include)).toHaveLength(2);
  expect(configured.indexOf(include)).toBeLessThan(configured.indexOf('    location = /app'));
  expect(configureWalletNginx(configured, fragment)).toBe(configured);
});

test('the recordings that /qa reads come from the server, not from the page that answers every unknown address', () => {
  const routes = readFileSync(join(import.meta.dir, 'nginx-wallet.conf'), 'utf8');
  expect(routes).toContain('location ^~ /qa-evidence/ {\n    proxy_pass http://127.0.0.1:8080;');
});

test('rejects a competing wallet or worker owner instead of adding duplicate locations', () => {
  for (const route of ['location /ui/', 'location = /ui', 'location ^~ /ui/', 'location = /ui2', 'location ^~ /ui2/', 'location ^~ /qa-evidence/', 'location = /account-worker.js']) {
    const competing = site.replace('    location = /app', `    ${route} { return 404; }\n    location = /app`);
    expect(() => configureWalletNginx(competing, fragment)).toThrow('NGINX_WALLET_CONFLICTING_ROUTE');
  }
});

test('rejects ambiguous or misowned sites and include injection', () => {
  expect(() => configureWalletNginx(site + site, fragment)).toThrow('NGINX_WALLET_CANONICAL_SITE_REQUIRED');
  expect(() =>
    configureWalletNginx(site.replace('xln.finance app.xln.finance', 'different.example'), fragment),
  ).toThrow('NGINX_WALLET_CANONICAL_SITE_REQUIRED');
  const wrong = site
    .replace('    location = /app', '    location = /old-app')
    .replace(
      '    server_name custody.xln.finance;',
      '    server_name custody.xln.finance;\n    location = /app { return 404; }',
    );
  expect(() => configureWalletNginx(wrong, fragment)).toThrow('NGINX_WALLET_WRONG_SERVER');
  expect(() => configureWalletNginx(site, '/tmp/include"; injected on;')).toThrow('NGINX_WALLET_INVALID_INCLUDE_PATH');
  const misowned = site.replace(
    '    server_name custody.xln.finance;',
    `    server_name custody.xln.finance;\n    include "${fragment}";\n`,
  );
  expect(() => configureWalletNginx(misowned, fragment)).toThrow('NGINX_WALLET_WRONG_INCLUDE_OWNER');
});

test('the application, custody and the redirect of port 80 take the edge limits, exactly once, and no other host', () => {
  const include = '    include /etc/nginx/snippets/xln-edge.conf;\n';
  const other = 'server {\n    server_name other.example;\n    location / { proxy_pass http://127.0.0.1:1; }\n}\n';
  const redirect = `server {
    listen 80;
    server_name xln.finance app.xln.finance custody.xln.finance;
    return 301 https://$host$request_uri;
}
`;
  const whole = redirect + site + other;
  const configured = configurePublicEdge(whole);
  expect(configured.replaceAll(include, '')).toBe(whole);
  const servers = configured.split(/^(?=server \{$)/m);
  expect(servers.map(server => server.split(include).length - 1)).toEqual([1, 1, 1, 0]);
  expect(configurePublicEdge(configured)).toBe(configured);
  // A host configured by an earlier release has the include behind the name of the application only.
  const name = '    server_name xln.finance app.xln.finance;\n';
  const earlier = whole.replace(name, name + include);
  expect(configurePublicEdge(earlier).split(include)).toHaveLength(4);
  expect(configurePublicEdge(earlier).replaceAll(include, '')).toBe(whole);
  expect(() => configurePublicEdge(site + site)).toThrow('NGINX_EDGE_CANONICAL_SITE_REQUIRED');
  expect(() => configurePublicEdge(whole.replace(name, name + include + include))).toThrow('NGINX_EDGE_WRONG_OWNER');
  expect(() => configurePublicEdge(site + other.replace('{\n', `{\n${include}`))).toThrow('NGINX_EDGE_WRONG_OWNER');
});
