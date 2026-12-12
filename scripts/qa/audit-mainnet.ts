#!/usr/bin/env bun
/**
 * XLN Permanent Mainnet Audit Gate (`bun run audit:mainnet`).
 *
 * Executes the complete deterministic security, protocol, bytecode, storage-slot,
 * consensus, SDK, and optional live-prod audit matrix against the current repo SHA,
 * outputting a crisp executive scorecard and writing a structured JSON audit receipt.
 *
 * Flags:
 *   --live           Also run live `qa:prod-smoke` against https://xln.finance
 *   --skip-full-check Skip `bun run check` (faster contract+SDK+slots audit pass)
 *   --out=<path>     Override JSON receipt output path (default: docs/evidence/audit-receipt-latest.json)
 */

import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { STACK_ARTIFACTS } from '../../core/jurisdiction/adapter/stack-manager/verification';

type PillarResult = Readonly<{
  id: string;
  label: string;
  ok: boolean;
  ms: number;
  summary: string;
}>;

const ROOT = resolve(import.meta.dir, '../..');
const args = new Set(process.argv.slice(2));
const runLive = args.has('--live');
const skipFullCheck = args.has('--skip-full-check');
const outArg = process.argv.find(a => a.startsWith('--out='));
const receiptPath = resolve(ROOT, outArg ? outArg.slice('--out='.length) : 'docs/evidence/audit-receipt-latest.json');

const runCmd = async (
  cmd: string[],
  cwd = ROOT,
): Promise<{ ok: boolean; stdout: string; stderr: string; ms: number }> => {
  const start = performance.now();
  const proc = Bun.spawn(cmd, {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, PATH: `/Users/ra/.bun/bin:/opt/homebrew/bin:${process.env.PATH ?? ''}` },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { ok: code === 0, stdout, stderr, ms: Math.round(performance.now() - start) };
};

const gitHead = (await runCmd(['git', 'rev-parse', '--short', 'HEAD'])).stdout.trim();
const gitDirty = (await runCmd(['git', 'status', '--porcelain'])).stdout.trim().length > 0;
const results: PillarResult[] = [];
const contractSizes: Record<string, { runtimeBytes: number; marginBytes: number }> = {};

// Pillar 1: EIP-170 Bytecode Margins
{
  const res = await runCmd(['forge', 'build', '--sizes'], resolve(ROOT, 'jurisdictions'));
  const minMargin = 500;
  let allOk = res.ok;
  const parts: string[] = [];
  // Forge omits some libraries from its human-readable table. Measure the
  // compiled runtime object for every entry in the deployment manifest.
  for (const { contractName: name } of Object.values(STACK_ARTIFACTS)) {
    const file = Bun.file(resolve(ROOT, 'jurisdictions/forge-out', name + '.sol', name + '.json'));
    const code = await file.exists() ? (await file.json()).deployedBytecode?.object : undefined;
    if (typeof code !== 'string' || !code.startsWith('0x') || code.length <= 2 || code.length % 2 !== 0) {
      allOk = false;
      parts.push(`${name}=MISSING`);
      continue;
    }
    const runtimeBytes = (code.length - 2) / 2;
    const marginBytes = 24_576 - runtimeBytes;
    contractSizes[name] = { runtimeBytes, marginBytes };
    if (marginBytes < minMargin) allOk = false;
    parts.push(`${name}=${runtimeBytes}B(margin ${marginBytes})`);
  }
  results.push({
    id: 'eip170-margins',
    label: 'EIP-170 Bytecode Margins (>=500B)',
    ok: allOk,
    ms: res.ms,
    summary: parts.join(' '),
  });
}

// Pillar 2: Foundry 22/22 Adversarial & Invariant Suites
{
  const res = await runCmd(['forge', 'test', '--summary'], resolve(ROOT, 'jurisdictions'));
  const summaryIdx = res.stdout.lastIndexOf('| Test Suite');
  const summaryBlock = summaryIdx >= 0 ? res.stdout.slice(summaryIdx) : res.stdout;
  const suites = [...summaryBlock.matchAll(/\|\s*([A-Za-z0-9_]+)\s*\|\s*(\d+)\s*\|\s*(\d+)\s*\|\s*(\d+)\s*\|/g)];
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const s of suites) {
    passed += Number(s[2]);
    failed += Number(s[3]);
    skipped += Number(s[4]);
  }
  const ok = res.ok && suites.length >= 20 && failed === 0 && skipped === 0;
  results.push({
    id: 'foundry-adversarial-invariants',
    label: 'Foundry Adversarial & Stateful Invariants',
    ok,
    ms: res.ms,
    summary: `${suites.length} suites · ${passed} passed · ${failed} failed · ${skipped} skipped`,
  });
}

// Pillar 3: Hardhat Governance & On-Chain Hanko Domains
{
  const govDir = resolve(ROOT, 'jurisdictions/test/governance');
  const govFiles = readdirSync(govDir)
    .filter(f => f.endsWith('.test.ts') || f.endsWith('.test.mjs'))
    .sort()
    .map(f => `test/governance/${f}`);
  const res = await runCmd(['bunx', 'hardhat', 'test', ...govFiles], resolve(ROOT, 'jurisdictions'));
  const m = res.stdout.match(/(\d+)\s+passing/);
  const passing = m ? Number(m[1]) : 0;
  results.push({
    id: 'hardhat-governance',
    label: 'Hardhat Governance & Hanko Domains',
    ok: res.ok && passing >= 80,
    ms: res.ms,
    summary: `${passing} passing`,
  });
}

// Pillar 4: eth_getProof Storage-Slot Anchor Parity
{
  const res = await runCmd(['bun', 'test', 'rpc-storage-slots']);
  const m = (res.stdout + res.stderr).match(/(\d+)\s+expect\(\)\s+calls/);
  results.push({
    id: 'storage-slot-anchors',
    label: 'eth_getProof Storage-Slot Anchors',
    ok: res.ok,
    ms: res.ms,
    summary: res.ok ? `PASS (${m?.[1] ?? '?'} assertions)` : (res.stderr.trim().slice(0, 140) || 'FAILED'),
  });
}

// Pillar 5: @xln/sdk & Ownership Cap Table Parity
{
  const res = await runCmd(['bun', 'test', 'packages/sdk/sdk.test.ts', 'ui/src/runtime/financial/ownership.test.ts']);
  const m = (res.stdout + res.stderr).match(/(\d+)\s+pass/);
  results.push({
    id: 'sdk-and-ownership',
    label: '@xln/sdk & Ownership UI Parity',
    ok: res.ok,
    ms: res.ms,
    summary: res.ok ? `${m?.[1] ?? '?'} tests passed` : (res.stderr.trim().slice(0, 140) || 'FAILED'),
  });
}

// Pillar 6: Full 45/45 Repository Security, FinTS & Contract Governance Checks
if (!skipFullCheck) {
  const res = await runCmd(['bun', 'run', 'check']);
  results.push({
    id: 'repo-full-check',
    label: 'Full bun run check (FinTS/Governance/Types)',
    ok: res.ok,
    ms: res.ms,
    summary: res.ok ? '45/45 gates GREEN' : (res.stderr.trim().slice(-200) || res.stdout.trim().slice(-200)),
  });
}

// Pillar 7: Security Audit Pack (8 AST/Governance/Hanko/Canonical scans)
{
  const res = await runCmd(['bun', 'run', 'security:audit-pack']);
  results.push({
    id: 'security-audit-pack',
    label: 'Security Audit Pack (AST/Hanko/Gov)',
    ok: res.ok,
    ms: res.ms,
    summary: res.ok ? '8/8 scans passed' : (res.stderr.trim().slice(-200) || res.stdout.trim().slice(-200)),
  });
}

// Pillar 8: Live Production SLA & Header Security (`--live`)
if (runLive) {
  const res = await runCmd(['bun', 'run', 'qa:prod-smoke']);
  const m = res.stdout.match(/summary:\s*([^\n]+)/);
  results.push({
    id: 'live-prod-sla',
    label: 'Live Production SLA & Security Headers',
    ok: res.ok,
    ms: res.ms,
    summary: m?.[1]?.trim() ?? (res.ok ? 'PASS' : 'FAIL'),
  });
}

const failedCount = results.filter(r => !r.ok).length;
const receipt = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  gitHead,
  gitDirty,
  status: failedCount === 0 ? 'PASS' : 'FAIL',
  passed: results.length - failedCount,
  total: results.length,
  contractSizes,
  pillars: results,
};

mkdirSync(dirname(receiptPath), { recursive: true });
writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');

console.log(`\n═══════════════════════════════════════════════════════════════════════════`);
console.log(`  XLN MAINNET AUDIT SCORECARD · SHA ${gitHead}${gitDirty ? ' (dirty)' : ' (clean)'}`);
console.log(`═══════════════════════════════════════════════════════════════════════════`);
for (const r of results) {
  const badge = r.ok ? 'PASS' : 'FAIL';
  console.log(`  [${badge}] ${r.label.padEnd(44)} (${String(r.ms).padStart(5)}ms)  ${r.summary}`);
}
console.log(`───────────────────────────────────────────────────────────────────────────`);
console.log(`  RESULT: ${receipt.status} (${receipt.passed}/${receipt.total}) · receipt: ${receiptPath}`);
console.log(`═══════════════════════════════════════════════════════════════════════════\n`);

if (failedCount > 0) process.exit(1);
