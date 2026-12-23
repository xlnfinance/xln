import { expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { browserRelayTransport } from '../../core/node/network/p2p/p2p-endpoints';

const { listenForWallet, readDesktopPrefs, walletEntryPath, QuitGuard } = createRequire(import.meta.url)('../desktop/profile.cjs') as {
	QuitGuard: new () => { quitting: boolean; request(): boolean; respond(response: number): boolean };
	listenForWallet: (server: Server, file: string) => Promise<string>;
	readDesktopPrefs: (file: string) => Record<string, unknown>;
	walletEntryPath: (flagship: boolean, loginLaunch: boolean) => string | null;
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

test('login creates no renderer in either shell, and opening the flagship requires the manual gate', () => {
	expect(walletEntryPath(true, true)).toBeNull();
	expect(walletEntryPath(false, true)).toBeNull();
	expect(walletEntryPath(true, false)).toBe('/ui/?gate=1');
	expect(walletEntryPath(false, false)).toBe('/app');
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
