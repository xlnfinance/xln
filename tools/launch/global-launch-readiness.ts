#!/usr/bin/env bun

import { resolve } from 'node:path';
import {
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
  normalizeBaseHttpUrl,
  runGlobalLaunchReadiness,
  type LaunchReadinessOptions,
  type ReadinessReport,
} from './readiness-checks.ts';

const DEFAULT_SITE_URL = 'https://xln.finance';
const DEFAULT_TOPUP_URL = 'https://topup.xln.finance';
const DEFAULT_REPO_ROOT = resolve(import.meta.dir, '../..');

const USAGE = `Usage: bun tools/launch/global-launch-readiness.ts [options]

By default, inspect local files only. Prepare Solidity artifacts with bun run env:build.
HTTP requests require --live or --live-only. Add --watchtower-url to include a tower.
Exit 0 means the selected diagnostics passed under the warning policy. Exit 1 means
a diagnostic failed. Exit 2 means invalid arguments. Candidate identity, publication
and release approval are outside this diagnostic.

Options:
  --site-url=<url>        Main XLN site URL (default: ${DEFAULT_SITE_URL})
  --topup-url=<url>       Top-up site URL (default: ${DEFAULT_TOPUP_URL})
  --watchtower-url=<url>  Tower base URL, full healthz URL or /api/watchtower-proxy
  --repo=<dir>            Repository root for local checks (default: ${DEFAULT_REPO_ROOT})
  --timeout-ms=<ms>       Per-request HTTP timeout in ms [${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS}] (default: ${DEFAULT_TIMEOUT_MS})
  --live                  Run local checks and live HTTP checks
  --live-only             Run only live HTTP checks
  --local-only            Run only local repository/contract checks (default)
  --fail-on-warn          Exit 1 if any check reports warn
  --json                  Emit structured JSON report
  --help                  Show this help text
`;

export type ParsedArgs = {
  help: boolean;
  json: boolean;
  options: LaunchReadinessOptions;
};

export const parseArgs = (argv: readonly string[]): ParsedArgs => {
  let siteUrl = DEFAULT_SITE_URL;
  let topupUrl = DEFAULT_TOPUP_URL;
  let watchtowerUrl: string | undefined;
  let repoRoot = DEFAULT_REPO_ROOT;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  let scope: '--live' | '--live-only' | '--local-only' | undefined;
  let failOnWarn = false;
  let json = false;
  let help = false;

  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--live' || arg === '--live-only' || arg === '--local-only') {
      if (scope && scope !== arg) throw new Error(`CONFLICTING_FLAGS:${scope} and ${arg}`);
      scope = arg;
    } else if (arg === '--fail-on-warn') {
      failOnWarn = true;
    } else if (arg.startsWith('--site-url=')) {
      siteUrl = normalizeBaseHttpUrl(arg.slice('--site-url='.length), 'SITE_URL');
    } else if (arg.startsWith('--topup-url=')) {
      topupUrl = normalizeBaseHttpUrl(arg.slice('--topup-url='.length), 'TOPUP_URL');
    } else if (arg.startsWith('--watchtower-url=')) {
      watchtowerUrl = normalizeBaseHttpUrl(arg.slice('--watchtower-url='.length), 'WATCHTOWER_URL');
    } else if (arg.startsWith('--repo=')) {
      const value = arg.slice('--repo='.length).trim();
      if (!value) throw new Error('EMPTY_REPO_FLAG');
      repoRoot = resolve(value);
    } else if (arg.startsWith('--timeout-ms=')) {
      const raw = arg.slice('--timeout-ms='.length);
      if (!/^\d+$/.test(raw)) throw new Error(`INVALID_TIMEOUT_MS:${raw}`);
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < MIN_TIMEOUT_MS || parsed > MAX_TIMEOUT_MS) {
        throw new Error(`INVALID_TIMEOUT_MS:${raw}`);
      }
      timeoutMs = parsed;
    } else {
      throw new Error(`UNKNOWN_FLAG:${arg}`);
    }
  }

  const options: LaunchReadinessOptions = { failOnWarn };
  if (scope !== '--live-only') options.local = { repoRoot };
  if (scope === '--live' || scope === '--live-only') {
    options.live = {
      siteUrl,
      topupUrl,
      timeoutMs,
      ...(watchtowerUrl ? { watchtowerUrl } : {}),
    };
  }
  return { help, json, options };
};

const formatHumanReport = (report: ReadinessReport): string => {
  const { local, live, watchtower } = report.scope;
  const lines = [
    `DIAGNOSTIC local=${local} live=${live} watchtower=${watchtower} releaseDecision=${report.releaseDecision} failOnWarn=${report.failOnWarn}`,
    'Candidate identity, publication and release approval are outside this diagnostic.',
  ];
  for (const check of report.checks) {
    const tag = check.status.toUpperCase().padEnd(4);
    lines.push(`[${tag}] ${check.scope.padEnd(5)} ${check.id}: ${check.summary}`);
  }
  lines.push(
    `SUMMARY: ok=${report.ok} pass=${report.passCount} warn=${report.warnCount} fail=${report.failCount} (${report.checkedAt})`,
  );
  return `${lines.join('\n')}\n`;
};

async function main(): Promise<void> {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    process.exit(2);
  }
  if (parsed.help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  const report = await runGlobalLaunchReadiness(parsed.options);
  process.stdout.write(parsed.json ? `${JSON.stringify(report, null, 2)}\n` : formatHumanReport(report));
  process.exit(report.ok ? 0 : 1);
}

if (import.meta.main) {
  main().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
