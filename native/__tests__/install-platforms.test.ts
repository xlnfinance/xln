import { describe, expect, test } from 'bun:test';
import { isMacRelease } from '../../frontend/src/lib/install/macos-release';

import { INSTALL_CHANNELS, SECURITY_TRADEOFF_SURFACES } from '../../frontend/src/lib/install/platforms';

describe('install channel manifest', () => {
	test('lists all five cards in display order and leads self-hosted options with the CLI', () => {
		expect(INSTALL_CHANNELS.map(({ group, id }) => [group, id])).toEqual([
			['native', 'desktop'],
			['native', 'mobile'],
			['native', 'extension'],
			['sovereign', 'cli'],
			['sovereign', 'web'],
		]);
	});

	test('recommends the local npm launcher and explains its control and persistence', () => {
		const cli = INSTALL_CHANNELS.find(channel => channel.id === 'cli');
		expect(cli?.label).toBe('Recommended');
		expect(cli?.command).toBe('bunx --bun xlnfinance');
		expect(cli?.href).toBe('https://www.npmjs.com/package/xlnfinance');
		expect(cli?.summary).toContain('127.0.0.1:8080');
		expect(cli?.benefit).toContain('Keeps running after you close the browser');

		const [first] = SECURITY_TRADEOFF_SURFACES;
		expect(first?.id).toBe('cli');
		expect(first?.codeIntegrity.tier).toBe('high');
		expect(first?.codeIntegrity.badge).toBe('Full Control');
	});

	test('states the fundamental web risk and links both wallet shells', () => {
		const web = INSTALL_CHANNELS.find(channel => channel.id === 'web');
		expect(web?.tradeoff).toContain('fundamental');
		expect(web?.href).toBe('/ui/');
		expect(web?.secondaryHref).toBe('/app');
	});

	test('identifies the Chrome extension and its distribution options', () => {
		const extension = INSTALL_CHANNELS.find(channel => channel.id === 'extension');
		expect(extension?.label).toBe('Chrome');
		expect(extension?.platforms).toEqual(['Chromium / Brave']);
		expect(extension?.tradeoff).toContain('Developer mode');
		expect(extension?.tradeoff).toContain('Chrome Web Store');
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
