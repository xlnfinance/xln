import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  collectSourceFiles,
  stripCommentsPreserveLines,
  stripRustCfgTestBlocks,
  type CheckOutcome,
} from './scan-files';

const CONSENSUS_CRATES = [
  'rscore/crates/protocol/src',
  'rscore/crates/hanko/src',
  'rscore/crates/engine/src',
  'rscore/crates/entity-kernel/src',
];

const ALL_RUST_SRCS = ['rscore/crates'];

// Downward ratchets — calibrated to baseline; only lower.
const DEFAULT_LIMITS = {
  narrowingCasts: 60,
  unwraps: 495,
  longFunctions: 112,
} as const;

const countLongFunctions = (code: string, threshold: number): number => {
  const lines = code.split('\n');
  let count = 0;
  let inFn = false;
  let fnStart = 0;
  let depth = 0;
  let sawOpen = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (!inFn) {
      if (/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+\w+/.test(line)) {
        inFn = true;
        fnStart = i;
        depth = 0;
        sawOpen = false;
      } else {
        continue;
      }
    }
    for (const ch of line) {
      if (ch === '{') {
        depth += 1;
        sawOpen = true;
      } else if (ch === '}') {
        depth -= 1;
      }
    }
    if (!sawOpen && line.trim().endsWith(';')) {
      inFn = false;
      continue;
    }
    if (sawOpen && depth <= 0) {
      if (i - fnStart + 1 > threshold) count += 1;
      inFn = false;
    }
  }
  return count;
};

export const runRustStaticCheck = (
  repoRoot: string,
  options?: Readonly<{ maxNarrowingCasts?: number; maxUnwraps?: number; maxLongFunctions?: number }>,
): CheckOutcome => {
  const consensusFiles = new Set(collectSourceFiles(repoRoot, CONSENSUS_CRATES, ['.rs']));
  const allFiles = collectSourceFiles(repoRoot, ALL_RUST_SRCS, ['.rs']).filter(
    rel => rel.includes('/src/') && !rel.includes('/bin/'),
  );

  let narrowingCasts = 0;
  let unwraps = 0;
  let longFunctions = 0;

  for (const rel of allFiles) {
    const code = stripCommentsPreserveLines(stripRustCfgTestBlocks(readFileSync(join(repoRoot, rel), 'utf8')));
    if (consensusFiles.has(rel)) {
      const casts = code.match(/\bas\s+(?:usize|u16|u32|i32|i64)\b/g);
      narrowingCasts += casts ? casts.length : 0;
    }
    const rawUnwraps = code.match(/\.unwrap\s*\(\s*\)/g);
    unwraps += rawUnwraps ? rawUnwraps.length : 0;
    longFunctions += countLongFunctions(code, 140);
  }

  const maxCasts = options?.maxNarrowingCasts ?? DEFAULT_LIMITS.narrowingCasts;
  const maxUnwraps = options?.maxUnwraps ?? DEFAULT_LIMITS.unwraps;
  const maxLongFns = options?.maxLongFunctions ?? DEFAULT_LIMITS.longFunctions;
  const failures: string[] = [];
  if (narrowingCasts > maxCasts) failures.push(`RUST_NARROWING_CASTS_INCREASED:${narrowingCasts}>${maxCasts}`);
  if (unwraps > maxUnwraps) failures.push(`RUST_UNWRAP_INCREASED:${unwraps}>${maxUnwraps}`);
  if (longFunctions > maxLongFns) failures.push(`RUST_LONG_FUNCTIONS_INCREASED:${longFunctions}>${maxLongFns}`);

  return {
    name: 'rust-static',
    ok: failures.length === 0,
    summary: `casts=${narrowingCasts}/${maxCasts} unwraps=${unwraps}/${maxUnwraps} longFns=${longFunctions}/${maxLongFns}`,
    details: failures,
  };
};
