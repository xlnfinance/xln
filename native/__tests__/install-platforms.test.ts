import { describe, expect, test } from 'bun:test';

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
