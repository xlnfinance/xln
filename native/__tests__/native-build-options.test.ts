import { createHash } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runtimeDigest } from '../../ui/tools/offline-copy';
import {
	assertDesktopWallets,
	assertMobileWallet,
	assertSyncedMobileWallet,
	desktopExecutable,
	expandTargets,
	parseNativeBuildOptions,
	requiredNativeToolCommands,
	resolveIosXcodebuildProjectArgs,
} from '../../scripts/native/build-platforms';

describe('native build pipeline options', () => {
	test('a broken macOS bundle cannot fall back to the development shell', () => {
		const root = mkdtempSync(join(tmpdir(), 'xln-missing-executable-'));
		try {
			const bin = join(root, 'Contents/MacOS');
			mkdirSync(bin, { recursive: true });
			writeFileSync(join(bin, 'Electron'), '');
			expect(() => desktopExecutable(root)).toThrow('DESKTOP_EXECUTABLE_MISSING');
			writeFileSync(join(bin, 'XLN'), '');
			expect(desktopExecutable(root)).toBe(join(bin, 'XLN'));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test('desktop rejects a standalone wallet and a different worker under the correct release name', () => {
		const root = mkdtempSync(join(tmpdir(), 'xln-wallet-bundle-'));
		const ui = join(root, 'ui');
		const ledger = join(ui, 'ui2');
		try {
			const parts = ['runtime', 'account-worker'];
			for (const name of parts) writeFileSync(join(root, name + '.js'), name);
			const digest = runtimeDigest(root);
			for (const dir of [ui, ledger]) {
				mkdirSync(join(dir, 'assets'), { recursive: true });
				for (const name of parts) writeFileSync(join(dir, 'assets', `${name}-${digest}.js`), name);
			}
			writeFileSync(join(ui, 'index.html'), '<script src="/ui/assets/main.js"></script>');
			writeFileSync(join(ledger, 'index.html'), '<script src="/assets/main.js"></script>');
			expect(() => assertDesktopWallets(ui, root)).toThrow('DESKTOP_WALLET_BASE_MISMATCH:ui2');
			writeFileSync(join(ledger, 'index.html'), '<script src="/ui2/assets/main.js"></script>');
			assertDesktopWallets(ui, root);
			writeFileSync(join(ledger, 'assets', `account-worker-${digest}.js`), 'different');
			expect(() => assertDesktopWallets(ui, root)).toThrow('DESKTOP_RUNTIME_MISMATCH:ui2:account-worker');
		} finally {
			rmSync(root, { recursive: true });
		}
	});

	test('mobile rejects missing artifacts, hosted /ui/ base HTML, missing site meta, missing assets, and mismatched worker bytes', () => {
		const root = mkdtempSync(join(tmpdir(), 'xln-mobile-wallet-'));
		try {
			expect(() => assertMobileWallet(root)).toThrow('MOBILE_WALLET_ARTIFACT_MISSING:index.html');
			const parts = ['runtime', 'account-worker'];
			for (const name of parts) writeFileSync(join(root, `${name}.js`), name);
			const digest = runtimeDigest(root);
			mkdirSync(join(root, 'assets'), { recursive: true });
			for (const name of parts) writeFileSync(join(root, 'assets', `${name}-${digest}.js`), name);
			const writeHtml = (html: string, hashHtml = html) => {
				writeFileSync(join(root, 'index.html'), html);
				const sha = createHash('sha256').update(hashHtml).digest('base64');
				writeFileSync(join(root, 'offline-worker.js'), `const FILES = {"index.html":"${sha}"};`);
			};
			writeHtml('<script src="/ui/assets/main.js"></script>');
			expect(() => assertMobileWallet(root)).toThrow('MOBILE_WALLET_BASE_MISMATCH');
			writeHtml('<script src="/assets/main.js"></script>');
			expect(() => assertMobileWallet(root)).toThrow('MOBILE_WALLET_SITE_META_MISSING');
			const meta = '<meta name="xln-site" content="https://xln.finance" />';
			writeHtml(`${meta}<script src="/assets/main.js"></script>`);
			expect(() => assertMobileWallet(root)).toThrow('MOBILE_WALLET_ASSET_MISSING:assets/main.js');
			writeFileSync(join(root, 'assets', 'main.js'), 'console.log("ok");');
			writeHtml(`${meta}<script src="/assets/main.js"></script>`, '<script src="/assets/main.js"></script>');
			expect(() => assertMobileWallet(root, 'https://xln.finance')).toThrow('MOBILE_WALLET_OFFLINE_HASH_MISMATCH');
			writeHtml(`${meta}<script src="/assets/main.js"></script>`);
			assertMobileWallet(root, 'https://xln.finance');
			expect(() => assertMobileWallet(root, 'https://other.example')).toThrow('MOBILE_WALLET_SITE_META_MISMATCH');
			writeFileSync(join(root, 'assets', `account-worker-${digest}.js`), 'different');
			expect(() => assertMobileWallet(root)).toThrow('MOBILE_RUNTIME_MISMATCH:account-worker');
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
		const source = readFileSync('scripts/native/build-platforms.ts', 'utf8');
		expect(source).not.toContain("else if (targets.includes('ios')");
		expect(source).toContain('XLN_UI_MOBILE_SITE: mobileSite');
		expect(source).not.toContain("writeFileSync(indexPath, html.replace('</head>'");
		const workflow = readFileSync('.github/workflows/distribution-release.yml', 'utf8');
		expect(workflow).toContain('working-directory: ui');
		expect(workflow).toContain('bun scripts/native/build-platforms.ts android --package');
		expect(workflow).not.toContain('build-platforms.ts android --package --no-build');
	});

	test('supports native:sync android and Capacitor --deployment/--inline flags', () => {
		const androidSync = parseNativeBuildOptions(['--no-build', 'android']);
		expect(androidSync.targets).toEqual(['android']);
		expect(androidSync.flags.has('--no-build')).toBe(true);
		const withFlags = parseNativeBuildOptions(['--no-build', 'android', '--deployment', '--inline']);
		expect(withFlags.targets).toEqual(['android']);
		expect(withFlags.flags.has('--deployment')).toBe(true);
		expect(withFlags.flags.has('--inline')).toBe(true);
		expect(() => parseNativeBuildOptions(['desktop', '--deployment'])).toThrow('require ios or android');
		expect(() => parseNativeBuildOptions(['extension', '--inline'])).toThrow('require ios or android');
	});

	test('assertSyncedMobileWallet catches missing, mismatched, and stale Capacitor output files', () => {
		const src = mkdtempSync(join(tmpdir(), 'xln-sync-src-'));
		const dst = mkdtempSync(join(tmpdir(), 'xln-sync-dst-'));
		try {
			const writeFixture = (dir: string) => {
				mkdirSync(join(dir, 'assets'), { recursive: true });
				writeFileSync(join(dir, 'runtime.js'), 'runtime-bytes');
				writeFileSync(join(dir, 'account-worker.js'), 'worker-bytes');
				const digest = runtimeDigest(dir);
				writeFileSync(join(dir, 'assets', `runtime-${digest}.js`), 'runtime-bytes');
				writeFileSync(join(dir, 'assets', `account-worker-${digest}.js`), 'worker-bytes');
				writeFileSync(join(dir, 'assets', 'main.js'), 'console.log("ok");');
				const html = '<meta name="xln-site" content="https://xln.finance"><script src="/assets/main.js"></script>';
				writeFileSync(join(dir, 'index.html'), html);
				const sha = createHash('sha256').update(html).digest('base64');
				writeFileSync(join(dir, 'offline-worker.js'), `const M={"index.html":"${sha}"};`);
			};
			writeFixture(src);
			writeFixture(dst);
			writeFileSync(join(dst, 'cordova.js'), '// cap');
			writeFileSync(join(dst, 'cordova_plugins.js'), '// cap');
			assertSyncedMobileWallet(src, dst, 'https://xln.finance');

			rmSync(join(dst, 'assets', 'main.js'));
			expect(() => assertSyncedMobileWallet(src, dst, 'https://xln.finance')).toThrow('MOBILE_WALLET_ASSET_MISSING:assets/main.js');
			writeFileSync(join(dst, 'assets', 'main.js'), 'console.log("ok");');

			writeFileSync(join(src, 'extra.txt'), 'v1');
			expect(() => assertSyncedMobileWallet(src, dst, 'https://xln.finance')).toThrow('MOBILE_WALLET_SYNC_MISSING:extra.txt');
			writeFileSync(join(dst, 'extra.txt'), 'v2');
			expect(() => assertSyncedMobileWallet(src, dst, 'https://xln.finance')).toThrow('MOBILE_WALLET_SYNC_MISMATCH:extra.txt');
			writeFileSync(join(dst, 'extra.txt'), 'v1');

			writeFileSync(join(dst, 'stale.js'), 'old');
			expect(() => assertSyncedMobileWallet(src, dst, 'https://xln.finance')).toThrow('MOBILE_WALLET_SYNC_STALE:stale.js');
			rmSync(join(dst, 'stale.js'));
			assertSyncedMobileWallet(src, dst, 'https://xln.finance');

			writeFileSync(join(dst, 'assets', 'main.js'), 'console.log("tampered");');
			expect(() => assertSyncedMobileWallet(src, dst, 'https://xln.finance', true)).toThrow('MOBILE_WALLET_SYNC_MISMATCH:assets/main.js');
			const mapBody = '{"version":3}';
			const mapB64 = Buffer.from(mapBody).toString('base64');
			const srcJs = 'console.log("ok");\n//# sourceMappingURL=main.js.map\n';
			const dstJs = `console.log("ok");\n//# sourceMappingURL=data:application/json;charset=utf-8;base64,${mapB64}\n`;
			const srcCss = 'body{}\n/*# sourceMappingURL=app.css.map */\n';
			const dstCss = `body{}\n/*# sourceMappingURL=data:application/json;charset=utf-8;base64,${mapB64} */\n`;
			writeFileSync(join(src, 'assets', 'main.js'), srcJs);
			writeFileSync(join(src, 'assets', 'main.js.map'), mapBody);
			writeFileSync(join(dst, 'assets', 'main.js'), dstJs);
			writeFileSync(join(src, 'assets', 'app.css'), srcCss);
			writeFileSync(join(src, 'assets', 'app.css.map'), mapBody);
			writeFileSync(join(dst, 'assets', 'app.css'), dstCss);
			expect(() => assertSyncedMobileWallet(src, dst, 'https://xln.finance', true)).not.toThrow();
			// Tampered JS must fail even when its .map file exists under --inline.
			writeFileSync(join(dst, 'assets', 'main.js'), dstJs.replace('"ok"', '"evil"'));
			expect(() => assertSyncedMobileWallet(src, dst, 'https://xln.finance', true)).toThrow('MOBILE_WALLET_SYNC_MISMATCH:assets/main.js');
			writeFileSync(join(dst, 'assets', 'main.js'), dstJs);
			// Consumed .map left behind in synced output fails as stale.
			writeFileSync(join(dst, 'assets', 'main.js.map'), mapBody);
			expect(() => assertSyncedMobileWallet(src, dst, 'https://xln.finance', true)).toThrow('MOBILE_WALLET_SYNC_STALE:assets/main.js.map');
			rmSync(join(dst, 'assets', 'main.js.map'));
			// Without --inline, exact source files including .map are required.
			writeFileSync(join(dst, 'assets', 'main.js'), srcJs);
			writeFileSync(join(dst, 'assets', 'app.css'), srcCss);
			writeFileSync(join(dst, 'assets', 'app.css.map'), mapBody);
			expect(() => assertSyncedMobileWallet(src, dst, 'https://xln.finance', false)).toThrow('MOBILE_WALLET_SYNC_MISSING:assets/main.js.map');
		} finally {
			rmSync(src, { recursive: true, force: true });
			rmSync(dst, { recursive: true, force: true });
		}
	});

	test('defaults to both mobile shells from the shared frontend build', () => {
		expect(parseNativeBuildOptions([]).targets).toEqual(['ios', 'android']);
		expect(expandTargets(['mobile'])).toEqual(['ios', 'android']);
		expect(expandTargets(['all'])).toEqual(['ios', 'android', 'desktop', 'extension']);
	});

	test('rejects unknown targets before running platform tooling', () => {
		expect(() => expandTargets(['watch'])).toThrow('Unknown native target: watch');
	});

	test('only requires Java/Xcode for packaging or opening platform IDEs', () => {
		expect(requiredNativeToolCommands(['desktop'], new Set(['--smoke']))).toEqual([]);
		expect(requiredNativeToolCommands(['desktop'], new Set(['--package']))).toEqual(
			process.platform === 'darwin' ? ['codesign', 'spctl', 'xcrun'] : [],
		);
		expect(requiredNativeToolCommands(['android'], new Set(['--package']))).toEqual(['android-sdk', 'java']);
		expect(requiredNativeToolCommands(['ios'], new Set(['--open']))).toEqual(['xcodebuild']);
		expect(requiredNativeToolCommands(['ios', 'android'], new Set(['--package']))).toEqual(
			['android-sdk', 'codesign', 'java', 'xcodebuild'],
		);
	});

	test('supports fail-closed all-target release packaging', () => {
		const options = parseNativeBuildOptions(['all', '--package', '--smoke']);

		expect(options.targets).toEqual(['ios', 'android', 'desktop', 'extension']);
		expect(options.flags.has('--package')).toBe(true);
		expect(options.flags.has('--smoke')).toBe(true);
	});

	test('local macOS builds stay separate from signed distribution packages', () => {
		const { flags, targets } = parseNativeBuildOptions(['desktop', '--local-app', '--smoke']);
		expect(requiredNativeToolCommands(targets, flags)).toEqual(['codesign']);
		expect(() => parseNativeBuildOptions(['all', '--local-app'])).toThrow('--local-app requires desktop');
		expect(() => parseNativeBuildOptions(['desktop', '--local-app', '--package'])).toThrow('cannot be combined');
	});

	test('rejects the retired best-effort package path', () => {
		expect(() => parseNativeBuildOptions(['all', '--package', '--best-effort']))
			.toThrow('Unknown native flag: --best-effort');
	});

	test('uses the Capacitor SPM Xcode project when no workspace exists', () => {
		expect(resolveIosXcodebuildProjectArgs()).toEqual(['-project', 'App.xcodeproj']);
	});

	test('release packaging verifies signer identity, non-debug metadata, and notarization', () => {
		const source = readFileSync('scripts/native/build-platforms.ts', 'utf8');
		expect(source).toContain("['verify', '--verbose', '--print-certs', source]");
		expect(source).toContain('ANDROID_RELEASE_DEBUG_CERTIFICATE_FORBIDDEN');
		expect(source).toContain('ANDROID_RELEASE_CERTIFICATE_MISMATCH');
		expect(source).toContain('XLN_ANDROID_SIGNER_CERT_SHA256');
		expect(source).toContain("['dump', 'badging', source]");
		expect(source).toContain('ANDROID_RELEASE_DEBUGGABLE_FORBIDDEN');
		expect(source).toContain("versionName='${version}'");
		expect(source).toContain("source=Notarized Developer ID");
		expect(source).toContain('identityTeamId !== teamId');
		expect(source).toContain('MACOS_RELEASE_REQUIRES_DARWIN');
		expect(source).not.toContain('Skipping desktop package');
		expect(source).toContain("schema: 'xln:native-release-proof'");
		expect(source).toContain('sha256: fileSha256(artifactPath)');
	});
});
