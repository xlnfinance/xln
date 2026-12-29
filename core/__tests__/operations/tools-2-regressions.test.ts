import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { findViolations } from '../../scripts/checks/policy/check-no-manual-delta-math';
import { createIncrementalRuntimeFatalLogScanner } from '../../scripts/e2e/harness/e2e-fatal-log-monitor';
import { runGateStep } from '../../scripts/release/gate-child-process';

const repoRoot = join(import.meta.dir, '../../..');

describe('tools-2 P3 cluster regressions', () => {
  test('daemon-control rejects malformed numeric CLI flags before sending requests (tools-2-08)', () => {
    for (const badArgs of [
      ['enable-routing', '--routing-fee-ppm', '0.1%'],
      ['enable-routing', '--routing-fee-ppm', '1,000'],
      ['setup-custody', '--credit-token-ids', '1,x'],
    ]) {
      const res = spawnSync(
        'bun',
        [
          'core/scripts/operations/production/daemon-control.ts',
          ...badArgs,
          '--base-url', 'http://127.0.0.1:1',
          '--name', 'h1',
          '--seed', 'test-seed',
          '--signer-label', '1',
          '--usd-quote-authority-entity-id', `0x${'1'.repeat(64)}`,
        ],
        { cwd: repoRoot, encoding: 'utf8' },
      );
      expect(res.status).not.toBe(0);
      expect(res.stderr).toMatch(/Invalid (numeric CLI option|positive integer CLI value)/);
    }
  });

  test('prod-health-smoke splits inline CLI flags at the first equals sign (tools-2-07)', () => {
    const src = readFileSync(join(repoRoot, 'core/scripts/operations/production/prod-health-smoke.ts'), 'utf8');
    expect(src).toContain("const eqIdx = current.indexOf('=');");
    expect(src).toContain('current.slice(eqIdx + 1)');
    expect(src).not.toContain("current.split('=', 2)");
  });

  test('check-no-manual-delta-math catches prefixed operands and honors DELTA_MATH_ALLOWED (tools-2-11)', () => {
    expect(findViolations('a.ts', 'const x = delta.ondelta + delta.offdelta;')).toHaveLength(1);
    expect(findViolations('a.ts', 'const x = delta.offdelta + delta.ondelta;')).toHaveLength(1);
    expect(findViolations('a.ts', 'const x = ondelta + offdelta;')).toHaveLength(1);
    expect(findViolations('a.ts', 'const x = delta.ondelta + delta.offdelta; // DELTA_MATH_ALLOWED')).toHaveLength(0);
  });

  test('incremental fatal log scanner catches a single fatal line appended after a clean scan (tools-2-01)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'xln-tools2-scan-'));
    const log = join(dir, 'node.log');
    try {
      writeFileSync(log, 'boot line 1\nboot line 2\n');
      const scanner = createIncrementalRuntimeFatalLogScanner(log);
      expect(scanner.scan()).toBeNull();
      appendFileSync(log, '[ERROR] RUNTIME_LOOP_HALTED reason=test\n');
      const hit = scanner.scan();
      expect(hit).not.toBeNull();
      expect(hit?.lineNumber).toBe(3);
      expect(hit?.line).toContain('RUNTIME_LOOP_HALTED');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('e2e-fail-fast-monitor catch handler respects --no-kill (tools-2-06)', () => {
    const src = readFileSync(join(repoRoot, 'core/scripts/e2e/harness/e2e-fail-fast-monitor.ts'), 'utf8');
    expect(src).toContain("if (!hasFlag('no-kill')) await stopRunner();");
  });

  test('replay-hub-recording stops idle watch after report (tools-2-12)', () => {
    const src = readFileSync(join(repoRoot, 'core/scripts/operations/hlt/replay/replay-hub-recording.ts'), 'utf8');
    expect(src).toContain('replayIdleWatch.stop();');
  });

  test('read-frame-receipts reads persisted runtime activity journals instead of empty frame logs (tools-2-09)', () => {
    const src = readFileSync(join(repoRoot, 'core/scripts/operations/diagnostics/read-frame-receipts.ts'), 'utf8');
    expect(src).toContain('readPersistedRuntimeActivityJournals');
    expect(src).not.toContain('readPersistedFrameJournals');
  });

  test('a failed gate spawn leaves neither signal handler installed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'xln-gate-empty-path-'));
    const handlers = () => [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')];
    const before = handlers();
    try {
      // The gate cannot find its shell in this empty directory.
      const step = { name: 'no-shell', command: 'exit 0', timeoutMs: 5_000 };
      await expect(runGateStep(step, 'SPAWN', { ...process.env, PATH: dir })).rejects.toThrow();
      expect(handlers()).toEqual(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('runGateStep stops nested child process group on outer timeout (tools-2-03)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'xln-tools2-nested-'));
    const pidFile = join(dir, 'grandchild.pid');
    const innerScript = join(dir, 'inner.ts');
    writeFileSync(innerScript, `
      import { writeFileSync } from 'node:fs';
      import { runGateStep } from '${join(repoRoot, 'core/scripts/release/gate-child-process.ts')}';
      await runGateStep({
        name: 'inner-sleep',
        command: \`bun -e "import { writeFileSync } from 'node:fs'; writeFileSync('${pidFile}', String(process.pid)); setInterval(() => {}, 1000);"\`,
        timeoutMs: 15000,
      }, 'INNER', process.env);
    `);
    try {
      const result = await runGateStep(
        { name: 'outer', command: `bun ${innerScript}`, timeoutMs: 2500 },
        'OUTER',
        process.env,
      );
      expect(result.status).toBe('fail');
      expect(result.code).toBe(124);
      const pid = Number(readFileSync(pidFile, 'utf8').trim());
      expect(Number.isInteger(pid) && pid > 0).toBe(true);
      await new Promise(r => setTimeout(r, 250));
      let alive = true;
      try { process.kill(pid, 0); } catch { alive = false; }
      expect(alive).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});
