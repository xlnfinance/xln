const { app, BrowserWindow, Menu, Notification, dialog, ipcMain, safeStorage, shell } = require('electron');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const tls = require('node:tls');
const {
	isAllowedExternalUrl,
	sanitizeNotificationPayload,
	setDesktopSecurityHeaders,
} = require('./security.cjs');

const ROOT = path.resolve(__dirname, '../..');
const WEB_DIR = path.resolve(process.env.XLN_DESKTOP_WEB_DIR || path.join(ROOT, 'frontend/build'));
const UI_DIR = path.resolve(process.env.XLN_DESKTOP_UI_DIR || path.join(ROOT, 'ui/dist'));
const APP_NAME = 'xln finance';
const DEFAULT_UPSTREAM = (process.env.XLN_DESKTOP_STACK_ORIGIN || 'https://xln.finance').replace(/\/+$/, '');
const MAX_KEYCHAIN_BYTES = 16 * 1024;
const MAX_RECOVERY_BUNDLE_BYTES = 16 * 1024 * 1024;
const RECOVERY_LOOKUP_RE = /^(?:0x)?([0-9a-f]{64})$/i;

let activeUpstream = DEFAULT_UPSTREAM;
let mainWindow = null;
let staticServer = null;
let serverBaseUrl = '';
let isQuitting = false;
let pendingDeepLink = null;
let smokeTimer = null;

function isSmokeMode() {
	return process.env.XLN_ELECTRON_SMOKE === '1';
}

function smokeTimeoutMs() {
	const raw = Number(process.env.XLN_ELECTRON_SMOKE_TIMEOUT_MS || '15000');
	return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 15000;
}

function finishSmoke(exitCode, message) {
	if (!isSmokeMode()) return;
	if (smokeTimer) {
		clearTimeout(smokeTimer);
		smokeTimer = null;
	}
	if (message) {
		const writer = exitCode === 0 ? console.log : console.error;
		writer(message);
	}
	app.exit(exitCode);
}

function installSmokeTimeout() {
	if (!isSmokeMode()) return;
	smokeTimer = setTimeout(() => {
		finishSmoke(1, `XLN_ELECTRON_SMOKE_TIMEOUT after ${smokeTimeoutMs()}ms`);
	}, smokeTimeoutMs());
}

const mimeTypes = new Map([
	['.html', 'text/html; charset=utf-8'],
	['.js', 'text/javascript; charset=utf-8'],
	['.mjs', 'text/javascript; charset=utf-8'],
	['.css', 'text/css; charset=utf-8'],
	['.json', 'application/json; charset=utf-8'],
	['.webmanifest', 'application/manifest+json; charset=utf-8'],
	['.png', 'image/png'],
	['.jpg', 'image/jpeg'],
	['.jpeg', 'image/jpeg'],
	['.svg', 'image/svg+xml; charset=utf-8'],
	['.ico', 'image/x-icon'],
	['.wasm', 'application/wasm'],
	['.woff2', 'font/woff2'],
	['.mp3', 'audio/mpeg'],
	['.txt', 'text/plain; charset=utf-8'],
	['.md', 'text/markdown; charset=utf-8'],
]);

function hasFlagshipUi() {
	return fs.existsSync(path.join(UI_DIR, 'index.html'));
}

function isProxyPath(pathname) {
	return (
		pathname === '/api' ||
		pathname.startsWith('/api/') ||
		pathname === '/rpc' ||
		pathname.startsWith('/rpc/') ||
		pathname === '/rpc2' ||
		pathname.startsWith('/rpc2/') ||
		pathname === '/relay' ||
		pathname.startsWith('/relay/')
	);
}

function resolveInDir(baseDir, subPath, spaIndexFile) {
	let filePath = path.resolve(baseDir, `.${subPath}`);
	if (!filePath.startsWith(`${baseDir}${path.sep}`) && filePath !== baseDir) return null;
	if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
		filePath = path.join(filePath, 'index.html');
	}
	if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) return filePath;
	const htmlPath = `${filePath}.html`;
	if (fs.existsSync(htmlPath) && fs.statSync(htmlPath).isFile()) return htmlPath;
	return spaIndexFile && fs.existsSync(spaIndexFile) ? spaIndexFile : null;
}

function resolveAsset(requestUrl) {
	let pathname = '/';
	try {
		pathname = decodeURIComponent(new URL(requestUrl, 'http://127.0.0.1').pathname);
	} catch {
		pathname = '/';
	}
	if (pathname === '/ui' || pathname.startsWith('/ui/')) {
		if (hasFlagshipUi()) {
			const sub = pathname === '/ui' ? '/' : pathname.slice(3);
			return resolveInDir(UI_DIR, sub, path.join(UI_DIR, 'index.html'));
		}
	}
	if (pathname === '/') pathname = hasFlagshipUi() ? '/ui/' : '/app';
	if (pathname === '/ui/' && hasFlagshipUi()) {
		return path.join(UI_DIR, 'index.html');
	}
	return resolveInDir(WEB_DIR, pathname, path.join(WEB_DIR, 'index.html'));
}

function proxyHttpRequest(req, res) {
	const upstream = new URL(req.url || '/', activeUpstream);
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
			timeout: 30_000,
		},
		(proxyRes) => {
			res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
			proxyRes.pipe(res);
		},
	);
	proxyReq.on('error', (err) => {
		if (!res.headersSent) {
			res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
			res.end(JSON.stringify({ ok: false, error: 'DESKTOP_UPSTREAM_UNREACHABLE', upstream: activeUpstream, detail: err.message }));
		}
	});
	req.pipe(proxyReq);
}

function proxyWebSocketUpgrade(req, clientSocket, head) {
	const upstream = new URL(req.url || '/', activeUpstream);
	const isTls = upstream.protocol === 'https:';
	const port = Number(upstream.port || (isTls ? 443 : 80));
	const connectOptions = isTls
		? { host: upstream.hostname, port, servername: upstream.hostname }
		: { host: upstream.hostname, port };
	const upstreamSocket = isTls ? tls.connect(connectOptions) : net.connect(connectOptions);

	upstreamSocket.on('connect', () => {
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
	const closeBoth = () => {
		try { clientSocket.destroy(); } catch {}
		try { upstreamSocket.destroy(); } catch {}
	};
	upstreamSocket.on('error', closeBoth);
	clientSocket.on('error', closeBoth);
}

function startStaticServer() {
	return new Promise((resolve, reject) => {
		if (!fs.existsSync(path.join(WEB_DIR, 'index.html')) && !hasFlagshipUi()) {
			reject(new Error(`Missing web build in ${WEB_DIR} and ${UI_DIR}. Build frontend or ui first.`));
			return;
		}

		staticServer = http.createServer((req, res) => {
			let pathname = '/';
			try {
				pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
			} catch {
				pathname = '/';
			}
			if (isProxyPath(pathname)) {
				proxyHttpRequest(req, res);
				return;
			}
			const filePath = resolveAsset(req.url || '/');
			if (!filePath) {
				res.writeHead(403);
				res.end('Forbidden');
				return;
			}

			fs.readFile(filePath, (err, data) => {
				if (err) {
					res.writeHead(404);
					res.end('Not found');
					return;
				}
				res.setHeader('Cache-Control', 'no-store');
				res.setHeader('Content-Type', mimeTypes.get(path.extname(filePath)) || 'application/octet-stream');
				setDesktopSecurityHeaders(res);
				res.end(data);
			});
		});

		staticServer.on('upgrade', (req, socket, head) => {
			proxyWebSocketUpgrade(req, socket, head);
		});

		staticServer.once('error', reject);
		staticServer.listen(0, '127.0.0.1', () => {
			const address = staticServer.address();
			if (!address || typeof address === 'string') {
				reject(new Error('Could not bind XLN desktop server'));
				return;
			}
			serverBaseUrl = `http://127.0.0.1:${address.port}`;
			resolve(serverBaseUrl);
		});
	});
}

function showMainWindow() {
	if (!mainWindow) return;
	if (mainWindow.isMinimized()) mainWindow.restore();
	mainWindow.show();
	mainWindow.focus();
}

function navigateTo(routePath) {
	if (!mainWindow || !serverBaseUrl) return;
	mainWindow.loadURL(`${serverBaseUrl}${routePath}`);
	showMainWindow();
}

function setUpstreamOrigin(nextOrigin) {
	activeUpstream = nextOrigin.replace(/\/+$/, '');
	createMenu();
	if (mainWindow) mainWindow.webContents.reload();
}

function sendDeepLink(url) {
	if (!url) return;
	if (!mainWindow || mainWindow.webContents.isLoading()) {
		pendingDeepLink = url;
		return;
	}
	mainWindow.webContents.send('xln-desktop-deeplink', url);
	showMainWindow();
}

function installProtocolHandler() {
	const entry = process.argv[1] ? path.resolve(process.argv[1]) : __filename;
	if (process.defaultApp) {
		app.setAsDefaultProtocolClient('xln', process.execPath, [entry]);
		return;
	}
	app.setAsDefaultProtocolClient('xln');
}

function createMenu() {
	Menu.setApplicationMenu(Menu.buildFromTemplate([
		{
			label: APP_NAME,
			submenu: [
				{ label: 'Show xln finance', click: showMainWindow },
				{ type: 'separator' },
				{ role: 'hide' },
				{ role: 'hideOthers' },
				{ role: 'unhide' },
				{ type: 'separator' },
				{ role: 'quit' },
			],
		},
		{
			label: 'Wallet',
			submenu: [
				{
					label: 'Flagship Wallet (React /ui/)',
					accelerator: 'CmdOrCtrl+1',
					click: () => navigateTo('/ui/'),
				},
				{
					label: 'Network Observer (Svelte /app)',
					accelerator: 'CmdOrCtrl+2',
					click: () => navigateTo('/app'),
				},
				{
					label: 'Live Network Status (/status)',
					accelerator: 'CmdOrCtrl+3',
					click: () => navigateTo('/status'),
				},
				{ type: 'separator' },
				{
					label: 'Network: xln.finance (Public Testnet)',
					type: 'radio',
					checked: activeUpstream === 'https://xln.finance',
					click: () => setUpstreamOrigin('https://xln.finance'),
				},
				{
					label: 'Network: Local Stack (127.0.0.1:8080)',
					type: 'radio',
					checked: activeUpstream === 'http://127.0.0.1:8080',
					click: () => setUpstreamOrigin('http://127.0.0.1:8080'),
				},
			],
		},
		{
			label: 'Edit',
			submenu: [
				{ role: 'undo' },
				{ role: 'redo' },
				{ type: 'separator' },
				{ role: 'cut' },
				{ role: 'copy' },
				{ role: 'paste' },
				{ role: 'selectAll' },
			],
		},
		{
			label: 'View',
			submenu: [
				{ role: 'reload' },
				{ role: 'forceReload' },
				{ role: 'toggleDevTools' },
				{ type: 'separator' },
				{ role: 'resetZoom' },
				{ role: 'zoomIn' },
				{ role: 'zoomOut' },
				{ type: 'separator' },
				{ role: 'togglefullscreen' },
			],
		},
	]));
}

function createWindow(baseUrl) {
	mainWindow = new BrowserWindow({
		width: 1380,
		height: 900,
		minWidth: 960,
		minHeight: 660,
		title: APP_NAME,
		backgroundColor: '#0a0c10',
		titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
		...(process.platform === 'darwin' ? { trafficLightPosition: { x: 14, y: 14 } } : {}),
		show: false,
		webPreferences: {
			preload: path.join(__dirname, 'preload.cjs'),
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true,
			webSecurity: true,
		},
	});

	mainWindow.once('ready-to-show', () => showMainWindow());
	// The wallet UI is local. External navigation is a trust boundary: keep it
	// out of the privileged app window and only hand safe web/mail URLs to OS.
	mainWindow.webContents.setWindowOpenHandler(({ url }) => {
		if (url.startsWith('xln://')) {
			sendDeepLink(url);
			return { action: 'deny' };
		}
		if (isAllowedExternalUrl(url)) shell.openExternal(url);
		return { action: 'deny' };
	});
	mainWindow.webContents.on('will-navigate', (event, url) => {
		if (url === baseUrl || url.startsWith(`${baseUrl}/`)) return;
		event.preventDefault();
		if (url.startsWith('xln://')) {
			sendDeepLink(url);
			return;
		}
		if (isAllowedExternalUrl(url)) shell.openExternal(url);
	});
	mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedUrl) => {
		finishSmoke(1, `XLN_ELECTRON_SMOKE_LOAD_FAILED code=${errorCode} url=${validatedUrl} error=${errorDescription}`);
	});
	mainWindow.webContents.on('render-process-gone', (_event, details) => {
		finishSmoke(1, `XLN_ELECTRON_SMOKE_RENDER_GONE reason=${details.reason} exitCode=${details.exitCode}`);
	});
	mainWindow.webContents.once('did-finish-load', () => {
		if (pendingDeepLink) {
			const url = pendingDeepLink;
			pendingDeepLink = null;
			sendDeepLink(url);
		}
		finishSmoke(0, 'XLN_ELECTRON_SMOKE_READY');
	});
	mainWindow.on('close', (event) => {
		if (isQuitting) return;
		event.preventDefault();
		mainWindow.hide();
	});

	const entryPath = hasFlagshipUi() ? '/ui/' : '/app';
	mainWindow.loadURL(`${baseUrl}${entryPath}`);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
	app.quit();
} else {
	app.on('second-instance', (_event, argv) => {
		sendDeepLink(argv.find(arg => arg.startsWith('xln://')) || null);
		showMainWindow();
	});

	app.on('open-url', (event, url) => {
		event.preventDefault();
		sendDeepLink(url);
	});

	app.on('before-quit', () => {
		isQuitting = true;
	});

	app.whenReady().then(async () => {
		app.name = APP_NAME;
		installSmokeTimeout();
		app.on('web-contents-created', (_event, contents) => {
			contents.session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
			contents.session.setPermissionCheckHandler(() => false);
		});
		installProtocolHandler();
		createMenu();
		const baseUrl = await startStaticServer();
		createWindow(baseUrl);
	});

	app.on('activate', () => {
		if (!mainWindow) return;
		showMainWindow();
	});

	app.on('will-quit', () => {
		if (staticServer) staticServer.close();
	});
}

ipcMain.handle('xln-desktop-notify-payment-wake', (_event, payload = {}) => {
	if (!Notification.isSupported()) return { ok: false, reason: 'notifications-unsupported' };
	const safePayload = sanitizeNotificationPayload(payload);
	const notification = new Notification({
		title: safePayload.title,
		body: safePayload.body,
		silent: false,
	});
	notification.on('click', showMainWindow);
	notification.show();
	return { ok: true };
});

ipcMain.handle('xln-desktop-version', () => app.getVersion());

ipcMain.handle('xln-desktop-stack-info', () => ({
	platform: process.platform,
	arch: process.arch,
	upstream: activeUpstream,
	flagshipUi: hasFlagshipUi(),
	keychainAvailable: safeStorage.isEncryptionAvailable(),
}));

ipcMain.handle('xln-desktop-keychain-status', () => ({
	available: safeStorage.isEncryptionAvailable(),
	platform: process.platform,
}));

ipcMain.handle('xln-desktop-keychain-encrypt', (_event, plaintext) => {
	if (!safeStorage.isEncryptionAvailable()) {
		throw new Error('OS_KEYCHAIN_UNAVAILABLE');
	}
	if (typeof plaintext !== 'string' || Buffer.byteLength(plaintext, 'utf8') > MAX_KEYCHAIN_BYTES) {
		throw new Error('OS_KEYCHAIN_PAYLOAD_INVALID');
	}
	return safeStorage.encryptString(plaintext).toString('base64');
});

ipcMain.handle('xln-desktop-keychain-decrypt', (_event, ciphertextBase64) => {
	if (!safeStorage.isEncryptionAvailable()) {
		throw new Error('OS_KEYCHAIN_UNAVAILABLE');
	}
	if (typeof ciphertextBase64 !== 'string' || ciphertextBase64.length > MAX_KEYCHAIN_BYTES * 2) {
		throw new Error('OS_KEYCHAIN_CIPHERTEXT_INVALID');
	}
	return safeStorage.decryptString(Buffer.from(ciphertextBase64, 'base64'));
});

function prefsFilePath() {
	return path.join(app.getPath('userData'), 'desktop-prefs.json');
}

function readDesktopPrefs() {
	try {
		const raw = fs.readFileSync(prefsFilePath(), 'utf8');
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === 'object' ? parsed : {};
	} catch {
		return {};
	}
}

function writeDesktopPrefs(next) {
	const target = prefsFilePath();
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.writeFileSync(target, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
}

function getRecoveryDir() {
	const prefs = readDesktopPrefs();
	const customDir = typeof prefs.recoveryDir === 'string' && prefs.recoveryDir.trim()
		? path.resolve(prefs.recoveryDir.trim())
		: null;
	return {
		dir: customDir || path.join(app.getPath('userData'), 'recovery-bundles'),
		customDir,
	};
}

function summarizeRecoveryDir(dir) {
	if (!fs.existsSync(dir)) return { files: [], latestHeight: 0 };
	const files = [];
	let latestHeight = 0;
	for (const name of fs.readdirSync(dir)) {
		if (!name.endsWith('.xln-bundle.json')) continue;
		const fullPath = path.join(dir, name);
		const stat = fs.statSync(fullPath);
		if (!stat.isFile()) continue;
		let height = 0;
		try {
			const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
			if (Number.isSafeInteger(parsed?.height) && parsed.height > 0) height = parsed.height;
		} catch {}
		if (height > latestHeight) latestHeight = height;
		files.push({
			lookupKey: name.replace(/\.xln-bundle\.json$/, ''),
			height,
			bytes: stat.size,
			savedAt: Math.floor(stat.mtimeMs),
		});
	}
	return {
		files: files.sort((a, b) => b.savedAt - a.savedAt),
		latestHeight,
	};
}

ipcMain.handle('xln-desktop-recovery-status', () => {
	const { dir, customDir } = getRecoveryDir();
	return { dir, customDir, ...summarizeRecoveryDir(dir) };
});

ipcMain.handle('xln-desktop-pick-recovery-dir', async () => {
	const { dir } = getRecoveryDir();
	const result = await dialog.showOpenDialog(mainWindow, {
		defaultPath: dir,
		properties: ['openDirectory', 'createDirectory'],
		title: 'Choose XLN Recovery Backup Folder',
	});
	if (result.canceled || !result.filePaths?.[0]) return { canceled: true, dir };
	const selected = path.resolve(result.filePaths[0]);
	const prefs = readDesktopPrefs();
	writeDesktopPrefs({ ...prefs, recoveryDir: selected });
	return { canceled: false, dir: selected };
});

ipcMain.handle('xln-desktop-save-recovery-bundle', (_event, payload = {}) => {
	const match = typeof payload?.lookupKey === 'string' ? payload.lookupKey.trim().match(RECOVERY_LOOKUP_RE) : null;
	if (!match) throw new Error('DESKTOP_RECOVERY_LOOKUP_KEY_INVALID');
	const height = Number(payload?.height);
	if (!Number.isSafeInteger(height) || height <= 0) throw new Error('DESKTOP_RECOVERY_HEIGHT_INVALID');
	const bundleJson = payload?.bundleJson;
	if (typeof bundleJson !== 'string' || Buffer.byteLength(bundleJson, 'utf8') > MAX_RECOVERY_BUNDLE_BYTES) {
		throw new Error('DESKTOP_RECOVERY_BUNDLE_TOO_LARGE');
	}
	const parsedBundle = JSON.parse(bundleJson);
	const bundles = Array.isArray(parsedBundle?.bundles) ? parsedBundle.bundles : [parsedBundle];
	const { dir } = getRecoveryDir();
	fs.mkdirSync(dir, { recursive: true });
	const lookupHex = match[1].toLowerCase();
	const targetPath = path.join(dir, `${lookupHex}.xln-bundle.json`);
	if (fs.existsSync(targetPath)) {
		try {
			const existing = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
			if (Number.isSafeInteger(existing?.height) && existing.height > height) {
				return { ok: true, skipped: 'stale-height', height: existing.height, path: targetPath };
			}
		} catch {}
	}
	const envelope = JSON.stringify({
		version: 1,
		lookupKey: `0x${lookupHex}`,
		height,
		savedAt: Date.now(),
		bundles,
	});
	const tmpPath = `${targetPath}.tmp`;
	fs.writeFileSync(tmpPath, envelope, 'utf8');
	fs.renameSync(tmpPath, targetPath);
	return { ok: true, height, path: targetPath };
});
