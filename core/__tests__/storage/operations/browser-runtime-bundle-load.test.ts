import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const repoRoot = resolve(import.meta.dir, '..', '..', '..', '..');

test('browser runtime bundle builds and initializes without Node-only constructor crashes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xln-browser-bundle-'));
  const outfile = join(dir, 'runtime.js');
  try {
    const build = await Bun.build({
      entrypoints: [join(repoRoot, 'core/node/api/public/browser.ts')],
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
    const firstOutput = build.outputs[0];
    if (!firstOutput) throw new Error('BROWSER_BUNDLE_OUTPUT_MISSING');
    const code = await firstOutput.text();
    expect(code).not.toMatch(/(?:from\s*|import\s*\()\s*["']node:async_hooks["']/u);
    await Bun.write(outfile, code);

    // Execute the exact bundled browser artifact with `process` removed and a
    // clean env so native Node-only loaders stay inactive, catching static
    // node:* imports that Bun replaces with empty stubs under target=browser.
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        '-e',
        `delete globalThis.process; await import(${JSON.stringify(pathToFileURL(outfile).href)});`,
      ],
      cwd: dir,
      env: { PATH: process.env['PATH'] ?? '' },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
