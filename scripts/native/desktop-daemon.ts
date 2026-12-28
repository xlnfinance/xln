import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dir, '../..');
const launcher = join(root, 'packages/npm/xlnfinance');

// The full node is part of the desktop bundle, independent of the optional CLI.
export function copyDesktopFullNode(resources: string): void {
	const dest = join(resources, 'daemon');
	mkdirSync(dest, { recursive: true });
	copyFileSync(process.execPath, join(dest, process.platform === 'win32' ? 'bun.exe' : 'bun'));
	execFileSync(process.execPath, [
		'build', 'tools/xlnc/full-node.ts', '--target=bun', '--packages=bundle',
		'--outfile', join(dest, 'full-node.js'),
	], { cwd: root, stdio: 'inherit' });
}

// Build the existing launcher in isolation so the installed node never resolves
// dependencies from the developer's workspace or downloads them on first run.
export function copyDesktopDaemon(resources: string): void {
	const dir = mkdtempSync(join(tmpdir(), 'xln-node-'));
	try {
		execFileSync(process.execPath, ['scripts/release/build-xlnfinance-package.ts', '--skip-build'], {
			cwd: root, stdio: 'inherit',
		});
		for (const name of ['bin', 'lib', 'config', 'package.json', 'bun.lock']) {
			cpSync(join(launcher, name), join(dir, name), { recursive: true });
		}
		const manifest = join(dir, 'package.json');
		const metadata = JSON.parse(readFileSync(manifest, 'utf8'));
		writeFileSync(manifest, JSON.stringify({ ...metadata, xlnDesktop: true }, null, 2));
		execFileSync(process.execPath, ['install', '--frozen-lockfile', '--production', '--ignore-scripts', '--linker', 'hoisted'], {
			cwd: dir, stdio: 'inherit',
		});
		const dest = join(resources, 'daemon');
		cpSync(dir, dest, {
			recursive: true,
			verbatimSymlinks: true,
			filter: file => file !== join(dir, 'node_modules', '.bin'),
		});
		// Desktop serves its own single copy of both wallets. The npm file list
		// refers to the npm layout and must not be used to verify desktop files.
		const dist = join(launcher, 'dist');
		cpSync(dist, join(dest, 'dist'), {
			recursive: true,
			filter: file => file !== join(dist, 'ui') && file !== join(dist, 'bundle-manifest.json'),
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
