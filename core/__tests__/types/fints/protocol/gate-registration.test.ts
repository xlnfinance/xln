import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const repoRoot = resolve(import.meta.dir, '../../../../..');
const packageJson = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
  scripts: Record<string, string>;
};
const harnessRel = 'core/scripts/checks/fints/check-fints-negative-types.ts';
const parallelGateNames = (scriptName: string): string[] =>
  (packageJson.scripts[scriptName] ?? '').trim().split(/\s+/).slice(2);
const srcGateNames = (): string[] => parallelGateNames('check:src');

describe('full check orchestration', () => {
  test('runs short gates before parallel TypeScript, frontend, and React wallet gates', () => {
    expect(packageJson.scripts['check']).toBe('bun run check:short && bun run check:long');
    expect(parallelGateNames('check:long')).toEqual(['check:src', 'check:frontend', 'check:ui-types', 'check:ui-tests']);
    expect(packageJson.scripts['check:ui-types']).toBe('cd ui && bun run check');
    const uiPackage = JSON.parse(readFileSync(join(repoRoot, 'ui/package.json'), 'utf8'));
    expect(uiPackage.scripts.check).toBe('tsc --noEmit -p tsconfig.json --checkers 4');
    // One process per suite would share replaced browser globals between files.
    expect(uiPackage.scripts['test:unit']).toBe('bun test --isolate ./src');
    expect(srcGateNames()[0]).toBe('soundcheck:fast');
    expect(srcGateNames().filter(name => name.startsWith('rscore:'))).toEqual([]);
    expect(packageJson.scripts['check:src:parallel']).toBeUndefined();
  });

  test('parallel runner preserves child failure output and stops siblings', () => {
    const runner = readFileSync(join(repoRoot, 'tools/run-parallel-checks.ts'), 'utf8');
    expect(runner).toContain("stdout: 'inherit'");
    expect(runner).toContain("stderr: 'inherit'");
    expect(runner).toContain('if (exitCode !== 0) stopChildren()');
    expect(runner).toContain("child.kill('SIGTERM')");
    expect(runner).toContain('if (failed) process.exit(failed.exitCode || 1)');
  });
});

describe('FinTS negative-type gate registration', () => {
  test('package script points at the existing harness exactly once through soundcheck', () => {
    expect(packageJson.scripts['check:fints-negative-types']).toBe(`bun ${harnessRel}`);
    expect(existsSync(join(repoRoot, harnessRel))).toBe(true);
    expect(srcGateNames().filter(name => name === 'soundcheck:fast')).toEqual(['soundcheck:fast']);
    expect(srcGateNames()).not.toContain('check:fints-negative-types');

    const soundcheck = readFileSync(join(repoRoot, 'tools/soundcheck.ts'), 'utf8');
    expect(soundcheck.match(/name: 'fints-negative-types'/g)).toEqual(["name: 'fints-negative-types'"]);
    expect(soundcheck.match(/check:fints-negative-types/g)).toEqual(['check:fints-negative-types']);
    expect(soundcheck).not.toContain('bun run check:src');
    expect(packageJson.scripts['check:src']).toStartWith('bun tools/run-parallel-checks.ts ');
  });
});
