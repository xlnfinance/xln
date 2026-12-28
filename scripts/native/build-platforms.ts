#!/usr/bin/env bun
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	renameSync,
	readFileSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildIosRuntime } from './build-ios-runtime';
import { copyDesktopDaemon, copyDesktopFullNode } from './desktop-daemon';
import { packExtension, packForStore, PUBLIC_SITE, zipExtension } from './extension';
import { assertCheckEnvironment } from '../../tools/checks/check-environment';
import { runtimeDigest } from '../../ui/tools/offline-copy';

type Platform = 'ios' | 'android' | 'desktop' | 'extension';
type ArtifactStatus = 'built' | 'synced' | 'reused';
type NativeArtifact = {
	target: Platform | 'runtime' | 'frontend';
	kind: string;
	status: ArtifactStatus;
	path?: string;
	sha256?: string;
	releaseTrust?: 'signed' | 'signed-notarized';
	proofPath?: string;
};
type NativeBuildOptions = {
	flags: Set<string>;
	targets: Platform[];
};

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FRONTEND = path.join(ROOT, 'frontend');
const BUILD_DIR = path.join(FRONTEND, 'build');
const UI_DIST = path.join(ROOT, 'ui/dist');
const NATIVE_DIR = path.join(ROOT, 'native');
const DIST_DIR = path.join(NATIVE_DIR, 'dist');
const MOBILE_WALLET_DIST = path.join(DIST_DIR, 'mobile-wallet');
const ARTIFACT_MANIFEST = path.join(DIST_DIR, 'native-artifacts.json');
const APP_NAME = 'Xln Wallet';
// A main binary named Electron disables packaged-only behavior, including login settings.
const DESKTOP_EXECUTABLE = 'XLN';
const DESKTOP_BUNDLE_ID = 'finance.xln.wallet.desktop';

function printHelp(): void {
	console.log(`XLN native build pipeline

Usage:
  bun scripts/native/build-platforms.ts [mobile|ios|android|desktop|extension|all] [--open] [--smoke] [--no-build] [--local-app | --portable | --package]

Targets:
  mobile     Build/sync iOS + Android from native/dist/mobile-wallet (React wallet)
  ios        Build/sync Capacitor iOS
  android    Build/sync Capacitor Android
  desktop    Prepare Electron shell; --open launches it
  extension  Build the Chrome extension from the sources into native/extension/dist
  all        mobile + desktop + extension

Flags:
  --no-build     Reuse native/dist/mobile-wallet (mobile) or ui/dist + frontend/build (desktop)
  --deployment   Pass --deployment to Capacitor sync (iOS/Android)
  --inline       Pass --inline to Capacitor sync to inline .js/.css sourcemaps (iOS/Android)
  --open         Open the native IDE/shell after sync
  --smoke        Launch desktop shell once and exit
  --local-app    Build a locally signed macOS testnet app only, without distribution credentials
  --portable     Build an unsigned Windows ZIP or Linux tar.gz on the target host (test funds only)
  --package      Produce signed release packages; missing signing/notarization fails closed

Examples:
  bun run native:mobile
  bun run native:mobile -- --package
  bun run native:package
  bun run native:ios -- --open
  bun run native desktop --open
`);
}

function run(command: string, commandArgs: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): void {
	const pretty = [command, ...commandArgs].join(' ');
	console.log(`\n$ ${pretty}`);
	const result = spawnSync(command, commandArgs, {
		cwd,
		env,
		stdio: 'inherit',
		shell: false,
	});
	if (result.error) throw result.error;
	if (result.status !== 0) {
		throw new Error(`${pretty} failed with exit code ${result.status ?? 'unknown'}`);
	}
}

function existingJavaHome(): string | null {
	const candidates = [
		process.env.JAVA_HOME,
		'/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home',
		'/opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home',
		'/usr/local/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home',
		'/usr/local/opt/openjdk/libexec/openjdk.jdk/Contents/Home',
	].filter((value): value is string => typeof value === 'string' && value.length > 0);
	for (const candidate of candidates) {
		if (existsSync(path.join(candidate, 'bin/java'))) return candidate;
	}
	return null;
}

function javaEnv(): NodeJS.ProcessEnv {
	const javaHome = existingJavaHome();
	if (!javaHome) return process.env;
	return {
		...process.env,
		JAVA_HOME: javaHome,
		PATH: `${path.join(javaHome, 'bin')}${path.delimiter}${process.env.PATH || ''}`,
	};
}

function existingAndroidHome(): string | null {
	const candidates = [
		process.env.ANDROID_HOME,
		process.env.ANDROID_SDK_ROOT,
		path.join(process.env.HOME || '', 'Library/Android/sdk'),
		'/opt/homebrew/share/android-commandlinetools',
	].filter((value): value is string => typeof value === 'string' && value.length > 0);
	for (const candidate of candidates) {
		if (existsSync(path.join(candidate, 'platforms/android-36')) && existsSync(path.join(candidate, 'build-tools/36.0.0'))) {
			return candidate;
		}
	}
	return null;
}

function androidEnv(): NodeJS.ProcessEnv {
	const base = javaEnv();
	const androidHome = existingAndroidHome();
	if (!androidHome) return base;
	return {
		...base,
		ANDROID_HOME: androidHome,
		ANDROID_SDK_ROOT: androidHome,
		PATH: `${path.join(androidHome, 'platform-tools')}${path.delimiter}${base.PATH || ''}`,
	};
}

function runCapture(
	command: string,
	commandArgs: string[],
	cwd = ROOT,
	env: NodeJS.ProcessEnv = process.env,
): { status: number | null; output: string; error?: Error } {
	const result = spawnSync(command, commandArgs, {
		cwd,
		env: command === 'java' ? javaEnv() : env,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
		shell: false,
	});
	return {
		status: result.status,
		output: `${result.stdout || ''}${result.stderr || ''}`.trim(),
		error: result.error,
	};
}

export function expandTargets(input: string[]): Platform[] {
	const selected = input.length === 0 ? ['mobile'] : input;
	const platforms: Platform[] = [];
	const add = (...items: Platform[]) => {
		for (const item of items) {
			if (!platforms.includes(item)) platforms.push(item);
		}
	};

	for (const token of selected) {
		if (token === 'all') add('ios', 'android', 'desktop', 'extension');
		else if (token === 'mobile') add('ios', 'android');
		else if (token === 'ios' || token === 'android' || token === 'desktop' || token === 'extension') add(token);
		else throw new Error(`Unknown native target: ${token}`);
	}
	return platforms;
}

export function parseNativeBuildOptions(argv: string[]): NativeBuildOptions {
	const flags = new Set(argv.filter(arg => arg.startsWith('--')));
	const allowedFlags = new Set(['--help', '-h', '--no-build', '--open', '--smoke', '--package', '--local-app', '--portable', '--deployment', '--inline']);
	for (const flag of flags) {
		if (!allowedFlags.has(flag)) throw new Error(`Unknown native flag: ${flag}`);
	}
	const tokens = argv.filter(arg => !arg.startsWith('--'));
	const targets = expandTargets(tokens);
	if (flags.has('--deployment') || flags.has('--inline')) {
		if (!targets.includes('ios') && !targets.includes('android')) {
			throw new Error('--deployment and --inline require ios or android');
		}
		if (flags.has('--local-app') || flags.has('--portable')) {
			throw new Error('--deployment and --inline cannot be combined with --local-app or --portable');
		}
	}
	if (flags.has('--local-app') && (targets.length !== 1 || targets[0] !== 'desktop' || flags.has('--package'))) {
		throw new Error('--local-app requires desktop alone and cannot be combined with --package');
	}
	if (flags.has('--portable')) {
		if (targets.length !== 1 || targets[0] !== 'desktop' || flags.has('--package') || flags.has('--local-app')) {
			throw new Error('--portable requires desktop alone and excludes --local-app and --package');
		}
		if (process.platform !== 'win32' && process.platform !== 'linux') {
			throw new Error('--portable requires a Windows or Linux host');
		}
	}
	return { flags, targets };
}

export function requiredNativeToolCommands(targets: Platform[], flags: Set<string>): string[] {
	const required = new Set<string>();
	if (flags.has('--open') && targets.includes('ios')) required.add('xcodebuild');
	if (flags.has('--local-app')) required.add('codesign');
	if (!flags.has('--package')) return [...required].sort();
	if (targets.includes('android')) {
		required.add('android-sdk');
		required.add('java');
	}
	if (targets.includes('ios')) required.add('xcodebuild');
	if (targets.includes('ios') && flags.has('--package')) required.add('codesign');
	if (targets.includes('desktop') && process.platform === 'darwin') {
		required.add('codesign');
		required.add('xcrun');
		required.add('spctl');
	}
	return [...required].sort();
}

function commandVersionArgs(command: string): string[] {
	if (command === 'xcodebuild') return ['-version'];
	if (command === 'java') return ['-version'];
	return ['--version'];
}

function commandAvailable(command: string): boolean {
	if (command === 'android-sdk') return existingAndroidHome() !== null;
	// Neither macOS utility implements --version. Verify its location, then require the actual signing and assessment steps.
	if (command === 'codesign' || command === 'spctl') return runCapture('xcrun', ['--find', command]).status === 0;
	const result = spawnSync(command, commandVersionArgs(command), {
		env: command === 'java' ? javaEnv() : process.env,
		stdio: 'ignore',
		shell: false,
	});
	return !result.error && result.status === 0;
}

function nativeToolMissingReason(command: string): string {
	if (command === 'android-sdk') {
		return 'Android SDK platform android-36 and build-tools 36.0.0 are required; install with sdkmanager "platforms;android-36" "build-tools;36.0.0"';
	}
	const result = runCapture(command, commandVersionArgs(command));
	const output = result.output.split('\n').map(line => line.trim()).filter(Boolean).slice(0, 3).join(' ');
	if (command === 'xcodebuild') {
		return output || 'full Xcode is required; CommandLineTools is not enough for iOS packaging';
	}
	if (command === 'java') {
		return output || 'JDK is required for Android Gradle packaging';
	}
	return output || `${command} is not available`;
}

function assertNativeToolingAvailable(targets: Platform[], flags: Set<string>): void {
	const missing = requiredNativeToolCommands(targets, flags).filter(command => !commandAvailable(command));
	if (missing.length === 0) return;
	throw new Error(
		`Missing native platform tooling: ${missing.map(nativeToolMissingReason).join(' | ')}. ` +
		'Install a JDK for Android packaging and full Xcode for iOS packaging/opening, or rerun without --package/--open.',
	);
}

const requiredEnvironment = (names: readonly string[]): void => {
	const missing = names.filter(name => !String(process.env[name] || '').trim());
	if (missing.length > 0) throw new Error(`NATIVE_RELEASE_CREDENTIALS_MISSING:${missing.join(',')}`);
};

export const assertNativeReleaseCredentials = (targets: Platform[], flags: Set<string>): void => {
	if (!flags.has('--package')) return;
	if (targets.includes('android')) {
		requiredEnvironment([
			'XLN_ANDROID_KEYSTORE_PATH',
			'XLN_ANDROID_KEYSTORE_PASSWORD',
			'XLN_ANDROID_KEY_ALIAS',
			'XLN_ANDROID_KEY_PASSWORD',
			'XLN_ANDROID_SIGNER_CERT_SHA256',
		]);
		const keystore = String(process.env.XLN_ANDROID_KEYSTORE_PATH);
		if (!existsSync(keystore)) throw new Error(`ANDROID_RELEASE_KEYSTORE_MISSING:${keystore}`);
	}
	if (targets.includes('ios')) {
		requiredEnvironment(['XLN_IOS_DEVELOPMENT_TEAM']);
	}
	if (targets.includes('desktop') && process.platform === 'darwin') {
		requiredEnvironment([
			'XLN_MACOS_CODESIGN_IDENTITY',
			'XLN_MACOS_NOTARY_KEY_PATH',
			'XLN_MACOS_NOTARY_KEY_ID',
			'XLN_MACOS_NOTARY_ISSUER_ID',
		]);
		const notaryKey = String(process.env.XLN_MACOS_NOTARY_KEY_PATH);
		if (!existsSync(notaryKey)) throw new Error(`MACOS_NOTARY_KEY_MISSING:${notaryKey}`);
	}
};

function resolveMobileSiteOrigin(): string {
	const parsed = new URL(process.env.XLN_UI_STACK_ORIGIN || PUBLIC_SITE);
	if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname))) {
		throw new Error(`MOBILE_STACK_ORIGIN_INVALID:${parsed.toString()}`);
	}
	return parsed.origin;
}

// Capacitor mobile serves the wallet at root /. Verify base prefix, referenced assets,
// site origin metadata, and runtime bundle parity so a hosted /ui/ build or stale worker
// never leaks into iOS/Android artifacts.
export function assertMobileWallet(walletDir: string, expectedSite?: string): void {
	for (const file of ['index.html', 'runtime.js', 'account-worker.js', 'offline-worker.js']) {
		if (!existsSync(path.join(walletDir, file))) {
			throw new Error(`MOBILE_WALLET_ARTIFACT_MISSING:${file}`);
		}
	}
	const htmlBytes = readFileSync(path.join(walletDir, 'index.html'));
	const html = htmlBytes.toString('utf8');
	if (html.includes('src="/ui/assets/') || !html.includes('src="/assets/')) {
		throw new Error('MOBILE_WALLET_BASE_MISMATCH');
	}
	const worker = readFileSync(path.join(walletDir, 'offline-worker.js'), 'utf8');
	const indexDigest = createHash('sha256').update(htmlBytes).digest('base64');
	const recordedIndexDigest = worker.match(/"index\.html":"([^"]+)"/)?.[1];
	if (recordedIndexDigest !== indexDigest) {
		throw new Error('MOBILE_WALLET_OFFLINE_HASH_MISMATCH');
	}
	const siteMeta = html.match(/<meta\s+name="xln-site"\s+content="([^"]+)"\s*\/?>/i)?.[1]?.trim();
	if (!siteMeta) {
		throw new Error('MOBILE_WALLET_SITE_META_MISSING');
	}
	const siteUrl = new URL(siteMeta);
	if (siteUrl.protocol !== 'https:' && !(siteUrl.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(siteUrl.hostname))) {
		throw new Error(`MOBILE_WALLET_SITE_META_INVALID:${siteMeta}`);
	}
	if (expectedSite) {
		const expectedOrigin = new URL(expectedSite).origin;
		if (siteUrl.origin !== expectedOrigin) {
			throw new Error(`MOBILE_WALLET_SITE_META_MISMATCH:expected=${expectedOrigin}:actual=${siteUrl.origin}`);
		}
	}
	for (const match of html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/gi)) {
		const rel = match[1]!.slice(1);
		if (!existsSync(path.join(walletDir, rel))) {
			throw new Error(`MOBILE_WALLET_ASSET_MISSING:${rel}`);
		}
	}
	const digest = runtimeDigest(walletDir);
	for (const bundle of ['runtime', 'account-worker']) {
		const versioned = path.join(walletDir, 'assets', `${bundle}-${digest}.js`);
		if (!existsSync(versioned) || !readFileSync(versioned).equals(readFileSync(path.join(walletDir, `${bundle}.js`)))) {
			throw new Error(`MOBILE_RUNTIME_MISMATCH:${bundle}`);
		}
	}
}

function ensureReactWalletBuild(flags: Set<string>): NativeArtifact[] {
	const uiDir = path.join(ROOT, 'ui');
	const reuse = flags.has('--no-build');
	const mobileSite = resolveMobileSiteOrigin();
	if (!reuse) {
		rmSync(MOBILE_WALLET_DIST, { recursive: true, force: true });
		run('bun', ['run', 'build'], uiDir, {
			...process.env, NODE_ENV: 'production', XLN_UI_BASE: '/', XLN_UI_STACK_ORIGIN: mobileSite,
			XLN_UI_MOBILE_SITE: mobileSite, XLN_UI_DIAGNOSTICS: '0',
			XLN_UI_BUILD_DIR: MOBILE_WALLET_DIST, XLN_UI_RUNTIME_BUNDLE_DIR: path.join(uiDir, 'public'),
		});
	}
	assertMobileWallet(MOBILE_WALLET_DIST, mobileSite);
	return [
		{ target: 'runtime', kind: 'browser-runtime', status: reuse ? 'reused' : 'built', path: path.join(MOBILE_WALLET_DIST, 'runtime.js') },
	];
}

function ensureFrontendBuild(flags: Set<string>): NativeArtifact[] {
	if (flags.has('--no-build')) {
		if (!existsSync(path.join(BUILD_DIR, 'index.html'))) {
			throw new Error('--no-build was requested, but frontend/build/index.html does not exist');
		}
		if (!existsSync(path.join(BUILD_DIR, 'runtime.js'))) {
			throw new Error('--no-build was requested, but frontend/build/runtime.js does not exist');
		}
		return [
			{ target: 'runtime', kind: 'browser-runtime', status: 'reused', path: path.join(BUILD_DIR, 'runtime.js') },
			{ target: 'frontend', kind: 'sveltekit-static', status: 'reused', path: BUILD_DIR },
		];
	}
	run('bun', ['run', 'build'], ROOT);
	run('bun', ['run', 'build'], FRONTEND);
	return [
		{ target: 'runtime', kind: 'browser-runtime', status: 'built', path: path.join(BUILD_DIR, 'runtime.js') },
		{ target: 'frontend', kind: 'sveltekit-static', status: 'built', path: BUILD_DIR },
	];
}

function walkFiles(root: string): string[] {
	if (!existsSync(root)) return [];
	const files: string[] = [];
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		const fullPath = path.join(root, entry.name);
		if (entry.isDirectory()) files.push(...walkFiles(fullPath));
		else if (entry.isFile()) files.push(fullPath);
	}
	return files;
}

function sanitizeNativeWebBuild(): void {
	for (const file of walkFiles(BUILD_DIR)) {
		if (path.basename(file) === '.DS_Store') {
			unlinkSync(file);
		}
	}
}

function pruneGeneratedNoise(root: string): void {
	for (const file of walkFiles(root)) {
		if (path.basename(file) === '.DS_Store') unlinkSync(file);
	}
}

const CAPACITOR_SYNC_EXTRA_FILES = new Set(['cordova.js', 'cordova_plugins.js']);

/** Verify Capacitor copied the full mobile wallet intact (cap sync swallows copy errors). */
export function assertSyncedMobileWallet(
	sourceDir: string,
	syncedDir: string,
	expectedSite?: string,
	inline = false,
): void {
	assertMobileWallet(syncedDir, expectedSite);
	const sourceFiles = walkFiles(sourceDir);
	const sourceRelSet = new Set(sourceFiles.map(full => path.relative(sourceDir, full).split(path.sep).join('/')));
	const consumedMaps = new Set<string>();
	if (inline) {
		for (const rel of sourceRelSet) {
			if ((rel.endsWith('.js') || rel.endsWith('.css')) && sourceRelSet.has(`${rel}.map`)) {
				consumedMaps.add(`${rel}.map`);
			}
		}
	}
	const expected = new Set<string>();
	for (const full of sourceFiles) {
		const rel = path.relative(sourceDir, full).split(path.sep).join('/');
		if (path.basename(rel) === '.DS_Store' || consumedMaps.has(rel)) continue;
		const mapRel = `${rel}.map`;
		const isInlineable = consumedMaps.has(mapRel);
		expected.add(rel);
		const target = path.join(syncedDir, rel);
		if (!existsSync(target)) {
			throw new Error(`MOBILE_WALLET_SYNC_MISSING:${rel}`);
		}
		if (isInlineable) {
			// Match Capacitor CLI sourcemaps.js deterministic Base64 inline transform byte-for-byte.
			const bufMap = readFileSync(path.join(sourceDir, mapRel)).toString('base64');
			const bufFile = readFileSync(full, 'utf8');
			const base = path.basename(rel);
			const transformed = bufFile.replace(
				`sourceMappingURL=${base}.map`,
				`sourceMappingURL=data:application/json;charset=utf-8;base64,${bufMap}`,
			);
			const expectedSha = createHash('sha256').update(Buffer.from(transformed, 'utf8')).digest('hex');
			if (fileSha256(target) !== expectedSha) {
				throw new Error(`MOBILE_WALLET_SYNC_MISMATCH:${rel}`);
			}
		} else if (fileSha256(target) !== fileSha256(full)) {
			throw new Error(`MOBILE_WALLET_SYNC_MISMATCH:${rel}`);
		}
	}
	for (const full of walkFiles(syncedDir)) {
		const rel = path.relative(syncedDir, full).split(path.sep).join('/');
		if (path.basename(rel) === '.DS_Store') continue;
		if (CAPACITOR_SYNC_EXTRA_FILES.has(rel)) continue;
		if (consumedMaps.has(rel) || !expected.has(rel)) {
			throw new Error(`MOBILE_WALLET_SYNC_STALE:${rel}`);
		}
	}
}

function syncCapacitorPlatform(platform: 'ios' | 'android', flags: Set<string>, mobileSite: string): NativeArtifact {
	const platformDir = path.join(FRONTEND, platform);
	const syncedPublic = platform === 'ios'
		? path.join(FRONTEND, 'ios/App/App/public')
		: path.join(FRONTEND, 'android/app/src/main/assets/public');
	const syncFlags = [
		...(flags.has('--deployment') ? ['--deployment'] : []),
		...(flags.has('--inline') ? ['--inline'] : []),
	];
	let kind: NativeArtifact['kind'];
	if (existsSync(platformDir)) {
		run('bunx', ['cap', 'sync', platform, ...syncFlags], FRONTEND);
		kind = 'capacitor-sync';
	} else {
		run('bunx', ['cap', 'add', platform], FRONTEND);
		if (syncFlags.length > 0) {
			run('bunx', ['cap', 'sync', platform, ...syncFlags], FRONTEND);
		}
		kind = 'capacitor-add';
	}
	pruneGeneratedNoise(syncedPublic);
	assertSyncedMobileWallet(MOBILE_WALLET_DIST, syncedPublic, mobileSite, flags.has('--inline'));
	return { target: platform, kind, status: 'synced', path: platformDir };
}

export function resolveIosXcodebuildProjectArgs(iosAppDir = path.join(FRONTEND, 'ios/App')): string[] {
	if (existsSync(path.join(iosAppDir, 'App.xcworkspace'))) return ['-workspace', 'App.xcworkspace'];
	if (existsSync(path.join(iosAppDir, 'App.xcodeproj'))) return ['-project', 'App.xcodeproj'];
	throw new Error(`Missing iOS Xcode project in ${iosAppDir}`);
}

function resolveIosSigningArgs(): string[] {
	const envTeam = String(process.env.XLN_IOS_DEVELOPMENT_TEAM || '').trim();
	if (envTeam) return ['-allowProvisioningUpdates', `DEVELOPMENT_TEAM=${envTeam}`, 'CODE_SIGN_STYLE=Automatic'];
	throw new Error(
		'Missing iOS release signing team. Set XLN_IOS_DEVELOPMENT_TEAM=<TEAM_ID> for release packaging.',
	);
}

const fileSha256 = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex');

const writeReleaseProof = (
	artifactPath: string,
	proof: Record<string, unknown>,
): string => {
	const proofPath = `${artifactPath}.release-proof.json`;
	writeFileSync(proofPath, `${JSON.stringify({
		schema: 'xln:native-release-proof',
		artifact: path.basename(artifactPath),
		sha256: fileSha256(artifactPath),
		version: packageJsonVersion(),
		release: true,
		...proof,
	}, null, 2)}\n`);
	return proofPath;
};

const assertCapacitorPackageTools = (platform: 'ios' | 'android'): void => {
	const requiredTools = platform === 'android' ? ['java', 'android-sdk'] : ['xcodebuild'];
	const missingTools = requiredTools.filter(tool => !commandAvailable(tool));
	if (missingTools.length > 0) {
		const reason = missingTools.map(nativeToolMissingReason).join(' | ');
		throw new Error(`Cannot package ${platform}: ${reason}`);
	}
};

const androidReleaseVersionCode = (version: string): number => {
	const parts = version.split('.').map(value => Number(value));
	if (parts.length !== 3 || !parts.every(Number.isSafeInteger)) {
		throw new Error(`ANDROID_RELEASE_VERSION_INVALID:${version}`);
	}
	return (parts[0]! * 1_000_000) + (parts[1]! * 1_000) + parts[2]!;
};

const verifyAndroidRelease = (
	source: string,
	version: string,
	env: NodeJS.ProcessEnv,
): string => {
	const androidHome = existingAndroidHome();
	if (!androidHome) throw new Error('ANDROID_RELEASE_SDK_MISSING');
	const apkSigner = path.join(androidHome, 'build-tools/36.0.0/apksigner');
	const aapt2 = path.join(androidHome, 'build-tools/36.0.0/aapt2');
	if (!existsSync(apkSigner)) throw new Error(`ANDROID_APKSIGNER_MISSING:${apkSigner}`);
	if (!existsSync(aapt2)) throw new Error(`ANDROID_AAPT2_MISSING:${aapt2}`);
	const signer = runCapture(apkSigner, ['verify', '--verbose', '--print-certs', source], ROOT, env);
	if (signer.error || signer.status !== 0) throw new Error(`ANDROID_RELEASE_SIGNATURE_INVALID:${signer.output}`);
	if (/android debug/i.test(signer.output)) throw new Error('ANDROID_RELEASE_DEBUG_CERTIFICATE_FORBIDDEN');
	const digest = signer.output.match(/certificate SHA-256 digest:\s*([0-9a-f:]+)/i)?.[1]
		?.replaceAll(':', '').toLowerCase();
	if (!digest || !/^[0-9a-f]{64}$/.test(digest)) throw new Error('ANDROID_RELEASE_CERTIFICATE_DIGEST_MISSING');
	const expectedDigest = String(process.env.XLN_ANDROID_SIGNER_CERT_SHA256 || '')
		.replaceAll(':', '').toLowerCase();
	if (!/^[0-9a-f]{64}$/.test(expectedDigest) || digest !== expectedDigest) {
		throw new Error(`ANDROID_RELEASE_CERTIFICATE_MISMATCH:expected=${expectedDigest}:actual=${digest}`);
	}
	const badging = runCapture(aapt2, ['dump', 'badging', source], ROOT, env);
	if (badging.error || badging.status !== 0) throw new Error(`ANDROID_RELEASE_MANIFEST_INVALID:${badging.output}`);
	if (badging.output.includes('application-debuggable')) throw new Error('ANDROID_RELEASE_DEBUGGABLE_FORBIDDEN');
	if (!badging.output.includes("package: name='finance.xln.wallet'")) throw new Error('ANDROID_RELEASE_PACKAGE_ID_INVALID');
	if (!badging.output.includes(`versionName='${version}'`)) throw new Error(`ANDROID_RELEASE_VERSION_MISMATCH:${version}`);
	return digest;
};

const packageAndroidRelease = (): NativeArtifact => {
	const version = packageJsonVersion();
	const env = {
		...androidEnv(),
		XLN_ANDROID_VERSION_NAME: version,
		XLN_ANDROID_VERSION_CODE: String(androidReleaseVersionCode(version)),
	};
	run('./gradlew', ['assembleRelease'], path.join(FRONTEND, 'android'), env);
	const source = path.join(FRONTEND, 'android/app/build/outputs/apk/release/app-release.apk');
	if (!existsSync(source)) throw new Error(`Signed Android release APK was not produced at ${source}`);
	const certificateDigest = verifyAndroidRelease(source, version, env);
	const destination = path.join(DIST_DIR, `android/xln-finance-${version}-android-release-signed.apk`);
	mkdirSync(path.dirname(destination), { recursive: true });
	copyFileSync(source, destination);
	const proofPath = writeReleaseProof(destination, {
		platform: 'android', signed: true, notarized: false, debuggable: false,
		applicationId: 'finance.xln.wallet', signerCertificateSha256: certificateDigest,
	});
	return { target: 'android', kind: 'release-apk', status: 'built', path: destination, releaseTrust: 'signed', proofPath };
};

const packageIosRelease = (): NativeArtifact => {
	const derivedDataPath = path.join(DIST_DIR, 'ios-derived-data');
	const iosAppDir = path.join(FRONTEND, 'ios/App');
	rmSync(derivedDataPath, { recursive: true, force: true });
	run('xcodebuild', [
		...resolveIosXcodebuildProjectArgs(iosAppDir),
		'-scheme',
		'App',
		'-configuration',
		'Release',
		'-destination',
		'generic/platform=iOS',
		'-derivedDataPath',
		derivedDataPath,
		...resolveIosSigningArgs(),
		'build',
	], iosAppDir);
	const appPath = path.join(derivedDataPath, 'Build/Products/Release-iphoneos/App.app');
	if (!existsSync(appPath)) throw new Error(`Signed iOS release app was not produced at ${appPath}`);
	run('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath], ROOT);
	const signature = runCapture('codesign', ['-dv', '--verbose=4', appPath]);
	const teamId = signature.output.match(/TeamIdentifier=([A-Z0-9]+)/)?.[1];
	if (signature.status !== 0 || !teamId || teamId !== String(process.env.XLN_IOS_DEVELOPMENT_TEAM)) {
		throw new Error(`IOS_RELEASE_SIGNATURE_IDENTITY_INVALID:${signature.output}`);
	}
	return { target: 'ios', kind: 'release-ios-app', status: 'built', path: appPath, releaseTrust: 'signed' };
};

function packageCapacitorPlatform(platform: 'ios' | 'android', _flags: Set<string>): NativeArtifact {
	assertCapacitorPackageTools(platform);
	return platform === 'android' ? packageAndroidRelease() : packageIosRelease();
}

function packageJsonVersion(): string {
	const packageJson = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { version?: unknown };
	const version = String(packageJson.version || '');
	if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`NATIVE_RELEASE_VERSION_INVALID:${version}`);
	return version;
}

function setPlistString(plist: string, key: string, value: string): string {
	const escapedValue = value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
	const pattern = new RegExp(`(<key>${key}</key>\\s*)<string>[^<]*</string>`);
	if (pattern.test(plist)) return plist.replace(pattern, `$1<string>${escapedValue}</string>`);
	return insertBeforeRootDictClose(plist, `\t<key>${key}</key>\n\t<string>${escapedValue}</string>\n`);
}

function insertBeforeRootDictClose(plist: string, block: string): string {
	const closeIndex = plist.lastIndexOf('</dict>');
	if (closeIndex === -1) throw new Error('Invalid Info.plist: root dict close tag not found');
	return `${plist.slice(0, closeIndex)}${block}${plist.slice(closeIndex)}`;
}

function ensureDesktopUrlScheme(plist: string): string {
	if (plist.includes('<string>xln</string>')) return plist;
	const urlTypes = [
		'\t<key>CFBundleURLTypes</key>',
		'\t<array>',
		'\t\t<dict>',
		'\t\t\t<key>CFBundleURLName</key>',
		`\t\t\t<string>${DESKTOP_BUNDLE_ID}</string>`,
		'\t\t\t<key>CFBundleURLSchemes</key>',
		'\t\t\t<array>',
		'\t\t\t\t<string>xln</string>',
		'\t\t\t</array>',
		'\t\t</dict>',
		'\t</array>',
	].join('\n');
	return insertBeforeRootDictClose(plist, `${urlTypes}\n`);
}

// Render the same SVG used by the hosted wallet. macOS tints the bare mark in the menu.
function buildMacIcons(destination: string, resources?: string): void {
	const icon = readFileSync(path.join(UI_DIST, 'icon.svg'), 'utf8');
	const mark = icon.match(/<path id="mark"[^>]+\/>/)?.[0];
	if (!mark) throw new Error('XLN_MARK_MISSING');
	mkdirSync(destination, { recursive: true });
	const dir = mkdtempSync(path.join(tmpdir(), 'xln-icons-'));
	try {
		const svg = path.join(dir, 'icon.svg');
		const render = (size: number, out: string) =>
			run('sips', ['-s', 'format', 'png', '-z', String(size), String(size), svg, '--out', out], dir);
		writeFileSync(svg, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">${mark}</svg>`);
		render(18, path.join(destination, 'TrayTemplate.png'));
		render(36, path.join(destination, 'TrayTemplate@2x.png'));
		if (!resources) return;
		const set = path.join(dir, 'XLN.iconset');
		mkdirSync(set);
		// Leave the same optical margin as neighboring Dock icons.
		writeFileSync(svg, icon.replace('-20 -20 140 140', '-36 -36 172 172'));
		for (const size of [16, 32, 128, 256, 512]) {
			render(size, path.join(set, `icon_${size}x${size}.png`));
			render(size * 2, path.join(set, `icon_${size}x${size}@2x.png`));
		}
		run('iconutil', ['-c', 'icns', set, '-o', path.join(resources, 'XLN.icns')], dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function updateDesktopInfoPlist(appPath: string, name: string, local: boolean): void {
	const plistPath = path.join(appPath, 'Contents/Info.plist');
	let plist = readFileSync(plistPath, 'utf8');
	plist = setPlistString(plist, 'CFBundleExecutable', DESKTOP_EXECUTABLE);
	plist = setPlistString(plist, 'CFBundleIconFile', 'XLN.icns');
	plist = setPlistString(plist, 'CFBundleName', name);
	plist = setPlistString(plist, 'CFBundleDisplayName', name);
	plist = setPlistString(plist, 'CFBundleIdentifier', local ? DESKTOP_BUNDLE_ID + '.testnet' : DESKTOP_BUNDLE_ID);
	plist = setPlistString(plist, 'CFBundleShortVersionString', packageJsonVersion());
	plist = setPlistString(plist, 'CFBundleVersion', packageJsonVersion());
	if (!local) plist = ensureDesktopUrlScheme(plist);
	writeFileSync(plistPath, plist);
}

function copyDesktopResources(resourcesApp: string, local: boolean): void {
	rmSync(resourcesApp, { recursive: true, force: true });
	mkdirSync(resourcesApp, { recursive: true });
	writeFileSync(path.join(resourcesApp, 'package.json'), JSON.stringify({
		name: 'xln-wallet-desktop',
		productName: APP_NAME,
		xlnTestnet: local,
		version: packageJsonVersion(),
		main: 'native/desktop/main.cjs',
		private: true,
	}, null, 2));
	cpSync(path.join(NATIVE_DIR, 'desktop'), path.join(resourcesApp, 'native/desktop'), { recursive: true });
	cpSync(BUILD_DIR, path.join(resourcesApp, 'frontend/build'), {
		recursive: true,
		filter: source => !source.includes(`${path.sep}.DS_Store`),
	});
	cpSync(UI_DIST, path.join(resourcesApp, 'ui/dist'), { recursive: true });
	if (local) copyDesktopDaemon(resourcesApp);
	copyDesktopFullNode(resourcesApp);
}

// Host builds only. These archives never receive a signed distribution receipt.
function packagePortableDesktop(flags: Set<string>): NativeArtifact[] {
	const windows = process.platform === 'win32';
	const electron = path.join(ROOT, 'node_modules', 'electron');
	const dist = path.join(electron, 'dist');
	const binary = windows ? 'electron.exe' : 'electron';
	if (!existsSync(path.join(dist, binary))) run('bun', [path.join(electron, 'install.js')], ROOT);
	const target = `${process.platform}-${process.arch}`;
	const output = path.join(DIST_DIR, 'desktop', target);
	const app = path.join(output, APP_NAME);
	const executable = windows ? `${APP_NAME}.exe` : 'xln-wallet';
	rmSync(app, { recursive: true, force: true });
	mkdirSync(output, { recursive: true });
	cpSync(dist, app, { recursive: true });
	renameSync(path.join(app, binary), path.join(app, executable));
	rmSync(path.join(app, 'resources', 'default_app.asar'), { force: true });
	copyDesktopResources(path.join(app, 'resources', 'app'), true);

	const extension = windows ? 'zip' : 'tar.gz';
	const archive = path.join(DIST_DIR, 'desktop', `xln-wallet-${packageJsonVersion()}-${target}.${extension}`);
	// Use Windows' bundled bsdtar for ZIP, even when Git's GNU tar is on PATH.
	const tar = windows ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
	rmSync(archive, { force: true });
	run(tar, [...(windows ? ['-a', '-cf'] : ['-czf']), path.relative(output, archive), APP_NAME], output);
	if (flags.has('--smoke')) {
		const temp = mkdtempSync(path.join(tmpdir(), 'xln-portable-'));
		try {
			run(tar, ['-xf', archive, '-C', temp], output);
			const smoke = runCapture(path.join(temp, APP_NAME, executable), [`--user-data-dir=${path.join(temp, 'profile')}`], temp, {
				...process.env, XLN_ELECTRON_SMOKE: '1',
			});
			if (smoke.error) throw smoke.error;
			if (smoke.status !== 0 || !smoke.output.includes('XLN_ELECTRON_SMOKE_READY')) {
				throw new Error(`PORTABLE_DESKTOP_SMOKE_FAILED:${smoke.output}`);
			}
		} finally {
			rmSync(temp, { recursive: true, force: true });
		}
	} else if (flags.has('--open')) {
		run(path.join(app, executable), [], app);
	}
	console.log(`Unsigned desktop archive for test funds only: ${archive}`);
	return [
		{ target: 'desktop', kind: 'portable-app', status: 'built', path: app },
		{ target: 'desktop', kind: 'portable-archive', status: 'built', path: archive },
	];
}

function packageDesktopApp(local: boolean): NativeArtifact[] {
	if (process.platform !== 'darwin') {
		throw new Error(`MACOS_RELEASE_REQUIRES_DARWIN:current=${process.platform}`);
	}

	const electronApp = path.join(ROOT, 'node_modules/electron/dist/Electron.app');
	if (!existsSync(electronApp)) {
		run('bunx', ['electron', '--version'], ROOT);
	}
	if (!existsSync(electronApp)) {
		throw new Error(`Electron bootstrap completed without creating ${electronApp}`);
	}
	if (!existsSync(path.join(BUILD_DIR, 'index.html'))) {
		throw new Error(`Missing ${path.join(BUILD_DIR, 'index.html')}. Build frontend before packaging desktop.`);
	}
	if (!existsSync(path.join(BUILD_DIR, 'runtime.js'))) {
		throw new Error(`Missing ${path.join(BUILD_DIR, 'runtime.js')}. Build runtime before packaging desktop.`);
	}

	const platformTag = `mac-${process.arch}`;
	const outputDir = path.join(DIST_DIR, 'desktop', platformTag);
	const name = APP_NAME;
	const appPath = path.join(outputDir, `${name}.app`);
	const resourcesApp = path.join(appPath, 'Contents/Resources/app');
	rmSync(appPath, { recursive: true, force: true });
	mkdirSync(outputDir, { recursive: true });
	run('ditto', [electronApp, appPath], ROOT);
	copyDesktopResources(resourcesApp, local);
	const binaries = path.join(appPath, 'Contents/MacOS');
	renameSync(path.join(binaries, 'Electron'), path.join(binaries, DESKTOP_EXECUTABLE));
	buildMacIcons(path.join(resourcesApp, 'native/dist'), path.dirname(resourcesApp));
	updateDesktopInfoPlist(appPath, name, local);
	pruneGeneratedNoise(appPath);
	if (local) {
		run('codesign', ['--deep', '--force', '--sign', '-', appPath], ROOT);
		run('codesign', ['--verify', '--deep', '--strict', appPath], ROOT);
		return [{ target: 'desktop', kind: 'mac-local-app', status: 'built', path: appPath }];
	}
	const identity = String(process.env.XLN_MACOS_CODESIGN_IDENTITY);
	run('codesign', ['--deep', '--force', '--options', 'runtime', '--timestamp', '--sign', identity, appPath], ROOT);
	run('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath], ROOT);
	const submissionZip = path.join(DIST_DIR, 'desktop', `.notary-submission-${process.arch}.zip`);
	rmSync(submissionZip, { force: true });
	run('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', appPath, submissionZip], ROOT);
	run('xcrun', [
		'notarytool', 'submit', submissionZip,
		'--key', String(process.env.XLN_MACOS_NOTARY_KEY_PATH),
		'--key-id', String(process.env.XLN_MACOS_NOTARY_KEY_ID),
		'--issuer', String(process.env.XLN_MACOS_NOTARY_ISSUER_ID),
		'--wait',
	], ROOT);
	run('xcrun', ['stapler', 'staple', appPath], ROOT);
	run('xcrun', ['stapler', 'validate', appPath], ROOT);
	const assessment = runCapture('spctl', ['--assess', '--type', 'execute', '--verbose=2', appPath]);
	if (assessment.error || assessment.status !== 0 || !/source=Notarized Developer ID/i.test(assessment.output)) {
		throw new Error(`MACOS_NOTARIZATION_ASSESSMENT_INVALID:${assessment.output}`);
	}
	const signature = runCapture('codesign', ['-dv', '--verbose=4', appPath]);
	const teamId = signature.output.match(/TeamIdentifier=([A-Z0-9]+)/)?.[1];
	const identityTeamId = identity.match(/\(([A-Z0-9]+)\)\s*$/)?.[1];
	if (
		signature.status !== 0 ||
		!teamId ||
		!identity.startsWith('Developer ID Application:') ||
		identityTeamId !== teamId
	) {
		throw new Error(`MACOS_RELEASE_SIGNATURE_IDENTITY_INVALID:${signature.output}`);
	}
	rmSync(submissionZip, { force: true });
	const zipPath = path.join(DIST_DIR, 'desktop', `xln-finance-${packageJsonVersion()}-mac-${process.arch}-signed-notarized.zip`);
	rmSync(zipPath, { force: true });
	run('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', appPath, zipPath], ROOT);
	const proofPath = writeReleaseProof(zipPath, {
		platform: `macos-${process.arch}`,
		signed: true,
		notarized: true,
		debuggable: false,
		teamId,
		codesignIdentity: identity,
	});
	return [
		{ target: 'desktop', kind: 'mac-app', status: 'built', path: appPath, releaseTrust: 'signed-notarized' },
		{
			target: 'desktop', kind: 'mac-zip', status: 'built', path: zipPath,
			releaseTrust: 'signed-notarized', proofPath,
		},
	];
}

export function desktopExecutable(appPath: string): string {
	const executable = path.join(appPath, 'Contents/MacOS', DESKTOP_EXECUTABLE);
	if (!existsSync(executable)) throw new Error(`DESKTOP_EXECUTABLE_MISSING:${executable}`);
	return executable;
}

function smokeDesktop(command: string, args: string[], cwd: string): void {
	const profile = mkdtempSync(path.join(tmpdir(), 'xln-smoke-profile-'));
	try {
		run(command, [...args, `--user-data-dir=${profile}`], cwd, { ...process.env, XLN_ELECTRON_SMOKE: '1' });
	} finally {
		rmSync(profile, { recursive: true, force: true });
	}
}

// Smoke the actual distribution, including extraction, before publishing the ZIP.
function smokeDesktopArchive(archive: string, appName: string): void {
	const unpacked = mkdtempSync(path.join(tmpdir(), 'xln-desktop-smoke-'));
	try {
		run('ditto', ['-x', '-k', archive, unpacked], ROOT);
		const app = path.join(unpacked, appName);
		run('codesign', ['--verify', '--deep', '--strict', app], ROOT);
		run('xcrun', ['stapler', 'validate', app], ROOT);
		smokeDesktop(desktopExecutable(app), [], unpacked);
	} finally {
		rmSync(unpacked, { recursive: true, force: true });
	}
}

// A stale or standalone React build can load the wrong Runtime or request
// assets outside its hosted prefix. Verify both shells before signing.
export function assertDesktopWallets(uiDir: string, frontend: string): void {
	const digest = runtimeDigest(frontend);
	for (const shell of ['ui', 'ui2']) {
		const dir = shell === 'ui' ? uiDir : path.join(uiDir, shell);
		const html = readFileSync(path.join(dir, 'index.html'), 'utf8');
		if (!html.includes(`src="/${shell}/assets/`)) throw new Error(`DESKTOP_WALLET_BASE_MISMATCH:${shell}`);
		for (const bundle of ['runtime', 'account-worker']) {
			const hosted = readFileSync(path.join(dir, 'assets', `${bundle}-${digest}.js`));
			if (!hosted.equals(readFileSync(path.join(frontend, `${bundle}.js`)))) {
				throw new Error(`DESKTOP_RUNTIME_MISMATCH:${shell}:${bundle}`);
			}
		}
	}
}

export function buildHostedWallet(reuse: boolean): string {
	if (!reuse) {
		run('bun', ['run', 'build:hosted'], path.join(ROOT, 'ui'), {
			...process.env, NODE_ENV: 'production', XLN_UI_STACK_ORIGIN: '', XLN_UI_MOBILE_SITE: '', XLN_UI_DIAGNOSTICS: '0',
			XLN_UI_BUILD_DIR: UI_DIST, XLN_UI_RUNTIME_BUNDLE_DIR: BUILD_DIR,
		});
	}
	assertDesktopWallets(UI_DIST, BUILD_DIR);
	return UI_DIST;
}

function prepareDesktop(flags: Set<string>): NativeArtifact[] {
	const main = path.join(NATIVE_DIR, 'desktop/main.cjs');
	if (!existsSync(main)) throw new Error(`Missing ${main}`);
	buildHostedWallet(flags.has('--no-build'));
	if (flags.has('--portable')) return packagePortableDesktop(flags);
	const artifacts: NativeArtifact[] = [];
	const local = flags.has('--local-app');
	const packageArtifacts = local || flags.has('--package') ? packageDesktopApp(local) : [];
	artifacts.push(...packageArtifacts);
	console.log('\nDesktop shell ready: native/desktop/main.cjs');
	if (flags.has('--open') || flags.has('--smoke')) {
		const app = packageArtifacts.find(artifact => artifact.kind === (local ? 'mac-local-app' : 'mac-app'))?.path;
		if ((local || flags.has('--package')) && !app) throw new Error('DESKTOP_APP_MISSING');
		if (flags.has('--package') && flags.has('--smoke')) {
			const zip = packageArtifacts.find(artifact => artifact.kind === 'mac-zip')?.path;
			if (!zip || !app) throw new Error('DESKTOP_ARCHIVE_MISSING');
			smokeDesktopArchive(zip, path.basename(app));
		} else {
			if (!app && process.platform === 'darwin') buildMacIcons(DIST_DIR);
			const launch = flags.has('--smoke') ? smokeDesktop : run;
			launch(app ? desktopExecutable(app) : 'bunx', app ? [] : ['electron', 'native/desktop/main.cjs'], ROOT);
		}
	}
	if (packageArtifacts.length === 0) {
		artifacts.push({ target: 'desktop', kind: 'electron-shell', status: 'synced', path: main });
	}
	return artifacts;
}

/** One command from the sources to a folder that Chrome loads. The same commit gives the same bytes on every machine. */
function prepareExtension(flags: Set<string>): NativeArtifact[] {
	const wallet = path.join(DIST_DIR, 'extension-wallet');
	if (!flags.has('--no-build')) {
		assertCheckEnvironment();
		// Files of an older build, and variables of this shell that a build writes into its code, would change the checksum.
		rmSync(wallet, { recursive: true, force: true });
		const machine = Object.fromEntries(['PATH', 'HOME', 'TMPDIR'].map(name => [name, process.env[name]]));
		// The React wallet compiles shared code of frontend/, whose install step writes the settings of its compiler.
		for (const dir of [ROOT, FRONTEND, path.join(ROOT, 'ui')]) run('bun', ['install', '--frozen-lockfile'], dir);
		run('bun', ['run', 'build'], path.join(ROOT, 'ui'), {
			...machine, NODE_ENV: 'production', XLN_UI_BASE: '/ui/', XLN_UI_STACK_ORIGIN: '', XLN_UI_DIAGNOSTICS: '0',
			XLN_UI_BUILD_DIR: wallet, XLN_UI_RUNTIME_BUNDLE_DIR: path.join(ROOT, 'ui/public'),
		});
	}
	const shell = path.join(NATIVE_DIR, 'extension');
	const folder = path.join(shell, 'dist');
	const checksum = packExtension({ shell, wallet, out: folder, site: PUBLIC_SITE });
	const { version, commit } = JSON.parse(readFileSync(path.join(folder, 'ui/release.json'), 'utf8'));
	const artifacts: NativeArtifact[] = [{ target: 'extension', kind: 'chrome-extension-unpacked', status: 'built', path: folder }];
	console.log(`\nVersion   ${version}\nCommit    ${commit}\nChecksum  ${checksum}\nFolder    ${folder}`);
	if (flags.has('--package')) {
		const store = path.join(DIST_DIR, 'web-store/files');
		console.log(`Store     ${packForStore(folder, store)}`);
		for (const [kind, dir, archive] of [
			['chrome-extension-zip', folder, `chrome/xln-finance-chrome-${version}.zip`],
			['chrome-web-store-zip', store, `web-store/xln-web-store-${version}.zip`],
		] as const) {
			const file = path.join(DIST_DIR, archive);
			console.log(`${zipExtension(dir, file)}  ${file}`);
			artifacts.push({ target: 'extension', kind, status: 'built', path: file });
		}
	}
	console.log('\nLoad it: chrome://extensions, Developer mode, Load unpacked, choose the folder.');
	return artifacts;
}

function writeArtifactManifest(targets: Platform[], flags: Set<string>, artifacts: NativeArtifact[]): void {
	mkdirSync(DIST_DIR, { recursive: true });
	const unavailableTools = requiredNativeToolCommands(targets, flags)
		.filter(command => !commandAvailable(command))
		.map(command => ({ command, reason: nativeToolMissingReason(command) }));
	writeFileSync(ARTIFACT_MANIFEST, JSON.stringify({
		generatedAt: new Date().toISOString(),
		repoRoot: ROOT,
		targets,
		flags: [...flags].sort(),
		artifacts,
		unavailableTools,
	}, null, 2));
	console.log(`\nArtifact manifest: ${ARTIFACT_MANIFEST}`);
}

async function main(): Promise<void> {
	const { flags, targets } = parseNativeBuildOptions(process.argv.slice(2));
	if (flags.has('--help') || flags.has('-h')) {
		printHelp();
		return;
	}

	assertNativeToolingAvailable(targets, flags);
	assertNativeReleaseCredentials(targets, flags);
	const artifacts: NativeArtifact[] = [];
	// Mobile targets ship the canonical root-base React wallet (native/dist/mobile-wallet).
	// Desktop additionally bundles frontend/build for /app?observer=1 and builds hosted ui/dist.
	// The extension carries only its own React wallet build.
	if (targets.includes('desktop')) {
		artifacts.push(...ensureFrontendBuild(flags));
		sanitizeNativeWebBuild();
	}
	if (targets.includes('ios') || targets.includes('android')) {
		artifacts.push(...ensureReactWalletBuild(flags));
	}

	for (const target of targets) {
		if (target === 'ios' || target === 'android') {
			artifacts.push(syncCapacitorPlatform(target, flags, resolveMobileSiteOrigin()));
			if (target === 'ios') {
				buildIosRuntime(flags.has('--no-build'));
				const iosPublic = path.join(FRONTEND, 'ios/App/App/public');
				const iosRuntimePath = path.join(iosPublic, 'runtime.js');
				const iosWorkerPath = path.join(iosPublic, 'account-worker.js');
				if (!existsSync(iosRuntimePath) || !existsSync(iosWorkerPath)) {
					throw new Error('IOS_RUNTIME_ARTIFACT_MISSING');
				}
				artifacts.push(
					{
						target: 'ios',
						kind: 'ios-runtime',
						status: flags.has('--no-build') ? 'reused' : 'built',
						path: iosRuntimePath,
						sha256: fileSha256(iosRuntimePath),
					},
					{
						target: 'ios',
						kind: 'ios-worker',
						status: flags.has('--no-build') ? 'reused' : 'built',
						path: iosWorkerPath,
						sha256: fileSha256(iosWorkerPath),
					},
				);
			}
			if (flags.has('--package')) artifacts.push(packageCapacitorPlatform(target, flags));
			if (flags.has('--open')) run('bunx', ['cap', 'open', target], FRONTEND);
		} else if (target === 'desktop') {
			artifacts.push(...prepareDesktop(flags));
		} else if (target === 'extension') {
			artifacts.push(...prepareExtension(flags));
		}
	}

	writeArtifactManifest(targets, flags, artifacts);
	console.log(`\nxln native pipeline complete: ${targets.join(', ')}`);
}

if (import.meta.main) {
	main().catch(error => {
		console.error(error instanceof Error ? error.message : error);
		process.exit(1);
	});
}
