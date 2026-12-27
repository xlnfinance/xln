import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** The public site whose network the extension uses. */
export const PUBLIC_SITE = 'https://xln.finance';
/** What the wallet shows as the checksum of its copy: the SHA-256 of this list. `shasum -c` checks the files against it. */
export const FILE_LIST = 'files.sha256';

// The web copy keeps these beside the wallet for a browser that opens it by address. No page of the package asks for them.
const WEB_ONLY = new Set(['index.html', 'offline-worker.js', 'runtime.js', 'account-worker.js', 'ui2']);
const INLINE_SCRIPT = /<script>([\s\S]*?)<\/script>/g;

const sha256 = (bytes: string | Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

export const packageFiles = (dir: string): string[] =>
	readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter(entry => entry.isFile())
		.map(entry => path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
		.sort();

/** The checksum of a finished folder. One time for every file makes the archive of the same files the same bytes. */
function seal(dir: string, builtAt: Date): string {
	const list = packageFiles(dir).filter(name => name !== FILE_LIST)
		.map(name => `${sha256(readFileSync(path.join(dir, name)))}  ${name}\n`).join('');
	writeFileSync(path.join(dir, FILE_LIST), list);
	for (const name of packageFiles(dir)) {
		chmodSync(path.join(dir, name), 0o644);
		utimesSync(path.join(dir, name), builtAt, builtAt);
	}
	return sha256(list);
}

/** Chrome runs no script that stands inside a page, so the one in the head becomes a file. */
function extensionPage(html: string, site: string): { page: string; theme: string } {
	const inline = [...html.matchAll(INLINE_SCRIPT)];
	if (inline.length !== 1) throw new Error(`EXTENSION_INLINE_SCRIPTS:${inline.length}`);
	const page = html.replace(INLINE_SCRIPT, () =>
		`<meta name="xln-site" content="${new URL(site).origin}" />\n\t\t<script src="/page.js"></script>\n\t\t<script src="/theme.js"></script>`);
	return { page, theme: inline[0]![1]!.trim() + '\n' };
}

/** Puts the ordinary hosted wallet, built for `/ui/`, into the thin shell of native/extension. */
export function packExtension(input: { shell: string; wallet: string; out: string; site: string }): string {
	const { shell, wallet, out, site } = input;
	rmSync(out, { recursive: true, force: true });
	mkdirSync(path.join(out, 'ui'), { recursive: true });
	for (const name of ['manifest.json', 'service-worker.js', 'page.js', 'icons']) {
		cpSync(path.join(shell, name), path.join(out, name), { recursive: true });
	}
	for (const name of readdirSync(wallet)) {
		if (WEB_ONLY.has(name)) continue;
		cpSync(path.join(wallet, name), path.join(out, 'ui', name), { recursive: true, filter: file => !file.endsWith('.map') });
	}
	const { page, theme } = extensionPage(readFileSync(path.join(wallet, 'index.html'), 'utf8'), site);
	writeFileSync(path.join(out, 'ui/index.html'), page);
	writeFileSync(path.join(out, 'theme.js'), theme);
	return seal(out, releaseTime(out));
}

const releaseTime = (dir: string): Date =>
	new Date(JSON.parse(readFileSync(path.join(dir, 'ui/release.json'), 'utf8')).committedAt);

/** The store gives an extension its own `key` and refuses one that brings another. Nothing else differs. */
export function packForStore(dir: string, out: string): string {
	rmSync(out, { recursive: true, force: true });
	cpSync(dir, out, { recursive: true });
	const { key: _key, ...manifest } = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as Record<string, unknown>;
	writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
	return seal(out, releaseTime(out));
}

/** `-X` leaves out the owner of the files, and UTC keeps the time zone of the builder out of the archive. */
export function zipExtension(dir: string, archive: string): string {
	const resolvedDir = path.resolve(dir);
	const resolvedArchive = path.resolve(archive);
	mkdirSync(path.dirname(resolvedArchive), { recursive: true });
	rmSync(resolvedArchive, { force: true });
	const result = spawnSync('zip', ['-q', '-X', '-9', resolvedArchive, '-@'], {
		cwd: resolvedDir, input: packageFiles(resolvedDir).join('\n') + '\n', encoding: 'utf8', env: { ...process.env, TZ: 'UTC' },
	});
	if (result.error || result.status !== 0) throw new Error(`EXTENSION_ZIP_FAILED:${result.error?.message ?? result.stderr}`);
	const digest = sha256(readFileSync(resolvedArchive));
	writeFileSync(`${resolvedArchive}.sha256`, `${digest}  ${path.basename(resolvedArchive)}\n`);
	return digest;
}
