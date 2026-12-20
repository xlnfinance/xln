import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  collectSourceFiles,
  stripCommentsPreserveLines,
  stripRustCfgTestBlocks,
  type CheckOutcome,
} from './scan-files';

const SHINGLE_TOKENS = 24;
const SKIP_LINE_RE = /^\s*(?:import\s|export\s+type\s|export\s+\{|use\s|pub\s+use\s|mod\s|\}$)/;

// Calibrated downward ratchet; lower whenever duplicates are removed.
const MAX_CROSS_FILE_CLONE_GROUPS = 2078;

const tokenizeNormalized = (source: string, isRust: boolean): string[] => {
  const cleaned = isRust
    ? stripCommentsPreserveLines(stripRustCfgTestBlocks(source))
    : stripCommentsPreserveLines(source);
  const body = cleaned
    .split('\n')
    .filter(line => !SKIP_LINE_RE.test(line))
    .join('\n');
  const tokens: string[] = [];
  for (const match of body.matchAll(/[A-Za-z_][A-Za-z0-9_]*|0x[0-9a-fA-F]+|\d+|'[^'\n]*'|"[^"\n]*"|===|!==|<=|>=|=>|::|&&|\|\||[{}();,.:]/g)) {
    const raw = match[0];
    if (raw.startsWith("'") || raw.startsWith('"')) tokens.push('$S');
    else if (/^\d|^0x/.test(raw)) tokens.push('$N');
    else tokens.push(raw);
  }
  return tokens;
};

type Hotspot = Readonly<{ files: readonly string[]; sample: string }>;

const scanLanguageClones = (
  repoRoot: string,
  files: readonly string[],
  isRust: boolean,
): Map<string, { files: Set<string>; sample: string }> => {
  const shingles = new Map<string, { files: Set<string>; sample: string }>();
  for (const rel of files) {
    const content = readFileSync(join(repoRoot, rel), 'utf8');
    const tokens = tokenizeNormalized(content, isRust);
    if (tokens.length < SHINGLE_TOKENS) continue;
    // Step by 6 tokens for speed while catching every >= 30-token duplicate block.
    for (let i = 0; i + SHINGLE_TOKENS <= tokens.length; i += 6) {
      const slice = tokens.slice(i, i + SHINGLE_TOKENS);
      const text = slice.join(' ');
      const digest = createHash('sha1').update(text).digest('hex').slice(0, 16);
      const existing = shingles.get(digest);
      if (existing) {
        existing.files.add(rel);
      } else {
        shingles.set(digest, { files: new Set([rel]), sample: text.slice(0, 80) });
      }
    }
  }
  return shingles;
};

const summarizeHotspots = (groups: readonly Hotspot[]): string[] => {
  const pairCounts = new Map<string, number>();
  for (const group of groups) {
    const sorted = [...group.files].sort();
    const key = sorted.slice(0, 3).join(' <-> ');
    pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
  }
  return [...pairCounts.entries()]
    .sort((left, right) => right[1] - left[1])
    .slice(0, 12)
    .map(([pair, count]) => `  ${count}x ${pair}`);
};

export const runDuplicationCheck = (
  repoRoot: string,
  options?: Readonly<{ report?: boolean; maxCloneGroups?: number }>,
): CheckOutcome => {
  const tsFiles = collectSourceFiles(repoRoot, ['core', 'ui/src', 'frontend/src', 'custody'], ['.ts', '.tsx']);
  const rsFiles = collectSourceFiles(repoRoot, ['rscore/crates'], ['.rs']);
  const tsClones = scanLanguageClones(repoRoot, tsFiles, false);
  const rsClones = scanLanguageClones(repoRoot, rsFiles, true);

  const duplicateGroups: Hotspot[] = [];
  for (const entry of tsClones.values()) {
    if (entry.files.size >= 2) duplicateGroups.push({ files: [...entry.files], sample: entry.sample });
  }
  for (const entry of rsClones.values()) {
    if (entry.files.size >= 2) duplicateGroups.push({ files: [...entry.files], sample: entry.sample });
  }
  const cap = options?.maxCloneGroups ?? MAX_CROSS_FILE_CLONE_GROUPS;
  const count = duplicateGroups.length;
  const ok = count <= cap;
  const details = options?.report || !ok ? summarizeHotspots(duplicateGroups) : [];
  return {
    name: 'duplication',
    ok,
    summary: `groups=${count}/${cap} tsFiles=${tsFiles.length} rsFiles=${rsFiles.length}`,
    details: ok ? details : [`CLONE_RATCHET_EXCEEDED:${count}>${cap}`, ...details],
  };
};
