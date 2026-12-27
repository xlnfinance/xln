import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

test('browser runtime bundle builds and initializes without Node-only constructor crashes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xln-browser-bundle-'));
  const outfile = join(dir, 'runtime.js');
  try {
    const build = await Bun.build({
      entrypoints: ['core/node/api/public/browser.ts'],
      target: 'browser',
      minify: true,
      define: {
        'process.env.NODE_ENV': '"production"',
        __dirname: '"/"',
      },
      external: [
        'http',
        'https',
        'zlib',
        'fs',
        'path',
        'stream',
        'buffer',
        'url',
        'net',
        'tls',
        'os',
        'util',
        'node:module',
      ],
    });
    expect(build.success).toBe(true);
    expect(build.outputs.length).toBeGreaterThan(0);
    await Bun.write(outfile, await build.outputs[0]!.text());

    // Execute the exact bundled browser artifact (catches static node:* imports
    // that Bun replaces with empty stubs under target=browser).
    const loaded = (await import(pathToFileURL(outfile).href)) as Record<string, unknown>;
    expect(loaded).toBeDefined();
    expect(typeof loaded).toBe('object');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
