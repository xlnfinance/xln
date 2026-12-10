import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { preview } from 'vite';
import { hostedWalletPreview } from './hosted-wallet-preview.ts';

test('archive preview serves each deep link and asset from its installed wallet', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xln-wallet-preview-'));
  try {
    for (const [subdir, wallet] of [['', 'React'], ['ui2', 'Ledger']] as const) {
      mkdirSync(join(dir, subdir, 'assets'), { recursive: true });
      writeFileSync(join(dir, subdir, 'index.html'), wallet);
      writeFileSync(join(dir, subdir, 'assets/entry.js'), wallet + ' script');
    }
    const server = await preview({
      configFile: false, root: dir, logLevel: 'silent', build: { outDir: dir },
      preview: { host: '127.0.0.1', port: 0 }, plugins: [hostedWalletPreview(dir)],
    });
    try {
      const address = server.httpServer.address();
      if (!address || typeof address === 'string') throw new Error('WALLET_PREVIEW_PORT_MISSING');
      const origin = `http://127.0.0.1:${address.port}`;
      for (const [path, body] of [
        ['/', 'React'], ['/ui/assets', 'React'], ['/ui2/settings#networks', 'Ledger'],
        ['/ui/assets/entry.js', 'React script'], ['/ui2/assets/entry.js', 'Ledger script'],
      ] as const) {
        const response = await fetch(origin + path);
        expect(response.status).toBe(200);
        expect(await response.text()).toBe(body);
      }
      expect((await fetch(origin + '/ui2/assets/missing.js')).status).toBe(404);
      const redirect = await fetch(origin + '/ui2?tab=all', { redirect: 'manual' });
      expect(redirect.status).toBe(308);
      expect(redirect.headers.get('location')).toBe(origin + '/ui2/?tab=all');
    } finally {
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
