import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { configurePageCacheHeaders, configurePublicEdge, configureWalletNginx } from './configure-wallet-nginx';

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

test.each(['qa-evidence', 'docs-catalog', 'recordings'])('serve /%s files through Runtime with their original headers', folder => {
  const routes = readFileSync(join(import.meta.dir, 'nginx-wallet.conf'), 'utf8');
  expect(routes).toContain(`location ^~ /${folder}/ {\n    proxy_pass http://127.0.0.1:8080;`);
});

test('rejects a competing wallet or worker owner instead of adding duplicate locations', () => {
  for (const route of ['location /ui/', 'location = /ui', 'location ^~ /ui/', 'location = /ui2', 'location ^~ /ui2/', 'location ^~ /qa-evidence/', 'location ^~ /recordings/', 'location ^~ /docs-catalog/', 'location = /account-worker.js']) {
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

/** The rule of every release from 2281f17c0 to fdf548217, word for word. A rollback runs it on the site that this release wrote. */
function publicEdgeOfRelease2(source: string): string {
  const owner = '    server_name xln.finance app.xln.finance;';
  const include = '    include /etc/nginx/snippets/xln-edge.conf;';
  if (source.split(owner).length !== 2) throw new Error('NGINX_EDGE_CANONICAL_SITE_REQUIRED');
  const block = owner + '\n' + include;
  if (source.includes(include)) {
    if (!source.includes(block) || source.split(include).length !== 2) throw new Error('NGINX_EDGE_WRONG_OWNER');
    return source;
  }
  return source.replace(owner, block);
}

test('the application, custody and the redirect of port 80 take the edge limits once, and a rollback accepts the site', () => {
  const edge = '    include /etc/nginx/snippets/xln-edge.conf;\n';
  const side = '    include /etc/nginx/snippets/xln-edge-side.conf;\n';
  const name = '    server_name xln.finance app.xln.finance;\n';
  const other = 'server {\n    server_name other.example;\n    location / { proxy_pass http://127.0.0.1:1; }\n}\n';
  const redirect = `server {
    listen 80;
    server_name xln.finance app.xln.finance custody.xln.finance;
    return 301 https://$host$request_uri;
}
`;
  const whole = redirect + site + other;
  const configured = configurePublicEdge(whole);
  // The same site results on a new host and on one that release 2 configured, and every later rollout keeps it.
  expect(configurePublicEdge(publicEdgeOfRelease2(whole))).toBe(configured);
  expect(configurePublicEdge(configured)).toBe(configured);
  expect(publicEdgeOfRelease2(configured)).toBe(configured);
  expect(configured.replaceAll(edge, '').replaceAll(side, '')).toBe(whole);
  const count = (line: string) => configured.split(/^(?=server \{$)/m).map(server => server.split(line).length - 1);
  expect([count(edge), count(side)]).toEqual([[0, 1, 0, 0], [1, 0, 1, 0]]);
  expect(configured).toContain(name + edge);
  for (const wrong of [
    whole.replace(name, name + edge + edge),
    whole.replace(name, edge + name),
    whole.replace(name, name + side),
    whole.replace('    listen 80;\n', `    listen 80;\n${side}`),
    site + other.replace('{\n', `{\n${edge}`),
    site + other.replace('{\n', `{\n${side}`),
  ]) expect(() => configurePublicEdge(wrong)).toThrow('NGINX_EDGE_WRONG_OWNER');
  expect(() => configurePublicEdge(site + site)).toThrow('NGINX_EDGE_CANONICAL_SITE_REQUIRED');
});

test('adds expires -1 to xln.finance static pages once without touching nested immutable asset caching', () => {
  const staticSite = site.replace(
    '    location /relay { proxy_pass http://127.0.0.1:8080; }',
    `    location /relay { proxy_pass http://127.0.0.1:8080; }
    location / {
        root /root/xln/frontend/build;
        try_files $uri $uri/ /index.html;
        add_header Content-Security-Policy "frame-ancestors 'self'" always;

        location ~* \\.(js|css|png|jpg|jpeg|gif|ico|svg)$ {
            expires 1y;
            add_header Cache-Control "public, immutable";
        }
    }`,
  );
  const rule =
    '        # Pages keep their address between releases: a browser asks again before it shows its copy.\n' +
    '        expires -1;\n';
  const configured = configurePageCacheHeaders(staticSite);
  expect(configured.replace(rule, '')).toBe(staticSite);
  expect(configured.split('expires -1;')).toHaveLength(2);
  expect(configured).toContain('expires 1y;');
  expect(configurePageCacheHeaders(configured)).toBe(configured);
  expect(configurePageCacheHeaders(site)).toBe(site);
  expect(publicEdgeOfRelease2(configurePublicEdge(configured))).toBe(configurePublicEdge(configured));
  expect(() => configurePageCacheHeaders(staticSite + staticSite)).toThrow('NGINX_WALLET_CANONICAL_SITE_REQUIRED');
});

test('the daily root exposes one exact file outside the runtime stores and excludes sibling paths', () => {
  const routes = readFileSync(join(import.meta.dir, 'nginx-wallet.conf'), 'utf8');
  const path = '/.well-known/xln/jurisdictions.json';
  const body = routes.split(`location = ${path} {`)[1]?.split('\n}')[0];
  expect(body).toContain('if ($host != xln.finance) { return 404; }');
  expect(body).toContain('alias /var/lib/xln-daily-root/jurisdictions.json;');
  expect(body).toContain('default_type application/json;');
  expect(body).toContain('expires -1;');
  expect(body).toContain('add_header Access-Control-Allow-Origin "*" always;');
  expect(body).not.toContain('Access-Control-Allow-Credentials');
  expect(routes).toContain('location = /.well-known/xln { return 404; }');
  expect(routes).toContain('location ^~ /.well-known/xln/ { return 404; }');
  expect(routes).not.toContain('/var/lib/xln/');
});
