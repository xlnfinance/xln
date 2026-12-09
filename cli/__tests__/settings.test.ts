import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSettings } from '../lib/settings';

describe('loadSettings', () => {
  test('falls back to defaults on non-object JSON (null/array) and strips unknown keys', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'xln-settings-'));
    const prevHome = process.env['XLN_HOME'];
    process.env['XLN_HOME'] = dir;
    try {
      await writeFile(join(dir, 'settings.json'), '[]\n', 'utf8');
      const fromArray = await loadSettings();
      expect(fromArray.profileName).toBe('wallet');

      await writeFile(
        join(dir, 'settings.json'),
        JSON.stringify({
          apiBase: 'javascript:alert(1)',
          dbPath: '   ',
          socketPath: 12345,
          profileName: null,
          injectedKey: 'should-not-leak',
        }),
        'utf8',
      );
      const fromMalformed = await loadSettings();
      expect(fromMalformed.apiBase).toMatch(/^https?:\/\//);
      expect(fromMalformed.dbPath).toBe(join(dir, 'db'));
      expect(fromMalformed.socketPath).toBe(join(dir, 'daemon.sock'));
      expect(fromMalformed.profileName).toBe('wallet');
      expect('injectedKey' in fromMalformed).toBe(false);
    } finally {
      if (prevHome === undefined) delete process.env['XLN_HOME'];
      else process.env['XLN_HOME'] = prevHome;
      await rm(dir, { recursive: true, force: true });
    }
  });
});
