import { expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { browserRelayTransport } from '../../core/node/network/p2p/p2p-endpoints';

const {
	listenForWallet, readDesktopPrefs, walletEntryPath, fullNodePlan, isObserverReady, spawnObserver, ObserverStartup, QuitGuard,
} = createRequire(import.meta.url)('../desktop/profile.cjs') as {
	spawnObserver: (
		root: string, plan: { bun: string; args: string[]; data: string }, env: Record<string, string>,
		onError: (error: NodeJS.ErrnoException) => void,
	) => import('node:child_process').ChildProcess | null;
	ObserverStartup: new () => {
		readonly status: string;
		begin(status: string, env: Record<string, string>): boolean;
		read(line: string): void;
		closed(code: number | null): number | null;
		stop(status?: string): void;
	};
	QuitGuard: new () => { quitting: boolean; request(): boolean; respond(response: number): boolean };
	listenForWallet: (server: Server, file: string) => Promise<string>;
	readDesktopPrefs: (file: string) => Record<string, unknown>;
	walletEntryPath: (loginLaunch: boolean) => string | null;
	fullNodePlan: (options: { root: string; packaged: boolean; home: string; directory?: string }) =>
		{ status: string; bun?: string; args?: string[]; data?: string };
	isObserverReady: (line: string) => boolean;
};

const { trayStatus, unreadUpdate } = createRequire(import.meta.url)('../desktop/tray.cjs') as {
	unreadUpdate: (previous: number | null, values: unknown[], hidden: boolean) => { count: number; notify: boolean } | null;
	trayStatus: (unread: number, stopped: boolean) => { title: string; hint: string; payload: unknown };
};

test('only a single absolute nonnegative safe integer can replace the unread count', () => {
	for (const values of [[], [3, 4], [-1], [1.1], [NaN], [Infinity], [Number.MAX_SAFE_INTEGER + 1], ['4'], [null], [{}]]) {
		expect(unreadUpdate(3, values, true)).toBeNull();
	}
	expect(unreadUpdate(3, [3], true)).toBeNull();
	expect(unreadUpdate(3, [12], true)).toEqual({ count: 12, notify: true });
	expect(unreadUpdate(3, [12], false)).toEqual({ count: 12, notify: false });
	expect(unreadUpdate(12, [2], true)).toEqual({ count: 2, notify: false });
	expect(unreadUpdate(2, [0], true)).toEqual({ count: 0, notify: false });
	// Fresh renderer after a crash restores its current value without replaying a banner.
	expect(unreadUpdate(null, [12], true)).toEqual({ count: 12, notify: false });
});

test('a stopped wallet takes priority over a pending payment notification until reopened', () => {
	expect(trayStatus(2, false).title).toBe('2');
	const stopped = trayStatus(2, true);
	expect(stopped.title).toBe('stopped');
	expect(stopped.hint).toContain('unlock');
	expect(stopped.payload).toBeNull();
	expect(trayStatus(0, false)).toEqual({ title: '', hint: 'Open Xln Wallet', payload: null });
});

test('quit needs one explicit confirmation, cancel preserves the wallet, OS shutdown takes priority', () => {
	const guard = new QuitGuard();
	expect(guard.respond(1)).toBe(false);
	expect(guard.request()).toBe(true);
	expect(guard.request()).toBe(false);
	expect(guard.respond(0)).toBe(false);
	expect(guard.quitting).toBe(false);
	expect(guard.request()).toBe(true);
	expect(guard.respond(1)).toBe(true);
	expect(guard.request()).toBe(false);
	const shutdown = new QuitGuard();
	shutdown.request();
	shutdown.quitting = true;
	expect(shutdown.respond(0)).toBe(false);
	expect(shutdown.quitting).toBe(true);
});

test('login creates no renderer, and opening the wallet requires the manual gate', () => {
	expect(walletEntryPath(true)).toBeNull();
	expect(walletEntryPath(false)).toBe('/ui/');
});

const observerEnv = { XLNC_BESU_BIN: 'besu', JAVA_HOME: '/java' };

test('a missing launcher reports ENOENT and leaves no process for quit to wait for', async () => {
	const root = mkdtempSync(join(tmpdir(), 'xln-launcher-'));
	try {
		const failure = Promise.withResolvers<NodeJS.ErrnoException>();
		const plan = { bun: join(root, 'missing-bun'), args: [], data: root };
		const child = spawnObserver(root, plan, observerEnv, failure.resolve);
		expect(child).toBeNull();
		expect((await failure.promise).code).toBe('ENOENT');
	} finally {
		rmSync(root, { recursive: true });
	}
});

test('only a failed startup may schedule another observer, and only after close', () => {
	const node = new ObserverStartup();
	expect(node.begin('starting', observerEnv)).toBe(true);
	expect(node.begin('starting', observerEnv)).toBe(false);
	expect(node.closed(1)).toBe(5_000);
	expect(node.closed(1)).toBeNull();
	node.read('XLNC_OBSERVER_READY:44');
	expect(node.status).toBe('starting');
	expect(node.begin('starting', observerEnv)).toBe(true);
	node.read('XLNC_OBSERVER_READY:45');
	expect(node.status).toBe('running');
	expect(node.begin('starting', observerEnv)).toBe(false);
	expect(node.closed(1)).toBeNull();
	expect(node.status).toBe('failed');
});

test('an outage or slow clock can clear after twenty minutes without a wallet restart', () => {
	const node = new ObserverStartup();
	let elapsed = 0;
	for (const seconds of [5, 10, 20, 40, 80, 160, 300, 300, 300]) {
		expect(node.begin('starting', observerEnv)).toBe(true);
		const delay = node.closed(75);
		expect(delay).toBe(seconds * 1000);
		expect(node.status).toBe('starting');
		elapsed += delay ?? 0;
	}
	expect(elapsed).toBeGreaterThan(20 * 60_000);
	expect(node.begin('starting', observerEnv)).toBe(true);
	node.read('XLNC_OBSERVER_READY:45');
	expect(node.status).toBe('running');
	expect(node.closed(75)).toBeNull();
});

test('a conflicting anchor stops on the first report, including after a network outage', () => {
	for (const offline of [false, true]) {
		const node = new ObserverStartup();
		if (offline) {
			expect(node.begin('starting', observerEnv)).toBe(true);
			expect(node.closed(75)).toBe(5_000);
		}
		expect(node.begin('starting', observerEnv)).toBe(true);
		expect(node.closed(65)).toBeNull();
		expect(node.status).toBe('failed');
		expect(node.begin('starting', observerEnv)).toBe(false);
	}
});

test('waiting for connectivity neither consumes nor resets the Besu failure budget', () => {
	const node = new ObserverStartup();
	for (let attempt = 0; attempt < 8; attempt++) {
		expect(node.begin('starting', observerEnv)).toBe(true);
		expect(node.closed(75)).not.toBeNull();
		expect(node.begin('starting', observerEnv)).toBe(true);
		expect(node.closed(1)).not.toBeNull();
	}
	expect(node.begin('starting', observerEnv)).toBe(true);
	expect(node.closed(75)).toBe(300_000);
	expect(node.begin('starting', observerEnv)).toBe(true);
	expect(node.closed(1)).toBeNull();
	expect(node.status).toBe('failed');
});

test('the startup delay and number of ordinary Besu retries are both bounded', () => {
	const node = new ObserverStartup();
	for (const seconds of [5, 10, 20, 40, 80, 160, 300, 300]) {
		expect(node.begin('starting', observerEnv)).toBe(true);
		expect(node.closed(1)).toBe(seconds * 1000);
		expect(node.status).toBe('starting');
	}
	expect(node.begin('starting', observerEnv)).toBe(true);
	expect(node.closed(1)).toBeNull();
	expect(node.status).toBe('failed');
	expect(node.begin('starting', observerEnv)).toBe(false);
});

test('quit cancels a pending retry and a late exit cannot restart the observer', () => {
	for (const waiting of [true, false]) {
		const node = new ObserverStartup();
		expect(node.begin('starting', observerEnv)).toBe(true);
		if (waiting) expect(node.closed(1)).toBe(5_000);
		node.stop();
		node.read('XLNC_OBSERVER_READY:42');
		expect(node.closed(1)).toBeNull();
		expect(node.begin('starting', observerEnv)).toBe(false);
		expect(node.status).toBe('stopped');
	}
});

test('missing profiles, absent runtimes, spawn errors and signals never schedule a retry', () => {
	for (const status of ['unconfigured', 'invalid-directory', 'missing-runtime']) {
		const node = new ObserverStartup();
		expect(node.begin(status, observerEnv)).toBe(false);
		expect(node.closed(1)).toBeNull();
		expect(node.status).toBe(status);
	}
	for (const key of ['XLNC_BESU_BIN', 'JAVA_HOME']) {
		const node = new ObserverStartup();
		expect(node.begin('starting', { ...observerEnv, [key]: '' })).toBe(false);
		expect(node.status).toBe('failed');
	}
	for (const code of [0, null]) {
		const node = new ObserverStartup();
		expect(node.begin('starting', observerEnv)).toBe(true);
		expect(node.closed(code)).toBeNull();
		expect(node.status).toBe(code === 0 ? 'stopped' : 'failed');
	}
	const node = new ObserverStartup();
	expect(node.begin('starting', observerEnv)).toBe(true);
	node.stop('missing-runtime');
	expect(node.closed(1)).toBeNull();
	expect(node.status).toBe('missing-runtime');
});

test('desktop launches only the app entrypoint with a configured XLNC profile', () => {
	const home = mkdtempSync(join(tmpdir(), 'xln-node-'));
	try {
		const root = join(home, 'Wallet app');
		const dev = { root, home, packaged: false };
		const installed = { ...dev, packaged: true };
		const data = join(home, '.xln', 'xlnc');
		const custom = join(home, 'Observer profile');
		const source = join(root, 'tools', 'xlnc', 'full-node.ts');
		const bun = join(root, 'daemon', process.platform === 'win32' ? 'bun.exe' : 'bun');
		const entry = join(root, 'daemon', 'full-node.js');
		for (const dir of [join(root, 'tools', 'xlnc'), join(root, 'daemon'), join(data, 'network'), join(custom, 'network')]) {
			mkdirSync(dir, { recursive: true });
		}
		writeFileSync(source, '');
		expect(fullNodePlan(dev)).toEqual({ status: 'unconfigured' });
		writeFileSync(join(data, 'network', 'identity'), 'test');
		expect(fullNodePlan(dev)).toEqual({ status: 'starting', bun: 'bun', args: ['--no-env-file', source, data], data });
		expect(fullNodePlan({ ...dev, directory: custom }).status).toBe('invalid-directory');
		expect(fullNodePlan({ ...dev, directory: 'relative' }).status).toBe('invalid-directory');
		writeFileSync(join(custom, 'network', 'observer.json'), '{}');
		writeFileSync(join(custom, 'full-node.js'), '');
		expect(fullNodePlan({ ...installed, directory: custom })).toEqual({ status: 'missing-runtime' });
		writeFileSync(entry, '');
		expect(fullNodePlan(installed)).toEqual({ status: 'missing-runtime' });
		writeFileSync(bun, '');
		expect(fullNodePlan({ ...installed, directory: custom })).toEqual({
			status: 'starting', bun, args: ['--no-env-file', entry, custom], data: custom,
		});
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test('a spawned process alone does not signal observer readiness', () => {
	expect(isObserverReady('XLNC_OBSERVER_READY:42')).toBe(true);
	for (const line of ['XLNC_OBSERVER_READY:', 'XLNC_OBSERVER_READY:-1', 'log XLNC_OBSERVER_READY:42', 'XLNC_OBSERVER_READY:42?']) {
		expect(isObserverReady(line)).toBe(false);
	}
});

test('the wallet keeps its storage origin across launches and never changes it on contention', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'xln-desktop-profile-'));
	const prefs = join(dir, 'prefs.json');
	const first = createServer();
	const second = createServer();
	try {
		writeFileSync(prefs, JSON.stringify({ recoveryDir: dir }));
		const origin = await listenForWallet(first, prefs);
		expect(readDesktopPrefs(prefs)).toEqual({ recoveryDir: dir, walletPort: Number(new URL(origin).port) });
		await expect(listenForWallet(second, prefs)).rejects.toMatchObject({ code: 'EADDRINUSE' });
		await new Promise<void>(resolve => first.close(() => resolve()));
		expect(await listenForWallet(second, prefs)).toBe(origin);
		writeFileSync(prefs, JSON.stringify({ walletPort: 0 }));
		await expect(listenForWallet(first, prefs)).rejects.toThrow('XLN_DESKTOP_PORT_INVALID');
	} finally {
		if (first.listening) first.close();
		if (second.listening) second.close();
		rmSync(dir, { recursive: true });
	}
});

test('only the selected desktop relay uses the local transport', () => {
	const local = new URL('http://127.0.0.1:4080/ui/');
	const relay = 'wss://xln.finance/relay';
	const desktop = { shell: 'electron', stackOrigin: 'https://xln.finance' };
	expect(browserRelayTransport(relay, local, desktop)).toBe('ws://127.0.0.1:4080/relay');
	expect(browserRelayTransport(relay, local)).toBe(relay);
	expect(browserRelayTransport(relay, new URL(desktop.stackOrigin), desktop)).toBe(relay);
	for (const url of [relay + '/other', 'wss://other.example/relay', 'ws://xln.finance/relay']) {
		expect(browserRelayTransport(url, local, desktop)).toBe(url);
	}
});

test('tray shortcuts open one form each without payment data', () => {
	const { walletActions } = createRequire(import.meta.url)('../desktop/tray.cjs');
	const routes: string[] = [];
	const menu = walletActions((action: string) => routes.push(action));
	for (const item of menu) item.click();
	expect(routes).toEqual(['pay', 'receive', 'swap']);
});
