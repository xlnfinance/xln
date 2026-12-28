const { app, BrowserWindow, Menu, dialog, ipcMain, powerMonitor, safeStorage, shell } = require('electron');
const { createInterface } = require('node:readline');
const fs = require('node:fs');
const cli = require('./cli.cjs');
const http = require('node:http');
const path = require('node:path');
const { proxyHttpRequest, proxyWebSocketUpgrade, dropIdleConnections } = require('./proxy.cjs');
const { isAllowedExternalUrl, setDesktopSecurityHeaders } = require('./security.cjs');
const { installWalletTray } = require('./tray.cjs');
const {
	walletEntryPath, listenForWallet, readDesktopPrefs, writeDesktopPrefs, fullNodePlan, spawnObserver, ObserverStartup, QuitGuard,
} = require('./profile.cjs');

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
let fullNode = null;
const observer = new ObserverStartup();
let nodeRetry = null;
let stoppingNode = false;

function startFullNode() {
	if (quit.quitting || stoppingNode || fullNode || nodeRetry) return;
	try {
		const plan = fullNodePlan({
			root: ROOT, packaged: app.isPackaged, home: app.getPath('home'), directory: process.env.XLNC_HOME,
		});
		if (!observer.begin(plan.status, process.env)) return;
		const env = { ...process.env, XLNC_DESKTOP_ORIGIN: serverBaseUrl };
		fullNode = spawnObserver(ROOT, plan, env, (error, source) => {
			if (source?.pid && fullNode !== source) return;
			if (!source?.pid) fullNode = null;
			if (stoppingNode || quit.quitting) return;
			observer.stop(error.code === 'ENOENT' ? 'missing-runtime' : 'failed');
			console.warn('XLNC full node:', error.message);
		});
		const child = fullNode;
		if (!child) return;
		child.once('close', code => {
			if (fullNode !== child) return;
			fullNode = null;
			if (quit.quitting || stoppingNode) return;
			const delay = observer.closed(code);
			if (delay === null) return;
			console.warn(`XLNC observer startup failed. Retrying in ${delay / 1000}s.`);
			nodeRetry = setTimeout(() => {
				nodeRetry = null;
				startFullNode();
			}, delay);
		});
		if (child.stdout) createInterface({ input: child.stdout }).on('line', line => {
			if (fullNode === child) observer.read(line);
		});
	} catch (error) {
		if (!fullNode?.pid) fullNode = null;
		observer.stop(error.code === 'ENOENT' ? 'missing-runtime' : 'failed');
		console.warn('XLNC full node:', error.message);
	}
}

// Closing our private pipe asks the foreground launcher to stop its own observer.
// A tray hide, cancelled quit, renderer reload or remote node never enters this path.
function stopFullNode() {
	clearTimeout(nodeRetry);
	nodeRetry = null;
	observer.stop();
	if (!fullNode?.pid || stoppingNode) return;
	stoppingNode = true;
	const child = fullNode;
	const finish = () => {
		if (!stoppingNode) return;
		stoppingNode = false;
		fullNode = null;
		if (quit.quitting) app.quit();
	};
	const timeout = setTimeout(() => {
		if (fullNode === child && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
		finish();
	}, 30_000);
	child.once('close', () => {
		clearTimeout(timeout);
		finish();
	});
	if (child.stdin && !child.stdin.destroyed) child.stdin.end();
}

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
	if (pathname === '/') pathname = '/ui/';
	const wallet = pathname.match(/^\/(ui2?)(\/.*)?$/);
	if (wallet) {
		const dir = wallet[1] === 'ui' ? UI_DIR : path.join(UI_DIR, 'ui2');
		return resolveInDir(dir, wallet[2] || '/', path.join(dir, 'index.html'));
	}
	if (fs.existsSync(path.join(WEB_DIR, 'index.html'))) {
		return resolveInDir(WEB_DIR, pathname, path.join(WEB_DIR, 'index.html'));
	}
	return resolveInDir(UI_DIR, pathname, null);
}

async function startStaticServer() {
	if (!fs.existsSync(path.join(UI_DIR, 'index.html'))) throw new Error(`Missing wallet build in ${UI_DIR}. Build ui first.`);

	staticServer = http.createServer((req, res) => {
		let pathname = '/';
		try {
			pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
		} catch {
			pathname = '/';
		}
		if (isProxyPath(pathname)) {
			proxyHttpRequest(req, res, activeUpstream);
			return;
		}
		const hasWebDir = fs.existsSync(path.join(WEB_DIR, 'index.html'));
		if (!hasWebDir && /^\/app(?:\/|$)/.test(pathname)) {
			res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
			res.end('Observer requires frontend/build (not bundled in this desktop build). Open /ui/ for the wallet.');
			return;
		}
		const filePath = resolveAsset(req.url || '/');
		if (!filePath) {
			if (!hasWebDir && !/^\/ui2?(?:\/|$)/.test(pathname)) {
				res.writeHead(302, { Location: '/ui/' });
				res.end();
				return;
			}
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
		proxyWebSocketUpgrade(req, socket, head, activeUpstream);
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
		return navigateTo('/ui/?action=' + action);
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
				...(cli.available ? [
					{ label: 'Open background node in browser', click: () => cli.openNode(message => dialog.showErrorBox(APP_NAME, message)) },
					{ label: 'Show CLI location', click: () => {
						try { shell.showItemInFolder(cli.installCli()); }
						catch (error) { dialog.showErrorBox(APP_NAME, error.message); }
					} },
				] : []),
				{ role: 'close' },
				{ type: 'separator' },
				{
					label: 'Xln Wallet',
					accelerator: 'CmdOrCtrl+1',
					click: () => navigateTo(walletEntryPath(false)),
				},
				...(fs.existsSync(path.join(WEB_DIR, 'index.html')) ? [{
					label: 'Network Observer',
					accelerator: 'CmdOrCtrl+2',
					click: () => navigateTo('/app?observer=1'),
				}] : []),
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

function createWindow(baseUrl, entryPath = walletEntryPath(false)) {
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
	owner.webContents.on('did-finish-load', () => {
		syncFocus();
		if (pendingDeepLink) {
			const url = pendingDeepLink;
			pendingDeepLink = null;
			sendDeepLink(url);
		}
	});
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
		if (app.isPackaged && !isSmokeMode() && cli.available && !process.execPath.includes('/AppTranslocation/')) {
			try { cli.installCli(); }
			catch (error) { console.warn('Xln Wallet CLI:', error.message); }
		}
		app.on('web-contents-created', (_event, contents) => {
			contents.session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
			contents.session.setPermissionCheckHandler(() => false);
		});
		if (!isSmokeMode() && !testnet) installProtocolHandler();
		createMenu();
		powerMonitor.on('resume', () => dropIdleConnections());
		powerMonitor.on('shutdown', () => { quit.quitting = true; stopFullNode(); });
		await startStaticServer();
		walletTray = installWalletTray({
			iconPath: process.platform === 'darwin'
				? path.join(ROOT, 'native/dist/TrayTemplate.png')
				: path.join(WEB_DIR, 'favicon-32x32.png'),
			baseUrl: serverBaseUrl, getWindow: () => mainWindow, showWallet: showMainWindow, openAction,
			isExiting: () => quit.quitting || isSmokeMode(),
		});
		const loginLaunch = process.platform === 'darwin' && app.isPackaged && app.getLoginItemSettings().wasOpenedAtLogin;
		const entry = walletEntryPath(loginLaunch && !pendingDeepLink && !isSmokeMode());
		if (!isSmokeMode() && !quit.quitting) startFullNode();
		if (entry) createWindow(serverBaseUrl, entry);
	}).catch(error => {
		stopFullNode();
		if (isSmokeMode()) return finishSmoke(1, `XLN_DESKTOP_START_FAILED ${error.message}`);
		dialog.showErrorBox('Xln Wallet could not open your wallet', error.message);
		app.exit(1);
	});

	app.on('activate', showMainWindow);

	app.on('will-quit', event => {
		quit.quitting = true;
		if (fullNode?.pid) {
			event.preventDefault();
			stopFullNode();
			return;
		}
		stopFullNode();
		if (staticServer) staticServer.close();
	});
}

function assertWalletSender(event) {
	if (
		!mainWindow ||
		mainWindow.isDestroyed() ||
		event.sender !== mainWindow.webContents ||
		event.senderFrame !== mainWindow.webContents.mainFrame ||
		!serverBaseUrl ||
		!event.senderFrame?.url.startsWith(`${serverBaseUrl}/`)
	) {
		throw new Error('DESKTOP_IPC_SENDER_FORBIDDEN');
	}
}

function isSecureKeychainAvailable() {
	if (!safeStorage.isEncryptionAvailable()) return false;
	// Refuse Linux plaintext backend (W1-34 F2).
	if (
		process.platform === 'linux' &&
		typeof safeStorage.getSelectedStorageBackend === 'function' &&
		safeStorage.getSelectedStorageBackend() === 'basic_text'
	) {
		return false;
	}
	return true;
}

// Each preload captures the selected stack once, including after the Network menu reloads the window.
ipcMain.on('xln-desktop-stack-origin', event => {
	event.returnValue = new URL(activeUpstream).origin;
});

ipcMain.handle('xln-desktop-version', event => {
	assertWalletSender(event);
	return app.getVersion();
});

ipcMain.handle('xln-desktop-full-node-status', event => {
	assertWalletSender(event);
	return observer.status;
});

ipcMain.handle('xln-desktop-stack-info', event => {
	assertWalletSender(event);
	return {
		platform: process.platform,
		arch: process.arch,
		upstream: activeUpstream,
		keychainAvailable: isSecureKeychainAvailable(),
	};
});

ipcMain.handle('xln-desktop-keychain-status', event => {
	assertWalletSender(event);
	return {
		available: isSecureKeychainAvailable(),
		platform: process.platform,
	};
});

ipcMain.handle('xln-desktop-keychain-encrypt', (event, plaintext) => {
	assertWalletSender(event);
	if (!isSecureKeychainAvailable()) {
		throw new Error(
			process.platform === 'linux' && safeStorage.isEncryptionAvailable()
				? 'OS_KEYCHAIN_PLAINTEXT_BACKEND_FORBIDDEN'
				: 'OS_KEYCHAIN_UNAVAILABLE',
		);
	}
	if (typeof plaintext !== 'string' || Buffer.byteLength(plaintext, 'utf8') > MAX_KEYCHAIN_BYTES) {
		throw new Error('OS_KEYCHAIN_PAYLOAD_INVALID');
	}
	return safeStorage.encryptString(plaintext).toString('base64');
});

ipcMain.handle('xln-desktop-keychain-decrypt', (event, ciphertextBase64) => {
	assertWalletSender(event);
	if (!isSecureKeychainAvailable()) {
		throw new Error(
			process.platform === 'linux' && safeStorage.isEncryptionAvailable()
				? 'OS_KEYCHAIN_PLAINTEXT_BACKEND_FORBIDDEN'
				: 'OS_KEYCHAIN_UNAVAILABLE',
		);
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

ipcMain.handle('xln-desktop-recovery-status', event => {
	assertWalletSender(event);
	const { dir, customDir } = getRecoveryDir();
	return { dir, customDir, ...summarizeRecoveryDir(dir) };
});

ipcMain.handle('xln-desktop-pick-recovery-dir', async event => {
	assertWalletSender(event);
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

ipcMain.handle('xln-desktop-save-recovery-bundle', (event, payload = {}) => {
	assertWalletSender(event);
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
	const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}`;
	let fd = -1;
	try {
		fd = fs.openSync(tmpPath, 'wx', 0o600);
		fs.writeFileSync(fd, envelope, 'utf8');
		fs.fsyncSync(fd);
		fs.closeSync(fd);
		fd = -1;
		fs.renameSync(tmpPath, targetPath);
		try {
			const dirFd = fs.openSync(dir, 'r');
			try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
		} catch {}
	} catch (error) {
		if (fd !== -1) try { fs.closeSync(fd); } catch {}
		try { fs.unlinkSync(tmpPath); } catch {}
		throw error;
	}
	return { ok: true, height, path: targetPath };
});
