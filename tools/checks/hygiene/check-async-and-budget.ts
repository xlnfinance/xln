import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  collectSourceFiles,
  countDirectoryLines,
  stripCommentsPreserveLines,
  type CheckOutcome,
} from './scan-files';

const FETCH_GUARD_DIRS = [
  'core/node/watchtower',
  'core/node/storage/recovery',
  'custody',
  'ui/src/runtime',
  'frontend/src/lib/stores/vault',
];

const MODULE_BUDGETS: ReadonlyArray<Readonly<{ dir: string; exts: readonly string[]; maxLines: number }>> = [
  { dir: 'core/node/storage', exts: ['.ts'], maxLines: 24066 },
  { dir: 'core/node/watchtower', exts: ['.ts'], maxLines: 7516 },
  { dir: 'rscore/crates/runtime/src/storage', exts: ['.rs'], maxLines: 4327 },
  { dir: 'frontend/src/lib/stores/vault', exts: ['.ts'], maxLines: 4204 },
];

const DEFAULT_MAX_UNGUARDED_FETCHES = 0;

const findUnguardedFetches = (repoRoot: string, files: readonly string[]): string[] => {
  const hits: string[] = [];
  for (const rel of files) {
    const cleaned = stripCommentsPreserveLines(readFileSync(join(repoRoot, rel), 'utf8'));
    for (const match of cleaned.matchAll(/\bfetch\s*\(/g)) {
      const idx = match.index ?? 0;
      const before = cleaned.slice(Math.max(0, idx - 180), idx);
      // Skip type annotations / parameter names / property accesses like obj.fetch( or server handlers
      if (/(?:\.\s*$|\basync\s+$|\bfunction\s+$)/.test(before)) continue;
      const window = cleaned.slice(Math.max(0, idx - 120), Math.min(cleaned.length, idx + 420));
      if (/\b(?:signal|AbortSignal|withTowerDeadline|withTimeout|timeoutMs|abortController)\b/.test(window)) {
        continue;
      }
      const line = cleaned.slice(0, idx).split('\n').length;
      hits.push(`${rel}:${line}`);
    }
  }
  return hits;
};

export const runAsyncAndBudgetCheck = (
  repoRoot: string,
  options?: Readonly<{
    report?: boolean;
    maxUnguardedFetches?: number;
    budgets?: readonly Readonly<{ dir: string; exts: readonly string[]; maxLines: number }>[];
  }>,
): CheckOutcome => {
  const files = collectSourceFiles(repoRoot, FETCH_GUARD_DIRS, ['.ts', '.tsx']);
  const unguarded = findUnguardedFetches(repoRoot, files);
  const fetchCap = options?.maxUnguardedFetches ?? DEFAULT_MAX_UNGUARDED_FETCHES;
  const failures: string[] = [];
  const details: string[] = [];

  if (unguarded.length > fetchCap) {
    failures.push(`UNGUARDED_FETCH_INCREASED:${unguarded.length}>${fetchCap}`);
  }
  if (options?.report || unguarded.length > fetchCap) {
    for (const hit of unguarded.slice(0, 20)) details.push(`  unguarded-fetch ${hit}`);
  }

  const budgetParts: string[] = [];
  for (const budget of options?.budgets ?? MODULE_BUDGETS) {
    const lines = countDirectoryLines(repoRoot, budget.dir, budget.exts);
    budgetParts.push(`${budget.dir}=${lines}/${budget.maxLines}`);
    if (lines > budget.maxLines) {
      failures.push(`MODULE_BUDGET_EXCEEDED:${budget.dir}:${lines}>${budget.maxLines}`);
    }
  }

  return {
    name: 'async-and-budget',
    ok: failures.length === 0,
    summary: `unguardedFetch=${unguarded.length}/${fetchCap} ${budgetParts.join(' ')}`,
    details: [...failures, ...details],
  };
};
