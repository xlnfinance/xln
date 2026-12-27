import { expect, test } from 'bun:test';
import { configureRpcNginx } from './configure-rpc-nginx';

const site = `server {
    listen 443 ssl;
    server_name xln.finance app.xln.finance;
    ssl_certificate /operator/cert.pem;
    ssl_certificate_key /operator/key.pem;
    location = /rpc {
        proxy_pass http://127.0.0.1:8080;
        proxy_read_timeout 300s;
        limit_req zone=operator_limit;
    }
    location ~ ^/rpc[2-8]$ {
        proxy_pass http://127.0.0.1:8080;
        proxy_read_timeout 300s;
    }
    location /api/ { proxy_pass http://127.0.0.1:8080; }
    location /relay { proxy_pass http://127.0.0.1:8080; }
}
server {
    server_name custody.xln.finance;
    location /rpc { proxy_pass http://127.0.0.1:8088; }
}
`;

test('compresses both existing RPC locations while preserving every other directive and host', () => {
  const configured = configureRpcNginx(site);
  expect(configured.replace(/^        gzip[^\n]*\n/gm, '')).toBe(site);
  expect(configured.match(/gzip_types application\/json;/g)).toHaveLength(2);
  expect(configured.match(/gzip_vary on;/g)).toHaveLength(2);
  expect(configured.match(/gzip_min_length 1024;/g)).toHaveLength(2);
  expect(configureRpcNginx(configured)).toBe(configured);
});

test('installs missing RPC locations through the orchestrator, never directly to a chain', () => {
  const empty = site.replace(/^    location (?:= \/rpc|~ \^\/rpc\[2-8\]\$) \{\n(?:        .*\n)*?    }\n/gm, '');
  const configured = configureRpcNginx(empty);
  expect(configured.match(/proxy_pass http:\/\/127.0.0.1:8080;/g)).toHaveLength(4);
  expect(configured).toContain('location = /rpc {');
  expect(configured).toContain('location ~ ^/rpc[2-8]$ {');
  expect(configureRpcNginx(configured)).toBe(configured);
});

test('rejects ambiguous ownership, conflicting locations, direct-chain routing and unknown gzip policy', () => {
  for (const bad of [site + site, site.replace('xln.finance app.xln.finance', 'other.example')]) {
    expect(() => configureRpcNginx(bad)).toThrow('NGINX_RPC_CANONICAL_SITE_REQUIRED');
  }
  for (const route of ['location /rpc {', 'location = /rpc2 {', 'location ^~ /rpc {']) {
    expect(() => configureRpcNginx(site.replace('location = /rpc {', route))).toThrow('NGINX_RPC_CONFLICTING_ROUTE');
  }
  const duplicated = site.replace(
    '    location /api/',
    '    location = /rpc {\n        proxy_pass http://127.0.0.1:8080;\n    }\n    location /api/',
  );
  expect(() => configureRpcNginx(duplicated)).toThrow('NGINX_RPC_CONFLICTING_ROUTE');
  expect(() => configureRpcNginx(site.replace(':8080;', ':8545;'))).toThrow('NGINX_RPC_ORCHESTRATOR_UPSTREAM_REQUIRED');
  expect(() => configureRpcNginx(site.replace('        limit_req', '        gzip off;\n        limit_req'))).toThrow(
    'NGINX_RPC_CONFLICTING_COMPRESSION',
  );
});

test('bounds short HTTP requests per IP below the shared short-request ceiling', async () => {
  const zones = await Bun.file(new URL('./edge-zones.conf', import.meta.url)).text();
  const server = await Bun.file(new URL('./edge-server.conf', import.meta.url)).text();
  expect(zones).toContain('map $xln_short_service $xln_short_ip');
  expect(zones).toContain('limit_conn_zone $xln_short_ip zone=xln_short_ip_open:8m;');
  const sharedMatch = server.match(/limit_conn xln_request_open (\d+);/);
  const perIpMatch = server.match(/limit_conn xln_short_ip_open (\d+);/);
  expect(sharedMatch).not.toBeNull();
  expect(perIpMatch).not.toBeNull();
  const sharedCap = Number(sharedMatch?.[1]);
  const perIpCap = Number(perIpMatch?.[1]);
  expect(perIpCap).toBeGreaterThan(0);
  expect(perIpCap).toBeLessThanOrEqual(64);
  expect(perIpCap).toBeLessThan(sharedCap);
});

test('files with a hash in their name never use up the request slots of the API', async () => {
  const zones = await Bun.file(new URL('./edge-zones.conf', import.meta.url)).text();
  const server = await Bun.file(new URL('./edge-server.conf', import.meta.url)).text();
  // Reads a map as nginx does: an exact name first, then the first pattern, then the default.
  const lookup = (name: string, value: string): string => {
    const head = zones.indexOf(` $${name} {`);
    const lines = zones.slice(zones.indexOf('{', head) + 1, zones.indexOf('}', head)).split('\n');
    const entries = lines.map(line => line.trim()).filter(line => line && !line.startsWith('#'))
      .map(line => line.replace(';', '').split(' '));
    const found = entries.find(([key]) => key === value)
      ?? entries.find(([key]) => key?.startsWith('~') && new RegExp(key.slice(1)).test(value))
      ?? entries.find(([key]) => key === 'default');
    if (head < 0 || !found?.[1]) throw new Error(`NGINX_MAP_WITHOUT_ANSWER:${name}`);
    return found[1];
  };
  for (const path of ['/ui/assets/index-hz-p1q66.css', '/ui2/assets/index-hz-p1q66.js', '/_app/immutable/chunks/BAJwAF5u.js']) {
    expect(lookup('xln_service', path)).toBe('asset');
  }
  const others = [
    ['/ui/', 'web'], ['/runtime.js', 'web'], ['/api/ui/assets/x.js', 'api'], ['/api/health', 'health'],
    ['/rpc2', 'rpc'], ['/api/tower/x', 'recovery'], ['/relay', 'relay'], ['/ws', 'direct'], ['/api/incoming', 'incoming'],
  ] as const;
  for (const [path, service] of others) {
    expect(lookup('xln_service', path)).toBe(service);
    expect(lookup('xln_asset_ip', service)).toBe('""');
  }
  // The narrow ceiling skips hashed files, and the wide one counts only them.
  expect(lookup('xln_short_ip', 'asset')).toBe('""');
  expect(lookup('xln_short_ip', 'api')).toContain('$binary_remote_addr');
  // An open stream of the exchange is no short request, so many customers behind one address keep theirs.
  for (const map of ['xln_short_ip', 'xln_short_requests']) expect(lookup(map, 'incoming')).toBe('""');
  // An upgraded /rpc is an open socket of a wallet, as /relay is. A chain request is a POST, whatever headers its sender adds.
  const socket = new RegExp(zones.match(/map "\$xln_service \$request_method \$http_upgrade" \$xln_short_service \{\n    default \$xln_service;\n    "~\*([^"]+)" "";\n\}/)?.[1] ?? '^$', 'i');
  const sockets = ['rpc GET websocket', 'rpc GET WebSocket', 'rpc GET ', 'rpc POST websocket', 'rpc POST ', 'api GET websocket'];
  expect(sockets.filter(request => socket.test(request))).toEqual(['rpc GET websocket', 'rpc GET WebSocket']);
  for (const map of ['xln_short_ip', 'xln_short_requests']) {
    expect(lookup(map, '""')).toBe('""');
    expect(lookup(map, 'rpc')).toContain('$xln_service');
  }
  expect(lookup('xln_asset_ip', 'asset')).toContain('$binary_remote_addr');
  expect(zones).toContain('limit_conn_zone $xln_asset_ip zone=xln_asset_ip_open:8m;');
  const ceiling = (zone: string): number =>
    Number(server.split('\n').find(line => line.startsWith(`limit_conn ${zone} `))?.split(' ')[2]?.replace(';', ''));
  expect(ceiling('xln_asset_ip_open')).toBeGreaterThanOrEqual(128);
  expect(ceiling('xln_asset_ip_open')).toBeLessThan(ceiling('xln_request_open'));
  // Assets are counted by their own rate and open-connection zones using renamed keys so reload succeeds.
  expect(lookup('xln_non_asset_ip', 'asset')).toBe('""');
  expect(lookup('xln_non_asset_ip', 'api')).toContain('$binary_remote_addr');
  expect(zones).toContain('limit_req_zone $xln_non_asset_ip zone=xln_non_asset_ip_rate:8m rate=256r/s;');
  expect(zones).toContain('limit_req_zone $xln_asset_ip zone=xln_asset_ip_rate:8m rate=1024r/s;');
  expect(zones).toContain('limit_conn_zone $xln_non_asset_ip zone=xln_non_asset_ip_open:8m;');
  expect(server).toContain('limit_req zone=xln_non_asset_ip_rate burst=128 nodelay;');
  expect(server).toContain('limit_req zone=xln_asset_ip_rate burst=1024 nodelay;');
  expect(server).toContain('limit_conn xln_non_asset_ip_open 256;');
});
