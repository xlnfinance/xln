import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { safeStringify } from '../../../protocol/serialization';

const repoRoot = resolve(import.meta.dir, '..', '..', '..', '..');

test('browser runtime bundle builds and initializes without Node-only constructor crashes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xln-browser-bundle-'));
  const outfile = join(dir, 'runtime.js');
  try {
    // Build via the real production script in a fresh subprocess so Bun's
    // in-process Node module cache cannot pull classic-level into the bundle.
    const build = Bun.spawn({
      cmd: ['bash', 'scripts/build-runtime.sh'],
      cwd: repoRoot,
      env: { ...process.env, XLN_RUNTIME_BUNDLE_OUT: outfile },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [buildCode, buildOut, buildErr] = await Promise.all([
      build.exited,
      new Response(build.stdout).text(),
      new Response(build.stderr).text(),
    ]);
    expect(buildCode, `${buildOut}\n${buildErr}`).toBe(0);
    const code = await Bun.file(outfile).text();
    expect(code).not.toMatch(/(?:from\s*|import\s*\()\s*["']node:async_hooks["']/u);

    // Execute the exact bundled browser artifact with `process` removed and a
    // clean env so native Node-only loaders stay inactive, catching static
    // node:* imports that Bun replaces with empty stubs under target=browser.
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        '-e',
        `delete globalThis.process; await import(${safeStringify(pathToFileURL(outfile).href)});`,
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
