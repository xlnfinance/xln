#!/usr/bin/env bun

import { resolve } from 'node:path';
import {
  DEFAULT_TIMEOUT_MS,
  runGlobalLaunchReadiness,
  type LaunchReadinessOptions,
  type ReadinessReport,
} from './readiness-checks.ts';

const DEFAULT_SITE_URL = 'https://xln.finance';
const DEFAULT_TOPUP_URL = 'https://topup.xln.finance';
const DEFAULT_REPO_ROOT = resolve(import.meta.dir, '../..');

const USAGE = `Usage: bun tools/launch/global-launch-readiness.ts [options]

Options:
  --site-url=<url>        Main XLN site URL (default: ${DEFAULT_SITE_URL})
  --topup-url=<url>       Top-up site URL (default: ${DEFAULT_TOPUP_URL})
  --watchtower-url=<url>  Optional watchtower URL to check /health
  --repo=<dir>            Repository root for local checks (default: ${DEFAULT_REPO_ROOT})
  --timeout-ms=<ms>       Per-request HTTP timeout in ms (default: ${DEFAULT_TIMEOUT_MS})
  --live-only             Run only live HTTP checks
  --local-only            Run only local repository/contract checks
  --json                  Emit structured JSON report
  --help                  Show this help text
`;

type ParsedArgs = {
  help: boolean;
  json: boolean;
  options: LaunchReadinessOptions;
};

const parseHttpUrl = (raw: string, flag: string): string => {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`INVALID_URL_FOR_${flag}:${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`UNSUPPORTED_PROTOCOL_FOR_${flag}:${parsed.protocol}`);
  }
  return raw;
};

const parseArgs = (argv: readonly string[]): ParsedArgs => {
  let siteUrl = DEFAULT_SITE_URL;
  let topupUrl = DEFAULT_TOPUP_URL;
  let watchtowerUrl: string | undefined;
  let repoRoot = DEFAULT_REPO_ROOT;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  let liveOnly = false;
  let localOnly = false;
  let json = false;
  let help = false;

  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--live-only') {
      liveOnly = true;
    } else if (arg === '--local-only') {
      localOnly = true;
    } else if (arg.startsWith('--site-url=')) {
      siteUrl = parseHttpUrl(arg.slice('--site-url='.length), 'SITE_URL');
    } else if (arg.startsWith('--topup-url=')) {
      topupUrl = parseHttpUrl(arg.slice('--topup-url='.length), 'TOPUP_URL');
    } else if (arg.startsWith('--watchtower-url=')) {
      watchtowerUrl = parseHttpUrl(arg.slice('--watchtower-url='.length), 'WATCHTOWER_URL');
    } else if (arg.startsWith('--repo=')) {
      const value = arg.slice('--repo='.length).trim();
      if (!value) throw new Error('EMPTY_REPO_FLAG');
      repoRoot = resolve(value);
    } else if (arg.startsWith('--timeout-ms=')) {
      const raw = arg.slice('--timeout-ms='.length);
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 50 || parsed > 120_000) {
        throw new Error(`INVALID_TIMEOUT_MS:${raw}`);
      }
      timeoutMs = parsed;
    } else {
      throw new Error(`UNKNOWN_FLAG:${arg}`);
    }
  }

  if (liveOnly && localOnly) {
    throw new Error('CONFLICTING_FLAGS:live-only and local-only cannot both be set');
  }

  const options: LaunchReadinessOptions = {};
  if (!liveOnly) options.local = { repoRoot };
  if (!localOnly) {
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
  const lines = report.checks.map(check => {
    const tag = check.status.toUpperCase().padEnd(4);
    return `[${tag}] ${check.scope.padEnd(5)} ${check.id}: ${check.summary}`;
  });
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

void main();
