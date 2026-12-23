const { app, BrowserWindow, Menu, dialog, ipcMain, powerMonitor, safeStorage, shell } = require('electron');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const tls = require('node:tls');
const { isAllowedExternalUrl, setDesktopSecurityHeaders } = require('./security.cjs');
const { installWalletTray } = require('./tray.cjs');
const { walletEntryPath, listenForWallet, readDesktopPrefs, writeDesktopPrefs, QuitGuard } = require('./profile.cjs');

const ROOT = path.resolve(__dirname, '../..');
const WEB_DIR = path.resolve(process.env.XLN_DESKTOP_WEB_DIR || path.join(ROOT, 'frontend/build'));
const UI_DIR = path.resolve(process.env.XLN_DESKTOP_UI_DIR || path.join(ROOT, 'ui/dist'));
const APP_NAME = 'Xln Wallet';
const testnet = app.isPackaged && require('../../package.json').xlnTestnet === true;
// Electron derives its storage path from the product name. Keep existing profiles separate.
if (app.isPackaged && !app.commandLine.hasSwitch('user-data-dir')) {
	app.setPath('userData', path.join(app.getPath('appData'), testnet ? 'XLN Testnet' : 'xln finance'));
}
const DEFAULT_UPSTREAM = (process.env.XLN_DESKTOP_STACK_ORIGIN || 'https://xln.finance').replace(/\/+$/, '');
const MAX_KEYCHAIN_BYTES = 16 * 1024;
const MAX_RECOVERY_BUNDLE_BYTES = 16 * 1024 * 1024;
const RECOVERY_LOOKUP_RE = /^(?:0x)?([0-9a-f]{64})$/i;

let activeUpstream = DEFAULT_UPSTREAM;
let mainWindow = null;
let walletTray = null;
let staticServer = null;
let serverBaseUrl = '';
const quit = new QuitGuard();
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
	if (pathname === '/') pathname = hasFlagshipUi() ? '/ui/' : '/app';
	const wallet = pathname.match(/^\/(ui2?)(\/.*)?$/);
	if (wallet) {
		const dir = wallet[1] === 'ui' ? UI_DIR : path.join(UI_DIR, 'ui2');
		return resolveInDir(dir, wallet[2] || '/', path.join(dir, 'index.html'));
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

async function startStaticServer() {
	if (!fs.existsSync(path.join(WEB_DIR, 'index.html')) && !hasFlagshipUi()) {
		throw new Error(`Missing web build in ${WEB_DIR} and ${UI_DIR}. Build frontend or ui first.`);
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

	serverBaseUrl = await listenForWallet(staticServer, isSmokeMode() ? null : prefsFilePath());
}

function showMainWindow() {
	if (!serverBaseUrl || quit.quitting) return;
	if (!mainWindow) return createWindow(serverBaseUrl);
	if (process.platform === 'darwin' && app.isHidden()) app.show();
	if (mainWindow.isMinimized()) mainWindow.restore();
	mainWindow.show();
	mainWindow.focus();
}

function openAction(action) {
	if (!serverBaseUrl || quit.quitting) return;
	if (!mainWindow || !mainWindow.webContents.getURL().startsWith(serverBaseUrl + '/ui/')) {
		return navigateTo('/ui/?gate=1&action=' + action);
	}
	showMainWindow();
	mainWindow.webContents.send('xln-wallet-action', action);
}

function navigateTo(routePath) {
	if (!serverBaseUrl) return;
	if (!mainWindow) return createWindow(serverBaseUrl, routePath);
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
		if (!mainWindow) showMainWindow();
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
				{ label: 'Show Xln Wallet', click: showMainWindow },
				{ type: 'separator' },
				{ role: 'hide' },
				{ role: 'hideOthers' },
				{ role: 'unhide' },
				{ type: 'separator' },
				{ role: 'quit', label: 'Quit Xln Wallet…' },
			],
		},
		{
			label: 'Wallet',
			submenu: [
				{ role: 'close' },
				{ type: 'separator' },
				{
					label: 'Xln Wallet',
					accelerator: 'CmdOrCtrl+1',
					click: () => navigateTo(walletEntryPath(true, false)),
				},
				{
					label: 'Network Observer',
					accelerator: 'CmdOrCtrl+2',
					click: () => navigateTo('/app'),
				},
				{
					label: 'Network Status',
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

function createWindow(baseUrl, entryPath = walletEntryPath(hasFlagshipUi(), false)) {
	mainWindow = new BrowserWindow({
		width: 1380,
		height: 900,
		minWidth: 960,
		minHeight: 660,
		title: APP_NAME,
		backgroundColor: '#0a0c10',
		titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
		...(process.platform === 'darwin' ? { trafficLightPosition: { x: 16, y: 24 } } : {}),
		show: false,
		webPreferences: {
			preload: path.join(__dirname, 'preload.cjs'),
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true,
			webSecurity: true,
			// The connected wallet owns the Runtime, including its payment deadlines.
			backgroundThrottling: false,
		},
	});

	mainWindow.on('page-title-updated', event => event.preventDefault());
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
	const owner = mainWindow;
	// backgroundThrottling is off. The document can report focus while the
	// native window is hidden, so use macOS window state for acknowledgments.
	const syncFocus = () => {
		if (!owner.isDestroyed() && !owner.webContents.isDestroyed()) {
			owner.webContents.send('xln-wallet-focus', owner.isVisible() && owner.isFocused() && !owner.isMinimized());
		}
	};
	for (const event of ['hide', 'show', 'focus', 'blur', 'minimize', 'restore']) owner.on(event, syncFocus);
	owner.webContents.on('did-finish-load', syncFocus);
	owner.webContents.on('render-process-gone', (_event, details) => {
		if (isSmokeMode()) return finishSmoke(1, `XLN_ELECTRON_SMOKE_RENDER_GONE reason=${details.reason} exitCode=${details.exitCode}`);
		if (quit.quitting || owner.isDestroyed()) return;
		console.error('XLN_WALLET_RENDERER_GONE', details.reason, details.exitCode);
		// A crashed renderer cannot receive payments. Discard the dead window
		// instead of reloading an unlocked session or showing a blank page.
		owner.destroy();
	});
	owner.once('closed', () => {
		if (mainWindow !== owner) return;
		mainWindow = null;
		pendingDeepLink = null;
	});
	mainWindow.webContents.once('did-finish-load', () => {
		if (pendingDeepLink) {
			const url = pendingDeepLink;
			pendingDeepLink = null;
			sendDeepLink(url);
		}
		if (isSmokeMode()) {
			if (process.platform === 'darwin' && ROOT === path.join(process.resourcesPath, 'app') && !app.isPackaged) {
				return finishSmoke(1, 'XLN_DESKTOP_NOT_PACKAGED');
			}
			if (!walletTray || walletTray.isDestroyed()) return finishSmoke(1, 'XLN_TRAY_MISSING');
			if (process.platform === 'darwin' && walletTray.getTitle() !== '') return finishSmoke(1, 'XLN_TRAY_UNEXPECTED_TITLE');
			const contents = mainWindow.webContents;
			showMainWindow();
			mainWindow.close();
			if (contents.isDestroyed() || mainWindow.isVisible()) return finishSmoke(1, 'XLN_TRAY_HIDE_FAILED');
			showMainWindow();
			if (!mainWindow.isVisible() || mainWindow.webContents !== contents) return finishSmoke(1, 'XLN_TRAY_RESTORE_FAILED');
			finishSmoke(0, 'XLN_ELECTRON_SMOKE_READY');
		}
	});
	mainWindow.on('close', (event) => {
		if (quit.quitting) return;
		event.preventDefault();
		mainWindow.hide();
	});

	mainWindow.loadURL(baseUrl + entryPath);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
	if (isSmokeMode()) finishSmoke(1, 'XLN_ELECTRON_SMOKE_PROFILE_BUSY');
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

	app.on('before-quit', async event => {
		if (quit.quitting || !mainWindow) return;
		event.preventDefault();
		if (!quit.request()) return;
		try {
			const { response } = await dialog.showMessageBox({
				type: 'warning',
				message: 'Quit Xln Wallet and stop this wallet?',
				detail: 'This device will stop receiving payments until you reopen and unlock your wallet. Close the window instead to keep it running.',
				buttons: ['Keep running', 'Quit Xln Wallet'],
				defaultId: 0,
				cancelId: 0,
			});
			if (quit.respond(response)) app.quit();
		} catch (error) {
			quit.respond(0);
			dialog.showErrorBox('Xln Wallet is still running', error.message);
		}
	});

	app.whenReady().then(async () => {
		app.name = APP_NAME;
		installSmokeTimeout();
		app.on('web-contents-created', (_event, contents) => {
			contents.session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
			contents.session.setPermissionCheckHandler(() => false);
		});
		if (!isSmokeMode() && !testnet) installProtocolHandler();
		createMenu();
		powerMonitor.on('shutdown', () => { quit.quitting = true; });
		await startStaticServer();
		walletTray = installWalletTray({
			iconPath: process.platform === 'darwin'
				? path.join(ROOT, 'native/dist/TrayTemplate.png')
				: path.join(WEB_DIR, 'favicon-32x32.png'),
			baseUrl: serverBaseUrl, getWindow: () => mainWindow, showWallet: showMainWindow, openAction,
			isExiting: () => quit.quitting || isSmokeMode(),
		});
		const loginLaunch = process.platform === 'darwin' && app.isPackaged && app.getLoginItemSettings().wasOpenedAtLogin;
		const entry = walletEntryPath(hasFlagshipUi(), loginLaunch && !pendingDeepLink && !isSmokeMode());
		if (entry) createWindow(serverBaseUrl, entry);
	}).catch(error => {
		if (isSmokeMode()) return finishSmoke(1, `XLN_DESKTOP_START_FAILED ${error.message}`);
		dialog.showErrorBox('Xln Wallet could not open your wallet', error.message);
		app.exit(1);
	});

	app.on('activate', showMainWindow);

	app.on('will-quit', () => {
		if (staticServer) staticServer.close();
	});
}

// Each preload captures the selected stack once, including after the Network menu reloads the window.
ipcMain.on('xln-desktop-stack-origin', event => {
	event.returnValue = new URL(activeUpstream).origin;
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

function getRecoveryDir() {
	const prefs = readDesktopPrefs(prefsFilePath());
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
		title: 'Choose Xln Wallet Backup Folder',
	});
	if (result.canceled || !result.filePaths?.[0]) return { canceled: true, dir };
	const selected = path.resolve(result.filePaths[0]);
	const prefs = readDesktopPrefs(prefsFilePath());
	writeDesktopPrefs(prefsFilePath(), { ...prefs, recoveryDir: selected });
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
