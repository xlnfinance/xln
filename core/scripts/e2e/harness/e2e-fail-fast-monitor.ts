#!/usr/bin/env bun

import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { scheduler } from 'node:timers/promises';
import {
  E2E_FATAL_LOG_TAIL_LINES,
  createIncrementalRuntimeFatalLogScanner,
  type IncrementalRuntimeFatalLogScanner,
  tailLog,
} from './e2e-fatal-log-monitor';
import { isE2ERunnerProcessAlive, readE2ERunnerLock } from './e2e-runner-lock';

const repoRoot = process.cwd();
const e2eRoot = resolve(repoRoot, '.logs', 'e2e-parallel');
const runnerLockPath = join(e2eRoot, '.runner-lock.json');

const argValue = (name: string): string | null => {
  const prefix = `--${name}=`;
  return (
    process.argv
      .slice(2)
      .find(arg => arg.startsWith(prefix))
      ?.slice(prefix.length) ?? null
  );
};

const hasFlag = (name: string): boolean => process.argv.slice(2).includes(`--${name}`);

const positiveInt = (raw: string | null, defaultValue: number): number => {
  const parsed = Number(raw ?? '');
  return Number.isInteger(parsed) && parsed > 0 ? parsed : defaultValue;
};

const readRunnerLock = () => readE2ERunnerLock(runnerLockPath);

const latestLogsDir = (): string | null => {
  if (!existsSync(e2eRoot)) return null;
  const candidates = readdirSync(e2eRoot)
    .map(name => join(e2eRoot, name))
    .map(path => ({ path, stat: statSync(path) }))
    .filter(entry => entry.stat.isDirectory())
    .sort((left, right) => right.stat.mtimeMs - left.stat.mtimeMs);
  return candidates[0]?.path ?? null;
};

const resolveLogsDir = (): string | null => {
  const explicit = argValue('dir');
  if (explicit) return resolve(explicit);
  const lock = readRunnerLock();
  if (lock?.logsDir) return resolve(lock.logsDir);
  if (hasFlag('latest')) return latestLogsDir();
  return null;
};

const shardLogPaths = (logsDir: string): string[] => {
  if (!existsSync(logsDir)) return [];
  return readdirSync(logsDir)
    .filter(name => /^e2e-shard-\d+\.log$/.test(name))
    .sort()
    .map(name => join(logsDir, name));
};

const stopRunner = async (): Promise<void> => {
  const lock = readRunnerLock();
  if (!lock || !isE2ERunnerProcessAlive(lock.pid)) return;
  console.error(`[e2e-monitor] stopping runner pid=${lock.pid} lock=${runnerLockPath}`);
  try {
    process.kill(lock.pid, 'SIGTERM');
  } catch (error) {
    console.error(`[e2e-monitor] SIGTERM failed pid=${lock.pid}`, error);
  }
  await scheduler.wait(3_000);
  if (!isE2ERunnerProcessAlive(lock.pid)) return;
  try {
    process.kill(lock.pid, 'SIGKILL');
  } catch (error) {
    console.error(`[e2e-monitor] SIGKILL failed pid=${lock.pid}`, error);
  }
};

export const scanE2EFatalLogs = (
  logsDir: string,
  scanners: Map<string, IncrementalRuntimeFatalLogScanner>,
): boolean => {
  for (const path of shardLogPaths(logsDir)) {
    const scanner = scanners.get(path) ?? createIncrementalRuntimeFatalLogScanner(path);
    scanners.set(path, scanner);
    const hit = scanner.scan();
    if (hit) {
      console.error(
        `E2E_FATAL_RUNTIME_LOG marker=${hit.pattern} file=${path} line=${hit.lineNumber}\n` +
          `${hit.lineNumber}: ${hit.line}\n` +
          `--- last ${E2E_FATAL_LOG_TAIL_LINES} lines (${path}) ---\n${tailLog(path, E2E_FATAL_LOG_TAIL_LINES)}`,
      );
      return true;
    }
  }
  return false;
};

const main = async (): Promise<void> => {
  const intervalMs = positiveInt(argValue('interval-ms'), 500);
  const timeoutMs = positiveInt(argValue('timeout-ms'), 0);
  const killRunner = !hasFlag('no-kill');
  const once = hasFlag('once');
  const startedAt = Date.now();
  const scanners = new Map<string, IncrementalRuntimeFatalLogScanner>();

  while (timeoutMs === 0 || Date.now() - startedAt < timeoutMs) {
    const logsDir = resolveLogsDir();
    if (logsDir && scanE2EFatalLogs(logsDir, scanners)) {
      if (killRunner) await stopRunner();
      process.exit(1);
    }
    if (once) break;
    await scheduler.wait(intervalMs);
  }

  const dir = resolveLogsDir();
  console.log(`[e2e-monitor] clean dir=${dir || '(none)'} latest=${dir ? basename(dir) : '(none)'}`);
};

if (import.meta.main)
  main().catch(async error => {
    console.error('[e2e-monitor] failed:', error instanceof Error ? error.stack || error.message : String(error));
    if (!hasFlag('no-kill')) await stopRunner();
    process.exit(1);
  });
