import { expect, test } from 'bun:test';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { createServer as createTcpServer, type Server as TcpServer } from 'node:net';
import { PassThrough } from 'node:stream';

const { dropIdleConnections, proxyHttpRequest, proxyWebSocketUpgrade } =
	createRequire(import.meta.url)('../desktop/proxy.cjs');

async function listen(server: Server | TcpServer) {
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const address = server.address();
	if (!address || typeof address === 'string') throw new Error('Missing loopback address');
	return 'http://127.0.0.1:' + address.port;
}

test('wake drops only idle HTTP connections, preserving pending requests', () => {
	const idle = new PassThrough();
	const active = new PassThrough();
	dropIdleConnections([{ freeSockets: { server: [idle] }, sockets: { server: [active] } }]);
	expect(idle.destroyed).toBe(true);
	expect(active.destroyed).toBe(false);
	active.destroy();
});

test('a stalled faucet request ends with one error and is never replayed', async () => {
	let calls = 0;
	const upstream = createServer((_req, _res) => { calls++; });
	const origin = await listen(upstream);
	const proxy = createServer((req, res) => proxyHttpRequest(req, res, origin, 100));
	try {
		const base = await listen(proxy);
		const response = await fetch(base + '/api/faucet/offchain', {
			method: 'POST', body: '{}', signal: AbortSignal.timeout(2_000),
		});
		expect(response.status).toBe(502);
		expect(await response.json()).toMatchObject({ ok: false, detail: 'DESKTOP_UPSTREAM_TIMEOUT' });
		expect(calls).toBe(1);
	} finally {
		proxy.close();
		upstream.close();
	}
});

test('a silent relay cannot keep the desktop WebSocket handshake pending', async () => {
	const upstream = createTcpServer(socket => socket.resume());
	const client = new PassThrough();
	try {
		const origin = await listen(upstream);
		const closed = once(client, 'close');
		proxyWebSocketUpgrade({ url: '/relay', method: 'GET', rawHeaders: [] }, client, null, origin, 100);
		await closed;
		expect(client.destroyed).toBe(true);
	} finally {
		client.destroy();
		upstream.close();
	}
});
