import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { defaultSettings, loadSettings } from '../lib/settings';

const withTempXlnHome = async (
  rawSettings: string,
  fn: (homeDir: string) => Promise<void>,
): Promise<void> => {
  const prevHome = process.env['XLN_HOME'];
  const dir = mkdtempSync(join(tmpdir(), 'xln-settings-test-'));
  process.env['XLN_HOME'] = dir;
  try {
    writeFileSync(join(dir, 'settings.json'), rawSettings, 'utf8');
    await fn(dir);
  } finally {
    if (prevHome === undefined) {
      delete process.env['XLN_HOME'];
    } else {
      process.env['XLN_HOME'] = prevHome;
    }
    rmSync(dir, { recursive: true, force: true });
  }
};

describe('cli settings loadSettings validation and prototype/expando guards', () => {
  test('ignores non-object JSON (string/array) instead of spreading indices onto settings', async () => {
    await withTempXlnHome(JSON.stringify('abc'), async () => {
      const loaded = await loadSettings();
      const defaults = defaultSettings();
      expect(loaded).toEqual(defaults);
      expect(Object.keys(loaded).sort()).toEqual(Object.keys(defaults).sort());
    });

    await withTempXlnHome(JSON.stringify(['x', 'y']), async () => {
      const loaded = await loadSettings();
      const defaults = defaultSettings();
      expect(loaded).toEqual(defaults);
      expect(Object.keys(loaded).sort()).toEqual(Object.keys(defaults).sort());
    });
  });

  test('strips unknown expando keys and ignores prototype-polluting keys', async () => {
    const raw = '{"barStyle":"twin","__proto__":{"polluted":true},"evil":"injected","constructor":"bad"}';
    await withTempXlnHome(raw, async () => {
      const loaded = await loadSettings();
      const defaults = defaultSettings();
      expect(loaded.barStyle).toBe('twin');
      expect((loaded as Record<string, unknown>)['evil']).toBeUndefined();
      expect(Object.keys(loaded).sort()).toEqual(Object.keys(defaults).sort());
      expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    });
  });

  test('rejects non-HTTP(S) apiBase schemes, non-string fields, whitespace-only values, and path-traversal profileName', async () => {
    const raw = JSON.stringify({
      apiBase: 'javascript:alert(1)',
      dbPath: 12345,
      socketPath: '   ',
      profileName: '../escape',
    });
    await withTempXlnHome(raw, async () => {
      const loaded = await loadSettings();
      const defaults = defaultSettings();
      expect(loaded.apiBase).toBe(defaults.apiBase);
      expect(loaded.dbPath).toBe(defaults.dbPath);
      expect(loaded.socketPath).toBe(defaults.socketPath);
      expect(loaded.profileName).toBe(defaults.profileName);
    });
  });

  test('accepts valid settings and strips trailing slashes from apiBase', async () => {
    const raw = JSON.stringify({
      barStyle: 'twin',
      apiBase: 'https://api.example.com///',
      dbPath: '/tmp/custom-db',
      socketPath: '/tmp/custom.sock',
      profileName: 'trading-wallet',
    });
    await withTempXlnHome(raw, async () => {
      const loaded = await loadSettings();
      expect(loaded.barStyle).toBe('twin');
      expect(loaded.apiBase).toBe('https://api.example.com');
      expect(loaded.dbPath).toBe('/tmp/custom-db');
      expect(loaded.socketPath).toBe('/tmp/custom.sock');
      expect(loaded.profileName).toBe('trading-wallet');
    });
  });
});
