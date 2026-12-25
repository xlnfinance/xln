const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');

// After sleep the first request must not reuse a stale TCP connection.
// Leave in-flight requests and authenticated relays alone. Never replay a POST.
function dropIdleConnections(agents = [http.globalAgent, https.globalAgent]) {
	for (const agent of agents) {
		for (const sockets of Object.values(agent.freeSockets)) {
			for (const socket of sockets) socket.destroy();
		}
	}
}

// Reject absolute-URL, protocol-relative, backslash, and header-splitting targets
// so `new URL(req.url, activeUpstream)` can never escape `activeUpstream` (W1-34 F1).
function resolveProxyTarget(req, activeUpstream) {
	const rawUrl = req.url || '/';
	if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/') || rawUrl.startsWith('//') || /[\\\r\n\0]/.test(rawUrl)) {
		throw new Error('DESKTOP_PROXY_URL_INVALID');
	}
	const base = new URL(activeUpstream);
	const upstream = new URL(rawUrl, base);
	if (upstream.origin !== base.origin) {
		throw new Error('DESKTOP_PROXY_ORIGIN_MISMATCH');
	}
	return upstream;
}

// The UI has per-action deadlines (up to 120s for compilation). Bound idle
// traffic as well, including callers that do not pass an AbortSignal.
function proxyHttpRequest(req, res, activeUpstream, idleMs = 120_000) {
	let upstream;
	try {
		upstream = resolveProxyTarget(req, activeUpstream);
	} catch (err) {
		res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
		res.end(JSON.stringify({ ok: false, error: err.message }));
		return;
	}
	const transport = upstream.protocol === 'https:' ? https : http;
	const headers = { ...req.headers, host: upstream.host, origin: upstream.origin };
	delete headers['accept-encoding'];
	const proxyReq = transport.request(
		{
			hostname: upstream.hostname,
			port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80),
			path: `${upstream.pathname}${upstream.search}`,
			method: req.method,
			headers,
			timeout: idleMs,
		},
		(proxyRes) => {
			proxyRes.on('error', () => res.destroy());
			res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
			proxyRes.pipe(res);
		},
	);
	proxyReq.once('timeout', () => proxyReq.destroy(new Error('DESKTOP_UPSTREAM_TIMEOUT')));
	res.once('close', () => {
		if (!res.writableFinished) proxyReq.destroy();
	});
	proxyReq.on('error', (err) => {
		if (res.destroyed) return;
		if (res.headersSent) return res.destroy();
		res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
		res.end(JSON.stringify({ ok: false, error: 'DESKTOP_UPSTREAM_UNREACHABLE', upstream: activeUpstream, detail: err.message }));
	});
	req.pipe(proxyReq);
}

function proxyWebSocketUpgrade(req, clientSocket, head, activeUpstream, handshakeMs = 10_000) {
	let upstream;
	try {
		upstream = resolveProxyTarget(req, activeUpstream);
	} catch {
		clientSocket.destroy();
		return;
	}
	const isTls = upstream.protocol === 'https:';
	const port = Number(upstream.port || (isTls ? 443 : 80));
	const connectOptions = isTls
		? { host: upstream.hostname, port, servername: upstream.hostname }
		: { host: upstream.hostname, port };
	const upstreamSocket = isTls ? tls.connect(connectOptions) : net.connect(connectOptions);

	upstreamSocket.setKeepAlive(true, 10_000);
	upstreamSocket.once(isTls ? 'secureConnect' : 'connect', () => {
		const rawHeaders = [];
		for (let i = 0; i < req.rawHeaders.length; i += 2) {
			const name = req.rawHeaders[i];
			const value = req.rawHeaders[i + 1];
			const lower = name.toLowerCase();
			if (lower === 'host') rawHeaders.push(`Host: ${upstream.host}`);
			else if (lower === 'origin') rawHeaders.push(`Origin: ${upstream.origin}`);
			else rawHeaders.push(`${name}: ${value}`);
		}
		upstreamSocket.write(`${req.method} ${upstream.pathname}${upstream.search} HTTP/1.1\r\n${rawHeaders.join('\r\n')}\r\n\r\n`);
		if (head && head.length > 0) upstreamSocket.write(head);
		upstreamSocket.pipe(clientSocket);
		clientSocket.pipe(upstreamSocket);
	});
	// Bound DNS, TCP, TLS and the wait for the upgrade response, never the
	// lifetime of an established relay, which may be idle for hours.
	const timer = setTimeout(() => upstreamSocket.destroy(), handshakeMs);
	const connected = () => clearTimeout(timer);
	upstreamSocket.once('data', connected);
	for (const [socket, peer] of [[upstreamSocket, clientSocket], [clientSocket, upstreamSocket]]) {
		socket.on('error', () => socket.destroy());
		socket.once('close', () => {
			clearTimeout(timer);
			if (!socket.readableEnded || !socket.writableFinished) peer.destroy();
		});
	}
}

module.exports = { resolveProxyTarget, proxyHttpRequest, proxyWebSocketUpgrade, dropIdleConnections };
