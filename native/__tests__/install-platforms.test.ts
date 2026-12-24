import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { decodeJurisdictionsData } from '../../core/jurisdiction/adapter/kernel/jurisdiction-loader';
import { configuredNativeServerJurisdiction } from '../../core/node/api/server/native-jurisdiction';
import { assertStorageSchemaVersion, STORAGE_SCHEMA_VERSION } from '../../core/node/storage/keys';
import { isMacRelease } from '../../frontend/src/lib/install/macos-release';
import { launcherCommands, SECURITY_TRADEOFF_SURFACES } from '../../frontend/src/lib/install/platforms';
import { launcherCommand } from '../../packages/npm/xlnfinance/lib/command.js';
import { readTestnetRelease } from '../../frontend/src/lib/install/testnet-release';
import { testnetChainAnswers } from '../../packages/npm/xlnfinance/lib/api.js';
import { isRetiredTestnetStore, setRetiredStoreAside } from '../../packages/npm/xlnfinance/lib/retired-store.js';

const REPOSITORY = resolve(import.meta.dir, '../..');

describe('install page', () => {
	const sha = 'd'.repeat(40);
	const file = { sha256: 'e'.repeat(64), bytes: 21_000_000 };

	test('offers only the published files of one commit, and always from the addresses of xln', () => {
		expect(readTestnetRelease({ sha, files: { launcher: file, linux: { ...file, url: 'https://example.com/x' } } })).toEqual({
			launcher: { ...file, url: `https://github.com/xlnfinance/xln/releases/download/testnet-${sha.slice(0, 9)}/xlnfinance.tgz` },
			linux: { ...file, url: `https://github.com/xlnfinance/xln/releases/download/testnet-${sha.slice(0, 9)}/xln-wallet-linux-x64.tar.gz` },
		});
	});

	test('shows every file as not published without a complete record', () => {
		for (const record of [
			null, {}, { sha }, { sha: 'main', files: { launcher: file } }, { sha, files: { launcher: { ...file, sha256: 'x' } } },
			{ sha, files: { launcher: { ...file, bytes: 0 } } }, { sha, files: { other: file } },
		]) expect(readTestnetRelease(record)).toEqual({});
		expect(readTestnetRelease(JSON.parse(readFileSync(join(REPOSITORY, 'frontend/static/testnet-release.json'), 'utf8')))).toEqual({});
	});

	test('npx brings Bun along, because Bun runs the node', () => {
		expect(launcherCommands('https://x/y.tgz')).toEqual({
			bunx: 'bunx --bun xlnfinance@https://x/y.tgz',
			npx: 'npx --yes -p bun -p https://x/y.tgz xlnfinance',
		});
	});

	test('the launcher names the way in which it was started, not the package on npm', () => {
		const url = 'https://x/y.tgz';
		expect(launcherCommand({ url, userAgent: 'bun/1.4.3 npm/? node/v24.3.0 linux x64' })).toBe(launcherCommands(url).bunx);
		expect(launcherCommand({ url, userAgent: 'npm/10.9.9 node/v22.24.0 linux x64 workspaces/false' })).toBe(launcherCommands(url).npx);
		expect(launcherCommand({ userAgent: 'npm/10.9.9' })).toBe('npx --yes -p bun -p xlnfinance xlnfinance');
		expect(launcherCommand({})).toBe('bunx --bun xlnfinance');
		expect(launcherCommand({ url, desktop: true })).toBe('xln');
	});

	test('compares the console first and gives the web version no better than a limited mark', () => {
		expect(SECURITY_TRADEOFF_SURFACES[0]?.id).toBe('cli');
		const web = SECURITY_TRADEOFF_SURFACES.find(surface => surface.id === 'web');
		expect([web?.codeIntegrity, web?.keyCustody, web?.liveness, web?.verification].map(metric => metric?.tier))
			.toEqual(['limited', 'limited', 'limited', 'limited']);
	});
});

test('macOS installation requires the exact versioned Apple Silicon release record', () => {
	const release = {
		channel: 'release',
		version: '0.1.32', arch: 'arm64', teamId: 'A12B34C56D', sha: 'a'.repeat(40), sha256: 'b'.repeat(64),
		url: 'https://github.com/xlnfinance/xln/releases/download/v0.1.32/xln-finance-0.1.32-mac-arm64-signed-notarized.zip',
	};
	expect(isMacRelease(release)).toBe(true);
	expect(isMacRelease(null)).toBe(false);
	expect(isMacRelease({})).toBe(false);
	for (const invalid of [
		{ version: '0.1.33' }, { version: '0.1.32/..' }, { arch: 'x64' },
		{ teamId: 'invalid' }, { sha: '0' }, { sha256: 'g'.repeat(64) },
		{ url: release.url + '?download' }, { url: release.url.replace('xlnfinance', 'another') },
	]) {
		expect(isMacRelease({ ...release, ...invalid })).toBe(false);
	}
});

test('a testnet installer only accepts a same-origin download bound to the complete revision', () => {
	const sha = 'd'.repeat(40);
	const record = {
		channel: 'testnet', version: '0.1.33', arch: 'arm64', sha, sha256: 'e'.repeat(64),
		url: `/downloads/xln-testnet-${sha}-mac-arm64.zip`,
	};
	expect(isMacRelease(record)).toBe(true);
	for (const invalid of [
		{ channel: 'release' }, { teamId: 'ABCDEF1234' }, { sha: 'e'.repeat(40) },
		{ url: 'https://xln.finance' + record.url }, { url: record.url + '?v=1' },
	]) expect(isMacRelease({ ...record, ...invalid })).toBe(false);
	expect(isMacRelease({})).toBe(false);
});

test('CLI install is idempotent, preserves arguments and never replaces an unrelated command', () => {
	const home = mkdtempSync(join(tmpdir(), "Xln René's "));
	try {
		const windows = process.platform === 'win32';
		const installer = join(home, 'native', 'desktop', 'cli.cjs');
		const entry = join(home, 'daemon', 'bin', 'xln.js');
		mkdirSync(join(home, 'native', 'desktop'), { recursive: true });
		mkdirSync(join(home, 'daemon', 'bin'), { recursive: true });
		copyFileSync(join(import.meta.dir, '../desktop/cli.cjs'), installer);
		const bun = join(home, 'daemon', windows ? 'bun.exe' : 'bun');
		if (windows) copyFileSync(process.execPath, bun);
		else symlinkSync(process.execPath, bun);
		writeFileSync(entry, 'console.log(JSON.stringify(process.argv.slice(2)))');
		const env = { ...process.env, HOME: home, LOCALAPPDATA: home, USERPROFILE: home };
		const install = () => spawnSync(process.execPath, [installer], { encoding: 'utf8', env });
		const target = windows ? join(home, 'Xln Wallet/bin/xln.cmd') : join(home, '.local/bin/xln');
		for (let i = 0; i < 2; i++) {
			const result = install();
			expect(result.stderr).toBe('');
			expect(result.stdout.trim()).toBe(target);
		}
		if (!windows) {
			const args = ['hub', 'two words', '$HOME', ''];
			const result = spawnSync(target, args, { encoding: 'utf8', env });
			expect(result.stdout.trim()).toBe(JSON.stringify(args));
		}
		const initial = readFileSync(target, 'utf8');
		for (const subdir of ['AppTranslocation', 'Applications']) {
			const base = join(home, subdir);
			const file = join(base, 'native', 'desktop', 'cli.cjs');
			mkdirSync(join(base, 'native', 'desktop'), { recursive: true });
			mkdirSync(join(base, 'daemon', 'bin'), { recursive: true });
			copyFileSync(installer, file);
			copyFileSync(entry, join(base, 'daemon', 'bin', 'xln.js'));
			if (windows) copyFileSync(bun, join(base, 'daemon', 'bun.exe'));
			else symlinkSync(process.execPath, join(base, 'daemon', 'bun'));
			const moved = spawnSync(process.execPath, [file], { encoding: 'utf8', env });
			if (!windows && subdir === 'AppTranslocation') {
				expect(moved.status).not.toBe(0);
				expect(readFileSync(target, 'utf8')).toBe(initial);
			} else {
				expect(moved.status).toBe(0);
				expect(readFileSync(target, 'utf8')).not.toBe(initial);
			}
		}
		writeFileSync(target, 'unrelated command');
		expect(install().status).not.toBe(0);
		expect(readFileSync(target, 'utf8')).toBe('unrelated command');
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test('the launcher names a node that ended, replaces an older version and tells a stop from a crash', async () => {
	const home = mkdtempSync(join(tmpdir(), 'xln-launcher-'));
	const node = join(home, 'node');
	mkdirSync(node);
	const probe = Bun.serve({ port: 0, fetch: () => new Response() });
	const port = String(probe.port);
	probe.stop(true);
	const xln = (...args: string[]) => spawnSync(process.execPath, [join(node, 'bin/xln.js'), ...args], {
		cwd: home, encoding: 'utf8', timeout: 20_000,
		env: { ...process.env, XLNFINANCE_STATE_DIR: join(home, 'state'), XLNFINANCE_PORT: port },
	});
	try {
		for (const name of ['bin', 'lib', 'config', 'package.json']) {
			cpSync(join(REPOSITORY, 'packages/npm/xlnfinance', name), join(node, name), { recursive: true });
		}
		mkdirSync(join(node, 'dist/ui'), { recursive: true });
		mkdirSync(join(node, 'app'));
		for (const file of ['dist/brainvault-worker-native.js', 'dist/ui/index.html', 'app/app.html']) writeFileSync(join(node, file), '');
		writeFileSync(join(node, 'dist/launcher-client.js'),
			'export const BRAINVAULT_V1_SPEC_ID = "", HUB_USAGE = "", parseHubCommand = null, RemoteRuntimeAdapter = null, runHubCommand = null;');

		const committedAt = (seconds: number) => writeFileSync(join(node, 'dist/source.json'), JSON.stringify({ committedAt: seconds }));
		committedAt(1_798_000_000);
		writeFileSync(join(node, 'dist/server.js'), 'console.error("SERVER_CANNOT_START"); process.exit(1);');
		const failed = xln('daemon', '--dev');
		expect(failed.status).toBe(1);
		expect(failed.stderr).toContain('XLN_DAEMON_EXITED');
		expect(failed.stderr).toContain('SERVER_CANNOT_START');
		expect(xln('status').stdout).toContain('nobody stopped it');

		writeFileSync(join(node, 'dist/server.js'), `Bun.serve({
			hostname: '127.0.0.1', port: Number(process.env.XLNFINANCE_PORT),
			fetch: () => Response.json({
				ok: true, enabled: true, ready: true,
				instanceId: process.env.XLN_LOCAL_INSTANCE_ID, version: process.env.XLN_DISTRIBUTION_VERSION,
				historyPath: process.env.XLN_STORAGE_HISTORY_PATH,
			}),
		});`);
		expect(xln('daemon', '--dev').status).toBe(0);
		// A health answer writes this file, so it must not lie in the folder of the program.
		const { historyPath } = await (await fetch(`http://127.0.0.1:${port}`)).json() as { historyPath: string };
		expect(historyPath).toStartWith(join(home, 'state'));
		expect(xln('daemon', '--dev').stdout).not.toContain('Restarting');
		committedAt(1_798_086_400);
		expect(xln('daemon', '--dev').stdout).toContain(`Restarting it as ${JSON.parse(readFileSync(join(node, 'package.json'), 'utf8')).version} of 2026-12-24 04:26 UTC`);
		committedAt(1_798_000_000);
		const older = xln('daemon', '--dev');
		expect(older.stdout).toContain('This program is older');
		expect(older.stdout).not.toContain('Restarting');
		const manifest = JSON.parse(readFileSync(join(node, 'package.json'), 'utf8'));
		writeFileSync(join(node, 'package.json'), JSON.stringify({ ...manifest, version: '99.0.0' }));
		const updated = xln('daemon', '--dev');
		expect(updated.status).toBe(0);
		expect(updated.stdout).toContain('Restarting it as 99.0.0');
		expect(xln('status').stdout).toContain('99.0.0');
		expect(xln('stop').status).toBe(0);
		expect(xln('status').stdout.trim()).toBe('xln is stopped');
	} finally {
		xln('stop');
		rmSync(home, { recursive: true, force: true });
	}
}, 60_000);

test('the Docker hub starts on the networks, endpoints and relay of its operator and ends with its node', () => {
	const home = mkdtempSync(join(tmpdir(), 'xln-kit-'));
	const kit = join(home, 'ops/deploy/hub-in-a-box');
	const node = join(home, 'packages/npm/xlnfinance');
	const listed = join(home, 'my-networks.json');
	const start = (list: object) => {
		writeFileSync(listed, JSON.stringify(list));
		const started = spawnSync(process.execPath, [join(kit, 'start-hub.js')], {
			cwd: home, encoding: 'utf8', timeout: 20_000,
			env: {
				...process.env, XLNFINANCE_STATE_DIR: join(home, 'state'), XLN_JURISDICTIONS_PATH: listed,
				XLN_EVM_RPC_URL: 'https://evm.example/key', XLN_TRON_RPC_URL: 'https://tron.example/', XLN_RELAY_URL: 'wss://hub.example/relay',
			},
		});
		expect(started.stderr).toBe('');
		expect(started.status).toBe(3);
		return JSON.parse(started.stdout) as { args: string[]; env: Record<string, string>; list: unknown };
	};
	try {
		mkdirSync(kit, { recursive: true });
		mkdirSync(join(node, 'dist'), { recursive: true });
		copyFileSync(join(REPOSITORY, 'ops/deploy/hub-in-a-box/start-hub.js'), join(kit, 'start-hub.js'));
		for (const name of ['lib', 'package.json']) {
			cpSync(join(REPOSITORY, 'packages/npm/xlnfinance', name), join(node, name), { recursive: true });
		}
		writeFileSync(join(node, 'dist/server.js'), `import { readFileSync } from 'node:fs';
			const { ANVIL_RPC, PUBLIC_RELAY_URL, PUBLIC_RPC, RELAY_URL, USE_ANVIL, XLN_JURISDICTIONS_PATH, XLN_PREDEPLOYED_JURISDICTION_KEY } = process.env;
			console.log(JSON.stringify({
				args: process.argv.slice(2),
				env: { ANVIL_RPC, PUBLIC_RELAY_URL, PUBLIC_RPC, RELAY_URL, USE_ANVIL, XLN_JURISDICTIONS_PATH, XLN_PREDEPLOYED_JURISDICTION_KEY },
				list: JSON.parse(readFileSync(XLN_JURISDICTIONS_PATH, 'utf8')),
			}));
			process.exit(3);`);

		const list = JSON.parse(readFileSync(join(REPOSITORY, 'jurisdictions/jurisdictions.json'), 'utf8'));
		const testnet = start(list);
		expect(testnet.args.slice(0, 2)).toEqual(['--host', '0.0.0.0']);
		expect(testnet.env).toMatchObject({
			USE_ANVIL: 'true', ANVIL_RPC: 'https://evm.example/key', PUBLIC_RPC: '/rpc',
			RELAY_URL: 'wss://hub.example/relay', PUBLIC_RELAY_URL: 'wss://hub.example/relay',
			// The server writes to its list, and the one of the operator is read-only.
			XLN_JURISDICTIONS_PATH: join(home, 'state/testnet/hub-jurisdictions.json'),
		});

		// The list that the guide of the kit describes: Ethereum Sepolia with TRON Nile beside it.
		for (const network of Object.values<{ status: string }>(list.jurisdictions)) network.status = 'pending';
		Object.assign(list.jurisdictions['ethereum-sepolia'], { status: 'active', primary: true });
		list.jurisdictions['tron-nile'].status = 'active';
		const own = start(list);
		expect(own.env['USE_ANVIL']).toBe('false');
		const networks = decodeJurisdictionsData(own.list);
		expect(configuredNativeServerJurisdiction(networks, own.env['XLN_PREDEPLOYED_JURISDICTION_KEY']!)).toMatchObject({
			key: 'ethereum-sepolia', rpcUrl: 'https://evm.example/key',
		});
		expect(networks.jurisdictions['tron-nile']).toMatchObject({
			rpc: 'https://tron.example/jsonrpc', tronFullHost: 'https://tron.example', tronSolidityHost: 'https://tron.example',
		});
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}, 60_000);

test('the launcher can tell a chain server that is down from a fault of the node', async () => {
	const stateDir = mkdtempSync(join(tmpdir(), 'xln-chain-'));
	const paths = { jurisdictions: join(stateDir, 'jurisdictions.json') };
	const chain = Bun.serve({ port: 0, fetch: () => Response.json({ jsonrpc: '2.0', id: 1, result: '0x7a69' }) });
	try {
		writeFileSync(paths.jurisdictions, JSON.stringify({ jurisdictions: { arrakis: { rpc: chain.url.href } } }));
		expect(await testnetChainAnswers(paths)).toBe(true);
		await chain.stop(true);
		expect(await testnetChainAnswers(paths)).toBe(false);
	} finally {
		await chain.stop(true);
		rmSync(stateDir, { recursive: true, force: true });
	}
});

test('only a store of an old testnet is set aside, and nothing in it is lost', () => {
	const stateDir = mkdtempSync(join(tmpdir(), 'xln-store-'));
	const paths = {
		mode: 'testnet', stateDir, database: join(stateDir, 'db'),
		log: join(stateDir, 'xln.log'), jurisdictions: join(stateDir, 'jurisdictions.json'),
	};
	const depository = `0x${'Ab'.repeat(20)}`;
	const missingCode = (name: string) => `[ERROR][runtime.restore] jadapter.restore_failed ${JSON.stringify({
		name,
		error: `[JAdapter:rpc] fromReplica contract addresses have no code on chain: account=0x1 code=0x depository=${depository} code=0x `,
	})}`;
	const schema = (stored: number): string => {
		try {
			assertStorageSchemaVersion(stored, 'storage-head');
		} catch (error) {
			return String(error);
		}
		throw new Error('TEST_SCHEMA_ACCEPTED');
	};
	const publish = (contract: string, storageSchemaVersion = STORAGE_SCHEMA_VERSION) =>
		writeFileSync(paths.jurisdictions, JSON.stringify({
			storageSchemaVersion, jurisdictions: { arrakis: { contracts: { depository: contract } } },
		}));
	const earlier = `${schema(STORAGE_SCHEMA_VERSION - 1)}\n`;
	const metadata = { logStart: Buffer.byteLength(earlier), ephemeralTestnet: true };
	const lastStart = (line: string) => writeFileSync(paths.log, `${earlier}${line}\n`);
	try {
		mkdirSync(paths.database);
		writeFileSync(join(paths.database, 'state'), 'old');
		publish(`0x${'cd'.repeat(20)}`);

		for (const line of [schema(STORAGE_SCHEMA_VERSION - 1), missingCode('arrakis')]) {
			lastStart(line);
			expect(isRetiredTestnetStore(paths, metadata)).toBe(true);
			expect(isRetiredTestnetStore({ ...paths, mode: 'dev' }, metadata)).toBe(false);
			expect(isRetiredTestnetStore(paths, { ...metadata, ephemeralTestnet: false })).toBe(false);
		}
		// Another network of the owner, a program that is too old and a start that found nothing old stay untouched.
		for (const line of [missingCode('own-network'), schema(STORAGE_SCHEMA_VERSION + 1), 'ready']) {
			lastStart(line);
			expect(() => setRetiredStoreAside(paths, metadata)).toThrow('Nothing was changed');
		}
		// The running testnet still works with this format: only the program is ahead of it.
		lastStart(schema(STORAGE_SCHEMA_VERSION - 1));
		publish(`0x${'cd'.repeat(20)}`, STORAGE_SCHEMA_VERSION - 1);
		expect(isRetiredTestnetStore(paths, metadata)).toBe(false);
		// The running testnet still names these contracts: its server is at fault, not the store.
		lastStart(missingCode('arrakis'));
		publish(depository.toLowerCase());
		expect(isRetiredTestnetStore(paths, metadata)).toBe(false);

		lastStart(schema(STORAGE_SCHEMA_VERSION - 1));
		const aside = setRetiredStoreAside(paths, metadata);
		expect(readFileSync(join(aside, 'state'), 'utf8')).toBe('old');
		expect(existsSync(paths.database)).toBe(false);
		expect(() => setRetiredStoreAside(paths, metadata)).toThrow('Nothing was changed');

		// The launcher reads these two texts of the node, so they change only together with it.
		expect(readFileSync(join(REPOSITORY, 'core/runtime/recovery/j-adapter-restore.ts'), 'utf8')).toContain("'jadapter.restore_failed', { name: ");
		const attachment = readFileSync(join(REPOSITORY, 'core/jurisdiction/adapter/rpc/rpc-contract-attachment.ts'), 'utf8');
		expect(attachment).toContain('fromReplica contract addresses have no code on chain: ');
		expect(attachment).toContain('depository=${addresses.depository} code=');
	} finally {
		rmSync(stateDir, { recursive: true, force: true });
	}
});
