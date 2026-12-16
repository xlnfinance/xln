const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');

function readDesktopPrefs(file) {
	if (!fs.existsSync(file)) return {};
	const prefs = JSON.parse(fs.readFileSync(file, 'utf8'));
	if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs)) throw new Error('XLN_DESKTOP_PREFS_INVALID');
	return prefs;
}

function writeDesktopPrefs(file, next) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file + '.tmp', JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
	fs.renameSync(file + '.tmp', file);
}

// The port is part of the localStorage and IndexedDB origin. If occupied,
// stop instead of silently presenting an empty wallet at a different URL.
async function listenForWallet(server, file) {
	const prefs = file ? readDesktopPrefs(file) : {};
	const port = prefs.walletPort;
	if (port !== undefined && (!Number.isInteger(port) || port < 1024 || port > 65535)) {
		throw new Error('XLN_DESKTOP_PORT_INVALID');
	}
	server.listen(port ?? 0, '127.0.0.1');
	await once(server, 'listening');
	const address = server.address();
	if (!address || typeof address === 'string') throw new Error('Could not bind XLN desktop server');
	if (file && !port) writeDesktopPrefs(file, { ...prefs, walletPort: address.port });
	return 'http://127.0.0.1:' + address.port;
}

function walletEntryPath(flagship, loginLaunch) {
	if (loginLaunch) return null;
	// The manual gate suppresses even the automatic test wallet resume.
	return flagship ? '/ui/?gate=1' : '/app';
}

// Cmd-Q, the Dock and the tray can all request quit while the dialog is up.
// A late "Keep running" must never block an OS shutdown.
class QuitGuard {
	quitting = false;
	asking = false;
	request() {
		if (this.quitting || this.asking) return false;
		this.asking = true;
		return true;
	}
	respond(response) {
		if (!this.asking || this.quitting) return false;
		this.asking = false;
		this.quitting = response === 1;
		return this.quitting;
	}
}

module.exports = { readDesktopPrefs, writeDesktopPrefs, listenForWallet, walletEntryPath, QuitGuard };
