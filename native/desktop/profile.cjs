const fs = require('node:fs');
const { spawn } = require('node:child_process');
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

function walletEntryPath(loginLaunch) {
	// Normal opens let the wallet auto-resume unless the user explicitly signed out.
	return loginLaunch ? null : '/ui/';
}

// Only data comes from XLNC_HOME. Never run code from a network directory.
function fullNodePlan({ root, packaged, home, directory }) {
	const data = directory || path.join(home, '.xln', 'xlnc');
	const isFile = file => fs.lstatSync(file, { throwIfNoEntry: false })?.isFile();
	if (!path.isAbsolute(data) || !['observer.json', 'identity'].some(file => isFile(path.join(data, 'network', file)))) {
		return { status: directory ? 'invalid-directory' : 'unconfigured' };
	}
	const daemon = path.join(root, 'daemon');
	const entry = packaged ? path.join(daemon, 'full-node.js') : path.join(root, 'tools/xlnc/full-node.ts');
	const bun = packaged ? path.join(daemon, process.platform === 'win32' ? 'bun.exe' : 'bun') : 'bun';
	if (!isFile(entry) || (packaged && !isFile(bun))) return { status: 'missing-runtime' };
	return { status: 'starting', bun, args: ['--no-env-file', entry, data], data };
}

function isObserverReady(line) {
	return /^XLNC_OBSERVER_READY:[0-9]+$/.test(line);
}

// Node may return a ChildProcess without a pid or pipes and emit ENOENT
// asynchronously. Do not retain such a handle or wait for it during quit.
function spawnObserver(root, plan, env, onError) {
	try {
		const child = spawn(plan.bun, plan.args, {
			cwd: root, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
			env: { ...env, XLNC_DESKTOP: '1', XLNC_HOME: plan.data },
		});
		child.on('error', error => onError(error, child));
		return child.pid ? child : null;
	} catch (error) {
		onError(error, null);
		return null;
	}
}

// Exit codes from tools/xlnc/full-node.ts after its own Besu process has closed.
const INVALID_OBSERVER_DATA = 65;
const OBSERVER_UNAVAILABLE = 75;
class ObserverStartup {
	#phase = 'idle';
	#retries = 0;
	#delay = 5_000;

	get status() {
		if (this.#phase === 'idle') return 'unconfigured';
		return this.#phase === 'waiting' ? 'starting' : this.#phase;
	}

	begin(planStatus, env) {
		if (this.#phase !== 'idle' && this.#phase !== 'waiting') return false;
		this.#phase = planStatus;
		if (planStatus !== 'starting') return false;
		if (!env.XLNC_BESU_BIN || !env.JAVA_HOME) {
			this.#phase = 'failed';
			return false;
		}
		return true;
	}

	read(line) {
		if (this.#phase === 'starting' && isObserverReady(line)) this.#phase = 'running';
	}

	stop(status = 'stopped') {
		this.#phase = status;
	}

	closed(code) {
		if (this.#phase !== 'starting' && this.#phase !== 'running') return null;
		if (code === 0 || code === null || code === INVALID_OBSERVER_DATA || this.#phase === 'running') {
			this.stop(code === 0 ? 'stopped' : 'failed');
			return null;
		}
		// Network and clock recovery have no deadline. Only Besu failures spend the retry budget.
		if (code !== OBSERVER_UNAVAILABLE) {
			if (this.#retries >= 8) {
				this.stop('failed');
				return null;
			}
			this.#retries++;
		}
		this.#phase = 'waiting';
		const delay = this.#delay;
		this.#delay = Math.min(300_000, delay * 2);
		return delay;
	}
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

module.exports = {
	readDesktopPrefs, writeDesktopPrefs, listenForWallet, walletEntryPath, fullNodePlan, isObserverReady, spawnObserver,
	ObserverStartup, QuitGuard,
};
