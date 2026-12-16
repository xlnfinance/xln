import { expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPaymentTerminalMonitor } from '../../frontend/src/lib/stores/network/paymentTerminalMonitor';

const { listenForWallet, readDesktopPrefs, walletEntryPath, QuitGuard } = createRequire(import.meta.url)('../desktop/profile.cjs') as {
	QuitGuard: new () => { quitting: boolean; request(): boolean; respond(response: number): boolean };
	listenForWallet: (server: Server, file: string) => Promise<string>;
	readDesktopPrefs: (file: string) => Record<string, unknown>;
	walletEntryPath: (flagship: boolean, loginLaunch: boolean) => string | null;
};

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

test('desktop only signals new committed incoming receipts, once per log, without payment details', async () => {
	const entityId = '0x' + 'ab'.repeat(32);
	const head = { runtimeId: 'wallet', entityId, height: 8, connected: true };
	const cursorStore = new Map<string, number>();
	const seenEventStore = new Map<string, number>();
	const reads: number[] = [];
	const signals: unknown[][] = [];
	const makeMonitor = () => createPaymentTerminalMonitor({
		cursorStore, seenEventStore,
		readPage: async ({ fromHeight, toHeight }) => {
			reads.push(fromHeight);
			const incoming = { id: 1, message: 'HtlcReceived', entityId, data: { amount: '42' } };
			return { scannedThroughHeight: toHeight, receipts: [{ height: toHeight, logs: [
				incoming, incoming, { ...incoming, id: 2, message: 'HtlcFinalized' },
				{ ...incoming, id: 3, message: 'HtlcFailed' },
				{ ...incoming, id: 4, entityId: '0x' + 'cd'.repeat(32) },
				{ ...incoming, id: 5 },
			] }] };
		},
		onIncoming: (...args: unknown[]) => signals.push(args),
		onEvent: () => {},
		onError: error => { throw error; },
	});
	const monitor = makeMonitor();
	monitor.observe(head);
	expect(reads).toEqual([]);
	monitor.observe({ ...head, height: 9 });
	await Bun.sleep(0);
	monitor.stop();
	const resumed = makeMonitor();
	resumed.observe({ ...head, height: 9 });
	await Bun.sleep(0);
	resumed.stop();
	expect(reads).toEqual([9]);
	expect(signals).toEqual([[], []]);
});
