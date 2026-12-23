import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('CLI install is idempotent, preserves arguments and never replaces an unrelated command', () => {
	const home = mkdtempSync(join(tmpdir(), "Xln Кошелёк's "));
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
