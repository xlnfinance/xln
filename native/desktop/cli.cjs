const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const windows = process.platform === 'win32';
const daemon = path.resolve(__dirname, '../../daemon');
const bun = path.join(daemon, windows ? 'bun.exe' : 'bun');
const entry = path.join(daemon, 'bin', 'xln.js');
const available = fs.existsSync(bun) && fs.existsSync(entry);

function installCli() {
	if (!available) throw new Error('This build does not include the Xln Wallet CLI.');
	const dir = windows
		? path.join(process.env.LOCALAPPDATA, 'Xln Wallet', 'bin')
		: path.join(os.homedir(), '.local', 'bin');
	const target = path.join(dir, windows ? 'xln.cmd' : 'xln');
	const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
	const command = windows
		? '@echo off\r\nsetlocal DisableDelayedExpansion\r\n"' + bun.replaceAll('%', '%%') + '" "' + entry.replaceAll('%', '%%') + '" %*\r\n'
		: '#!/bin/sh\nexec ' + quote(bun) + ' ' + quote(entry) + ' "$@"\n';
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	try {
		fs.writeFileSync(target, command, { flag: 'wx', mode: 0o755 });
	} catch (error) {
		if (error.code !== 'EEXIST') throw error;
		if (!fs.lstatSync(target).isFile() || fs.readFileSync(target, 'utf8') !== command) {
			throw new Error('Kept existing command at ' + target + '.');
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
