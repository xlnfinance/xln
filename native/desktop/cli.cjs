const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const windows = process.platform === 'win32';
const daemon = path.resolve(__dirname, '../../daemon');
const bun = path.join(daemon, windows ? 'bun.exe' : 'bun');
const entry = path.join(daemon, 'bin', 'xln.js');
const available = fs.existsSync(bun) && fs.existsSync(entry);

const marker = windows ? '@rem Xln Wallet CLI ' : '# Xln Wallet CLI ';
function launcher(folder) {
	const runtime = path.join(folder, windows ? 'bun.exe' : 'bun');
	const script = path.join(folder, 'bin', 'xln.js');
	const tag = marker + Buffer.from(folder).toString('base64');
	const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
	if (!windows) return '#!/bin/sh\n' + tag + '\nexec ' + quote(runtime) + ' ' + quote(script) + ' "$@"\n';
	return [tag, '@echo off', 'setlocal DisableDelayedExpansion',
		'for /f "tokens=2 delims=:" %%a in (\'chcp\') do set "cp=%%a"',
		'chcp 65001 >nul',
		'"' + runtime.replaceAll('%', '%%') + '" "' + script.replaceAll('%', '%%') + '" %*',
		'set "rc=%errorlevel%"', 'chcp %cp% >nul', 'exit /b %rc%', ''].join('\r\n');
}

function installCli() {
	if (daemon.includes('/AppTranslocation/')) throw new Error('Move Xln Wallet to Applications before installing the CLI.');
	if (!available) throw new Error('This build does not include the Xln Wallet CLI.');
	const dir = windows
		? path.join(process.env.LOCALAPPDATA, 'Xln Wallet', 'bin')
		: path.join(os.homedir(), '.local', 'bin');
	const target = path.join(dir, windows ? 'xln.cmd' : 'xln');
	const command = launcher(daemon);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	try {
		fs.writeFileSync(target, command, { flag: 'wx', mode: 0o755 });
	} catch (error) {
		if (error.code !== 'EEXIST') throw error;
		const kept = new Error('Kept existing command at ' + target + '.');
		const stat = fs.lstatSync(target);
		if (!stat.isFile() || stat.size > 65536) throw kept;
		const existing = fs.readFileSync(target, 'utf8');
		if (existing === command) return target;
		const line = existing.split(/\r?\n/)[windows ? 0 : 1];
		if (!line?.startsWith(marker)) throw kept;
		const previous = Buffer.from(line.slice(marker.length), 'base64').toString();
		if (!path.isAbsolute(previous) || launcher(previous) !== existing) throw kept;
		const temp = fs.mkdtempSync(path.join(dir, '.xln-'));
		try {
			const update = path.join(temp, 'launcher');
			fs.writeFileSync(update, command, { flag: 'wx', mode: 0o755 });
			if (fs.lstatSync(target).ino !== stat.ino || fs.readFileSync(target, 'utf8') !== existing) throw kept;
			fs.renameSync(update, target);
		} finally {
			fs.rmSync(temp, { recursive: true, force: true });
		}
	}
	return target;
}

function openNode(onError) {
	execFile(bun, [entry, 'open'], { windowsHide: true }, error => {
		if (error) onError('Could not open the local node. Check xln status and xln logs.');
	});
}

module.exports = { available, installCli, openNode };
if (require.main === module) console.log(installCli());
